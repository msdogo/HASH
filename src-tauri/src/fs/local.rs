//! 本地文件系统访问与双击下载预检（对应原 `electron/fs/local.ts`）。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::adb::shellsafe::is_expressible;
use crate::error::{E_INVALID_PATH, E_NOT_A_DIRECTORY, E_NOT_FOUND};
use crate::fs::path_guard::check_name;
use crate::settings::store::is_absolute_path;

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum LocalFileStat {
    Exists { exists: bool, size: u64 },
    Missing { exists: bool },
}

impl LocalFileStat {
    pub fn missing() -> Self {
        Self::Missing { exists: false }
    }

    pub fn exists(size: u64) -> Self {
        Self::Exists { exists: true, size }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalItem {
    pub name: String,
    pub is_dir: bool,
    pub is_link: bool,
    pub size: u64,
    pub mtime: u64,
    pub full: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalListData {
    pub cwd: String,
    pub parent: Option<String>,
    pub items: Vec<LocalItem>,
    pub start_dir: String,
}

/// 去掉 Windows `canonicalize` 生成的 `\\?\` 扩展路径前缀，保持路径与用户可读形式一致。
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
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

fn resolve_existing(path: &Path) -> PathBuf {
    let mut pending = Vec::new();
    let mut cur = path.to_path_buf();
    for _ in 0..64 {
        if let Ok(resolved) = fs::canonicalize(&cur) {
            let mut out = strip_verbatim_prefix(resolved);
            for seg in pending.into_iter().rev() {
                out.push(seg);
            }
            return out;
        }
        let Some(parent) = cur.parent().map(|p| p.to_path_buf()) else {
            return path.to_path_buf();
        };
        if parent == cur {
            return path.to_path_buf();
        }
        if let Some(name) = cur.file_name() {
            pending.push(name.to_os_string());
        }
        cur = parent;
    }
    path.to_path_buf()
}

pub fn resolve_local_path(target: &str) -> Result<PathBuf, &'static str> {
    if target.is_empty() || target.trim().is_empty() || !is_expressible(target) {
        return Err(E_INVALID_PATH);
    }
    if !is_absolute_path(target) {
        return Err(E_INVALID_PATH);
    }
    Ok(resolve_existing(Path::new(target)))
}

/// 预检本地目录里是否有同名普通文件及其大小（任何异常收敛为 `exists: false`）。
pub fn file_stat(dir: &str, name: &str) -> LocalFileStat {
    let Ok(resolved_dir) = resolve_local_path(dir) else {
        return LocalFileStat::missing();
    };
    if check_name(name).is_err() {
        return LocalFileStat::missing();
    }
    let full = resolved_dir.join(name);
    match fs::metadata(&full) {
        Ok(meta) if meta.is_file() => LocalFileStat::exists(meta.len()),
        _ => LocalFileStat::missing(),
    }
}

pub fn list_local(dir: Option<&str>, start_dir: &str) -> Result<LocalListData, &'static str> {
    let wanted = match dir {
        Some(d) if !d.is_empty() => d,
        _ => start_dir,
    };
    let cwd_path = resolve_local_path(wanted)?;
    let meta = fs::metadata(&cwd_path).map_err(|_| E_NOT_FOUND)?;
    if !meta.is_dir() {
        return Err(E_NOT_A_DIRECTORY);
    }
    let read_dir = fs::read_dir(&cwd_path).map_err(|_| E_NOT_FOUND)?;
    let mut items = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let full = entry.path();
        let Ok(lmeta) = fs::symlink_metadata(&full) else {
            continue;
        };
        let is_link = lmeta.file_type().is_symlink();
        let is_dir = !is_link && lmeta.is_dir();
        let mtime = lmeta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        items.push(LocalItem {
            name,
            is_dir,
            is_link,
            size: if is_dir { 0 } else { lmeta.len() },
            mtime,
            full: full.to_string_lossy().to_string(),
        });
    }

    let parent = cwd_path
        .parent()
        .filter(|p| *p != cwd_path.as_path())
        .map(|p| p.to_string_lossy().to_string());

    Ok(LocalListData {
        cwd: cwd_path.to_string_lossy().to_string(),
        parent,
        items,
        start_dir: start_dir.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn file_stat_checks_regular_files_and_rejects_bad_names_safely() {
        let dir = tempdir().unwrap();
        let dir_str = dir.path().to_string_lossy().to_string();
        fs::write(dir.path().join("a.jpg"), b"hello").unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();

        let hit = serde_json::to_value(file_stat(&dir_str, "a.jpg")).unwrap();
        assert_eq!(hit, serde_json::json!({ "exists": true, "size": 5 }));

        let miss = serde_json::to_value(file_stat(&dir_str, "none.jpg")).unwrap();
        assert_eq!(miss, serde_json::json!({ "exists": false }));

        let sub = serde_json::to_value(file_stat(&dir_str, "sub")).unwrap();
        assert_eq!(sub, serde_json::json!({ "exists": false }));

        let traversal = serde_json::to_value(file_stat(&dir_str, "../a.jpg")).unwrap();
        assert_eq!(traversal, serde_json::json!({ "exists": false }));
    }
}
