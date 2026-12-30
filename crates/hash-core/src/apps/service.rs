//! 应用管理服务（完整移植自 `electron/apps/service.ts` 与 `src/shared/apps.ts`）。
//!
//! - `list_apps`: `pm list packages -3 --show-versioncode`
//! - `app_detail`: 逐包 `dumpsys package <pkg>`（按设备时区换算安装/更新毫秒时间戳）
//! - `pull_apk`: `pm path <pkg>` → `TransferManager::enqueue_apk_pull`（支持 split APK 全部入队）
//! - `install_apk`: push 到 `/data/local/tmp/adbfm-install-<ts>-<serial>.apk` + 300ms 轮询 `stat -c %s`
//!   节流推送 `apps:install-progress` → `pm install -r` → `finally` 清理临时 apk
//! - `force_stop` / `launch` / `clear_data` / `uninstall`: 全部过 `is_safe_package_name` 闸门。

use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::watch;

use crate::adb::binary::AdbState;
use crate::adb::client::AdbClient;
use crate::adb::list_parser::utc_ms;
use crate::adb::shellsafe::shell_quote;
use crate::capture::service::sanitize_serial;
use crate::devices::manager::now_ms;
use crate::devices::{DeviceManager, DeviceStatus};
use crate::error::{
    E_ADB_NOT_FOUND, E_BAD_ARGS, E_DEVICE_OFFLINE, E_NOT_A_DIRECTORY, E_NOT_FOUND,
    E_NO_PERMISSION, E_NO_SERIAL, E_OP_FAILED, E_SYNC_FAILED, E_TIMEOUT,
};
use crate::events::{CoreEvent, EventBus};
use crate::fs::local::resolve_local_path;
use crate::fs::remote::resolve_device_tz;
use crate::settings::SettingsStore;
use crate::transfer::TransferManager;

pub const EVENT_APPS_INSTALL_PROGRESS: &str = "apps:install-progress";
const INSTALL_TEMP_DIR: &str = "/data/local/tmp";
const PUSH_SHARE: f64 = 90.0;
const POLL_INTERVAL_MS: u64 = 300;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppEntry {
    pub package_name: String,
    pub version_code: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDetail {
    pub package_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_install_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_update_ms: Option<i64>,
    pub allow_clear_data: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullApkResult {
    pub package_name: String,
    pub files: Vec<String>,
    pub task_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallPhase {
    Preparing,
    Pushing,
    Installing,
    Done,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgress {
    pub serial: String,
    pub phase: InstallPhase,
    pub apk_name: String,
    pub done_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
}

pub struct AppsService {
    bus: EventBus,
    devices: Arc<Mutex<DeviceManager>>,
    adb_state: Arc<Mutex<AdbState>>,
    settings: Arc<Mutex<SettingsStore>>,
    transfer: Arc<TransferManager>,
    icon_cache_dir: Option<std::path::PathBuf>,
}

impl AppsService {
    pub fn new(
        bus: EventBus,
        devices: Arc<Mutex<DeviceManager>>,
        adb_state: Arc<Mutex<AdbState>>,
        settings: Arc<Mutex<SettingsStore>>,
        transfer: Arc<TransferManager>,
    ) -> Self {
        Self::with_icon_cache(bus, devices, adb_state, settings, transfer, None)
    }

    pub fn with_icon_cache(
        bus: EventBus,
        devices: Arc<Mutex<DeviceManager>>,
        adb_state: Arc<Mutex<AdbState>>,
        settings: Arc<Mutex<SettingsStore>>,
        transfer: Arc<TransferManager>,
        icon_cache_dir: Option<std::path::PathBuf>,
    ) -> Self {
        Self {
            bus,
            devices,
            adb_state,
            settings,
            transfer,
            icon_cache_dir,
        }
    }

    /// 提取并缓存指定应用的图标（PNG/WebP），无图标或离线时返回 `None`。
    pub async fn app_icon(
        &self,
        serial: &str,
        package_name: &str,
        version_code: i64,
    ) -> Option<crate::apps::AppIconData> {
        if !is_safe_package_name(package_name) {
            return None;
        }
        let (_, adb_path) = self.ready(serial).ok()?;
        crate::apps::icon::extract_app_icon(
            serial,
            &adb_path,
            package_name,
            version_code,
            self.icon_cache_dir.as_deref(),
        )
        .await
    }

    fn ready(&self, serial: &str) -> Result<(AdbClient, String), &'static str> {
        let session = self
            .devices
            .lock()
            .ok()
            .and_then(|m| m.get(serial))
            .ok_or(E_NO_SERIAL)?;
        match session.status {
            DeviceStatus::Device => {}
            DeviceStatus::Unauthorized => return Err(E_NO_PERMISSION),
            _ => return Err(E_DEVICE_OFFLINE),
        }
        let adb = self
            .adb_state
            .lock()
            .ok()
            .and_then(|s| s.adb_path().map(|p| p.to_string()))
            .ok_or(E_ADB_NOT_FOUND)?;
        Ok((AdbClient::for_serial(serial), adb))
    }

    fn ready_package<'a>(&self, package_name: &'a str) -> Result<&'a str, &'static str> {
        if !is_safe_package_name(package_name) {
            return Err(E_BAD_ARGS);
        }
        Ok(package_name)
    }

    fn resolve_dir(&self, dir: &str) -> Result<String, &'static str> {
        let chosen = if dir.is_empty() {
            self.settings
                .lock()
                .map(|s| s.get_download_dir())
                .unwrap_or_default()
        } else {
            dir.to_string()
        };
        if chosen.trim().is_empty() {
            return Err(E_BAD_ARGS);
        }
        let resolved = resolve_local_path(&chosen)?;
        let meta = fs::metadata(&resolved).map_err(|_| E_NOT_FOUND)?;
        if !meta.is_dir() {
            return Err(E_NOT_A_DIRECTORY);
        }
        Ok(resolved.to_string_lossy().to_string())
    }

    pub async fn list_apps(&self, serial: &str) -> Result<Vec<AppEntry>, &'static str> {
        let (client, adb) = self.ready(serial)?;
        let res = client
            .run(
                &adb,
                &["shell", "pm list packages -3 --show-versioncode"],
                30_000,
            )
            .await?;
        let mut entries = parse_package_list(&res.stdout);
        if entries.is_empty() && res.code != Some(0) {
            return Err(classify_app_failure(Some(&res.stderr), res.code));
        }
        entries.sort_by(|a, b| a.package_name.cmp(&b.package_name));
        Ok(entries)
    }

    pub async fn app_detail(
        &self,
        serial: &str,
        package_name: &str,
    ) -> Result<AppDetail, &'static str> {
        let safe = self.ready_package(package_name)?;
        let (client, adb) = self.ready(serial)?;
        let cmd = format!("dumpsys package {}", safe);
        let res = client.run(&adb, &["shell", &cmd], 30_000).await?;
        if res.code != Some(0) && res.stdout.trim().is_empty() {
            return Err(classify_app_failure(Some(&res.stderr), res.code));
        }
        let tz_minutes = resolve_device_tz(&client, &adb).await;
        Ok(parse_dumpsys_package(&res.stdout, safe, tz_minutes))
    }

    pub async fn pull_apk(
        &self,
        serial: &str,
        package_name: &str,
        dst_dir: &str,
    ) -> Result<PullApkResult, &'static str> {
        let safe = self.ready_package(package_name)?;
        let (client, adb) = self.ready(serial)?;
        let target_dir = self.resolve_dir(dst_dir)?;

        let cmd = format!("pm path {}", safe);
        let paths = client.run(&adb, &["shell", &cmd], 30_000).await?;
        if paths.code != Some(0) {
            return Err(classify_app_failure(Some(&paths.stderr), paths.code));
        }
        let apks = parse_pm_path(&paths.stdout);
        if apks.is_empty() {
            return Err(E_NOT_FOUND);
        }

        let stamp = now_ms();
        let mut files = Vec::with_capacity(apks.len());
        let mut task_ids = Vec::with_capacity(apks.len());
        for (index, remote) in apks.iter().enumerate() {
            let base_name = remote.rsplit('/').next().unwrap_or("base.apk");
            let file_name = format!("{}-v{}-{}-{}", safe, stamp, index, base_name);
            let local_dst = Path::new(&target_dir)
                .join(file_name)
                .to_string_lossy()
                .to_string();
            let task = self
                .transfer
                .enqueue_apk_pull(serial.to_string(), remote.clone(), local_dst.clone())
                .await?;
            files.push(local_dst);
            task_ids.push(task.id);
        }
        Ok(PullApkResult {
            package_name: safe.to_string(),
            files,
            task_ids,
        })
    }

    pub async fn install_apk(&self, serial: &str, apk_path: &str) -> Result<(), &'static str> {
        let (client, adb) = self.ready(serial)?;
        let resolved = resolve_local_path(apk_path)?;
        let meta = fs::metadata(&resolved).map_err(|_| E_NOT_FOUND)?;
        if !meta.is_file() {
            return Err(E_BAD_ARGS);
        }
        let total_bytes = meta.len();
        if total_bytes == 0 {
            return Err(E_BAD_ARGS);
        }
        let local_str = resolved.to_string_lossy().to_string();
        let apk_name = resolved
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("app.apk")
            .to_string();

        let last_pushed = Arc::new(Mutex::new(None::<(InstallPhase, u8)>));
        let emit_progress = {
            let bus = self.bus.clone();
            let serial_s = serial.to_string();
            let apk_name_s = apk_name.clone();
            let last_pushed = Arc::clone(&last_pushed);
            move |phase: InstallPhase, done_bytes: u64| {
                let percent = install_percent(phase, done_bytes, total_bytes);
                let should_emit = {
                    let Ok(mut guard) = last_pushed.lock() else {
                        return;
                    };
                    if *guard == Some((phase, percent)) {
                        false
                    } else {
                        *guard = Some((phase, percent));
                        true
                    }
                };
                if should_emit {
                    bus.emit(CoreEvent::AppsInstallProgress(InstallProgress {
                        serial: serial_s.clone(),
                        phase,
                        apk_name: apk_name_s.clone(),
                        done_bytes,
                        total_bytes,
                        percent,
                    }));
                }
            }
        };

        emit_progress(InstallPhase::Preparing, 0);
        let remote = install_temp_path(now_ms(), serial);
        let remote_quoted = shell_quote(&remote)?;

        // 1) push + 300ms 轮询设备端文件大小
        emit_progress(InstallPhase::Pushing, 0);
        let (stop_tx, mut stop_rx) = watch::channel(false);
        let poll_handle = {
            let poll_client = client.clone();
            let poll_adb = adb.clone();
            let stat_cmd = format!("stat -c %s {}", remote_quoted);
            let emit_clone = emit_progress.clone();
            tokio::spawn(async move {
                loop {
                    if *stop_rx.borrow() {
                        break;
                    }
                    if let Ok(res) = poll_client.run(&poll_adb, &["shell", &stat_cmd], 10_000).await {
                        if let Some(done) = parse_remote_file_size(&res.stdout) {
                            emit_clone(InstallPhase::Pushing, done.min(total_bytes));
                        }
                    }
                    tokio::select! {
                        _ = stop_rx.changed() => break,
                        _ = tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)) => {}
                    }
                }
            })
        };

        let push_res = client
            .run(&adb, &["push", &local_str, &remote], 600_000)
            .await;
        let _ = stop_tx.send(true);
        let _ = poll_handle.await;

        let push_out = match push_res {
            Ok(out) => out,
            Err(code) => {
                // 推送超时或异常时也要清理 `/data/local/tmp` 残留大文件
                let rm_cmd = format!("rm -f {}", remote_quoted);
                let _ = client.run(&adb, &["shell", &rm_cmd], 30_000).await;
                return Err(code);
            }
        };
        if push_out.code != Some(0) {
            let rm_cmd = format!("rm -f {}", remote_quoted);
            let _ = client.run(&adb, &["shell", &rm_cmd], 30_000).await;
            return Err(classify_app_failure(Some(&push_out.stderr), push_out.code));
        }
        emit_progress(InstallPhase::Pushing, total_bytes);

        // 2) pm install -r，无论成败都清理临时 apk
        emit_progress(InstallPhase::Installing, total_bytes);
        let install_cmd = format!("pm install -r {}", remote_quoted);
        let install_res = client.run(&adb, &["shell", &install_cmd], 300_000).await;

        let rm_cmd = format!("rm -f {}", remote_quoted);
        let _ = client.run(&adb, &["shell", &rm_cmd], 30_000).await;

        let installed = install_res?;
        let combined = format!("{}{}", installed.stdout, installed.stderr);
        let (ok, reason) = parse_pm_result(&combined);
        if !ok {
            return Err(classify_app_failure(reason.as_deref(), installed.code));
        }
        emit_progress(InstallPhase::Done, total_bytes);
        Ok(())
    }

    pub async fn force_stop(&self, serial: &str, package_name: &str) -> Result<(), &'static str> {
        let safe = self.ready_package(package_name)?;
        let (client, adb) = self.ready(serial)?;
        let cmd = format!("am force-stop {}", safe);
        let res = client.run(&adb, &["shell", &cmd], 30_000).await?;
        if res.code != Some(0) {
            return Err(classify_app_failure(Some(&res.stderr), res.code));
        }
        Ok(())
    }

    pub async fn launch(&self, serial: &str, package_name: &str) -> Result<(), &'static str> {
        let safe = self.ready_package(package_name)?;
        let (client, adb) = self.ready(serial)?;
        let cmd = format!(
            "monkey -p {} -c android.intent.category.LAUNCHER 1",
            safe
        );
        let res = client.run(&adb, &["shell", &cmd], 30_000).await?;
        if res.code != Some(0) || !has_events_injected(&res.stdout) {
            let combined = format!("{}{}", res.stdout, res.stderr).to_ascii_lowercase();
            if combined.contains("no activities found") || combined.contains("monkey aborted") {
                return Err(E_NOT_FOUND);
            }
            return Err(classify_app_failure(Some(&res.stderr), res.code));
        }
        Ok(())
    }

    pub async fn clear_data(&self, serial: &str, package_name: &str) -> Result<(), &'static str> {
        self.run_pm(serial, package_name, "pm clear").await
    }

    pub async fn uninstall(&self, serial: &str, package_name: &str) -> Result<(), &'static str> {
        self.run_pm(serial, package_name, "pm uninstall").await
    }

    async fn run_pm(
        &self,
        serial: &str,
        package_name: &str,
        prefix: &str,
    ) -> Result<(), &'static str> {
        let safe = self.ready_package(package_name)?;
        let (client, adb) = self.ready(serial)?;
        let cmd = format!("{} {}", prefix, safe);
        let res = client.run(&adb, &["shell", &cmd], 60_000).await?;
        let combined = format!("{}{}", res.stdout, res.stderr);
        let (ok, reason) = parse_pm_result(&combined);
        if !ok {
            return Err(classify_app_failure(reason.as_deref(), res.code));
        }
        Ok(())
    }
}

/* ============ 纯函数（完整对齐 src/shared/apps.ts） ============ */

pub fn is_safe_package_name(value: &str) -> bool {
    let mut segments = value.split('.');
    let mut count = 0usize;
    for seg in &mut segments {
        let mut chars = seg.chars();
        let Some(first) = chars.next() else {
            return false;
        };
        if !(first.is_ascii_alphabetic() || first == '_') {
            return false;
        }
        if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return false;
        }
        count += 1;
    }
    count >= 2
}

pub fn parse_package_list(text: &str) -> Vec<AppEntry> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw in text.lines() {
        let line = raw.trim();
        let Some(rest) = line.strip_prefix("package:") else {
            continue;
        };
        let mut parts = rest.split_whitespace();
        let Some(pkg) = parts.next() else {
            continue;
        };
        if pkg.is_empty() || !seen.insert(pkg.to_string()) {
            continue;
        }
        let version_code = match parts.next() {
            None => 0,
            Some(token) => {
                if parts.next().is_some() {
                    continue;
                }
                let Some(code_str) = token.strip_prefix("versionCode:") else {
                    continue;
                };
                match code_str.parse::<i64>() {
                    Ok(v) if v >= 0 => v,
                    _ => continue,
                }
            }
        };
        out.push(AppEntry {
            package_name: pkg.to_string(),
            version_code,
        });
    }
    out
}

pub fn parse_dumpsys_package(text: &str, package_name: &str, tz_offset_minutes: i32) -> AppDetail {
    let mut version_code: Option<i64> = None;
    let mut version_name: Option<String> = None;
    let mut first_install_ms: Option<i64> = None;
    let mut last_update_ms: Option<i64> = None;
    let mut allow_clear_data = false;

    for raw in text.lines() {
        let line = raw.trim();
        if version_code.is_none() {
            if let Some(rest) = line.strip_prefix("versionCode=") {
                let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(v) = digits.parse::<i64>() {
                    version_code = Some(v);
                }
            }
        }
        if version_name.is_none() {
            if let Some(rest) = line.strip_prefix("versionName=") {
                let token = rest.split_whitespace().next().unwrap_or("").trim();
                if !token.is_empty() {
                    version_name = Some(token.to_string());
                }
            }
        }
        if first_install_ms.is_none() {
            if let Some(rest) = line.strip_prefix("firstInstallTime=") {
                first_install_ms = parse_dumpsys_time(rest, tz_offset_minutes);
            }
        }
        if last_update_ms.is_none() {
            if let Some(rest) = line.strip_prefix("lastUpdateTime=") {
                last_update_ms = parse_dumpsys_time(rest, tz_offset_minutes);
            }
        }
        if !allow_clear_data {
            if let Some(rest) = line.strip_prefix("flags=[") {
                if let Some(end) = rest.find(']') {
                    let inner = &rest[..end];
                    if inner.split_whitespace().any(|f| f == "ALLOW_CLEAR_USER_DATA") {
                        allow_clear_data = true;
                    }
                }
            }
        }
    }

    AppDetail {
        package_name: package_name.to_string(),
        version_name,
        version_code,
        first_install_ms,
        last_update_ms,
        allow_clear_data,
    }
}

pub fn parse_dumpsys_time(raw: &str, tz_offset_minutes: i32) -> Option<i64> {
    let trimmed = raw.trim();
    let mut parts = trimmed.split_whitespace();
    let date_part = parts.next()?;
    let time_part = parts.next()?;
    let d: Vec<&str> = date_part.split('-').collect();
    let t: Vec<&str> = time_part.split(':').collect();
    if d.len() != 3 || t.len() != 3 {
        return None;
    }
    let y: i64 = d[0].parse().ok()?;
    let mo: i64 = d[1].parse().ok()?;
    let day: i64 = d[2].parse().ok()?;
    let h: i64 = t[0].parse().ok()?;
    let mi: i64 = t[1].parse().ok()?;
    let s: i64 = t[2].parse().ok()?;
    let wall_ms = utc_ms(y, mo, day, h, mi, s)?;
    Some(wall_ms - (tz_offset_minutes as i64) * 60_000)
}

pub fn parse_pm_path(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix("package:") {
            let apk = rest.trim();
            if !apk.is_empty() {
                out.push(apk.to_string());
            }
        }
    }
    out
}

pub fn parse_pm_result(text: &str) -> (bool, Option<String>) {
    let trimmed = text.trim();
    if trimmed.lines().any(|l| l.starts_with("Success")) {
        return (true, None);
    }
    if let Some(idx) = trimmed.find("Failure") {
        let after = &trimmed[idx + "Failure".len()..];
        if let Some(l) = after.find('[') {
            if let Some(r) = after[l + 1..].find(']') {
                return (false, Some(after[l + 1..l + 1 + r].to_string()));
            }
        }
    }
    let first_line = trimmed.lines().next().unwrap_or("").trim();
    if first_line.is_empty() {
        (false, None)
    } else {
        (false, Some(first_line.to_string()))
    }
}

pub fn classify_app_failure(reason: Option<&str>, code: Option<i32>) -> &'static str {
    let text = reason.unwrap_or("").to_ascii_uppercase();
    if text.contains("DELETE_FAILED_INTERNAL_ERROR") {
        return E_OP_FAILED;
    }
    if text.contains("PERMISSION") || text.contains("SECURITYEXCEPTION") {
        return E_NO_PERMISSION;
    }
    if text.contains("NOT_INSTALLED")
        || text.contains("NOT INSTALLED")
        || text.contains("UNKNOWN PACKAGE")
    {
        return E_NOT_FOUND;
    }
    if code.is_none() {
        return E_TIMEOUT;
    }
    E_SYNC_FAILED
}

pub fn parse_remote_file_size(text: &str) -> Option<u64> {
    for line in text.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_digit()) {
            if let Ok(v) = trimmed.parse::<u64>() {
                return Some(v);
            }
        }
    }
    None
}

pub fn install_percent(phase: InstallPhase, done_bytes: u64, total_bytes: u64) -> u8 {
    match phase {
        InstallPhase::Done => 100,
        InstallPhase::Installing => PUSH_SHARE as u8,
        InstallPhase::Preparing => 0,
        InstallPhase::Pushing => {
            if total_bytes == 0 {
                return 0;
            }
            let ratio = (done_bytes as f64 / total_bytes as f64).clamp(0.0, 1.0);
            (ratio * PUSH_SHARE).round() as u8
        }
    }
}

pub fn install_temp_path(stamp: u64, serial: &str) -> String {
    format!(
        "{}/adbfm-install-{}-{}.apk",
        INSTALL_TEMP_DIR,
        stamp,
        sanitize_serial(serial)
    )
}

fn has_events_injected(stdout: &str) -> bool {
    let lower = stdout.to_ascii_lowercase();
    if let Some(idx) = lower.find("events injected:") {
        let rest = lower[idx + "events injected:".len()..].trim_start();
        return rest.chars().next().is_some_and(|c| c.is_ascii_digit());
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_package_names() {
        assert!(is_safe_package_name("com.example.app"));
        assert!(is_safe_package_name("com.tjh.uav_2.test"));
        assert!(!is_safe_package_name("single"));
        assert!(!is_safe_package_name("com.bad;rm -rf /"));
        assert!(!is_safe_package_name("com.1bad"));
        assert!(!is_safe_package_name(""));
    }

    #[test]
    fn parses_package_list_with_and_without_version_code() {
        let out = "package:com.foo versionCode:35\npackage:com.bar\npackage:com.foo versionCode:99\njunk line\npackage:com.zero versionCode:0\n";
        let list = parse_package_list(out);
        assert_eq!(
            list,
            vec![
                AppEntry {
                    package_name: "com.foo".into(),
                    version_code: 35
                },
                AppEntry {
                    package_name: "com.bar".into(),
                    version_code: 0
                },
                AppEntry {
                    package_name: "com.zero".into(),
                    version_code: 0
                },
            ]
        );
    }

    #[test]
    fn parses_dumpsys_package_fields() {
        let sample = r#"
    pkg=Package{daa6f7a com.tjh.uav.normal}
    versionCode=35 minSdk=24 targetSdk=34
    versionName=2.1.2.beta3
    flags=[ DEBUGGABLE HAS_CODE ALLOW_CLEAR_USER_DATA TEST_ONLY ]
    firstInstallTime=2026-11-06 11:47:27
    lastUpdateTime=2026-11-24 16:00:58
"#;
        let detail = parse_dumpsys_package(sample, "com.tjh.uav.normal", 480);
        assert_eq!(detail.version_code, Some(35));
        assert_eq!(detail.version_name.as_deref(), Some("2.1.2.beta3"));
        assert!(detail.allow_clear_data);
        assert!(detail.first_install_ms.is_some());
        assert!(detail.last_update_ms > detail.first_install_ms);
    }

    #[test]
    fn parses_pm_path_and_result() {
        let paths = parse_pm_path("package:/data/app/~~abc==/base.apk\npackage:/data/app/~~abc==/split.apk\n");
        assert_eq!(paths.len(), 2);
        assert_eq!(parse_pm_result("Success\n"), (true, None));
        assert_eq!(
            parse_pm_result("Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]"),
            (false, Some("INSTALL_FAILED_INSUFFICIENT_STORAGE".into()))
        );
        assert_eq!(
            classify_app_failure(Some("not installed for 0"), Some(1)),
            E_NOT_FOUND
        );
        assert_eq!(install_percent(InstallPhase::Pushing, 50, 100), 45);
        assert_eq!(install_percent(InstallPhase::Installing, 100, 100), 90);
        assert_eq!(install_percent(InstallPhase::Done, 100, 100), 100);
    }
}
