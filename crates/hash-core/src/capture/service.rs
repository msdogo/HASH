//! 单机截图与录屏服务（对应原 `electron/capture/service.ts` + `recorder.ts`）。
//!
//! 规则保持一致：
//! - 截图写设备临时文件 `/sdcard/.adbfm/<serial>/adbfm-shot-<ts>-<serial>.png`，经传输队列拉回后删除临时文件；
//! - 录屏加 `--time-limit 180` 硬上限；停止时在设备侧发 SIGINT（让 mp4 正常写 moov 盒）→ 等进程退出 → 入队 pull → 清理。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::process::{Child, Command};

use crate::adb::binary::AdbState;
use crate::adb::client::{configure_background_command, AdbClient};
use crate::adb::shellsafe::shell_quote;
use crate::devices::{manager::now_ms, DeviceManager, DeviceStatus};
use crate::error::{
    E_ADB_NOT_FOUND, E_BAD_ARGS, E_DEVICE_OFFLINE, E_NOT_A_DIRECTORY, E_NOT_FOUND,
    E_NOT_RECORDING, E_NO_PERMISSION, E_NO_SPACE, E_NO_SERIAL, E_PROTECTED_PATH, E_RECORD_ACTIVE,
    E_SYNC_FAILED, E_TIMEOUT,
};
use crate::fs::local::resolve_local_path;
use crate::settings::SettingsStore;
use crate::transfer::{Direction, EnqueueIntent, TransferManager};

pub const SHOT_TEMP_DIR: &str = "/sdcard/.adbfm";
pub const SHOT_FALLBACK_DIR: &str = "/sdcard/Download";
pub const CAPTURE_TIMEOUT_MS: u64 = 30_000;
pub const RECORD_MAX_SECONDS: u32 = 180;
const STOP_COMMANDS: &[&str] = &[
    "pkill -2 screenrecord",
    "kill -2 $(pidof screenrecord)",
    "kill -INT $(pidof screenrecord)",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResult {
    pub serial: String,
    pub task_id: String,
    pub remote_path: String,
    pub local_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordStarted {
    pub serial: String,
    pub local_path: String,
    pub max_seconds: u32,
}

struct ActiveRecording {
    remote_path: String,
    local_dir: String,
    child: Child,
}

pub struct CaptureService {
    devices: Arc<Mutex<DeviceManager>>,
    adb_state: Arc<Mutex<AdbState>>,
    settings: Arc<Mutex<SettingsStore>>,
    transfer: Arc<TransferManager>,
    recordings: tokio::sync::Mutex<HashMap<String, ActiveRecording>>,
    recording_starting: tokio::sync::Mutex<HashSet<String>>,
    swept_shot_serials: Mutex<HashSet<String>>,
    swept_rec_serials: Mutex<HashSet<String>>,
}

impl CaptureService {
    pub fn new(
        devices: Arc<Mutex<DeviceManager>>,
        adb_state: Arc<Mutex<AdbState>>,
        settings: Arc<Mutex<SettingsStore>>,
        transfer: Arc<TransferManager>,
    ) -> Self {
        Self {
            devices,
            adb_state,
            settings,
            transfer,
            recordings: tokio::sync::Mutex::new(HashMap::new()),
            recording_starting: tokio::sync::Mutex::new(HashSet::new()),
            swept_shot_serials: Mutex::new(HashSet::new()),
            swept_rec_serials: Mutex::new(HashSet::new()),
        }
    }

    /// 设备离线或被清理时释放该设备的失效录屏会话（避免重连后按钮卡在「停止录屏」）。
    pub async fn on_devices_changed(&self, changed: &[crate::devices::DeviceSession], removed: &[String]) {
        let mut gone: Vec<String> = removed.to_vec();
        for dev in changed {
            if dev.status != DeviceStatus::Device {
                gone.push(dev.serial.clone());
            }
        }
        if gone.is_empty() {
            return;
        }
        let mut active_list = Vec::new();
        {
            let mut guard = self.recordings.lock().await;
            for serial in &gone {
                if let Some(rec) = guard.remove(serial) {
                    active_list.push(rec);
                }
            }
        }
        for mut rec in active_list {
            let _ = rec.child.kill().await;
        }
    }

    fn check_device(&self, serial: &str) -> Result<String, &'static str> {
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
        self.adb_state
            .lock()
            .ok()
            .and_then(|s| s.adb_path().map(|p| p.to_string()))
            .ok_or(E_ADB_NOT_FOUND)
    }

    fn resolve_dst_dir(&self, dst_dir: &str) -> Result<String, &'static str> {
        let raw = if dst_dir.trim().is_empty() {
            self.settings
                .lock()
                .map(|s| s.get_download_dir())
                .unwrap_or_default()
        } else {
            dst_dir.to_string()
        };
        if raw.trim().is_empty() {
            return Err(E_BAD_ARGS);
        }
        let resolved = resolve_local_path(&raw)?;
        let meta = fs::metadata(&resolved).map_err(|_| E_NOT_FOUND)?;
        if !meta.is_dir() {
            return Err(E_NOT_A_DIRECTORY);
        }
        Ok(resolved.to_string_lossy().to_string())
    }

    pub async fn screenshot(&self, serial: &str, dst_dir: &str) -> Result<CaptureResult, &'static str> {
        let adb = self.check_device(serial)?;
        let local_dir = self.resolve_dst_dir(dst_dir)?;
        let client = AdbClient::for_serial(serial);

        let remote_dir = prepare_temp_dir(&client, &adb, serial).await;
        // 仅在每个设备本会话首次截屏时清理历史残留，避免连续快速截屏互相删掉仍在传输队列中的截图
        let should_sweep = self
            .swept_shot_serials
            .lock()
            .map(|mut s| s.insert(serial.to_string()))
            .unwrap_or(false);
        if should_sweep {
            sweep_stale(&client, &adb, &remote_dir, "*.png").await;
        }

        let file_name = format!("adbfm-shot-{}-{}.png", now_ms(), sanitize_serial(serial));
        let remote_path = format!("{}/{}", remote_dir, file_name);
        let cmd = format!("screencap -p {}", shell_quote(&remote_path)?);
        let shot = client.run(&adb, &["shell", &cmd], CAPTURE_TIMEOUT_MS).await?;
        if shot.code != Some(0) {
            cleanup_remote_now(&client, &adb, &remote_path).await;
            return Err(classify_capture_failure(&shot.stderr, shot.code));
        }

        let task = match self
            .transfer
            .enqueue(EnqueueIntent {
                serial: serial.to_string(),
                direction: Direction::Pull,
                src: remote_path.clone(),
                dst_dir: local_dir.clone(),
            })
            .await
        {
            Ok(t) => t,
            Err(code) => {
                cleanup_remote_now(&client, &adb, &remote_path).await;
                return Err(code);
            }
        };

        let cleanup_serial = serial.to_string();
        let cleanup_adb = adb.clone();
        let cleanup_remote = remote_path.clone();
        self.transfer.on_task_settled(&task.id, move || {
            tokio::spawn(async move {
                let c = AdbClient::for_serial(&cleanup_serial);
                cleanup_remote_now(&c, &cleanup_adb, &cleanup_remote).await;
            });
        });

        let local_path = Path::new(&local_dir)
            .join(&file_name)
            .to_string_lossy()
            .to_string();
        Ok(CaptureResult {
            serial: serial.to_string(),
            task_id: task.id,
            remote_path,
            local_path,
        })
    }

    pub async fn start_record(&self, serial: &str, dst_dir: &str) -> Result<RecordStarted, &'static str> {
        let adb = self.check_device(serial)?;
        {
            let rec_guard = self.recordings.lock().await;
            if rec_guard.contains_key(serial) {
                return Err(E_RECORD_ACTIVE);
            }
            let mut starting = self.recording_starting.lock().await;
            if !starting.insert(serial.to_string()) {
                return Err(E_RECORD_ACTIVE);
            }
        }
        let outcome = self.start_record_inner(serial, dst_dir, adb).await;
        self.recording_starting.lock().await.remove(serial);
        outcome
    }

    async fn start_record_inner(
        &self,
        serial: &str,
        dst_dir: &str,
        adb: String,
    ) -> Result<RecordStarted, &'static str> {
        let local_dir = self.resolve_dst_dir(dst_dir)?;
        let client = AdbClient::for_serial(serial);

        let remote_dir = prepare_temp_dir(&client, &adb, serial).await;
        let should_sweep = self
            .swept_rec_serials
            .lock()
            .map(|mut s| s.insert(serial.to_string()))
            .unwrap_or(false);
        if should_sweep {
            sweep_stale(&client, &adb, &remote_dir, "*.mp4").await;
        }

        let file_name = format!("adbfm-rec-{}-{}.mp4", now_ms(), sanitize_serial(serial));
        let remote_path = format!("{}/{}", remote_dir, file_name);
        let shell_cmd = format!(
            "screenrecord --time-limit {} {}",
            RECORD_MAX_SECONDS,
            shell_quote(&remote_path)?
        );

        let mut cmd = Command::new(&adb);
        cmd.arg("-s")
            .arg(serial)
            .arg("shell")
            .arg(&shell_cmd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        configure_background_command(&mut cmd);

        let child = cmd.spawn().map_err(|_| E_ADB_NOT_FOUND)?;
        {
            let mut guard = self.recordings.lock().await;
            guard.insert(
                serial.to_string(),
                ActiveRecording {
                    remote_path: remote_path.clone(),
                    local_dir: local_dir.clone(),
                    child,
                },
            );
        }

        let local_path = Path::new(&local_dir)
            .join(&file_name)
            .to_string_lossy()
            .to_string();
        Ok(RecordStarted {
            serial: serial.to_string(),
            local_path,
            max_seconds: RECORD_MAX_SECONDS,
        })
    }

    pub async fn stop_record(&self, serial: &str) -> Result<CaptureResult, &'static str> {
        let mut active = {
            let mut guard = self.recordings.lock().await;
            guard.remove(serial).ok_or(E_NOT_RECORDING)?
        };
        let adb = self
            .adb_state
            .lock()
            .ok()
            .and_then(|s| s.adb_path().map(|p| p.to_string()))
            .ok_or(E_ADB_NOT_FOUND)?;
        let client = AdbClient::for_serial(serial);

        // 先在设备侧发 SIGINT，让 screenrecord 正常封尾写 moov 盒
        for stop_cmd in STOP_COMMANDS {
            if let Ok(res) = client.run(&adb, &["shell", stop_cmd], 10_000).await {
                if res.code == Some(0) {
                    break;
                }
            }
        }
        // 等本地 adb 子进程退出（最多 10s，超时再强杀）
        let _ = tokio::time::timeout(Duration::from_secs(10), active.child.wait()).await;
        let _ = active.child.kill().await;
        // 给设备文件系统留短暂落盘缓冲
        tokio::time::sleep(Duration::from_millis(300)).await;

        let task = match self
            .transfer
            .enqueue(EnqueueIntent {
                serial: serial.to_string(),
                direction: Direction::Pull,
                src: active.remote_path.clone(),
                dst_dir: active.local_dir.clone(),
            })
            .await
        {
            Ok(t) => t,
            Err(code) => {
                cleanup_remote_now(&client, &adb, &active.remote_path).await;
                return Err(code);
            }
        };

        let cleanup_serial = serial.to_string();
        let cleanup_adb = adb.clone();
        let cleanup_remote = active.remote_path.clone();
        self.transfer.on_task_settled(&task.id, move || {
            tokio::spawn(async move {
                let c = AdbClient::for_serial(&cleanup_serial);
                cleanup_remote_now(&c, &cleanup_adb, &cleanup_remote).await;
            });
        });

        let file_name = Path::new(&active.remote_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("record.mp4");
        let local_path = Path::new(&active.local_dir)
            .join(file_name)
            .to_string_lossy()
            .to_string();
        Ok(CaptureResult {
            serial: serial.to_string(),
            task_id: task.id,
            remote_path: active.remote_path,
            local_path,
        })
    }
}

pub fn sanitize_serial(serial: &str) -> String {
    serial
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub async fn prepare_temp_dir(client: &AdbClient, adb: &str, serial: &str) -> String {
    let safe = sanitize_serial(serial);
    let primary = format!("{}/{}", SHOT_TEMP_DIR, safe);
    let fallback = format!("{}/{}", SHOT_FALLBACK_DIR, safe);
    for dir in [&primary, &fallback] {
        if let Ok(q) = shell_quote(dir) {
            let cmd = format!("mkdir -p {}", q);
            if client
                .run(adb, &["shell", &cmd], CAPTURE_TIMEOUT_MS)
                .await
                .is_ok_and(|r| r.code == Some(0))
            {
                return dir.clone();
            }
        }
    }
    fallback
}

pub async fn sweep_stale(client: &AdbClient, adb: &str, dir: &str, pattern: &str) {
    if let Ok(q) = shell_quote(dir) {
        let cmd = format!("rm -f {}/{}", q, pattern);
        let _ = client.run(adb, &["shell", &cmd], CAPTURE_TIMEOUT_MS).await;
    }
}

pub async fn cleanup_remote_now(client: &AdbClient, adb: &str, remote_path: &str) {
    if let Ok(q) = shell_quote(remote_path) {
        let cmd = format!("rm -f -- {}", q);
        let _ = client.run(adb, &["shell", &cmd], CAPTURE_TIMEOUT_MS).await;
    }
}

pub fn classify_capture_failure(stderr: &str, code: Option<i32>) -> &'static str {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("permission denied") {
        return E_NO_PERMISSION;
    }
    if lower.contains("no such file or directory") {
        return E_NOT_FOUND;
    }
    if lower.contains("no space left") {
        return E_NO_SPACE;
    }
    if lower.contains("read-only file system") {
        return E_PROTECTED_PATH;
    }
    if lower.contains("timeout") || code.is_none() {
        return E_TIMEOUT;
    }
    E_SYNC_FAILED
}
