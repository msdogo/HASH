//! 设备按键与电源动作服务（完整移植自 `electron/device/keys.ts` + `src/shared/device-key.ts`）。
//!
//! 安全模型：只接受封闭枚举 `DeviceKey` / `DevicePowerAction`，经静态查表转成固定 adb 参数，
//! 彻底隔离渲染层与 shell 命令拼接。

use std::sync::{Arc, Mutex};

use serde::Deserialize;

use crate::adb::binary::AdbState;
use crate::adb::client::AdbClient;
use crate::devices::{DeviceManager, DeviceStatus};
use crate::error::{E_ADB_NOT_FOUND, E_DEVICE_OFFLINE, E_NO_SERIAL};

const KEY_TIMEOUT_MS: u64 = 5_000;
const POWER_TIMEOUT_MS: u64 = 15_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeviceKey {
    Back,
    Home,
    Recents,
    VolumeUp,
    VolumeDown,
    Power,
}

impl DeviceKey {
    pub fn keycode(self) -> u16 {
        match self {
            Self::Back => 4,
            Self::Home => 3,
            Self::Recents => 187,
            Self::VolumeUp => 24,
            Self::VolumeDown => 25,
            Self::Power => 26,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DevicePowerAction {
    Shutdown,
    Reboot,
}

impl DevicePowerAction {
    pub fn argv(self) -> &'static [&'static str] {
        match self {
            Self::Reboot => &["reboot"],
            Self::Shutdown => &["shell", "reboot", "-p"],
        }
    }
}

pub struct KeyService {
    devices: Arc<Mutex<DeviceManager>>,
    adb_state: Arc<Mutex<AdbState>>,
}

impl KeyService {
    pub fn new(devices: Arc<Mutex<DeviceManager>>, adb_state: Arc<Mutex<AdbState>>) -> Self {
        Self { devices, adb_state }
    }

    fn require_online(&self, serial: &str) -> Result<String, &'static str> {
        let adb = self
            .adb_state
            .lock()
            .ok()
            .and_then(|s| s.adb_path().map(|p| p.to_string()))
            .ok_or(E_ADB_NOT_FOUND)?;
        let session = self
            .devices
            .lock()
            .ok()
            .and_then(|m| m.get(serial))
            .ok_or(E_NO_SERIAL)?;
        if session.status != DeviceStatus::Device {
            return Err(E_DEVICE_OFFLINE);
        }
        Ok(adb)
    }

    pub async fn press(&self, serial: &str, key: DeviceKey) -> Result<(), &'static str> {
        let adb = self.require_online(serial)?;
        let code_str = key.keycode().to_string();
        let res = AdbClient::for_serial(serial)
            .run(&adb, &["shell", "input", "keyevent", &code_str], KEY_TIMEOUT_MS)
            .await
            .map_err(|_| E_DEVICE_OFFLINE)?;
        if res.code != Some(0) {
            return Err(E_DEVICE_OFFLINE);
        }
        Ok(())
    }

    pub async fn power_action(
        &self,
        serial: &str,
        action: DevicePowerAction,
    ) -> Result<(), &'static str> {
        let adb = self.require_online(serial)?;
        let res = AdbClient::for_serial(serial)
            .run(&adb, action.argv(), POWER_TIMEOUT_MS)
            .await
            .map_err(|_| E_DEVICE_OFFLINE)?;
        if res.code != Some(0) {
            let combined = format!("{}\n{}", res.stderr, res.stdout);
            if !power_link_dropped(&combined) {
                return Err(E_DEVICE_OFFLINE);
            }
        }
        Ok(())
    }
}

pub fn power_link_dropped(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    lower.contains("error: closed")
        || lower.contains("error:closed")
        || lower.contains("device offline")
        || lower.contains("no devices/emulators")
        || (lower.contains("device '") && lower.contains("' not found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_device_keys_and_power_actions() {
        assert_eq!(DeviceKey::Back.keycode(), 4);
        assert_eq!(DeviceKey::Home.keycode(), 3);
        assert_eq!(DeviceKey::Recents.keycode(), 187);
        assert_eq!(DeviceKey::VolumeUp.keycode(), 24);
        assert_eq!(DeviceKey::VolumeDown.keycode(), 25);
        assert_eq!(DeviceKey::Power.keycode(), 26);
        assert_eq!(DevicePowerAction::Reboot.argv(), &["reboot"]);
        assert_eq!(
            DevicePowerAction::Shutdown.argv(),
            &["shell", "reboot", "-p"]
        );
    }

    #[test]
    fn recognizes_power_link_drop_messages() {
        assert!(power_link_dropped("error: closed"));
        assert!(power_link_dropped("error: device 'ABC' not found"));
        assert!(power_link_dropped("adb: device offline"));
        assert!(!power_link_dropped("Permission denied"));
    }
}
