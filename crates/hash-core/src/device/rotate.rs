//! 设备屏幕方向探测与横竖屏切换（完整移植自 `electron/device/rotate.ts` + `electron/mirror/orientation.ts`）。

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::adb::binary::AdbState;
use crate::adb::client::AdbClient;
use crate::devices::{DeviceManager, DeviceStatus};
use crate::error::{E_ADB_NOT_FOUND, E_DEVICE_OFFLINE, E_NO_SERIAL};

pub const DEFAULT_SCREEN: ScreenSize = ScreenSize {
    width: 1080,
    height: 1920,
};

const PROBE_TIMEOUT_MS: u64 = 3_000;
const ROTATE_TIMEOUT_MS: u64 = 5_000;
const SETTLE_DELAY_MS: u64 = 250;
const SETTLE_POLL_MS: u64 = 200;
const SETTLE_POLLS: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSize {
    pub width: u32,
    pub height: u32,
}

impl ScreenSize {
    pub fn is_portrait(self) -> bool {
        self.height >= self.width
    }
}

/// 从 `dumpsys window displays` 输出提取首个 `cur=<W>x<H>`（当前生效分辨率，随旋转变化）。
pub fn parse_screen_size(stdout: &str) -> Option<ScreenSize> {
    let bytes = stdout.as_bytes();
    let mut i = 0usize;
    while i + 4 < bytes.len() {
        if &bytes[i..i + 4] == b"cur="
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_')
        {
            let rest = &stdout[i + 4..];
            let w_digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if !w_digits.is_empty() {
                let after_w = &rest[w_digits.len()..];
                if let Some(after_x) = after_w.strip_prefix('x') {
                    let h_digits: String =
                        after_x.chars().take_while(|c| c.is_ascii_digit()).collect();
                    if let (Ok(w), Ok(h)) = (w_digits.parse::<u32>(), h_digits.parse::<u32>()) {
                        if w > 0 && h > 0 {
                            return Some(ScreenSize {
                                width: w,
                                height: h,
                            });
                        }
                    }
                }
            }
        }
        i += 1;
    }
    None
}

/// 尝试探测设备当前屏幕尺寸；ADB 超时或解析失败时返回 `None`，供看门狗跳过本轮判断。
pub async fn try_screen_of(serial: &str, adb_path: &str) -> Option<ScreenSize> {
    if adb_path.is_empty() {
        return None;
    }
    let res = AdbClient::for_serial(serial)
        .run(
            adb_path,
            &["shell", "dumpsys", "window", "displays"],
            PROBE_TIMEOUT_MS,
        )
        .await;
    match res {
        Ok(r) if r.code == Some(0) => parse_screen_size(&r.stdout),
        _ => None,
    }
}

/// 探测设备当前屏幕尺寸；永不失败（异常时回退 `DEFAULT_SCREEN`）。
pub async fn screen_of(serial: &str, adb_path: &str) -> ScreenSize {
    try_screen_of(serial, adb_path)
        .await
        .unwrap_or(DEFAULT_SCREEN)
}

pub struct RotationService {
    devices: Arc<Mutex<DeviceManager>>,
    adb_state: Arc<Mutex<AdbState>>,
}

impl RotationService {
    pub fn new(devices: Arc<Mutex<DeviceManager>>, adb_state: Arc<Mutex<AdbState>>) -> Self {
        Self { devices, adb_state }
    }

    pub async fn rotate(&self, serial: &str) -> Result<ScreenSize, &'static str> {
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

        let before = screen_of(serial, &adb).await;
        let want_portrait = !before.is_portrait();
        let lock_val = if want_portrait { "0" } else { "1" };

        let client = AdbClient::for_serial(serial);
        let locked = client
            .run(
                &adb,
                &["shell", "wm", "user-rotation", "lock", lock_val],
                ROTATE_TIMEOUT_MS,
            )
            .await
            .is_ok_and(|r| r.code == Some(0));

        if !locked {
            let off = client
                .run(
                    &adb,
                    &[
                        "shell",
                        "settings",
                        "put",
                        "system",
                        "accelerometer_rotation",
                        "0",
                    ],
                    ROTATE_TIMEOUT_MS,
                )
                .await
                .is_ok_and(|r| r.code == Some(0));
            let put = if off {
                client
                    .run(
                        &adb,
                        &[
                            "shell",
                            "settings",
                            "put",
                            "system",
                            "user_rotation",
                            lock_val,
                        ],
                        ROTATE_TIMEOUT_MS,
                    )
                    .await
                    .is_ok_and(|r| r.code == Some(0))
            } else {
                false
            };
            if !put {
                return Err(E_DEVICE_OFFLINE);
            }
        }

        tokio::time::sleep(Duration::from_millis(SETTLE_DELAY_MS)).await;
        for i in 0..SETTLE_POLLS {
            let after = screen_of(serial, &adb).await;
            if after.is_portrait() == want_portrait {
                return Ok(after);
            }
            if i + 1 < SETTLE_POLLS {
                tokio::time::sleep(Duration::from_millis(SETTLE_POLL_MS)).await;
            }
        }

        Ok(ScreenSize {
            width: before.height,
            height: before.width,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cur_screen_size_from_dumpsys_displays() {
        let sample = "DisplayDeviceInfo{\"Built-in Screen\": uniqueId=\"local:0\", 1200 x 1920, init=1200x1920 cur=1920x1200 app=1920x1128}";
        assert_eq!(
            parse_screen_size(sample),
            Some(ScreenSize {
                width: 1920,
                height: 1200
            })
        );
        assert_eq!(parse_screen_size("init=1080x1920"), None);
    }
}
