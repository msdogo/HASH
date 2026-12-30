//! 传输原子落盘工具（对应原 `electron/transfer/atomic.ts`）。
//!
//! 所有 push/pull 先写入 `<target>.adbfm-part`，成功后再原子重命名为 `<target>`；
//! 取消或失败时只删 `.adbfm-part`，绝不破坏用户原有的同名目标文件。

use std::fs;
use std::path::Path;

pub const PART_SUFFIX: &str = ".adbfm-part";

pub fn make_part_path(target: &str) -> String {
    format!("{}{}", target, PART_SUFFIX)
}

/// 本地将 `.adbfm-part` 原子改名为最终目标（Windows 下若目标已存在则先安全替换）。
pub fn promote_part_file(part_path: &str, target_path: &str) -> std::io::Result<()> {
    let part = Path::new(part_path);
    let target = Path::new(target_path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::rename(part, target) {
        Ok(()) => Ok(()),
        Err(err) => {
            // Windows 上目标已存在时 `fs::rename` 可能返回 AlreadyExists/PermissionDenied
            if target.exists() {
                let _ = fs::remove_file(target);
                fs::rename(part, target)
            } else {
                Err(err)
            }
        }
    }
}

/// 仅删除临时 `.adbfm-part` 文件或目录，绝不触碰目标文件。
pub fn cleanup_part_file(part_path: &str) {
    if !part_path.ends_with(PART_SUFFIX) {
        return;
    }
    let path = Path::new(part_path);
    if path.is_dir() {
        let _ = fs::remove_dir_all(path);
    } else {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn promotes_part_overwriting_target_and_cleanup_only_removes_part() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("file.bin");
        let target_s = target.to_string_lossy().to_string();
        let part_s = make_part_path(&target_s);

        fs::write(&target, b"old-content").unwrap();
        fs::write(&part_s, b"new-content").unwrap();

        // cleanup 只删 .adbfm-part，不碰目标
        cleanup_part_file(&target_s);
        assert_eq!(fs::read(&target).unwrap(), b"old-content");

        promote_part_file(&part_s, &target_s).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new-content");
        assert!(!Path::new(&part_s).exists());
    }
}
