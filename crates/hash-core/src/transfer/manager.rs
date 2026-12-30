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
use crate::events::{CoreEvent, EventBus};
use crate::fs::local::resolve_local_path;
use crate::fs::path_guard::{
    check_name, check_remote_path, is_protected_remote_path, is_protected_transfer_path,
    remote_base_name, remote_join, CANONICAL_USER_STORAGE, PROTECTED_REMOTE_PATHS,
    PROTECTED_REMOTE_SUBTREES,
};
use crate::transfer::atomic::{cleanup_part_file, make_part_path, promote_part_file};

pub const EVENT_TRANSFER_CHANGED: &str = "transfer:changed";
const MAX_CONCURRENT_GLOBAL: usize = 3;
const MAX_PERSISTED_HISTORY: usize = 100;
const PROGRESS_POLL_MS: u64 = 500;
const PROGRESS_MIN_INTERVAL_MS: u128 = 100;
const PROGRESS_MIN_PERCENT_STEP: f64 = 1.0;
const TRANSFER_TIMEOUT_SECS: u64 = 6 * 3600;
const OUTPUT_TAIL_CAP_BYTES: usize = 64 * 1024;
static HISTORY_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Push,
    Pull,
    Copy,
    Move,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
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
    bus: EventBus,
    next_id: AtomicU64,
    history_path: Option<std::path::PathBuf>,
    rt: Option<tokio::runtime::Handle>,
}

impl TransferManager {
    pub fn new(bus: EventBus, adb_state: Arc<Mutex<AdbState>>) -> Arc<Self> {
        Self::with_history(bus, adb_state, None, None)
    }

    /// 创建传输队列管理器，并在提供 `history_path` 时自动加载最新 100 条持久化历史记录；
    /// 传入 `rt` 后，从任意 UI 线程调用 `retry()` / `cancel()` 均可安全调度 Tokio 任务而不会 panic。
    pub fn with_history(
        bus: EventBus,
        adb_state: Arc<Mutex<AdbState>>,
        history_path: Option<std::path::PathBuf>,
        rt: Option<tokio::runtime::Handle>,
    ) -> Arc<Self> {
        let mut initial_tasks = history_path
            .as_deref()
            .map(load_persisted_history)
            .unwrap_or_default();
        // 上次退出时尚未结束的任务统一标为已取消
        for task in &mut initial_tasks {
            if !task.status.is_terminal() {
                task.status = TransferStatus::Canceled;
                if task.finished_at.is_none() {
                    task.finished_at = Some(now_ms());
                }
            }
        }
        let max_id = initial_tasks
            .iter()
            .filter_map(|t| t.id.strip_prefix("t-").and_then(|n| n.parse::<u64>().ok()))
            .max()
            .unwrap_or(0);

        Arc::new(Self {
            inner: Arc::new(Mutex::new(Inner {
                tasks: initial_tasks,
                cancel_tx: HashMap::new(),
                settled_callbacks: HashMap::new(),
            })),
            adb_state,
            bus,
            next_id: AtomicU64::new(max_id.saturating_add(1)),
            history_path,
            rt,
        })
    }

    fn persist_history(&self) {
        let Some(ref path) = self.history_path else {
            return;
        };
        let to_save: Vec<TransferTask> = {
            let Ok(guard) = self.inner.lock() else {
                return;
            };
            let len = guard.tasks.len();
            let start = len.saturating_sub(MAX_PERSISTED_HISTORY);
            guard.tasks[start..].to_vec()
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_vec(&to_save) {
            let seq = HISTORY_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), seq));
            if fs::write(&tmp, &json).is_ok() && fs::rename(&tmp, path).is_err() {
                let _ = fs::remove_file(&tmp);
                let _ = fs::write(path, &json);
            }
        }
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
        self.bus.emit(CoreEvent::TransferChanged(snap));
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
            let _guard = self.rt.as_ref().map(|h| h.enter());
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
        if callbacks.is_empty() {
            return;
        }
        let _guard = self.rt.as_ref().map(|h| h.enter());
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
            Direction::Copy | Direction::Move => {
                let remote_src = check_remote_path(&intent.src)?;
                if is_protected_transfer_path(&remote_src) {
                    return Err(E_PROTECTED_PATH);
                }
                let file_name = remote_base_name(&remote_src);
                check_name(&file_name)?;
                let remote_dir = check_remote_path(&intent.dst_dir)?;
                if is_protected_transfer_directory(&remote_dir) {
                    return Err(E_PROTECTED_PATH);
                }
                let remote_dst = check_remote_path(&remote_join(&remote_dir, &file_name))?;
                let total = match self.adb_path() {
                    Some(adb) => remote_size(&AdbClient::for_serial(&intent.serial), &adb, &remote_src).await,
                    None => None,
                };
                (remote_src, remote_dst, total)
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
            started_at: None,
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
        let allowed_apk_root = normalized_src.starts_with("/data/app/")
            || (normalized_src.starts_with("/mnt/expand/") && normalized_src.contains("/app/"));
        if !allowed_apk_root || !normalized_src.ends_with(".apk") {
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
            started_at: None,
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
            self.persist_history();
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
            task.started_at = None;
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
            // 清除所有已结束记录（已完成 / 失败 / 已取消），仅保留排队中与传输中任务
            guard.tasks.retain(|t| !t.status.is_terminal());
        }
        let snap = self.snapshot();
        self.persist_history();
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
                task.started_at = Some(now_ms());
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

        let handle = self
            .rt
            .clone()
            .or_else(|| tokio::runtime::Handle::try_current().ok());
        let Some(handle) = handle else {
            return;
        };

        for (task, cancel_rx) in to_start {
            let mgr = Arc::clone(self);
            handle.spawn(async move {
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
        self.persist_history();
        self.emit_snapshot();
        self.pump();
    }

    async fn run_remote_fs_op(
        &self,
        task: &TransferTask,
        adb_path: &str,
        cancel_rx: &mut watch::Receiver<bool>,
    ) -> Result<(u64, bool), &'static str> {
        if *cancel_rx.borrow() {
            return Err(E_ABORTED);
        }
        let dst_dir = task
            .dst
            .rsplit_once('/')
            .map(|(dir, _)| if dir.is_empty() { "/" } else { dir })
            .unwrap_or("/");
        let is_cut = task.direction == Direction::Move;
        let sources = vec![task.src.clone()];

        let outcome = tokio::select! {
            _ = async {
                while !*cancel_rx.borrow() {
                    if cancel_rx.changed().await.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
            } => return Err(E_ABORTED),
            res = crate::fs::operations::copy_or_move(&task.serial, adb_path, &sources, Some(dst_dir), is_cut) => res,
        };

        if let Some(first) = outcome.results.first() {
            if first.ok {
                Ok((task.total_bytes.unwrap_or(0), false))
            } else {
                let static_code = match first.code.as_deref() {
                    Some(c) if c == E_NO_PERMISSION => E_NO_PERMISSION,
                    Some(c) if c == E_NOT_FOUND => E_NOT_FOUND,
                    Some(c) if c == E_INVALID_PATH => E_INVALID_PATH,
                    Some(c) if c == E_PROTECTED_PATH => E_PROTECTED_PATH,
                    Some(c) if c == E_TIMEOUT => E_TIMEOUT,
                    Some(c) if c == crate::error::E_CROSS_DEVICE => crate::error::E_CROSS_DEVICE,
                    Some(c) if c == crate::error::E_ALREADY_EXISTS => crate::error::E_ALREADY_EXISTS,
                    Some(c) if c == crate::error::E_INTO_SELF => crate::error::E_INTO_SELF,
                    Some(c) if c == crate::error::E_NO_SPACE => crate::error::E_NO_SPACE,
                    Some(c) if c == crate::error::E_READ_ONLY => crate::error::E_READ_ONLY,
                    Some(c) if c == crate::error::E_OP_FAILED => crate::error::E_OP_FAILED,
                    _ => E_SYNC_FAILED,
                };
                Err(static_code)
            }
        } else {
            Err(E_SYNC_FAILED)
        }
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

        if matches!(task.direction, Direction::Copy | Direction::Move) {
            return self.run_remote_fs_op(task, &adb_path, cancel_rx).await;
        }

        let client = AdbClient::for_serial(&task.serial);
        let part_path = make_part_path(&task.dst);
        let preexisting = match task.direction {
            Direction::Push => remote_exists(&client, &adb_path, &task.dst).await,
            Direction::Pull => Path::new(&task.dst).exists(),
            Direction::Copy | Direction::Move => unreachable!(),
        };

        let mut cmd = Command::new(&adb_path);
        cmd.arg("-s")
            .arg(&task.serial)
            .arg(match task.direction {
                Direction::Push => "push",
                Direction::Pull => "pull",
                Direction::Copy | Direction::Move => unreachable!(),
            })
            .arg(&task.src)
            .arg(&part_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        configure_background_command(&mut cmd);

        let mut child = cmd.spawn().map_err(|_| E_SYNC_FAILED)?;
        let mut stdout_pipe = child.stdout.take();
        let stdout_handle = tokio::spawn(async move {
            let mut tail = Vec::new();
            let mut chunk = [0u8; 4096];
            if let Some(ref mut pipe) = stdout_pipe {
                loop {
                    match pipe.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            tail.extend_from_slice(&chunk[..n]);
                            if tail.len() > OUTPUT_TAIL_CAP_BYTES {
                                let drop_n = tail.len() - OUTPUT_TAIL_CAP_BYTES;
                                tail.drain(..drop_n);
                            }
                        }
                    }
                }
            }
            String::from_utf8_lossy(&tail).into_owned()
        });
        let mut stderr_pipe = child.stderr.take();
        let stderr_handle = tokio::spawn(async move {
            let mut tail = Vec::new();
            let mut chunk = [0u8; 4096];
            if let Some(ref mut pipe) = stderr_pipe {
                loop {
                    match pipe.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            tail.extend_from_slice(&chunk[..n]);
                            if tail.len() > OUTPUT_TAIL_CAP_BYTES {
                                let drop_n = tail.len() - OUTPUT_TAIL_CAP_BYTES;
                                tail.drain(..drop_n);
                            }
                        }
                    }
                }
            }
            String::from_utf8_lossy(&tail).into_owned()
        });

        // 后台轮询 .adbfm-part 大小并节流广播进度
        let poll_stop = watch::channel(false);
        let poll_handle = {
            let inner = Arc::clone(&self.inner);
            let bus = self.bus.clone();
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
                        Direction::Copy | Direction::Move => None,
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
                        bus.emit(CoreEvent::TransferChanged(snap));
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
        let (stdout, stderr) = if wait_outcome.is_err() {
            stdout_handle.abort();
            stderr_handle.abort();
            (String::new(), String::new())
        } else {
            (
                stdout_handle.await.unwrap_or_default(),
                stderr_handle.await.unwrap_or_default(),
            )
        };
        let combined_output = if stdout.is_empty() {
            stderr
        } else if stderr.is_empty() {
            stdout
        } else {
            format!("{}\n{}", stdout, stderr)
        };

        let exit_code = match wait_outcome {
            Ok(code) => code,
            Err(code) => {
                discard_part(&client, &adb_path, task.direction, &part_path).await;
                return Err(code);
            }
        };

        if let Some(err_code) = classify_transfer_error(exit_code, &combined_output) {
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
            Direction::Copy | Direction::Move => true,
        };
        if !promoted {
            discard_part(&client, &adb_path, task.direction, &part_path).await;
            return Err(E_SYNC_FAILED);
        }

        let final_bytes = parse_summary_bytes(&combined_output)
            .or(task.total_bytes)
            .unwrap_or(0);
        Ok((final_bytes, preexisting))
    }
}

/// 从持久化文件加载最新 100 条传输记录（损坏或不存在时静默降级为空列表）。
fn load_persisted_history(path: &Path) -> Vec<TransferTask> {
    let Ok(bytes) = fs::read(path) else {
        return Vec::new();
    };
    let Ok(mut tasks) = serde_json::from_slice::<Vec<TransferTask>>(&bytes) else {
        return Vec::new();
    };
    tasks.sort_by_key(|t| t.created_at);
    if tasks.len() > MAX_PERSISTED_HISTORY {
        let drop_n = tasks.len() - MAX_PERSISTED_HISTORY;
        tasks.drain(..drop_n);
    }
    tasks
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
    meta.is_file().then_some(meta.len())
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
        Direction::Copy | Direction::Move => {}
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

    #[test]
    fn history_persistence_caps_at_100_marks_unfinished_canceled_and_advances_id() {
        let dir = tempfile::tempdir().unwrap();
        let hist_path = dir.path().join("transfer-history.json");

        // 写入 120 条记录，最后一条处于 Running 状态
        let mut seed = Vec::new();
        for i in 1..=120u64 {
            seed.push(TransferTask {
                id: format!("t-{}", i),
                serial: "833da5f5".to_string(),
                direction: if i % 2 == 0 {
                    Direction::Copy
                } else {
                    Direction::Move
                },
                src: format!("/sdcard/f{}.txt", i),
                dst: format!("/sdcard/dst/f{}.txt", i),
                total_bytes: Some(128),
                done_bytes: if i == 120 { 64 } else { 128 },
                status: if i == 120 {
                    TransferStatus::Running
                } else {
                    TransferStatus::Done
                },
                error: None,
                attempt: 0,
                overwrote: Some(false),
                created_at: 1_700_000_000_000 + i * 1000,
                started_at: Some(1_700_000_000_100 + i * 1000),
                finished_at: if i == 120 {
                    None
                } else {
                    Some(1_700_000_000_500 + i * 1000)
                },
            });
        }
        fs::write(&hist_path, serde_json::to_vec(&seed).unwrap()).unwrap();

        let bus = EventBus::new();
        let adb = Arc::new(Mutex::new(AdbState::Checking));
        let mgr = TransferManager::with_history(bus, adb, Some(hist_path.clone()), None);
        let snap = mgr.snapshot();

        assert_eq!(snap.tasks.len(), 100);
        assert_eq!(snap.tasks.first().unwrap().id, "t-21");
        assert_eq!(snap.tasks.last().unwrap().id, "t-120");
        assert_eq!(snap.tasks.last().unwrap().status, TransferStatus::Canceled);
        assert!(snap.tasks.last().unwrap().finished_at.is_some());
        assert_eq!(snap.running, 0);
        assert_eq!(snap.queued, 0);
        assert!(mgr.next_id.load(Ordering::Relaxed) > 120);

        // 清除所有已结束记录（含 Done 与 Canceled）后，列表与持久化文件均清空
        let after_clear = mgr.clear_finished();
        assert!(after_clear.tasks.is_empty());
        let reloaded = load_persisted_history(&hist_path);
        assert!(reloaded.is_empty());
    }

    #[test]
    fn retry_from_non_tokio_ui_thread_does_not_panic() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let hist_path = dir.path().join("retry-history.json");
        let seed = vec![TransferTask {
            id: "t-1".to_string(),
            serial: "833da5f5".to_string(),
            direction: Direction::Move,
            src: "/sdcard/a.txt".to_string(),
            dst: "/sdcard/b.txt".to_string(),
            total_bytes: Some(10),
            done_bytes: 0,
            status: TransferStatus::Failed,
            error: Some(E_SYNC_FAILED.to_string()),
            attempt: 0,
            overwrote: None,
            created_at: 1_700_000_000_000,
            started_at: Some(1_700_000_000_100),
            finished_at: Some(1_700_000_000_200),
        }];
        fs::write(&hist_path, serde_json::to_vec(&seed).unwrap()).unwrap();

        let bus = EventBus::new();
        let adb = Arc::new(Mutex::new(AdbState::Checking));
        let mgr = TransferManager::with_history(
            bus,
            adb,
            Some(hist_path),
            Some(rt.handle().clone()),
        );

        // 模拟 GPUI 主 UI 线程（无 Tokio 上下文）直接调用 retry，不能 panic
        let mgr_ui = Arc::clone(&mgr);
        std::thread::spawn(move || {
            let retried = mgr_ui.retry("t-1");
            assert!(retried.is_some());
        })
        .join()
        .expect("retry from non-tokio thread should not panic");

        std::thread::sleep(Duration::from_millis(100));
        let task = mgr.get("t-1").unwrap();
        assert_eq!(task.attempt, 1);
    }

    #[test]
    fn cancel_queued_task_with_tokio_spawn_callback_from_non_tokio_thread_does_not_panic() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        let bus = EventBus::new();
        let adb = Arc::new(Mutex::new(AdbState::Checking));
        let mgr = TransferManager::with_history(bus, adb, None, Some(rt.handle().clone()));

        {
            let mut guard = mgr.inner.lock().unwrap();
            guard.tasks.push(TransferTask {
                id: "t-99".to_string(),
                serial: "SER1".to_string(),
                direction: Direction::Pull,
                src: "/sdcard/.adbfm/SER1/shot.png".to_string(),
                dst: "C:/tmp/shot.png".to_string(),
                total_bytes: Some(128),
                done_bytes: 0,
                status: TransferStatus::Queued,
                error: None,
                attempt: 0,
                overwrote: None,
                created_at: 1_700_000_000_000,
                started_at: None,
                finished_at: None,
            });
        }

        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ran_cb = Arc::clone(&ran);
        mgr.on_task_settled("t-99", move || {
            tokio::spawn(async move {
                ran_cb.store(true, Ordering::SeqCst);
            });
        });

        let mgr_ui = Arc::clone(&mgr);
        std::thread::spawn(move || {
            let canceled = mgr_ui.cancel("t-99");
            assert!(canceled.is_some());
        })
        .join()
        .expect("cancel queued task from non-tokio UI thread should not panic");

        std::thread::sleep(Duration::from_millis(80));
        assert!(ran.load(Ordering::SeqCst));
    }

    #[test]
    fn history_persistence_handles_corrupted_json_gracefully() {
        let dir = tempfile::tempdir().unwrap();
        let hist_path = dir.path().join("corrupted.json");
        fs::write(&hist_path, b"{not valid json").unwrap();
        let loaded = load_persisted_history(&hist_path);
        assert!(loaded.is_empty());
    }

    /// 真机端到端集成测试：在已连接的 Android 设备上验证 Push / Copy到/sdcard根 / Move(剪切)到/sdcard根 / Pull / 清理。
    /// 运行方式：`cargo test -p hash-core live_device_e2e -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn live_device_e2e_transfer_copy_move_to_sdcard_root() {
        let adb_path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("resources")
            .join("platform-tools")
            .join(if cfg!(windows) { "adb.exe" } else { "adb" });
        assert!(adb_path.exists(), "adb not found at {:?}", adb_path);
        let adb_str = adb_path.to_string_lossy().to_string();

        // 取第一台在线设备
        let out = tokio::process::Command::new(&adb_str)
            .arg("devices")
            .output()
            .await
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let serial = stdout
            .lines()
            .skip(1)
            .filter_map(|l| {
                let mut parts = l.split_whitespace();
                let s = parts.next()?;
                let st = parts.next()?;
                if st == "device" {
                    Some(s.to_string())
                } else {
                    None
                }
            })
            .next()
            .expect("no online adb device connected");

        let tmp = tempfile::tempdir().unwrap();
        let local_src = tmp.path().join("hash_e2e_sample.txt");
        let payload = b"HASH v2.0.0 automated E2E test payload\n";
        fs::write(&local_src, payload).unwrap();

        let hist_path = tmp.path().join("transfer-history.json");
        let bus = EventBus::new();
        let adb_state = Arc::new(Mutex::new(AdbState::Ok {
            path: adb_str.clone(),
            version: "test".to_string(),
            source: "bundled".to_string(),
        }));
        let mgr = TransferManager::with_history(bus, adb_state, Some(hist_path.clone()), None);

        let wait_task = |mgr: Arc<TransferManager>, id: String| async move {
            for _ in 0..120 {
                if let Some(t) = mgr.get(&id) {
                    if t.status.is_terminal() {
                        return t;
                    }
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            panic!("transfer task {} timed out", id);
        };

        let test_dir = "/sdcard/.hash_autotest_dir";
        let _ = crate::fs::operations::remove(&serial, &adb_str, &[test_dir.to_string()], &[test_dir.to_string()]).await;
        let _ = crate::fs::operations::remove(
            &serial,
            &adb_str,
            &[
                "/sdcard/hash_e2e_sample.txt".to_string(),
                "/sdcard/hash_e2e_sample (1).txt".to_string(),
            ],
            &[],
        )
        .await;

        // 1) 在 /sdcard 根目录新建文件夹
        crate::fs::operations::mkdir(&serial, &adb_str, "/sdcard", ".hash_autotest_dir")
            .await
            .expect("mkdir in /sdcard root should succeed");

        // 2) 上传文件到 /sdcard/.hash_autotest_dir
        let t_push = mgr
            .enqueue(EnqueueIntent {
                serial: serial.clone(),
                direction: Direction::Push,
                src: local_src.to_string_lossy().to_string(),
                dst_dir: test_dir.to_string(),
            })
            .await
            .expect("enqueue push");
        let done_push = wait_task(Arc::clone(&mgr), t_push.id).await;
        assert_eq!(done_push.status, TransferStatus::Done, "push failed: {:?}", done_push.error);
        assert!(done_push.started_at.is_some());
        assert!(done_push.finished_at.is_some());

        // 3) 通过传输队列【复制】到 /sdcard 根目录
        let t_copy = mgr
            .enqueue(EnqueueIntent {
                serial: serial.clone(),
                direction: Direction::Copy,
                src: format!("{}/hash_e2e_sample.txt", test_dir),
                dst_dir: "/sdcard".to_string(),
            })
            .await
            .expect("enqueue copy to /sdcard");
        let done_copy = wait_task(Arc::clone(&mgr), t_copy.id).await;
        assert_eq!(done_copy.status, TransferStatus::Done, "copy to /sdcard failed: {:?}", done_copy.error);

        // 4) 通过传输队列【剪切(移动)】到 /sdcard 根目录（验证 stat -L 修复无 E_CROSS_DEVICE）
        let t_move = mgr
            .enqueue(EnqueueIntent {
                serial: serial.clone(),
                direction: Direction::Move,
                src: format!("{}/hash_e2e_sample.txt", test_dir),
                dst_dir: "/sdcard".to_string(),
            })
            .await
            .expect("enqueue move to /sdcard");
        let done_move = wait_task(Arc::clone(&mgr), t_move.id).await;
        assert_eq!(done_move.status, TransferStatus::Done, "move to /sdcard failed: {:?}", done_move.error);

        // 5) 通过传输队列【下载】回本地并校验内容一致
        let dl_dir = tmp.path().join("dl");
        fs::create_dir_all(&dl_dir).unwrap();
        let t_pull = mgr
            .enqueue(EnqueueIntent {
                serial: serial.clone(),
                direction: Direction::Pull,
                src: "/sdcard/hash_e2e_sample.txt".to_string(),
                dst_dir: dl_dir.to_string_lossy().to_string(),
            })
            .await
            .expect("enqueue pull");
        let done_pull = wait_task(Arc::clone(&mgr), t_pull.id).await;
        assert_eq!(done_pull.status, TransferStatus::Done, "pull failed: {:?}", done_pull.error);
        assert_eq!(fs::read(dl_dir.join("hash_e2e_sample.txt")).unwrap(), payload);

        // 6) 校验持久化文件已写入全部 4 条任务
        let persisted = load_persisted_history(&hist_path);
        assert_eq!(persisted.len(), 4);

        // 7) 清理设备端临时测试文件与目录
        let clean = crate::fs::operations::remove(
            &serial,
            &adb_str,
            &[
                test_dir.to_string(),
                "/sdcard/hash_e2e_sample.txt".to_string(),
                "/sdcard/hash_e2e_sample (1).txt".to_string(),
            ],
            &[test_dir.to_string()],
        )
        .await;
        assert!(clean.results.iter().all(|r| r.ok), "cleanup failed: {:?}", clean.results);
    }
}
