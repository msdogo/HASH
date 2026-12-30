//! 全设备批量操作服务（完整移植自 `electron/batch/{service,runner}.ts`）。
//!
//! 关键不变量：
//! - 并发上限固定为 3（screenshot / install / shell），结果数组长度恒等于入参 `serials` 且下标一一对应；
//! - 离线/未授权设备在发 adb 命令之前即短路返回，零命令开销；
//! - 参数校验在进并发前只做一次，参数错误整批短路；
//! - 批量 shell 流式封顶 8 KB（`run_capped_stdout`），矩阵摘要按 UTF-8 字符边界截断至 512 B。

use std::fs;
use std::future::Future;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tokio::sync::Semaphore;

use crate::adb::binary::AdbState;
use crate::adb::client::AdbClient;
use crate::adb::shellsafe::shell_quote;
use crate::capture::service::{
    cleanup_remote_now, prepare_temp_dir, sanitize_serial,
};
use crate::devices::manager::now_ms;
use crate::devices::{DeviceManager, DeviceSession, DeviceStatus};
use crate::error::{
    E_ADB_NOT_FOUND, E_BAD_ARGS, E_BAD_COMMAND, E_BATCH_PARAM, E_DEVICE_OFFLINE,
    E_INVALID_PATH, E_NOT_A_DIRECTORY, E_NOT_FOUND, E_NO_PERMISSION, E_NO_SPACE, E_OP_FAILED,
    E_PROTECTED_PATH, E_SYNC_FAILED,
};
use crate::fs::local::resolve_local_path;
use crate::fs::path_guard::check_remote_path;
use crate::transfer::manager::is_protected_transfer_directory;
use crate::transfer::{Direction, EnqueueIntent, TransferManager};

pub const BATCH_CONCURRENCY: usize = 3;
pub const SHELL_TIMEOUT_MS: u64 = 30_000;
pub const INSTALL_TIMEOUT_MS: u64 = 120_000;
pub const SCREENSHOT_TIMEOUT_MS: u64 = 30_000;
pub const SHELL_STDOUT_LIMIT_BYTES: usize = 8 * 1024;
pub const DETAIL_LIMIT_BYTES: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchItemResult {
    pub serial: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

impl BatchItemResult {
    fn ok(serial: String, detail: Option<String>, truncated: Option<bool>) -> Self {
        Self {
            serial,
            ok: true,
            code: None,
            detail,
            truncated,
        }
    }

    fn fail(serial: String, code: &str) -> Self {
        Self {
            serial,
            ok: false,
            code: Some(code.to_string()),
            detail: None,
            truncated: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRunData {
    pub results: Vec<BatchItemResult>,
}

pub struct BatchService {
    devices: Arc<Mutex<DeviceManager>>,
    adb_state: Arc<Mutex<AdbState>>,
    transfer: Arc<TransferManager>,
}

impl BatchService {
    pub fn new(
        devices: Arc<Mutex<DeviceManager>>,
        adb_state: Arc<Mutex<AdbState>>,
        transfer: Arc<TransferManager>,
    ) -> Self {
        Self {
            devices,
            adb_state,
            transfer,
        }
    }

    fn check_serial(&self, serial: &str) -> Result<String, &'static str> {
        let session = self.devices.lock().ok().and_then(|m| m.get(serial));
        if let Some(code) = precheck(session.as_ref()) {
            return Err(code);
        }
        self.adb_state
            .lock()
            .ok()
            .and_then(|s| s.adb_path().map(|p| p.to_string()))
            .ok_or(E_ADB_NOT_FOUND)
    }

    pub async fn screenshot(&self, serials: &[String], dst_dir: &str) -> BatchRunData {
        if dst_dir.trim().is_empty() {
            return fail_all(serials, E_BATCH_PARAM);
        }
        let resolved_dir = match resolve_local_path(dst_dir) {
            Ok(p) => p,
            Err(code) => return fail_all(serials, code),
        };
        let meta = match fs::metadata(&resolved_dir) {
            Ok(m) => m,
            Err(_) => return fail_all(serials, E_NOT_FOUND),
        };
        if !meta.is_dir() {
            return fail_all(serials, E_NOT_A_DIRECTORY);
        }

        let dst_raw = dst_dir.to_string();
        let devices = Arc::clone(&self.devices);
        let adb_state = Arc::clone(&self.adb_state);
        let transfer = Arc::clone(&self.transfer);

        let results = run_batch(serials, BATCH_CONCURRENCY, move |serial| {
            let dst_raw = dst_raw.clone();
            let devices = Arc::clone(&devices);
            let adb_state = Arc::clone(&adb_state);
            let transfer = Arc::clone(&transfer);
            async move {
                let adb = match check_serial_shared(&devices, &adb_state, &serial) {
                    Ok(a) => a,
                    Err(code) => return BatchItemResult::fail(serial, code),
                };
                let client = AdbClient::for_serial(&serial);
                let remote_dir = prepare_temp_dir(&client, &adb, &serial).await;

                let remote_path = format!(
                    "{}/adbfm-shot-{}-{}.png",
                    remote_dir,
                    now_ms(),
                    sanitize_serial(&serial)
                );
                let quoted = match shell_quote(&remote_path) {
                    Ok(q) => q,
                    Err(code) => return BatchItemResult::fail(serial, code),
                };
                let cmd = format!("screencap -p {}", quoted);
                let shot = match client.run(&adb, &["shell", &cmd], SCREENSHOT_TIMEOUT_MS).await {
                    Ok(r) => r,
                    Err(code) => {
                        cleanup_remote_now(&client, &adb, &remote_path).await;
                        return BatchItemResult::fail(serial, code);
                    }
                };
                if shot.code != Some(0) {
                    cleanup_remote_now(&client, &adb, &remote_path).await;
                    return BatchItemResult::fail(
                        serial,
                        classify_shell_failure(&shot.stderr, shot.code),
                    );
                }
                match transfer
                    .enqueue(EnqueueIntent {
                        serial: serial.clone(),
                        direction: Direction::Pull,
                        src: remote_path.clone(),
                        dst_dir: dst_raw,
                    })
                    .await
                {
                    Ok(task) => {
                        let cleanup_serial = serial.clone();
                        let cleanup_adb = adb.clone();
                        let cleanup_remote = remote_path;
                        transfer.on_task_settled(&task.id, move || {
                            tokio::spawn(async move {
                                let c = AdbClient::for_serial(&cleanup_serial);
                                cleanup_remote_now(&c, &cleanup_adb, &cleanup_remote).await;
                            });
                        });
                        BatchItemResult::ok(serial, Some(task.id), None)
                    }
                    Err(code) => {
                        cleanup_remote_now(&client, &adb, &remote_path).await;
                        BatchItemResult::fail(serial, code)
                    }
                }
            }
        })
        .await;

        BatchRunData { results }
    }

    pub async fn install(&self, serials: &[String], apk_path: &str) -> BatchRunData {
        if apk_path.is_empty() {
            return fail_all(serials, E_BATCH_PARAM);
        }
        let resolved = match resolve_local_path(apk_path) {
            Ok(p) => p,
            Err(code) => return fail_all(serials, code),
        };
        let meta = match fs::metadata(&resolved) {
            Ok(m) => m,
            Err(_) => return fail_all(serials, E_NOT_FOUND),
        };
        if !meta.is_file() {
            return fail_all(serials, E_INVALID_PATH);
        }
        if meta.len() == 0 {
            return fail_all(serials, E_BATCH_PARAM);
        }

        let apk_str = resolved.to_string_lossy().to_string();
        let devices = Arc::clone(&self.devices);
        let adb_state = Arc::clone(&self.adb_state);

        let results = run_batch(serials, BATCH_CONCURRENCY, move |serial| {
            let apk_str = apk_str.clone();
            let devices = Arc::clone(&devices);
            let adb_state = Arc::clone(&adb_state);
            async move {
                let adb = match check_serial_shared(&devices, &adb_state, &serial) {
                    Ok(a) => a,
                    Err(code) => return BatchItemResult::fail(serial, code),
                };
                let client = AdbClient::for_serial(&serial);
                let run = match client
                    .run(&adb, &["install", "-r", &apk_str], INSTALL_TIMEOUT_MS)
                    .await
                {
                    Ok(r) => r,
                    Err(code) => return BatchItemResult::fail(serial, code),
                };
                let combined = format!("{}\n{}", run.stdout, run.stderr);
                let has_explicit_error = combined.lines().any(|line| {
                    let t = line.trim_start().to_ascii_lowercase();
                    t.starts_with("failure")
                        || t.starts_with("error:")
                        || t.starts_with("adb: error")
                        || t.starts_with("adb: failed")
                });
                if run.code != Some(0) || has_explicit_error {
                    return BatchItemResult::fail(serial, classify_install_failure(&combined));
                }
                BatchItemResult::ok(serial, None, None)
            }
        })
        .await;

        BatchRunData { results }
    }

    pub async fn push(&self, serials: &[String], files: &[String], dst_dir: &str) -> BatchRunData {
        if dst_dir.trim().is_empty() || files.is_empty() {
            return fail_all(serials, E_BATCH_PARAM);
        }
        let normalized_dst = match check_remote_path(dst_dir) {
            Ok(p) => p,
            Err(code) => return fail_all(serials, code),
        };
        if is_protected_transfer_directory(&normalized_dst) {
            return fail_all(serials, E_PROTECTED_PATH);
        }

        for file in files {
            let resolved = match resolve_local_path(file) {
                Ok(p) => p,
                Err(code) => return fail_all(serials, code),
            };
            let meta = match fs::metadata(&resolved) {
                Ok(m) => m,
                Err(_) => return fail_all(serials, E_NOT_FOUND),
            };
            if !meta.is_file() {
                return fail_all(serials, E_INVALID_PATH);
            }
        }

        let mut results = Vec::with_capacity(serials.len());
        for serial in serials {
            if let Err(code) = self.check_serial(serial) {
                results.push(BatchItemResult::fail(serial.clone(), code));
                continue;
            }
            let mut queued = 0usize;
            let mut failure: Option<&'static str> = None;
            for src in files {
                match self
                    .transfer
                    .enqueue(EnqueueIntent {
                        serial: serial.clone(),
                        direction: Direction::Push,
                        src: src.clone(),
                        dst_dir: normalized_dst.clone(),
                    })
                    .await
                {
                    Ok(_) => queued += 1,
                    Err(code) => {
                        failure = Some(code);
                        break;
                    }
                }
            }
            match failure {
                None => results.push(BatchItemResult::ok(
                    serial.clone(),
                    Some(queued.to_string()),
                    None,
                )),
                Some(code) => results.push(BatchItemResult {
                    serial: serial.clone(),
                    ok: false,
                    code: Some(code.to_string()),
                    detail: Some(queued.to_string()),
                    truncated: None,
                }),
            }
        }
        BatchRunData { results }
    }

    pub async fn shell(&self, serials: &[String], command: &str) -> BatchRunData {
        if command.trim().is_empty() {
            return fail_all(serials, E_BATCH_PARAM);
        }
        if command.contains('\n') || command.contains('\r') {
            return fail_all(serials, E_BAD_COMMAND);
        }

        let cmd_owned = command.to_string();
        let devices = Arc::clone(&self.devices);
        let adb_state = Arc::clone(&self.adb_state);

        let results = run_batch(serials, BATCH_CONCURRENCY, move |serial| {
            let cmd_owned = cmd_owned.clone();
            let devices = Arc::clone(&devices);
            let adb_state = Arc::clone(&adb_state);
            async move {
                let adb = match check_serial_shared(&devices, &adb_state, &serial) {
                    Ok(a) => a,
                    Err(code) => return BatchItemResult::fail(serial, code),
                };
                let client = AdbClient::for_serial(&serial);
                let res = match client
                    .run_capped_stdout(
                        &adb,
                        &["shell", &cmd_owned],
                        SHELL_TIMEOUT_MS,
                        SHELL_STDOUT_LIMIT_BYTES,
                    )
                    .await
                {
                    Ok(r) => r,
                    Err(code) => return BatchItemResult::fail(serial, code),
                };
                if res.stdout_overflow {
                    let (detail, _) = truncate_utf8(&res.stdout, DETAIL_LIMIT_BYTES);
                    return BatchItemResult::ok(serial, Some(detail), Some(true));
                }
                if res.code != Some(0) {
                    return BatchItemResult::fail(
                        serial,
                        classify_shell_failure(&res.stderr, res.code),
                    );
                }
                let (detail, truncated) = truncate_utf8(&res.stdout, DETAIL_LIMIT_BYTES);
                BatchItemResult::ok(serial, Some(detail), Some(truncated))
            }
        })
        .await;

        BatchRunData { results }
    }
}

fn check_serial_shared(
    devices: &Arc<Mutex<DeviceManager>>,
    adb_state: &Arc<Mutex<AdbState>>,
    serial: &str,
) -> Result<String, &'static str> {
    let session = devices.lock().ok().and_then(|m| m.get(serial));
    if let Some(code) = precheck(session.as_ref()) {
        return Err(code);
    }
    adb_state
        .lock()
        .ok()
        .and_then(|s| s.adb_path().map(|p| p.to_string()))
        .ok_or(E_ADB_NOT_FOUND)
}

fn fail_all(serials: &[String], code: &str) -> BatchRunData {
    BatchRunData {
        results: serials
            .iter()
            .map(|s| BatchItemResult::fail(s.clone(), code))
            .collect(),
    }
}

async fn run_batch<F, Fut>(
    serials: &[String],
    concurrency: usize,
    worker: F,
) -> Vec<BatchItemResult>
where
    F: Fn(String) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = BatchItemResult> + Send + 'static,
{
    if serials.is_empty() {
        return Vec::new();
    }
    let sem = Arc::new(Semaphore::new(concurrency.max(1)));
    let worker = Arc::new(worker);
    let mut handles = Vec::with_capacity(serials.len());

    for (idx, serial) in serials.iter().enumerate() {
        let sem = Arc::clone(&sem);
        let worker = Arc::clone(&worker);
        let serial_owned = serial.clone();
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire_owned().await;
            let res = worker(serial_owned).await;
            (idx, res)
        }));
    }

    let mut out: Vec<Option<BatchItemResult>> = vec![None; serials.len()];
    for handle in handles {
        if let Ok((idx, res)) = handle.await {
            out[idx] = Some(res);
        }
    }
    out.into_iter()
        .enumerate()
        .map(|(i, item)| {
            item.unwrap_or_else(|| BatchItemResult::fail(serials[i].clone(), E_OP_FAILED))
        })
        .collect()
}

pub fn precheck(session: Option<&DeviceSession>) -> Option<&'static str> {
    let Some(s) = session else {
        return Some(E_BAD_ARGS);
    };
    match s.status {
        DeviceStatus::Device => None,
        DeviceStatus::Unauthorized => Some(E_NO_PERMISSION),
        _ => Some(E_DEVICE_OFFLINE),
    }
}

pub fn classify_shell_failure(stderr: &str, code: Option<i32>) -> &'static str {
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
        return E_SYNC_FAILED;
    }
    E_OP_FAILED
}

pub fn classify_install_failure(text: &str) -> &'static str {
    let lower = text.to_ascii_lowercase();
    if lower.contains("insufficient_storage") {
        return E_NO_SPACE;
    }
    if lower.contains("no such file") {
        return E_NOT_FOUND;
    }
    E_OP_FAILED
}

pub fn truncate_utf8(text: &str, max_bytes: usize) -> (String, bool) {
    if max_bytes == 0 {
        return (String::new(), !text.is_empty());
    }
    let mut bytes = 0usize;
    let mut out = String::new();
    for ch in text.chars() {
        let len = ch.len_utf8();
        if bytes + len > max_bytes {
            return (out, true);
        }
        bytes += len;
        out.push(ch);
    }
    (out, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncates_utf8_on_char_boundary() {
        // 每个汉字 3 字节，max_bytes = 5 只能保留 1 个汉字
        let (out, truncated) = truncate_utf8("你好世界", 5);
        assert_eq!(out, "你");
        assert!(truncated);

        let (out2, truncated2) = truncate_utf8("abc", 10);
        assert_eq!(out2, "abc");
        assert!(!truncated2);
    }

    #[test]
    fn classifies_shell_and_install_failures() {
        assert_eq!(
            classify_shell_failure("ls: Permission denied", Some(1)),
            E_NO_PERMISSION
        );
        assert_eq!(classify_shell_failure("killed", None), E_SYNC_FAILED);
        assert_eq!(
            classify_install_failure("Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]"),
            E_NO_SPACE
        );
        assert_eq!(
            classify_install_failure("Failure [INSTALL_FAILED_VERSION_DOWNGRADE]"),
            E_OP_FAILED
        );
    }

    #[test]
    fn prechecks_device_session_status() {
        assert_eq!(precheck(None), Some(E_BAD_ARGS));
        let online = DeviceSession {
            serial: "s1".into(),
            status: DeviceStatus::Device,
            transport: crate::devices::manager::Transport::Usb,
            model: None,
            android: None,
            battery: None,
            storage: None,
            last_seen_at: 0,
        };
        assert_eq!(precheck(Some(&online)), None);
        let unauth = DeviceSession {
            status: DeviceStatus::Unauthorized,
            ..online.clone()
        };
        assert_eq!(precheck(Some(&unauth)), Some(E_NO_PERMISSION));
        let offline = DeviceSession {
            status: DeviceStatus::Offline,
            ..online
        };
        assert_eq!(precheck(Some(&offline)), Some(E_DEVICE_OFFLINE));
    }
}
