//! 跨平台 scrcpy 二进制定位与 `--version` 自检（对应 `electron/mirror/binary.ts`）。
//!
//! 优先级：随包内置 `<res>/scrcpy/scrcpy(.exe)` → 系统 `PATH`。
//! 若内置存在但无法执行，直接报 `E_SCRCPY_NOT_EXECUTABLE`（绝不静默降级到旧版 PATH）。

use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::adb::client::configure_background_command;
use crate::error::{E_SCRCPY_NOT_EXECUTABLE, E_SCRCPY_NOT_FOUND};

const PROBE_TIMEOUT_MS: u64 = 5_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScrcpyLocated {
    pub path: String,
    pub version: String,
    pub source: &'static str, // "bundled" | "path"
}

fn scrcpy_exe_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "scrcpy.exe"
    } else {
        "scrcpy"
    }
}

pub fn parse_scrcpy_version(output: &str) -> Option<String> {
    let lower = output.to_ascii_lowercase();
    let idx = lower.find("scrcpy")?;
    let after = output[idx + "scrcpy".len()..].trim_start();
    let token = after.split_whitespace().next()?;
    let version: String = token
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    if version.contains('.') && version.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        Some(version)
    } else {
        None
    }
}

async fn probe_scrcpy_version(exe_path: &Path) -> Option<String> {
    let mut cmd = Command::new(exe_path);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let mut child = cmd.spawn().ok()?;
    let mut stdout_pipe = child.stdout.take();
    let read_out = async {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).into_owned()
    };

    let wait_all = async {
        let (out, status) = tokio::join!(read_out, child.wait());
        (out, status)
    };

    match tokio::time::timeout(Duration::from_millis(PROBE_TIMEOUT_MS), wait_all).await {
        Ok((out, Ok(status))) if status.success() => parse_scrcpy_version(&out),
        _ => {
            let _ = child.kill().await;
            None
        }
    }
}

fn find_in_path() -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    let name = scrcpy_exe_name();
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub async fn locate_scrcpy(resource_dirs: &[PathBuf]) -> Result<ScrcpyLocated, &'static str> {
    let exe = scrcpy_exe_name();
    for res_dir in resource_dirs {
        let bundled = res_dir.join("scrcpy").join(exe);
        if bundled.is_file() {
            return match probe_scrcpy_version(&bundled).await {
                Some(version) => Ok(ScrcpyLocated {
                    path: bundled.to_string_lossy().to_string(),
                    version,
                    source: "bundled",
                }),
                None => Err(E_SCRCPY_NOT_EXECUTABLE),
            };
        }
    }

    if let Some(in_path) = find_in_path() {
        return match probe_scrcpy_version(&in_path).await {
            Some(version) => Ok(ScrcpyLocated {
                path: in_path.to_string_lossy().to_string(),
                version,
                source: "path",
            }),
            None => Err(E_SCRCPY_NOT_EXECUTABLE),
        };
    }

    Err(E_SCRCPY_NOT_FOUND)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_scrcpy_version_strings() {
        assert_eq!(
            parse_scrcpy_version("scrcpy 3.1 <https://github.com/Genymobile/scrcpy>\n"),
            Some("3.1".into())
        );
        assert_eq!(
            parse_scrcpy_version("scrcpy 2.7.1\nDependencies:\n"),
            Some("2.7.1".into())
        );
        assert_eq!(parse_scrcpy_version("not scrcpy output"), None);
    }
}
