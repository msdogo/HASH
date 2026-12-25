//! 异步传输调度队列与执行引擎（对应原 `electron/transfer/{queue,runner,manager,service}.ts`）。
//!
//! 关键不变量：
//! - 全局并发上限 3、同设备串行 1（避免挤爆单条 USB 通道）；
//! - 先写 `.adbfm-part`，成功后再原子改名（失败/取消不毁原文件）；
//! - 500ms 轮询 `.adbfm-part` 大小，经节流闸门（≥100ms 且 ≥1%，终态必放行）广播 `transfer:changed`；
//! - 支持取消真杀子进程、失败/取消可重试、终态回调（供截图/录屏/批量清理临时文件）。

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::watch;

use crate::adb::binary::AdbState;
use crate::adb::client::{configure_background_command, AdbClient};
use crate::adb::shellsafe::{is_expressible, shell_quote};
use crate::devices::manager::now_ms;
use crate::error::{
    E_ABORTED, E_ADB_NOT_FOUND, E_INVALID_PATH, E_NOT_A_DIRECTORY, E_NOT_FOUND, E_NO_PERMISSION,
    E_PROTECTED_PATH, E_SYNC_FAILED, E_TIMEOUT,
};
use crate::fs::local::resolve_local_path;
use crate::fs::path_guard::{
    check_name, check_remote_path, is_protected_remote_path, is_protected_transfer_path,
    remote_base_name, remote_join, CANONICAL_USER_STORAGE, PROTECTED_REMOTE_PATHS,
    PROTECTED_REMOTE_SUBTREES,
};
use crate::transfer::atomic::{cleanup_part_file, make_part_path, promote_part_file};

pub const EVENT_TRANSFER_CHANGED: &str = "transfer:changed";
const MAX_CONCURRENT_GLOBAL: usize = 3;
const PROGRESS_POLL_MS: u64 = 500;
const PROGRESS_MIN_INTERVAL_MS: u128 = 100;
const PROGRESS_MIN_PERCENT_STEP: f64 = 1.0;
const TRANSFER_TIMEOUT_SECS: u64 = 6 * 3600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Push,
    Pull,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferStatus {
    Queued,
    Running,
    Done,
    Failed,
    Canceled,
}

impl TransferStatus {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Done | Self::Failed | Self::Canceled)
    }
}

/// 跨进程下发到渲染层的任务快照（与 `src/shared/transfer.ts` 的 `TransferTask` 逐字段对齐）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferTask {
    pub id: String,
    pub serial: String,
    pub direction: Direction,
    pub src: String,
    pub dst: String,
    pub total_bytes: Option<u64>,
    pub done_bytes: u64,
    pub status: TransferStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub attempt: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overwrote: Option<bool>,
    pub created_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferSnapshot {
    pub tasks: Vec<TransferTask>,
    pub running: usize,
    pub queued: usize,
}

#[derive(Debug, Clone)]
pub struct EnqueueIntent {
    pub serial: String,
    pub direction: Direction,
    pub src: String,
    pub dst_dir: String,
}

type SettleCallback = Box<dyn FnOnce() + Send + 'static>;

struct Inner {
    tasks: Vec<TransferTask>,
    cancel_tx: HashMap<String, watch::Sender<bool>>,
    settled_callbacks: HashMap<String, Vec<SettleCallback>>,
}

pub struct TransferManager {
    inner: Arc<Mutex<Inner>>,
    adb_state: Arc<Mutex<AdbState>>,
    app: AppHandle,
    next_id: AtomicU64,
}

impl TransferManager {
    pub fn new(app: AppHandle, adb_state: Arc<Mutex<AdbState>>) -> Arc<Self> {
        Arc::new(Self {
            inner: Arc::new(Mutex::new(Inner {
                tasks: Vec::new(),
                cancel_tx: HashMap::new(),
                settled_callbacks: HashMap::new(),
            })),
            adb_state,
            app,
            next_id: AtomicU64::new(1),
        })
    }

    pub fn snapshot(&self) -> TransferSnapshot {
        let Ok(guard) = self.inner.lock() else {
            return TransferSnapshot {
                tasks: vec![],
                running: 0,
                queued: 0,
            };
        };
        let running = guard
            .tasks
            .iter()
            .filter(|t| t.status == TransferStatus::Running)
            .count();
        let queued = guard
            .tasks
            .iter()
            .filter(|t| t.status == TransferStatus::Queued)
            .count();
        TransferSnapshot {
            tasks: guard.tasks.clone(),
            running,
            queued,
        }
    }

    pub fn get(&self, id: &str) -> Option<TransferTask> {
        let guard = self.inner.lock().ok()?;
        guard.tasks.iter().find(|t| t.id == id).cloned()
    }

    fn emit_snapshot(&self) {
        let snap = self.snapshot();
        let _ = self.app.emit(EVENT_TRANSFER_CHANGED, snap);
    }

    /// 登记任务进终态后的回调（若任务已经处于终态则立刻触发）。
    pub fn on_task_settled(&self, task_id: &str, cb: impl FnOnce() + Send + 'static) {
        let already_done = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            let is_term = guard
                .tasks
                .iter()
                .find(|t| t.id == task_id)
                .is_some_and(|t| t.status.is_terminal());
            if !is_term {
                guard
                    .settled_callbacks
                    .entry(task_id.to_string())
                    .or_default()
                    .push(Box::new(cb));
                return;
            }
            true
        };
        if already_done {
            cb();
        }
    }

    fn fire_settled(&self, task_id: &str) {
        let callbacks = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.settled_callbacks.remove(task_id).unwrap_or_default()
        };
        for cb in callbacks {
            cb();
        }
    }

    /// 校验入参、解析本地/远程路径与总字节数后入队，并触发调度。
    pub async fn enqueue(
        self: &Arc<Self>,
        intent: EnqueueIntent,
    ) -> Result<TransferTask, &'static str> {
        let (src, dst, total_bytes) = match intent.direction {
            Direction::Push => {
                let local_src = resolve_local_path(&intent.src)?;
                let meta = fs::metadata(&local_src).map_err(|_| E_NOT_FOUND)?;
                if !meta.is_file() {
                    return Err(E_INVALID_PATH);
                }
                let file_name = local_src
                    .file_name()
                    .and_then(|s| s.to_str())
                    .ok_or(E_INVALID_PATH)?;
                check_name(file_name)?;
                let remote_dir = check_remote_path(&intent.dst_dir)?;
                if is_protected_transfer_directory(&remote_dir) {
                    return Err(E_PROTECTED_PATH);
                }
                let remote_dst = check_remote_path(&remote_join(&remote_dir, file_name))?;
                if is_protected_transfer_path(&remote_dst) {
                    return Err(E_PROTECTED_PATH);
                }
                (
                    local_src.to_string_lossy().to_string(),
                    remote_dst,
                    Some(meta.len()),
                )
            }
            Direction::Pull => {
                let remote_src = check_remote_path(&intent.src)?;
                if is_protected_transfer_path(&remote_src) {
                    return Err(E_PROTECTED_PATH);
                }
                let file_name = remote_base_name(&remote_src);
                check_name(&file_name)?;
                let local_dir = resolve_local_path(&intent.dst_dir)?;
                let dir_meta = fs::metadata(&local_dir).map_err(|_| E_NOT_FOUND)?;
                if !dir_meta.is_dir() {
                    return Err(E_NOT_A_DIRECTORY);
                }
                let local_dst = local_dir.join(&file_name).to_string_lossy().to_string();
                let total = match self.adb_path() {
                    Some(adb) => remote_size(&AdbClient::for_serial(&intent.serial), &adb, &remote_src).await,
                    None => None,
                };
                (remote_src, local_dst, total)
            }
        };

        let id = format!("t-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let task = TransferTask {
            id: id.clone(),
            serial: intent.serial,
            direction: intent.direction,
            src,
            dst,
            total_bytes,
            done_bytes: 0,
            status: TransferStatus::Queued,
            error: None,
            attempt: 0,
            overwrote: None,
            created_at: now_ms(),
            finished_at: None,
        };

        {
            let Ok(mut guard) = self.inner.lock() else {
                return Err(E_SYNC_FAILED);
            };
            guard.tasks.push(task.clone());
        }

        self.emit_snapshot();
        self.pump();
        Ok(task)
    }

    /// 仅限主进程内部调用的 APK 拉取入队（对应 `electron/transfer/service.ts` 的 `enqueueApkPull`）。
    ///
    /// 安全边界：
    /// - 只放行 `/data/app/` 下的 APK 源文件（不放松普通 `enqueue` 对 `/data` 整棵子树的拒绝）；
    /// - 必须由 `AppsService::pull_apk` 从 `pm path <pkg>` 解析出路径，绝不直接暴露给渲染层。
    pub async fn enqueue_apk_pull(
        self: &Arc<Self>,
        serial: String,
        remote_src: String,
        local_dst: String,
    ) -> Result<TransferTask, &'static str> {
        let normalized_src = check_remote_path(&remote_src)?;
        if !normalized_src.starts_with("/data/app/") {
            return Err(E_PROTECTED_PATH);
        }
        let dst_path = Path::new(&local_dst);
        let parent = dst_path
            .parent()
            .and_then(|p| p.to_str())
            .ok_or(E_INVALID_PATH)?;
        let file_name = dst_path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or(E_INVALID_PATH)?;
        check_name(file_name)?;
        let resolved_parent = resolve_local_path(parent)?;
        let meta = fs::metadata(&resolved_parent).map_err(|_| E_NOT_FOUND)?;
        if !meta.is_dir() {
            return Err(E_NOT_A_DIRECTORY);
        }
        let final_dst = resolved_parent
            .join(file_name)
            .to_string_lossy()
            .to_string();

        let total_bytes = match self.adb_path() {
            Some(adb) => remote_size(&AdbClient::for_serial(&serial), &adb, &normalized_src).await,
            None => None,
        };

        let id = format!("t-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let task = TransferTask {
            id,
            serial,
            direction: Direction::Pull,
            src: normalized_src,
            dst: final_dst,
            total_bytes,
            done_bytes: 0,
            status: TransferStatus::Queued,
            error: None,
            attempt: 0,
            overwrote: None,
            created_at: now_ms(),
            finished_at: None,
        };

        {
            let Ok(mut guard) = self.inner.lock() else {
                return Err(E_SYNC_FAILED);
            };
            guard.tasks.push(task.clone());
        }

        self.emit_snapshot();
        self.pump();
        Ok(task)
    }

    pub fn cancel(self: &Arc<Self>, id: &str) -> Option<TransferTask> {
        let mut cancel_sender = None;
        let mut settled_now = false;
        let updated = {
            let mut guard = self.inner.lock().ok()?;
            let idx = guard.tasks.iter().position(|t| t.id == id)?;
            match guard.tasks[idx].status {
                TransferStatus::Queued => {
                    guard.tasks[idx].status = TransferStatus::Canceled;
                    guard.tasks[idx].finished_at = Some(now_ms());
                    settled_now = true;
                }
                TransferStatus::Running => {
                    cancel_sender = guard.cancel_tx.get(id).cloned();
                }
                _ => return None,
            }
            guard.tasks[idx].clone()
        };

        if let Some(tx) = cancel_sender {
            let _ = tx.send(true);
        }
        if settled_now {
            self.fire_settled(id);
            self.emit_snapshot();
            self.pump();
        }
        Some(updated)
    }

    pub fn retry(self: &Arc<Self>, id: &str) -> Option<TransferTask> {
        let updated = {
            let mut guard = self.inner.lock().ok()?;
            let task = guard.tasks.iter_mut().find(|t| t.id == id)?;
            if !matches!(task.status, TransferStatus::Failed | TransferStatus::Canceled) {
                return None;
            }
            task.status = TransferStatus::Queued;
            task.done_bytes = 0;
            task.error = None;
            task.overwrote = None;
            task.finished_at = None;
            task.attempt = task.attempt.saturating_add(1);
            task.clone()
        };
        self.emit_snapshot();
        self.pump();
        Some(updated)
    }

    pub fn clear_finished(&self) -> TransferSnapshot {
        if let Ok(mut guard) = self.inner.lock() {
            guard
                .tasks
                .retain(|t| t.status != TransferStatus::Done);
        }
        let snap = self.snapshot();
        self.emit_snapshot();
        snap
    }

    fn adb_path(&self) -> Option<String> {
        self.adb_state
            .lock()
            .ok()
            .and_then(|s| s.adb_path().map(|p| p.to_string()))
    }

    fn pump(self: &Arc<Self>) {
        let to_start: Vec<(TransferTask, watch::Receiver<bool>)> = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            let mut running_count = guard
                .tasks
                .iter()
                .filter(|t| t.status == TransferStatus::Running)
                .count();
            let mut busy_serials: Vec<String> = guard
                .tasks
                .iter()
                .filter(|t| t.status == TransferStatus::Running)
                .map(|t| t.serial.clone())
                .collect();

            let mut picked = Vec::new();
            for task in &mut guard.tasks {
                if running_count >= MAX_CONCURRENT_GLOBAL {
                    break;
                }
                if task.status != TransferStatus::Queued {
                    continue;
                }
                if busy_serials.contains(&task.serial) {
                    continue;
                }
                task.status = TransferStatus::Running;
                task.error = None;
                running_count += 1;
                busy_serials.push(task.serial.clone());
                let (tx, rx) = watch::channel(false);
                picked.push((task.clone(), rx, tx));
            }
            let mut result = Vec::with_capacity(picked.len());
            for (task, rx, tx) in picked {
                guard.cancel_tx.insert(task.id.clone(), tx);
                result.push((task, rx));
            }
            result
        };

        if to_start.is_empty() {
            return;
        }
        self.emit_snapshot();

        for (task, cancel_rx) in to_start {
            let mgr = Arc::clone(self);
            tauri::async_runtime::spawn(async move {
                mgr.execute_task(task, cancel_rx).await;
            });
        }
    }

    async fn execute_task(self: Arc<Self>, task: TransferTask, mut cancel_rx: watch::Receiver<bool>) {
        let outcome = self.run_transfer(&task, &mut cancel_rx).await;
        {
            if let Ok(mut guard) = self.inner.lock() {
                guard.cancel_tx.remove(&task.id);
                if let Some(slot) = guard.tasks.iter_mut().find(|t| t.id == task.id) {
                    match outcome {
                        Ok((bytes, overwrote)) => {
                            slot.status = TransferStatus::Done;
                            slot.done_bytes = bytes;
                            if slot.total_bytes.is_none() {
                                slot.total_bytes = Some(bytes);
                            }
                            slot.overwrote = Some(overwrote);
                            slot.finished_at = Some(now_ms());
                        }
                        Err(code) if code == E_ABORTED => {
                            slot.status = TransferStatus::Canceled;
                            slot.finished_at = Some(now_ms());
                        }
                        Err(code) => {
                            slot.status = TransferStatus::Failed;
                            slot.error = Some(code.to_string());
                            slot.finished_at = Some(now_ms());
                        }
                    }
                }
            }
        }
        self.fire_settled(&task.id);
        self.emit_snapshot();
        self.pump();
    }

    async fn run_transfer(
        &self,
        task: &TransferTask,
        cancel_rx: &mut watch::Receiver<bool>,
    ) -> Result<(u64, bool), &'static str> {
        let Some(adb_path) = self.adb_path() else {
            return Err(E_ADB_NOT_FOUND);
        };
        if !is_expressible(&task.src) || !is_expressible(&task.dst) {
            return Err(E_INVALID_PATH);
        }

        let client = AdbClient::for_serial(&task.serial);
        let part_path = make_part_path(&task.dst);
        let preexisting = match task.direction {
            Direction::Push => remote_exists(&client, &adb_path, &task.dst).await,
            Direction::Pull => Path::new(&task.dst).exists(),
        };

        let mut cmd = Command::new(&adb_path);
        cmd.arg("-s")
            .arg(&task.serial)
            .arg(match task.direction {
                Direction::Push => "push",
                Direction::Pull => "pull",
            })
            .arg(&task.src)
            .arg(&part_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        configure_background_command(&mut cmd);

        let mut child = cmd.spawn().map_err(|_| E_SYNC_FAILED)?;
        let mut stderr_pipe = child.stderr.take();
        let stderr_handle = tokio::spawn(async move {
            let mut buf = Vec::new();
            if let Some(ref mut pipe) = stderr_pipe {
                let _ = pipe.read_to_end(&mut buf).await;
            }
            String::from_utf8_lossy(&buf).into_owned()
        });

        // 后台轮询 .adbfm-part 大小并节流广播进度
        let poll_stop = watch::channel(false);
        let poll_handle = {
            let inner = Arc::clone(&self.inner);
            let app = self.app.clone();
            let task_id = task.id.clone();
            let serial = task.serial.clone();
            let direction = task.direction;
            let total_bytes = task.total_bytes;
            let part_clone = part_path.clone();
            let adb_clone = adb_path.clone();
            let mut stop_rx = poll_stop.1;
            tokio::spawn(async move {
                let mut last_done = 0u64;
                let mut gate = ProgressGate::new();
                let client = AdbClient::for_serial(&serial);
                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => break,
                        _ = tokio::time::sleep(Duration::from_millis(PROGRESS_POLL_MS)) => {}
                    }
                    let size = match direction {
                        Direction::Push => remote_size(&client, &adb_clone, &part_clone).await,
                        Direction::Pull => local_size(&part_clone),
                    };
                    let Some(bytes) = size else { continue };
                    if bytes < last_done {
                        continue;
                    }
                    last_done = bytes;
                    let pct = total_bytes
                        .filter(|&t| t > 0)
                        .map(|t| ((bytes as f64 / t as f64) * 100.0).clamp(0.0, 99.9));
                    if gate.accept(pct) {
                        let snap = {
                            let Ok(mut guard) = inner.lock() else { continue };
                            if let Some(slot) = guard.tasks.iter_mut().find(|t| t.id == task_id) {
                                slot.done_bytes = bytes;
                            }
                            let running = guard
                                .tasks
                                .iter()
                                .filter(|t| t.status == TransferStatus::Running)
                                .count();
                            let queued = guard
                                .tasks
                                .iter()
                                .filter(|t| t.status == TransferStatus::Queued)
                                .count();
                            TransferSnapshot {
                                tasks: guard.tasks.clone(),
                                running,
                                queued,
                            }
                        };
                        let _ = app.emit(EVENT_TRANSFER_CHANGED, snap);
                    }
                }
            })
        };

        let wait_outcome = tokio::select! {
            _ = async {
                while !*cancel_rx.borrow() {
                    if cancel_rx.changed().await.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
            } => {
                let _ = child.kill().await;
                Err(E_ABORTED)
            }
            res = tokio::time::timeout(Duration::from_secs(TRANSFER_TIMEOUT_SECS), child.wait()) => {
                match res {
                    Ok(Ok(status)) => Ok(status.code()),
                    Ok(Err(_)) => Err(E_SYNC_FAILED),
                    Err(_) => {
                        let _ = child.kill().await;
                        Err(E_TIMEOUT)
                    }
                }
            }
        };

        let _ = poll_stop.0.send(true);
        let _ = poll_handle.await;
        let stderr = stderr_handle.await.unwrap_or_default();

        let exit_code = match wait_outcome {
            Ok(code) => code,
            Err(code) => {
                discard_part(&client, &adb_path, task.direction, &part_path).await;
                return Err(code);
            }
        };

        if let Some(err_code) = classify_transfer_error(exit_code, &stderr) {
            discard_part(&client, &adb_path, task.direction, &part_path).await;
            return Err(err_code);
        }

        // 原子提升 .adbfm-part → 目标文件
        let promoted = match task.direction {
            Direction::Pull => promote_part_file(&part_path, &task.dst).is_ok(),
            Direction::Push => match (shell_quote(&part_path), shell_quote(&task.dst)) {
                (Ok(qp), Ok(qd)) => {
                    let cmd = format!("mv -f -- {} {}", qp, qd);
                    client
                        .run(&adb_path, &["shell", &cmd], 60_000)
                        .await
                        .is_ok_and(|r| r.code == Some(0))
                }
                _ => false,
            },
        };
        if !promoted {
            discard_part(&client, &adb_path, task.direction, &part_path).await;
            return Err(E_SYNC_FAILED);
        }

        let final_bytes = parse_summary_bytes(&stderr)
            .or(task.total_bytes)
            .unwrap_or(0);
        Ok((final_bytes, preexisting))
    }
}

/// 判断远程目录是否可作为 push 目标目录（与 `src/shared/path-guard.ts` 的 `isProtectedTransferDirectory` 对齐）。
pub fn is_protected_transfer_directory(dir: &str) -> bool {
    let canonical = crate::fs::path_guard::canonical_remote_path(dir);
    if canonical == "/" || canonical == "/storage" || canonical == "/mnt" {
        return true;
    }
    if PROTECTED_REMOTE_SUBTREES.iter().any(|root| {
        canonical == *root
            || canonical
                .strip_prefix(root)
                .is_some_and(|r| r.starts_with('/'))
    }) {
        return true;
    }
    if canonical == CANONICAL_USER_STORAGE {
        return false;
    }
    if let Some(rest) = canonical.strip_prefix(CANONICAL_USER_STORAGE) {
        let as_user = format!("/sdcard{}", rest);
        return PROTECTED_REMOTE_PATHS.contains(&as_user.as_str());
    }
    is_protected_remote_path(&canonical)
}

fn classify_transfer_error(code: Option<i32>, stderr: &str) -> Option<&'static str> {
    if code == Some(0) {
        return None;
    }
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("permission denied") {
        return Some(E_NO_PERMISSION);
    }
    if lower.contains("no such file or directory") {
        return Some(E_NOT_FOUND);
    }
    Some(E_SYNC_FAILED)
}

/// 从 adb push/pull stderr 汇总行提取权威字节数（形如 `(419430400 bytes in 11.694s)`）。
pub fn parse_summary_bytes(stderr: &str) -> Option<u64> {
    let mut last: Option<u64> = None;
    for line in stderr.split(['\r', '\n']) {
        if let Some(idx) = line.rfind(" bytes in ") {
            let prefix = &line[..idx];
            if let Some(lparen) = prefix.rfind('(') {
                if let Ok(bytes) = prefix[lparen + 1..].trim().parse::<u64>() {
                    last = Some(bytes);
                }
            }
        }
    }
    last
}

async fn remote_size(client: &AdbClient, adb_path: &str, remote_path: &str) -> Option<u64> {
    let quoted = shell_quote(remote_path).ok()?;
    let cmd = format!("stat -c %s -- {}", quoted);
    let res = client.run(adb_path, &["shell", &cmd], 15_000).await.ok()?;
    if res.code != Some(0) {
        return None;
    }
    res.stdout.trim().parse::<u64>().ok()
}

fn local_size(local_path: &str) -> Option<u64> {
    let meta = fs::metadata(local_path).ok()?;
    meta.is_file().then(|| meta.len())
}

async fn remote_exists(client: &AdbClient, adb_path: &str, remote_path: &str) -> bool {
    let Ok(quoted) = shell_quote(remote_path) else {
        return false;
    };
    let cmd = format!("test -e {} && echo yes", quoted);
    client
        .run(adb_path, &["shell", &cmd], 15_000)
        .await
        .is_ok_and(|r| r.stdout.contains("yes"))
}

async fn discard_part(client: &AdbClient, adb_path: &str, direction: Direction, part_path: &str) {
    match direction {
        Direction::Pull => cleanup_part_file(part_path),
        Direction::Push => {
            if let Ok(q) = shell_quote(part_path) {
                let cmd = format!("rm -f -- {}", q);
                let _ = client.run(adb_path, &["shell", &cmd], 30_000).await;
            }
        }
    }
}

struct ProgressGate {
    last_at: Option<Instant>,
    last_percent: Option<f64>,
}

impl ProgressGate {
    fn new() -> Self {
        Self {
            last_at: None,
            last_percent: None,
        }
    }

    fn accept(&mut self, percent: Option<f64>) -> bool {
        let now = Instant::now();
        let Some(prev_at) = self.last_at else {
            self.last_at = Some(now);
            self.last_percent = percent;
            return true;
        };
        let Some(p) = percent else {
            return false;
        };
        if p >= 100.0 {
            let changed = self.last_percent != Some(100.0);
            self.last_at = Some(now);
            self.last_percent = Some(100.0);
            return changed;
        }
        if now.duration_since(prev_at).as_millis() < PROGRESS_MIN_INTERVAL_MS {
            return false;
        }
        if let Some(prev_p) = self.last_percent {
            if (p - prev_p).abs() < PROGRESS_MIN_PERCENT_STEP {
                return false;
            }
        }
        self.last_at = Some(now);
        self.last_percent = Some(p);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_adb_summary_bytes_from_real_stderr() {
        let s = "/sdcard/Download/x.bin: 1 file pulled, 0 skipped. 34.2 MB/s (419430400 bytes in 11.694s)\r\n";
        assert_eq!(parse_summary_bytes(s), Some(419_430_400));
        assert_eq!(parse_summary_bytes("no summary"), None);
    }

    #[test]
    fn transfer_directory_guard_allows_sdcard_root_but_blocks_system_and_android_data() {
        assert!(!is_protected_transfer_directory("/sdcard"));
        assert!(!is_protected_transfer_directory("/sdcard/Download"));
        assert!(is_protected_transfer_directory("/"));
        assert!(is_protected_transfer_directory("/data/local/tmp"));
        assert!(is_protected_transfer_directory("/sdcard/Android/data"));
        assert!(is_protected_transfer_directory("/mnt/sdcard/Android/obb"));
    }
}
