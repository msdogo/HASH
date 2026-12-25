//! 多设备会话表（对应原 `electron/devices/manager.ts`）。
//!
//! 断线设备转 offline 并保留会话 30 分钟，重连时自动复用既有元数据（model/android）。

use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub const RETAIN_MS: u64 = 30 * 60 * 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceStatus {
    Device,
    Unauthorized,
    Offline,
    Recovery,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Transport {
    Usb,
    Wireless,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStorage {
    pub used_kb: u64,
    pub total_kb: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSession {
    pub serial: String,
    pub status: DeviceStatus,
    pub transport: Transport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub android: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub battery: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage: Option<DeviceStorage>,
    pub last_seen_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceSnapshotItem {
    pub serial: String,
    pub status: DeviceStatus,
    pub transport: Transport,
    pub model: Option<String>,
    pub android: Option<String>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 不计 `last_seen_at` 的核心业务字段对比（避免每轮刷新重复向前端广播无变化快照）。
fn semantically_changed(prev: &DeviceSession, next: &DeviceSession) -> bool {
    prev.status != next.status
        || prev.transport != next.transport
        || prev.model != next.model
        || prev.android != next.android
        || prev.battery != next.battery
        || prev.storage != next.storage
}

#[derive(Default)]
pub struct DeviceManager {
    sessions: HashMap<String, DeviceSession>,
    lost_at: HashMap<String, u64>,
}

impl DeviceManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, serial: &str) -> Option<DeviceSession> {
        self.sessions.get(serial).cloned()
    }

    pub fn list(&self) -> Vec<DeviceSession> {
        let mut out: Vec<DeviceSession> = self.sessions.values().cloned().collect();
        out.sort_by(|a, b| a.serial.cmp(&b.serial));
        out
    }

    /// 用一份全量快照更新状态，返回真正有字段变化的设备列表（含新上线、掉线与元数据补全）。
    pub fn apply_snapshot(&mut self, items: &[DeviceSnapshotItem], now: u64) -> Vec<DeviceSession> {
        let mut changed = Vec::new();
        let mut seen = HashSet::new();

        for item in items {
            seen.insert(item.serial.clone());
            let prev = self.sessions.get(&item.serial).cloned();
            let next = match prev {
                Some(ref old) => DeviceSession {
                    serial: item.serial.clone(),
                    status: item.status,
                    transport: item.transport,
                    model: item.model.clone().or_else(|| old.model.clone()),
                    android: item.android.clone().or_else(|| old.android.clone()),
                    battery: old.battery,
                    storage: old.storage.clone(),
                    last_seen_at: now,
                },
                None => DeviceSession {
                    serial: item.serial.clone(),
                    status: item.status,
                    transport: item.transport,
                    model: item.model.clone(),
                    android: item.android.clone(),
                    battery: None,
                    storage: None,
                    last_seen_at: now,
                },
            };

            let is_diff = match prev {
                Some(ref old) => semantically_changed(old, &next),
                None => true,
            };
            self.sessions.insert(next.serial.clone(), next.clone());
            self.lost_at.remove(&next.serial);
            if is_diff {
                changed.push(next);
            }
        }

        let all_serials: Vec<String> = self.sessions.keys().cloned().collect();
        for serial in all_serials {
            if seen.contains(&serial) || self.lost_at.contains_key(&serial) {
                continue;
            }
            if let Some(old) = self.sessions.get(&serial).cloned() {
                let mut next = old.clone();
                next.status = DeviceStatus::Offline;
                self.sessions.insert(serial.clone(), next.clone());
                self.lost_at.insert(serial, now);
                if semantically_changed(&old, &next) {
                    changed.push(next);
                }
            }
        }

        changed
    }

    /// 补充单台设备的元数据（如 `model` / `android`），仅在字段确实变化时返回 `Some(session)`。
    pub fn enrich(
        &mut self,
        serial: &str,
        model: Option<String>,
        android: Option<String>,
    ) -> Option<DeviceSession> {
        let old = self.sessions.get(serial)?.clone();
        let mut next = old.clone();
        if let Some(m) = model {
            if !m.is_empty() {
                next.model = Some(m);
            }
        }
        if let Some(a) = android {
            if !a.is_empty() {
                next.android = Some(a);
            }
        }
        if !semantically_changed(&old, &next) {
            return None;
        }
        self.sessions.insert(serial.to_string(), next.clone());
        Some(next)
    }

    /// 清理离线超过 30 分钟的会话，返回被移除的 serial 列表。
    pub fn gc(&mut self, now: u64) -> Vec<String> {
        let expired: Vec<String> = self
            .lost_at
            .iter()
            .filter(|(_, &at)| now.saturating_sub(at) > RETAIN_MS)
            .map(|(s, _)| s.clone())
            .collect();
        for serial in &expired {
            self.lost_at.remove(serial);
            self.sessions.remove(serial);
        }
        expired
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(serial: &str, status: DeviceStatus, model: Option<&str>) -> DeviceSnapshotItem {
        DeviceSnapshotItem {
            serial: serial.into(),
            status,
            transport: if serial.contains(':') {
                Transport::Wireless
            } else {
                Transport::Usb
            },
            model: model.map(|s| s.into()),
            android: None,
        }
    }

    #[test]
    fn preserves_metadata_across_offline_and_reconnect_then_gcs_after_retain() {
        let mut mgr = DeviceManager::new();
        let c1 = mgr.apply_snapshot(&[item("S1", DeviceStatus::Device, Some("Pixel 9"))], 1_000);
        assert_eq!(c1.len(), 1);
        assert_eq!(c1[0].model.as_deref(), Some("Pixel 9"));

        // 无变化快照不重复产出 changed
        let c2 = mgr.apply_snapshot(&[item("S1", DeviceStatus::Device, None)], 2_000);
        assert!(c2.is_empty());
        assert_eq!(mgr.get("S1").unwrap().model.as_deref(), Some("Pixel 9"));

        // 掉线转 offline，保留元数据
        let c3 = mgr.apply_snapshot(&[], 3_000);
        assert_eq!(c3.len(), 1);
        assert_eq!(c3[0].status, DeviceStatus::Offline);
        assert_eq!(c3[0].model.as_deref(), Some("Pixel 9"));

        // 保留期内不被 GC
        assert!(mgr.gc(3_000 + RETAIN_MS).is_empty());
        // 超过保留期被清理
        assert_eq!(mgr.gc(3_000 + RETAIN_MS + 1), vec!["S1".to_string()]);
        assert!(mgr.get("S1").is_none());
    }
}
