//! 拖出服务（设备 → 本地临时目录准备，对应原 `electron/drag/service.ts`）。

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::{E_INVALID_PATH, E_PROTECTED_PATH, E_SYNC_FAILED};
use crate::fs::path_guard::{check_remote_path, is_protected_transfer_path};
use crate::transfer::manager::TransferStatus;
use crate::transfer::{Direction, EnqueueIntent, TransferManager};

pub const EVENT_DRAG_OUT_PROGRESS: &str = "transfer:drag-out-progress";
pub const EVENT_DRAG_OUT_FAILED: &str = "transfer:drag-out-failed";
const DRAG_TEMP_DIR_NAME: &str = "adbfm-drag";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DragOutProgress {
    pub total: usize,
    pub done: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DragOutFailure {
    pub total: usize,
    pub done: usize,
    pub error: String,
}

pub struct DragOutService {
    app: AppHandle,
    transfer: Arc<TransferManager>,
}

impl DragOutService {
    pub fn new(app: AppHandle, transfer: Arc<TransferManager>) -> Self {
        Self { app, transfer }
    }

    pub fn temp_dir(&self) -> PathBuf {
        std::env::temp_dir().join(DRAG_TEMP_DIR_NAME)
    }

    pub fn cleanup(&self) {
        let _ = fs::remove_dir_all(self.temp_dir());
    }

    pub async fn drag_out(&self, serial: &str, paths: &[String]) -> Result<(), &'static str> {
        if paths.is_empty() {
            return Err(E_INVALID_PATH);
        }
        let mut sources = Vec::with_capacity(paths.len());
        for raw in paths {
            let safe = match check_remote_path(raw) {
                Ok(p) => p,
                Err(code) => {
                    self.emit_failed(paths.len(), 0, code);
                    return Err(code);
                }
            };
            if is_protected_transfer_path(&safe) {
                self.emit_failed(paths.len(), 0, E_PROTECTED_PATH);
                return Err(E_PROTECTED_PATH);
            }
            sources.push(safe);
        }

        self.cleanup();
        let dir = self.temp_dir();
        if fs::create_dir_all(&dir).is_err() {
            self.emit_failed(paths.len(), 0, E_SYNC_FAILED);
            return Err(E_SYNC_FAILED);
        }
        let dir_str = dir.to_string_lossy().to_string();

        let mut ids = Vec::with_capacity(sources.len());
        for src in sources {
            match self
                .transfer
                .enqueue(EnqueueIntent {
                    serial: serial.to_string(),
                    direction: Direction::Pull,
                    src,
                    dst_dir: dir_str.clone(),
                })
                .await
            {
                Ok(t) => ids.push(t.id),
                Err(code) => {
                    self.emit_failed(paths.len(), ids.len(), code);
                    return Err(code);
                }
            }
        }

        loop {
            let mut done = 0usize;
            let mut all_terminal = true;
            let mut failed_code: Option<String> = None;
            for id in &ids {
                match self.transfer.get(id) {
                    Some(t) if t.status == TransferStatus::Done => done += 1,
                    Some(t) if t.status.is_terminal() => {
                        failed_code = Some(t.error.unwrap_or_else(|| E_SYNC_FAILED.into()));
                    }
                    Some(_) => all_terminal = false,
                    None => failed_code = Some(E_SYNC_FAILED.into()),
                }
            }
            let _ = self.app.emit(
                EVENT_DRAG_OUT_PROGRESS,
                DragOutProgress {
                    total: paths.len(),
                    done,
                },
            );
            if let Some(code) = failed_code {
                self.emit_failed(paths.len(), done, &code);
                return Err(E_SYNC_FAILED);
            }
            if all_terminal {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        Ok(())
    }

    fn emit_failed(&self, total: usize, done: usize, error: &str) {
        let _ = self.app.emit(
            EVENT_DRAG_OUT_FAILED,
            DragOutFailure {
                total,
                done,
                error: error.to_string(),
            },
        );
    }
}
