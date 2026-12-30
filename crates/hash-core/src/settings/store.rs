//! 设置持久化（对应原 `electron/settings/store.ts`）。
//!
//! 设计约束与原实现保持 100% 一致：
//! - 坏 JSON / 类型错误 / 目录已删除：读取时静默降级为默认值（不抛错、不阻塞启动）；
//! - 显式写入非法下载目录（非绝对路径 / 不存在 / 非目录）：返回 `E_INVALID_PATH` / `E_NOT_FOUND`；
//! - 写入采用「写临时文件 → 原子重命名」防止异常退出损坏 `settings.json`。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{E_INVALID_PATH, E_NOT_FOUND, E_UNKNOWN};

pub const SETTINGS_FILE_NAME: &str = "settings.json";
pub const DEFAULT_SCRCPY_ARGS: &str = "--no-mouse-hover";
pub const DEFAULT_CLIPBOARD_CTRL_SHORTCUTS: bool = true;
pub const DEFAULT_MIRROR_WINDOW_SCALE: MirrorWindowScale = MirrorWindowScale::Medium;
pub const DEFAULT_MIRROR_MAX_SIZE: u32 = 1920;
pub const DEFAULT_MIRROR_MAX_FPS: u32 = 60;
pub const ALLOWED_MIRROR_MAX_SIZES: &[u32] = &[1080, 1440, 1920, 0];
pub const ALLOWED_MIRROR_MAX_FPS: &[u32] = &[30, 60, 90, 120, 0];
pub const DEFAULT_LANGUAGE: &str = "zh";
pub const ALLOWED_LANGUAGES: &[&str] = &["zh", "en"];
pub const DEFAULT_SIDEBAR_WIDTH: f32 = 228.0;
pub const MIN_SIDEBAR_WIDTH: f32 = 180.0;
pub const MAX_SIDEBAR_WIDTH: f32 = 360.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MirrorWindowScale {
    Small,
    Medium,
    Large,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MirrorOrientation {
    Portrait,
    Landscape,
}

impl MirrorOrientation {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Portrait => "portrait",
            Self::Landscape => "landscape",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MirrorWindowSize {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum SettingsAdb {
    Ok {
        source: String,
        path: String,
        version: String,
    },
    Checking,
    Error {
        code: String,
    },
}

/// 设置快照（与 `src/shared/settings.ts` 的 `SettingsData` 逐字段对齐）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsData {
    pub download_dir: String,
    pub default_download_dir: String,
    pub app_version: String,
    pub adb: SettingsAdb,
    pub scrcpy_args: String,
    pub default_scrcpy_args: String,
    pub clipboard_ctrl_shortcuts: bool,
    pub window_scale: MirrorWindowScale,
    pub mirror_max_size: u32,
    pub mirror_max_fps: u32,
    pub language: String,
}

#[derive(Debug, Clone)]
pub struct SettingsStoreConfig {
    pub storage_dir: PathBuf,
    pub default_download_dir: String,
    pub default_scrcpy_args: String,
    pub default_clipboard_ctrl_shortcuts: bool,
    pub default_window_scale: MirrorWindowScale,
}

impl SettingsStoreConfig {
    pub fn new(storage_dir: PathBuf, default_download_dir: String) -> Self {
        Self {
            storage_dir,
            default_download_dir,
            default_scrcpy_args: DEFAULT_SCRCPY_ARGS.to_string(),
            default_clipboard_ctrl_shortcuts: DEFAULT_CLIPBOARD_CTRL_SHORTCUTS,
            default_window_scale: DEFAULT_MIRROR_WINDOW_SCALE,
        }
    }
}

/// 跨平台绝对路径判定（与 `src/shared/settings.ts` 的 `isAbsolutePath` 同口径）：
/// - POSIX: `/` 开头
/// - Windows UNC: `\\` 开头
/// - Windows 盘符: `C:\` 或 `C:/`
pub fn is_absolute_path(candidate: &str) -> bool {
    if candidate.is_empty() {
        return false;
    }
    if candidate.starts_with('/') || candidate.starts_with("\\\\") {
        return true;
    }
    let bytes = candidate.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

fn directory_exists(dir: &str) -> bool {
    let path = Path::new(dir);
    path.exists() && path.is_dir()
}

pub struct SettingsStore {
    config: SettingsStoreConfig,
    file_path: PathBuf,
    raw: Map<String, Value>,
}

impl SettingsStore {
    pub fn open(config: SettingsStoreConfig) -> Self {
        let file_path = config.storage_dir.join(SETTINGS_FILE_NAME);
        let raw = load_raw_map(&file_path);
        Self {
            config,
            file_path,
            raw,
        }
    }

    #[allow(dead_code)]
    pub fn storage_path(&self) -> &Path {
        &self.file_path
    }

    pub fn get_default_download_dir(&self) -> &str {
        &self.config.default_download_dir
    }

    pub fn get_download_dir(&self) -> String {
        match self.raw.get("downloadDir").and_then(Value::as_str) {
            Some(stored) if is_absolute_path(stored) && directory_exists(stored) => {
                stored.to_string()
            }
            _ => self.config.default_download_dir.clone(),
        }
    }

    pub fn set_download_dir(&mut self, dir: &str) -> Result<String, &'static str> {
        let trimmed = dir.trim();
        if !is_absolute_path(trimmed) {
            return Err(E_INVALID_PATH);
        }
        if !directory_exists(trimmed) {
            return Err(E_NOT_FOUND);
        }
        self.raw
            .insert("downloadDir".into(), Value::String(trimmed.to_string()));
        self.persist()?;
        Ok(trimmed.to_string())
    }

    pub fn reset_download_dir(&mut self) -> Result<String, &'static str> {
        let default_dir = self.config.default_download_dir.clone();
        self.set_download_dir(&default_dir)
    }

    pub fn get_device_cwd(&self, serial: &str) -> Option<String> {
        let key = serial.trim();
        if key.is_empty() {
            return None;
        }
        let map = self.raw.get("deviceCwds").and_then(Value::as_object)?;
        let stored = map.get(key).and_then(Value::as_str)?;
        if stored.is_empty() || !is_absolute_path(stored) {
            return None;
        }
        Some(stored.to_string())
    }

    pub fn set_device_cwd(&mut self, serial: &str, cwd: &str) {
        let key = serial.trim();
        let value = cwd.trim();
        if key.is_empty() || value.is_empty() || !is_absolute_path(value) {
            return;
        }
        let mut map = self
            .raw
            .get("deviceCwds")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        map.insert(key.to_string(), Value::String(value.to_string()));
        self.raw.insert("deviceCwds".into(), Value::Object(map));
        let _ = self.persist();
    }

    pub fn get_default_scrcpy_args(&self) -> &str {
        &self.config.default_scrcpy_args
    }

    pub fn get_scrcpy_args(&self) -> String {
        match self.raw.get("scrcpyArgs").and_then(Value::as_str) {
            Some(stored) => stored.to_string(),
            None => self.config.default_scrcpy_args.clone(),
        }
    }

    pub fn set_scrcpy_args(&mut self, raw: &str) -> Result<String, &'static str> {
        let value = raw.trim().to_string();
        self.raw
            .insert("scrcpyArgs".into(), Value::String(value.clone()));
        self.persist()?;
        Ok(value)
    }

    pub fn get_clipboard_ctrl_shortcuts(&self) -> bool {
        self.raw
            .get("clipboardCtrlShortcuts")
            .and_then(Value::as_bool)
            .unwrap_or(self.config.default_clipboard_ctrl_shortcuts)
    }

    pub fn set_clipboard_ctrl_shortcuts(&mut self, enabled: bool) -> Result<bool, &'static str> {
        self.raw
            .insert("clipboardCtrlShortcuts".into(), Value::Bool(enabled));
        self.persist()?;
        Ok(enabled)
    }

    pub fn get_window_scale(&self) -> MirrorWindowScale {
        match self.raw.get("windowScale").and_then(Value::as_str) {
            Some("small") => MirrorWindowScale::Small,
            Some("medium") => MirrorWindowScale::Medium,
            Some("large") => MirrorWindowScale::Large,
            _ => self.config.default_window_scale,
        }
    }

    pub fn set_window_scale(
        &mut self,
        scale: MirrorWindowScale,
    ) -> Result<MirrorWindowScale, &'static str> {
        let label = match scale {
            MirrorWindowScale::Small => "small",
            MirrorWindowScale::Medium => "medium",
            MirrorWindowScale::Large => "large",
        };
        self.raw
            .insert("windowScale".into(), Value::String(label.into()));
        self.persist()?;
        Ok(scale)
    }

    pub fn get_mirror_max_size(&self) -> u32 {
        match self.raw.get("mirrorMaxSize").and_then(Value::as_u64) {
            Some(v) if ALLOWED_MIRROR_MAX_SIZES.contains(&(v as u32)) => v as u32,
            _ => DEFAULT_MIRROR_MAX_SIZE,
        }
    }

    pub fn set_mirror_max_size(&mut self, max_size: u32) -> Result<u32, &'static str> {
        if !ALLOWED_MIRROR_MAX_SIZES.contains(&max_size) {
            return Err(crate::error::E_BAD_ARGS);
        }
        self.raw
            .insert("mirrorMaxSize".into(), Value::Number(max_size.into()));
        self.persist()?;
        Ok(max_size)
    }

    pub fn get_mirror_max_fps(&self) -> u32 {
        match self.raw.get("mirrorMaxFps").and_then(Value::as_u64) {
            Some(v) if ALLOWED_MIRROR_MAX_FPS.contains(&(v as u32)) => v as u32,
            _ => DEFAULT_MIRROR_MAX_FPS,
        }
    }

    pub fn set_mirror_max_fps(&mut self, max_fps: u32) -> Result<u32, &'static str> {
        if !ALLOWED_MIRROR_MAX_FPS.contains(&max_fps) {
            return Err(crate::error::E_BAD_ARGS);
        }
        self.raw
            .insert("mirrorMaxFps".into(), Value::Number(max_fps.into()));
        self.persist()?;
        Ok(max_fps)
    }

    pub fn get_language(&self) -> String {
        match self.raw.get("language").and_then(Value::as_str) {
            Some(lang) if ALLOWED_LANGUAGES.contains(&lang) => lang.to_string(),
            _ => DEFAULT_LANGUAGE.to_string(),
        }
    }

    pub fn set_language(&mut self, language: &str) -> Result<String, &'static str> {
        let trimmed = language.trim();
        if !ALLOWED_LANGUAGES.contains(&trimmed) {
            return Err(crate::error::E_BAD_ARGS);
        }
        self.raw
            .insert("language".into(), Value::String(trimmed.to_string()));
        self.persist()?;
        Ok(trimmed.to_string())
    }

    pub fn get_sidebar_width(&self) -> f32 {
        match self.raw.get("sidebarWidth").and_then(Value::as_f64) {
            Some(v) if v.is_finite() => (v as f32).clamp(MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH),
            _ => DEFAULT_SIDEBAR_WIDTH,
        }
    }

    pub fn set_sidebar_width(&mut self, width: f32) -> f32 {
        let clamped = if width.is_finite() {
            width.clamp(MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH).round()
        } else {
            DEFAULT_SIDEBAR_WIDTH
        };
        self.raw
            .insert("sidebarWidth".into(), Value::Number((clamped as u32).into()));
        let _ = self.persist();
        clamped
    }

    #[allow(dead_code)]
    pub fn get_mirror_size(
        &self,
        serial: &str,
        orientation: MirrorOrientation,
    ) -> Option<MirrorWindowSize> {
        let trimmed = serial.trim();
        if trimmed.is_empty() {
            return None;
        }
        let key = format!("{}|{}", trimmed, orientation.as_str());
        let map = self.raw.get("mirrorSizes").and_then(Value::as_object)?;
        let item = map.get(&key).and_then(Value::as_object)?;
        let width = item.get("width").and_then(Value::as_f64)?;
        let height = item.get("height").and_then(Value::as_f64)?;
        if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            return None;
        }
        Some(MirrorWindowSize {
            width: width.round() as u32,
            height: height.round() as u32,
        })
    }

    #[allow(dead_code)]
    pub fn set_mirror_size(
        &mut self,
        serial: &str,
        orientation: MirrorOrientation,
        size: MirrorWindowSize,
    ) {
        let trimmed = serial.trim();
        if trimmed.is_empty() || size.width == 0 || size.height == 0 {
            return;
        }
        let key = format!("{}|{}", trimmed, orientation.as_str());
        let mut map = self
            .raw
            .get("mirrorSizes")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let mut entry = HashMap::new();
        entry.insert("width", size.width);
        entry.insert("height", size.height);
        if let Ok(val) = serde_json::to_value(entry) {
            map.insert(key, val);
            self.raw.insert("mirrorSizes".into(), Value::Object(map));
            let _ = self.persist();
        }
    }

    pub fn clear_mirror_size(&mut self, serial: &str) {
        let trimmed = serial.trim();
        if trimmed.is_empty() {
            return;
        }
        let Some(map) = self.raw.get("mirrorSizes").and_then(Value::as_object) else {
            return;
        };
        let mut next = map.clone();
        let prefix = format!("{}|", trimmed);
        let before = next.len();
        next.retain(|k, _| !k.starts_with(&prefix));
        if next.len() != before {
            self.raw.insert("mirrorSizes".into(), Value::Object(next));
            let _ = self.persist();
        }
    }

    pub fn snapshot(&self, app_version: String, adb: SettingsAdb) -> SettingsData {
        SettingsData {
            download_dir: self.get_download_dir(),
            default_download_dir: self.get_default_download_dir().to_string(),
            app_version,
            adb,
            scrcpy_args: self.get_scrcpy_args(),
            default_scrcpy_args: self.get_default_scrcpy_args().to_string(),
            clipboard_ctrl_shortcuts: self.get_clipboard_ctrl_shortcuts(),
            window_scale: self.get_window_scale(),
            mirror_max_size: self.get_mirror_max_size(),
            mirror_max_fps: self.get_mirror_max_fps(),
            language: self.get_language(),
        }
    }

    fn persist(&self) -> Result<(), &'static str> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SETTINGS_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent).map_err(|_| E_UNKNOWN)?;
        }
        let serialized = serde_json::to_string_pretty(&Value::Object(self.raw.clone()))
            .map_err(|_| E_UNKNOWN)?;
        let seq = SETTINGS_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self
            .file_path
            .with_extension(format!("json.{}.{}.tmp", std::process::id(), seq));
        fs::write(&tmp_path, &serialized).map_err(|_| E_UNKNOWN)?;
        if fs::rename(&tmp_path, &self.file_path).is_err() {
            let _ = fs::remove_file(&tmp_path);
            fs::write(&self.file_path, &serialized).map_err(|_| E_UNKNOWN)?;
        }
        Ok(())
    }
}

fn load_raw_map(path: &Path) -> Map<String, Value> {
    let Ok(text) = fs::read_to_string(path) else {
        return Map::new();
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn absolute_path_rules_match_shared_ts() {
        assert!(is_absolute_path("/Users/me/Downloads"));
        assert!(is_absolute_path("C:/Users/me/Downloads"));
        assert!(is_absolute_path("C:\\Users\\me\\Downloads"));
        assert!(is_absolute_path("\\\\server\\share\\dl"));
        assert!(!is_absolute_path(""));
        assert!(!is_absolute_path("relative/dir"));
        assert!(!is_absolute_path("C:foo"));
    }

    #[test]
    fn persists_download_dir_across_reopen_and_resets() {
        let dir = tempdir().unwrap();
        let default_dl = dir.path().join("default_dl");
        let custom_dl = dir.path().join("custom_dl");
        fs::create_dir_all(&default_dl).unwrap();
        fs::create_dir_all(&custom_dl).unwrap();

        let cfg = SettingsStoreConfig::new(
            dir.path().to_path_buf(),
            default_dl.to_string_lossy().to_string(),
        );
        let mut store = SettingsStore::open(cfg.clone());
        assert_eq!(store.get_download_dir(), cfg.default_download_dir);

        let custom_str = custom_dl.to_string_lossy().to_string();
        assert_eq!(store.set_download_dir(&custom_str), Ok(custom_str.clone()));

        let reloaded = SettingsStore::open(cfg.clone());
        assert_eq!(reloaded.get_download_dir(), custom_str);

        let mut store2 = reloaded;
        assert_eq!(store2.reset_download_dir(), Ok(cfg.default_download_dir.clone()));
        assert_eq!(SettingsStore::open(cfg).get_download_dir(), default_dl.to_string_lossy());
    }

    #[test]
    fn rejects_invalid_or_missing_download_dir_without_overwriting() {
        let dir = tempdir().unwrap();
        let default_dl = dir.path().join("default_dl");
        fs::create_dir_all(&default_dl).unwrap();

        let cfg = SettingsStoreConfig::new(
            dir.path().to_path_buf(),
            default_dl.to_string_lossy().to_string(),
        );
        let mut store = SettingsStore::open(cfg);
        assert_eq!(store.set_download_dir("relative/dir"), Err(E_INVALID_PATH));
        assert_eq!(store.set_download_dir(""), Err(E_INVALID_PATH));
        let missing = dir.path().join("does_not_exist").to_string_lossy().to_string();
        assert_eq!(store.set_download_dir(&missing), Err(E_NOT_FOUND));
    }

    #[test]
    fn degrades_corrupted_json_and_unknown_window_scale() {
        let dir = tempdir().unwrap();
        let default_dl = dir.path().join("default_dl");
        fs::create_dir_all(&default_dl).unwrap();

        fs::write(dir.path().join(SETTINGS_FILE_NAME), "{ bad json").unwrap();
        let cfg = SettingsStoreConfig::new(
            dir.path().to_path_buf(),
            default_dl.to_string_lossy().to_string(),
        );
        let store = SettingsStore::open(cfg.clone());
        assert_eq!(store.get_download_dir(), cfg.default_download_dir);
        assert_eq!(store.get_window_scale(), MirrorWindowScale::Medium);
        assert_eq!(store.get_scrcpy_args(), DEFAULT_SCRCPY_ARGS);
        assert!(store.get_clipboard_ctrl_shortcuts());

        fs::write(
            dir.path().join(SETTINGS_FILE_NAME),
            r#"{"windowScale":"huge","clipboardCtrlShortcuts":"yes","downloadDir":123}"#,
        )
        .unwrap();
        let store2 = SettingsStore::open(cfg.clone());
        assert_eq!(store2.get_download_dir(), cfg.default_download_dir);
        assert_eq!(store2.get_window_scale(), MirrorWindowScale::Medium);
        assert!(store2.get_clipboard_ctrl_shortcuts());
        assert_eq!(store2.get_mirror_max_size(), DEFAULT_MIRROR_MAX_SIZE);
        assert_eq!(store2.get_mirror_max_fps(), DEFAULT_MIRROR_MAX_FPS);

        let mut store3 = store2;
        assert_eq!(store3.set_mirror_max_size(0), Ok(0));
        assert_eq!(store3.set_mirror_max_fps(120), Ok(120));
        assert_eq!(store3.set_language("en"), Ok("en".into()));
        assert!(store3.set_mirror_max_size(999).is_err());
        assert!(store3.set_mirror_max_fps(75).is_err());
        assert!(store3.set_language("jp").is_err());
        let reloaded = SettingsStore::open(cfg);
        assert_eq!(reloaded.get_mirror_max_size(), 0);
        assert_eq!(reloaded.get_mirror_max_fps(), 120);
        assert_eq!(reloaded.get_language(), "en");
    }

    #[test]
    fn device_cwd_coexists_with_download_dir() {
        let dir = tempdir().unwrap();
        let default_dl = dir.path().join("default_dl");
        let custom_dl = dir.path().join("custom_dl");
        fs::create_dir_all(&default_dl).unwrap();
        fs::create_dir_all(&custom_dl).unwrap();

        let cfg = SettingsStoreConfig::new(
            dir.path().to_path_buf(),
            default_dl.to_string_lossy().to_string(),
        );
        let mut store = SettingsStore::open(cfg.clone());
        store
            .set_download_dir(&custom_dl.to_string_lossy())
            .unwrap();
        store.set_device_cwd("SERIAL-1", "/sdcard/DCIM");

        let reloaded = SettingsStore::open(cfg);
        assert_eq!(reloaded.get_download_dir(), custom_dl.to_string_lossy());
        assert_eq!(
            reloaded.get_device_cwd("SERIAL-1"),
            Some("/sdcard/DCIM".into())
        );
        assert_eq!(reloaded.get_device_cwd("UNKNOWN"), None);
    }

    #[test]
    fn persists_sidebar_width_and_clamps_bounds() {
        let dir = tempdir().unwrap();
        let default_dl = dir.path().join("default_dl");
        fs::create_dir_all(&default_dl).unwrap();

        let cfg = SettingsStoreConfig::new(
            dir.path().to_path_buf(),
            default_dl.to_string_lossy().to_string(),
        );
        let mut store = SettingsStore::open(cfg.clone());
        assert_eq!(store.get_sidebar_width(), DEFAULT_SIDEBAR_WIDTH);

        assert_eq!(store.set_sidebar_width(295.4), 295.0);
        let reloaded = SettingsStore::open(cfg.clone());
        assert_eq!(reloaded.get_sidebar_width(), 295.0);

        let mut store2 = reloaded;
        assert_eq!(store2.set_sidebar_width(50.0), MIN_SIDEBAR_WIDTH);
        assert_eq!(store2.set_sidebar_width(999.0), MAX_SIDEBAR_WIDTH);
        let reloaded2 = SettingsStore::open(cfg);
        assert_eq!(reloaded2.get_sidebar_width(), MAX_SIDEBAR_WIDTH);
    }
}
