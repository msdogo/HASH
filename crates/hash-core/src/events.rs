//! 无 UI 耦合的核心事件总线（替代 Tauri `AppHandle::emit`）。
//!
//! 所有后台服务（设备跟踪、传输队列、安装进度、投屏生命周期、设置变更）均向 `EventBus`
//! 广播强类型 `CoreEvent`，GPUI 界面层订阅并触发局部刷新。

use tokio::sync::broadcast;

use crate::adb::track::DevicesChangedBatch;
use crate::apps::service::InstallProgress;
use crate::drag::service::{DragOutFailure, DragOutProgress};
use crate::mirror::service::MirrorEvent;
use crate::settings::SettingsData;
use crate::transfer::TransferSnapshot;

const CHANNEL_CAPACITY: usize = 256;

#[derive(Debug, Clone)]
pub enum CoreEvent {
    DevicesChanged(DevicesChangedBatch),
    SettingsChanged(SettingsData),
    TransferChanged(TransferSnapshot),
    DragOutProgress(DragOutProgress),
    DragOutFailed(DragOutFailure),
    AppsInstallProgress(InstallProgress),
    MirrorChanged(MirrorEvent),
}

#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<CoreEvent>,
}

impl EventBus {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        Self { tx }
    }

    pub fn emit(&self, event: CoreEvent) {
        let _ = self.tx.send(event);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.tx.subscribe()
    }
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}
