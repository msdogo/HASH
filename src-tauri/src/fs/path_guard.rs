//! 远程与本地路径统一安全闸门（完整移植自 `src/shared/path-guard.ts`）。
//!
//! 包含：
//! - 单段文件名校验 `check_name`（禁斜杠、控制字符、首尾空白、`.`/`..`、超 255 字节）；
//! - 远程绝对路径校验 `check_remote_path`（含 `..` 判 `E_PATH_UNSAFE`，而非归一化放行）；
//! - Android 多用户与别名归一 `canonical_remote_path`（`/sdcard`、`/mnt/sdcard`、
//!   `/storage/emulated/<N>`、`/mnt/user/<N>/primary`、`/mnt/user/<N>/emulated/<M>`）；
//! - 精确受保护名单 + 系统区子树判定 + 自包含复制/移动拦截。

use crate::adb::shellsafe::is_expressible;
use crate::error::{E_INVALID_PATH, E_PATH_UNSAFE};

pub const MAX_NAME_BYTES: usize = 255;
pub const MAX_PATH_BYTES: usize = 4096;
pub const CANONICAL_USER_STORAGE: &str = "/storage/emulated/0";

pub const PROTECTED_REMOTE_PATHS: &[&str] = &[
    "/",
    "/sdcard",
    "/storage",
    "/storage/emulated",
    "/storage/emulated/0",
    "/storage/self/primary",
    "/sdcard/Android",
    "/sdcard/Android/data",
    "/sdcard/Android/obb",
    "/storage/emulated/0/Android",
    "/storage/emulated/0/Android/data",
    "/storage/emulated/0/Android/obb",
    "/mnt",
    "/mnt/user/0/primary",
    "/mnt/sdcard",
    "/mnt/user/0/emulated/0",
    "/mnt/runtime/default/emulated/0",
    "/system",
    "/system_ext",
    "/vendor",
    "/product",
    "/odm",
    "/data",
    "/cache",
    "/proc",
    "/sys",
    "/dev",
    "/root",
    "/init",
];

pub const PROTECTED_REMOTE_SUBTREES: &[&str] = &[
    "/data",
    "/system",
    "/system_ext",
    "/vendor",
    "/product",
    "/odm",
    "/cache",
    "/proc",
    "/sys",
    "/dev",
    "/root",
    "/init",
];

const USER_STORAGE_ALIASES: &[&str] = &[
    "/sdcard",
    "/storage/self/primary",
    "/storage/emulated/0",
    "/mnt/sdcard",
    "/mnt/user/0/primary",
    "/mnt/user/0/emulated/0",
    "/mnt/runtime/default/emulated/0",
];

fn normalize_segments(input: &str) -> String {
    let mut segs: Vec<&str> = Vec::new();
    for seg in input.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            segs.pop();
            continue;
        }
        segs.push(seg);
    }
    format!("/{}", segs.join("/"))
}

pub fn check_name(name: &str) -> Result<&str, &'static str> {
    if name.is_empty() || name == "." || name == ".." {
        return Err(E_INVALID_PATH);
    }
    if !is_expressible(name) || name.contains('/') || name.contains('\\') {
        return Err(E_INVALID_PATH);
    }
    if name.trim() != name || name.len() > MAX_NAME_BYTES {
        return Err(E_INVALID_PATH);
    }
    Ok(name)
}

pub fn check_remote_path(input: &str) -> Result<String, &'static str> {
    if input.is_empty() || input.trim().is_empty() || !is_expressible(input) {
        return Err(E_INVALID_PATH);
    }
    if !input.starts_with('/') || input.trim() != input {
        return Err(E_INVALID_PATH);
    }
    if input.split('/').any(|seg| seg == "..") {
        return Err(E_PATH_UNSAFE);
    }
    if input.len() > MAX_PATH_BYTES {
        return Err(E_INVALID_PATH);
    }
    let normalized = normalize_segments(input);
    if normalized == "/" {
        return Err(E_INVALID_PATH);
    }
    for seg in normalized[1..].split('/') {
        if seg.len() > MAX_NAME_BYTES || seg.trim() != seg {
            return Err(E_INVALID_PATH);
        }
    }
    Ok(normalized)
}

fn match_multiuser_rest(normalized: &str) -> Option<&str> {
    // 1) /storage/emulated/<N>[/...]
    if let Some(rest) = normalized.strip_prefix("/storage/emulated/") {
        let (digits, tail) = split_digits_prefix(rest);
        if !digits.is_empty() && (tail.is_empty() || tail.starts_with('/')) {
            return Some(tail);
        }
    }
    // 2) /mnt/user/<N>/primary[/...] 或 /mnt/user/<N>/emulated/<M>[/...]
    if let Some(rest) = normalized.strip_prefix("/mnt/user/") {
        let (uid, after_uid) = split_digits_prefix(rest);
        if !uid.is_empty() {
            if let Some(after_primary) = after_uid.strip_prefix("/primary") {
                if after_primary.is_empty() || after_primary.starts_with('/') {
                    return Some(after_primary);
                }
            }
            if let Some(after_emu) = after_uid.strip_prefix("/emulated/") {
                let (mid, tail) = split_digits_prefix(after_emu);
                if !mid.is_empty() && (tail.is_empty() || tail.starts_with('/')) {
                    return Some(tail);
                }
            }
        }
    }
    None
}

fn split_digits_prefix(s: &str) -> (&str, &str) {
    let idx = s
        .bytes()
        .position(|b| !b.is_ascii_digit())
        .unwrap_or(s.len());
    (&s[..idx], &s[idx..])
}

pub fn canonical_remote_path(path: &str) -> String {
    let normalized = normalize_segments(path);
    for alias in USER_STORAGE_ALIASES {
        if normalized == *alias {
            return CANONICAL_USER_STORAGE.to_string();
        }
        if let Some(rest) = normalized.strip_prefix(alias) {
            if rest.starts_with('/') {
                return format!("{}{}", CANONICAL_USER_STORAGE, rest);
            }
        }
    }
    if let Some(rest) = match_multiuser_rest(&normalized) {
        return format!("{}{}", CANONICAL_USER_STORAGE, rest);
    }
    normalized
}

pub fn is_protected_remote_path(path: &str) -> bool {
    let canonical = canonical_remote_path(path);
    PROTECTED_REMOTE_PATHS.contains(&canonical.as_str())
}

pub fn is_protected_transfer_path(path: &str) -> bool {
    if is_protected_remote_path(path) {
        return true;
    }
    let normalized = normalize_segments(path);
    PROTECTED_REMOTE_SUBTREES.iter().any(|root| {
        normalized == *root
            || normalized
                .strip_prefix(root)
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

pub fn is_remote_inside(parent: &str, child: &str) -> bool {
    if parent.is_empty() || child.is_empty() {
        return false;
    }
    if parent.split('/').any(|s| s == "..") || child.split('/').any(|s| s == "..") {
        return true;
    }
    let p = canonical_remote_path(parent);
    let c = canonical_remote_path(child);
    if p == c || p == "/" {
        return true;
    }
    c.strip_prefix(&p).is_some_and(|r| r.starts_with('/'))
}

pub fn numbered_sibling_name(base_name: &str, index: usize) -> String {
    if index == 0 {
        return base_name.to_string();
    }
    let suffix = format!(" ({})", index);
    match base_name.rfind('.') {
        Some(dot) if dot > 0 => format!("{}{}{}", &base_name[..dot], suffix, &base_name[dot..]),
        _ => format!("{}{}", base_name, suffix),
    }
}

pub fn remote_base_name(path: &str) -> String {
    let normalized = normalize_segments(path);
    if normalized == "/" {
        return String::new();
    }
    match normalized.rfind('/') {
        Some(idx) => normalized[idx + 1..].to_string(),
        None => normalized,
    }
}

pub fn remote_parent(path: &str) -> Option<String> {
    let normalized = normalize_segments(path);
    if normalized == "/" {
        return None;
    }
    match normalized.rfind('/') {
        Some(0) | None => Some("/".to_string()),
        Some(idx) => Some(normalized[..idx].to_string()),
    }
}

pub fn remote_join(dir: &str, name: &str) -> String {
    if name.starts_with('/') {
        normalize_segments(name)
    } else {
        normalize_segments(&format!("{}/{}", dir, name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guards_aliases_and_multiuser_android_data_paths() {
        for protected in [
            "/sdcard/Android/data",
            "/mnt/sdcard/Android/data",
            "/storage/self/primary/Android/data",
            "/storage/emulated/10/Android/data",
            "/mnt/user/10/primary/Android/data",
            "/mnt/user/1/emulated/1/Android/obb",
        ] {
            assert!(is_protected_remote_path(protected), "expected protected: {protected}");
        }
        assert!(!is_protected_remote_path("/sdcard/Android/data/com.example.app"));
        assert!(!is_protected_remote_path("/sdcard/Download"));
        assert!(is_protected_transfer_path("/data/local/tmp/secret"));
    }

    #[test]
    fn blocks_traversal_and_self_containment_across_aliases() {
        assert_eq!(check_remote_path("/sdcard/../system"), Err(E_PATH_UNSAFE));
        assert!(is_remote_inside("/sdcard/A", "/storage/emulated/0/A/inner"));
        assert!(!is_remote_inside("/sdcard/A", "/sdcard/AB"));
    }

    #[test]
    fn numbered_sibling_preserves_extension() {
        assert_eq!(numbered_sibling_name("photo.jpg", 0), "photo.jpg");
        assert_eq!(numbered_sibling_name("photo.jpg", 2), "photo (2).jpg");
        assert_eq!(numbered_sibling_name(".hidden", 1), ".hidden (1)");
        assert_eq!(numbered_sibling_name("folder", 1), "folder (1)");
    }
}
