//! ADB 可执行文件探测与版本自检（对应原 `electron/adb/binary.ts`）。
//!
//! 候选优先级：`env (ADB_PATH)` > `bundled (resources/platform-tools)` > `PATH`。
//! Windows 下自动跳过 `.cmd`/`.bat` shim；macOS/Linux 检查可执行位。

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::adb::client::AdbClient;
use crate::error::{
    E_ADB_BAD_OUTPUT, E_ADB_NOT_EXECUTABLE, E_ADB_NOT_FOUND, E_ADB_SHIM_UNSUPPORTED,
    E_ADB_TIMEOUT, E_TIMEOUT,
};
use crate::settings::SettingsAdb;

pub const DEFAULT_PROBE_TIMEOUT_MS: u64 = 4_000;
pub const DEFAULT_TOTAL_BUDGET_MS: u64 = 8_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbAttempt {
    pub path: String,
    pub source: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

/// 与 `src/shared/types.ts` 的 `AdbState` 逐字段对齐。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum AdbState {
    Checking,
    Ok {
        path: String,
        version: String,
        source: String,
    },
    Error {
        code: String,
        attempts: Vec<AdbAttempt>,
    },
}

impl AdbState {
    pub fn to_settings_adb(&self) -> SettingsAdb {
        match self {
            Self::Checking => SettingsAdb::Checking,
            Self::Ok {
                path,
                version,
                source,
            } => SettingsAdb::Ok {
                source: source.clone(),
                path: path.clone(),
                version: version.clone(),
            },
            Self::Error { code, .. } => SettingsAdb::Error { code: code.clone() },
        }
    }

    pub fn adb_path(&self) -> Option<&str> {
        match self {
            Self::Ok { path, .. } => Some(path.as_str()),
            _ => None,
        }
    }
}

fn adb_exe_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "adb.exe"
    } else {
        "adb"
    }
}

fn is_shim_path(path: &Path) -> bool {
    if !cfg!(target_os = "windows") {
        return false;
    }
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("cmd") | Some("bat")
    )
}

/// 解析 `adb version` 输出中的主版本号（如 `Android Debug Bridge version 1.0.41`）。
pub fn parse_adb_version(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(idx) = trimmed.find("version ") {
            let ver = trimmed[idx + "version ".len()..]
                .split_whitespace()
                .next()
                .unwrap_or("");
            if !ver.is_empty() && ver.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                return Some(ver.to_string());
            }
        }
    }
    None
}

fn resolve_on_path() -> (Option<PathBuf>, Vec<String>) {
    let mut skipped_shims = Vec::new();
    let Some(path_var) = std::env::var_os("PATH") else {
        return (None, skipped_shims);
    };
    let exts: Vec<String> = if cfg!(target_os = "windows") {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .chain(std::iter::once(String::new()))
            .collect()
    } else {
        vec![String::new()]
    };

    for dir in std::env::split_paths(&path_var) {
        for ext in &exts {
            let candidate = dir.join(format!("adb{}", ext));
            if candidate.is_file() {
                if is_shim_path(&candidate) {
                    skipped_shims.push(candidate.to_string_lossy().to_string());
                    continue;
                }
                return (Some(candidate), skipped_shims);
            }
        }
    }
    (None, skipped_shims)
}

/// 去掉 Windows 扩展路径前缀（\\?\ 或 \\?\UNC\），避免设置页显示异常。
/// 仅 Windows 生效，其它平台原样返回。
fn normalize_adb_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
            return PathBuf::from(format!("\\\\{}", rest));
        }
        if let Some(rest) = text.strip_prefix("\\\\?\\") {
            return PathBuf::from(rest);
        }
    }
    path
}

/// 收集待探测的 adb 候选列表（按优先级去重）。
pub fn collect_candidates(resource_dirs: &[PathBuf]) -> (Vec<(PathBuf, &'static str)>, Vec<String>) {
    let mut list: Vec<(PathBuf, &'static str)> = Vec::new();
    let mut push_unique = |path: PathBuf, source: &'static str| {
        let path = normalize_adb_path(path);
        if !list.iter().any(|(existing, _)| existing == &path) {
            list.push((path, source));
        }
    };

    if let Ok(env_path) = std::env::var("ADB_PATH") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            push_unique(PathBuf::from(trimmed), "env");
        }
    }

    let exe = adb_exe_name();
    for res_dir in resource_dirs {
        let candidate = res_dir.join("platform-tools").join(exe);
        if candidate.is_file() {
            push_unique(candidate, "bundled");
            break;
        }
    }

    let (path_hit, skipped_shims) = resolve_on_path();
    if let Some(found) = path_hit {
        push_unique(found, "path");
    }

    (list, skipped_shims)
}

/// 探测可用 adb（受总预算 8s / 单候选 4s 限制）。
pub async fn probe_adb(resource_dirs: &[PathBuf]) -> AdbState {
    let (candidates, skipped_shims) = collect_candidates(resource_dirs);
    let mut attempts = Vec::new();

    if candidates.is_empty() {
        if !skipped_shims.is_empty() {
            for shim in skipped_shims {
                attempts.push(AdbAttempt {
                    path: shim,
                    source: "path".into(),
                    ok: false,
                    code: Some(E_ADB_SHIM_UNSUPPORTED.into()),
                });
            }
            return AdbState::Error {
                code: E_ADB_SHIM_UNSUPPORTED.into(),
                attempts,
            };
        }
        return AdbState::Error {
            code: E_ADB_NOT_FOUND.into(),
            attempts,
        };
    }

    let started = Instant::now();
    let total_budget = Duration::from_millis(DEFAULT_TOTAL_BUDGET_MS);
    let client = AdbClient::host();

    for (path, source) in candidates {
        let path_str = path.to_string_lossy().to_string();
        if is_shim_path(&path) {
            attempts.push(AdbAttempt {
                path: path_str,
                source: source.into(),
                ok: false,
                code: Some(E_ADB_SHIM_UNSUPPORTED.into()),
            });
            continue;
        }
        if !path.is_file() {
            attempts.push(AdbAttempt {
                path: path_str,
                source: source.into(),
                ok: false,
                code: Some(E_ADB_NOT_FOUND.into()),
            });
            continue;
        }

        let elapsed = started.elapsed();
        if elapsed >= total_budget {
            attempts.push(AdbAttempt {
                path: path_str,
                source: source.into(),
                ok: false,
                code: Some(E_ADB_TIMEOUT.into()),
            });
            continue;
        }

        let remaining_ms = (total_budget - elapsed).as_millis() as u64;
        let timeout_ms = DEFAULT_PROBE_TIMEOUT_MS.min(remaining_ms.max(500));

        match client.run(&path_str, &["version"], timeout_ms).await {
            Ok(res) if res.code == Some(0) => {
                if let Some(version) = parse_adb_version(&res.stdout) {
                    return AdbState::Ok {
                        path: path_str,
                        version,
                        source: source.into(),
                    };
                }
                attempts.push(AdbAttempt {
                    path: path_str,
                    source: source.into(),
                    ok: false,
                    code: Some(E_ADB_BAD_OUTPUT.into()),
                });
            }
            Ok(_) => {
                attempts.push(AdbAttempt {
                    path: path_str,
                    source: source.into(),
                    ok: false,
                    code: Some(E_ADB_NOT_EXECUTABLE.into()),
                });
            }
            Err(code) => {
                let mapped = if code == E_TIMEOUT {
                    E_ADB_TIMEOUT
                } else {
                    E_ADB_NOT_EXECUTABLE
                };
                attempts.push(AdbAttempt {
                    path: path_str,
                    source: source.into(),
                    ok: false,
                    code: Some(mapped.into()),
                });
            }
        }
    }

    let first_code = attempts
        .first()
        .and_then(|a| a.code.clone())
        .unwrap_or_else(|| E_ADB_NOT_FOUND.into());
    AdbState::Error {
        code: first_code,
        attempts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_adb_version_output() {
        let out = "Android Debug Bridge version 1.0.41\nVersion 35.0.2-12147458\n";
        assert_eq!(parse_adb_version(out), Some("1.0.41".into()));
        assert_eq!(parse_adb_version("garbage output"), None);
    }

    #[test]
    fn strips_windows_verbatim_prefix_from_adb_path() {
        let path = PathBuf::from(r"\\?\E:\Program Files\HASH\platform-tools\adb.exe");
        let normalized = normalize_adb_path(path);
        #[cfg(target_os = "windows")]
        assert_eq!(
            normalized,
            PathBuf::from(r"E:\Program Files\HASH\platform-tools\adb.exe")
        );
        #[cfg(not(target_os = "windows"))]
        assert_eq!(
            normalized,
            PathBuf::from(r"\\?\E:\Program Files\HASH\platform-tools\adb.exe")
        );
    }
}
