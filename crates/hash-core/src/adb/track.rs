//! 设备实时跟踪器：`adb track-devices` 长驻流 + `adb devices -l` 降级轮询与型号/系统补全。
//!
//! 帧解码器完整保留 `electron/adb/track.ts` 的边界规则：
//! - 4 位小写十六进制逻辑字节长度；
//! - Windows 下 CRT 文本模式把 `\n` 写成 `\r\n`，按逻辑长度计数且对 chunk 末尾悬空 `\r` 延后判定；
//! - 启动窗口判定为帧模式后永不退化回裸行模式。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::adb::binary::{probe_adb, AdbState};
use crate::adb::client::{configure_background_command, AdbClient};
use crate::capture::CaptureService;
use crate::devices::{
    manager::now_ms, DeviceManager, DeviceSession, DeviceSnapshotItem, DeviceStatus, Transport,
};
use crate::events::{CoreEvent, EventBus};
use crate::fs::remote::clear_device_tz_cache;
use crate::mirror::MirrorService;

pub const EVENT_DEVICES_CHANGED: &str = "devices:changed";
pub const MAX_FRAME_LEN: usize = 256 * 1024;
pub const MAX_ENRICH_ATTEMPTS: u8 = 3;
pub const DEFAULT_POLL_INTERVAL_MS: u64 = 3_000;
pub const DEFAULT_GC_INTERVAL_MS: u64 = 5 * 60 * 1_000;
/// `adb devices -l` 超时预算：本机 adb server 冷启动约需 5s，过短会拦截正在启动的 server。
pub const DEFAULT_DEVICES_TIMEOUT_MS: u64 = 20_000;
/// `adb track-devices` 首帧超时：健康 server 会立即推送初次设备快照，超时说明连接异常。
pub const TRACK_DEVICES_STARTUP_TIMEOUT_MS: u64 = 15_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicesChangedBatch {
    pub changed: Vec<DeviceSession>,
    pub removed: Vec<String>,
    pub adb: AdbState,
}

#[derive(Default)]
pub struct FrameDecoder {
    buf: Vec<u8>,
    framed: bool,
    decided: bool,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();

        loop {
            if self.buf.len() > MAX_FRAME_LEN {
                if let Some(nl) = self.buf.iter().position(|&b| b == b'\n') {
                    self.buf.drain(..=nl);
                } else {
                    self.buf.clear();
                }
                continue;
            }

            if !self.decided {
                if self.buf.len() < 4 {
                    break;
                }
                self.decided = true;
                self.framed = is_hex4(&self.buf[..4]);
            }

            if !self.framed {
                let Some(nl) = self.buf.iter().position(|&b| b == b'\n') else {
                    break;
                };
                let line = String::from_utf8_lossy(&self.buf[..nl]).into_owned();
                self.buf.drain(..=nl);
                out.push(line);
                continue;
            }

            if self.buf.len() < 4 {
                break;
            }
            if !is_hex4(&self.buf[..4]) {
                let Some(nl) = self.buf.iter().position(|&b| b == b'\n') else {
                    break;
                };
                self.buf.drain(..=nl);
                continue;
            }

            let head = std::str::from_utf8(&self.buf[..4]).unwrap_or("0000");
            let len = usize::from_str_radix(head, 16).unwrap_or(usize::MAX);
            if len > MAX_FRAME_LEN {
                self.buf.drain(..4);
                continue;
            }

            if len == 0 {
                out.push(String::new());
                self.buf.drain(..4);
                continue;
            }

            let mut logical = 0usize;
            let mut end_idx: Option<usize> = None;
            let mut need_more = false;
            for i in 4..self.buf.len() {
                if self.buf[i] == b'\r' {
                    if i + 1 == self.buf.len() {
                        need_more = true;
                        break;
                    }
                    if self.buf[i + 1] == b'\n' {
                        continue;
                    }
                }
                logical += 1;
                if logical == len {
                    end_idx = Some(i);
                    break;
                }
            }

            if need_more {
                break;
            }
            let Some(end) = end_idx else {
                break;
            };

            let payload = String::from_utf8_lossy(&self.buf[4..=end]).replace("\r\n", "\n");
            self.buf.drain(..=end);
            out.push(payload);
        }

        out
    }
}

fn is_hex4(bytes: &[u8]) -> bool {
    bytes.len() == 4
        && bytes
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

fn to_status(word: &str) -> DeviceStatus {
    match word {
        "device" => DeviceStatus::Device,
        "unauthorized" => DeviceStatus::Unauthorized,
        "offline" => DeviceStatus::Offline,
        "recovery" => DeviceStatus::Recovery,
        _ => DeviceStatus::Unknown,
    }
}

fn parse_model(rest: &str) -> Option<String> {
    for token in rest.split_whitespace() {
        if let Some(val) = token.strip_prefix("model:") {
            if !val.is_empty() {
                return Some(val.replace('_', " "));
            }
        }
    }
    None
}

fn is_noise_line(line: &str) -> bool {
    line.is_empty()
        || line.starts_with("List of devices attached")
        || line.starts_with("* ")
        || line.starts_with("adb server")
}

/// 解析 `adb track-devices` 帧载荷或 `adb devices -l` 输出。
pub fn parse_device_lines(payload: &str) -> Vec<DeviceSnapshotItem> {
    let mut rows = Vec::new();
    for raw in payload.split('\n') {
        let line = raw.trim();
        if is_noise_line(line) {
            continue;
        }
        let (serial, rest) = match line.find('\t') {
            Some(tab) => (line[..tab].trim(), line[tab + 1..].trim()),
            None => {
                let mut iter = line.split_whitespace();
                let first = iter.next().unwrap_or("");
                let remainder = line[first.len()..].trim();
                (first, remainder)
            }
        };
        if serial.is_empty() || serial.starts_with('*') {
            continue;
        }
        let state_word = rest
            .split(|c: char| c.is_whitespace() || c == ':' || c == ';')
            .find(|s| !s.is_empty())
            .unwrap_or("");
        let transport = if serial.contains(':') {
            Transport::Wireless
        } else {
            Transport::Usb
        };
        rows.push(DeviceSnapshotItem {
            serial: serial.to_string(),
            status: to_status(state_word),
            transport,
            model: parse_model(rest),
            android: None,
        });
    }
    rows
}

fn emit_batch(bus: &EventBus, changed: Vec<DeviceSession>, removed: Vec<String>, adb: AdbState) {
    bus.emit(CoreEvent::DevicesChanged(DevicesChangedBatch {
        changed,
        removed,
        adb,
    }));
}

/// 为新上线且缺少 `model`/`android` 的设备补全元数据（每台最多尝试 `MAX_ENRICH_ATTEMPTS` 次）。
async fn enrich_online_devices(
    adb_path: &str,
    devices: &Arc<Mutex<DeviceManager>>,
    adb_state: &Arc<Mutex<AdbState>>,
    attempts: &mut HashMap<String, u8>,
    bus: &EventBus,
) {
    let targets: Vec<(String, bool, bool)> = {
        let Ok(mgr) = devices.lock() else {
            return;
        };
        mgr.list()
            .into_iter()
            .filter(|d| d.status == DeviceStatus::Device)
            .filter(|d| d.model.is_none() || d.android.is_none())
            .filter(|d| *attempts.get(&d.serial).unwrap_or(&0) < MAX_ENRICH_ATTEMPTS)
            .map(|d| (d.serial, d.model.is_none(), d.android.is_none()))
            .collect()
    };

    if targets.is_empty() {
        return;
    }

    // 1) 一次 `adb devices -l` 批量拿型号
    let need_any_model = targets.iter().any(|(_, need_m, _)| *need_m);
    let mut models_by_serial: HashMap<String, String> = HashMap::new();
    if need_any_model {
        if let Ok(res) = AdbClient::host()
            .run(adb_path, &["devices", "-l"], DEFAULT_DEVICES_TIMEOUT_MS)
            .await
        {
            if res.code == Some(0) {
                for item in parse_device_lines(&res.stdout) {
                    if let Some(m) = item.model {
                        models_by_serial.insert(item.serial, m);
                    }
                }
            }
        }
    }

    // 2) 逐台补 `ro.build.version.release`
    let mut updated = Vec::new();
    for (serial, need_model, need_android) in targets {
        let entry = attempts.entry(serial.clone()).or_insert(0);
        *entry = entry.saturating_add(1);

        let model = if need_model {
            models_by_serial.remove(&serial)
        } else {
            None
        };
        let android = if need_android {
            match AdbClient::for_serial(&serial)
                .run(
                    adb_path,
                    &["shell", "getprop", "ro.build.version.release"],
                    3_000,
                )
                .await
            {
                Ok(r) if r.code == Some(0) => {
                    let v = r.stdout.trim().to_string();
                    if v.is_empty() { None } else { Some(v) }
                }
                _ => None,
            }
        } else {
            None
        };

        if let Ok(mut mgr) = devices.lock() {
            if let Some(session) = mgr.enrich(&serial, model, android) {
                updated.push(session);
            }
        }
    }

    if !updated.is_empty() {
        let adb = adb_state
            .lock()
            .map(|s| s.clone())
            .unwrap_or(AdbState::Checking);
        emit_batch(bus, updated, vec![], adb);
    }
}

fn apply_and_emit(
    bus: &EventBus,
    devices: &Arc<Mutex<DeviceManager>>,
    adb_state: &Arc<Mutex<AdbState>>,
    notify_tx: &tokio::sync::mpsc::UnboundedSender<(Vec<DeviceSession>, Vec<String>)>,
    enrich_notify: &Arc<tokio::sync::Notify>,
    attempts: &Arc<Mutex<HashMap<String, u8>>>,
    items: &[DeviceSnapshotItem],
) {
    let changed = {
        let Ok(mut mgr) = devices.lock() else {
            return;
        };
        mgr.apply_snapshot(items, now_ms())
    };
    if changed.is_empty() {
        return;
    }
    let mut need_enrich = false;
    {
        let mut att = attempts.lock().ok();
        for dev in &changed {
            clear_device_tz_cache(&dev.serial);
            if dev.status == DeviceStatus::Device {
                // 设备重连/授权完成：允许重新补全型号
                if let Some(ref mut map) = att {
                    map.remove(&dev.serial);
                }
                if dev.model.is_none() || dev.android.is_none() {
                    need_enrich = true;
                }
            }
        }
    }
    let _ = notify_tx.send((changed.clone(), Vec::new()));
    if need_enrich {
        enrich_notify.notify_one();
    }
    let adb = adb_state
        .lock()
        .map(|s| s.clone())
        .unwrap_or(AdbState::Checking);
    emit_batch(bus, changed, vec![], adb);
}

/// 启动后台 ADB 自检与设备监听任务（应用启动后跑一次）。
pub fn start_device_tracker(
    bus: EventBus,
    resource_dirs: Vec<PathBuf>,
    devices: Arc<Mutex<DeviceManager>>,
    adb_state: Arc<Mutex<AdbState>>,
    mirror: Arc<MirrorService>,
    capture: Arc<CaptureService>,
) {
    tokio::spawn(async move {
        // 1) 自检 adb，并立即推送结果让界面脱离「正在查找 adb…」
        let resolved = probe_adb(&resource_dirs).await;
        if let Ok(mut guard) = adb_state.lock() {
            *guard = resolved.clone();
        }
        emit_batch(&bus, vec![], vec![], resolved.clone());

        let Some(adb_path) = resolved.adb_path().map(|s| s.to_string()) else {
            return;
        };

        // 1.5) 串行派发设备断线通知给 MirrorService & CaptureService，防止快断快连乱序竞态
        let (notify_tx, mut notify_rx) =
            tokio::sync::mpsc::unbounded_channel::<(Vec<DeviceSession>, Vec<String>)>();
        {
            let mirror_ev = Arc::clone(&mirror);
            let capture_ev = Arc::clone(&capture);
            tokio::spawn(async move {
                while let Some((changed, removed)) = notify_rx.recv().await {
                    mirror_ev.on_devices_changed(&changed, &removed).await;
                    capture_ev.on_devices_changed(&changed, &removed).await;
                }
            });
        }

        // 1.6) 后台独立协程补全设备型号与 Android 版本，绝不阻塞 track-devices 流读取
        let attempts: Arc<Mutex<HashMap<String, u8>>> = Arc::new(Mutex::new(HashMap::new()));
        let enrich_notify = Arc::new(tokio::sync::Notify::new());
        {
            let adb_enrich = adb_path.clone();
            let devices_enrich = Arc::clone(&devices);
            let adb_state_enrich = Arc::clone(&adb_state);
            let attempts_enrich = Arc::clone(&attempts);
            let bus_enrich = bus.clone();
            let notify_enrich = Arc::clone(&enrich_notify);
            tokio::spawn(async move {
                loop {
                    notify_enrich.notified().await;
                    let mut local_attempts = attempts_enrich
                        .lock()
                        .map(|m| m.clone())
                        .unwrap_or_default();
                    enrich_online_devices(
                        &adb_enrich,
                        &devices_enrich,
                        &adb_state_enrich,
                        &mut local_attempts,
                        &bus_enrich,
                    )
                    .await;
                    if let Ok(mut guard) = attempts_enrich.lock() {
                        for (k, v) in local_attempts {
                            guard.insert(k, v);
                        }
                    }
                }
            });
        }

        // 2) 周期性清理掉线超 30 分钟的设备会话
        {
            let bus_gc = bus.clone();
            let devices_gc = Arc::clone(&devices);
            let adb_gc = Arc::clone(&adb_state);
            let notify_gc = notify_tx.clone();
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(DEFAULT_GC_INTERVAL_MS));
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    let removed = devices_gc
                        .lock()
                        .map(|mut m| m.gc(now_ms()))
                        .unwrap_or_default();
                    if !removed.is_empty() {
                        let _ = notify_gc.send((Vec::new(), removed.clone()));
                        let adb = adb_gc
                            .lock()
                            .map(|s| s.clone())
                            .unwrap_or(AdbState::Checking);
                        emit_batch(&bus_gc, vec![], removed, adb);
                    }
                }
            });
        }

        // 3) 先用 `adb devices -l` 拉一次首屏快照（自带型号），减少冷启动闪烁
        if let Ok(initial) = AdbClient::host()
            .run(&adb_path, &["devices", "-l"], DEFAULT_DEVICES_TIMEOUT_MS)
            .await
        {
            if initial.code == Some(0) {
                let items = parse_device_lines(&initial.stdout);
                apply_and_emit(
                    &bus,
                    &devices,
                    &adb_state,
                    &notify_tx,
                    &enrich_notify,
                    &attempts,
                    &items,
                );
            }
        }

        // 4) 优先长驻 `adb track-devices`，异常退出时自动降级轮询并重连
        loop {
            let mut cmd = Command::new(&adb_path);
            cmd.arg("track-devices")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            configure_background_command(&mut cmd);

            if let Ok(mut child) = cmd.spawn() {
                if let Some(mut stdout) = child.stdout.take() {
                    let mut decoder = FrameDecoder::new();
                    let mut buf = [0u8; 4096];
                    let startup_deadline = tokio::time::Instant::now()
                        + Duration::from_millis(TRACK_DEVICES_STARTUP_TIMEOUT_MS);
                    let mut got_first_frame = false;
                    loop {
                        let read_result = if got_first_frame {
                            stdout.read(&mut buf).await
                        } else {
                            match tokio::time::timeout_at(startup_deadline, stdout.read(&mut buf)).await
                            {
                                Ok(res) => res,
                                Err(_) => break,
                            }
                        };
                        match read_result {
                            Ok(0) => break,
                            Ok(n) => {
                                let frames = decoder.push(&buf[..n]);
                                // 若单次读出多帧，只对最终有效帧触发快照应用与补全，避免中间态抖动
                                if let Some(last_frame) = frames.last() {
                                    got_first_frame = true;
                                    let items = parse_device_lines(last_frame);
                                    apply_and_emit(
                                        &bus,
                                        &devices,
                                        &adb_state,
                                        &notify_tx,
                                        &enrich_notify,
                                        &attempts,
                                        &items,
                                    );
                                }
                            }
                            Err(_) => break,
                        }
                    }
                }
                let _ = child.kill().await;
            }

            // 降级轮询一次再尝试重连 track-devices
            tokio::time::sleep(Duration::from_millis(DEFAULT_POLL_INTERVAL_MS)).await;
            if let Ok(res) = AdbClient::host()
                .run(&adb_path, &["devices", "-l"], DEFAULT_DEVICES_TIMEOUT_MS)
                .await
            {
                if res.code == Some(0) {
                    let items = parse_device_lines(&res.stdout);
                    apply_and_emit(
                        &bus,
                        &devices,
                        &adb_state,
                        &notify_tx,
                        &enrich_notify,
                        &attempts,
                        &items,
                    );
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_decoder_handles_windows_crlf_and_split_cr_across_chunks() {
        let mut dec = FrameDecoder::new();
        // 逻辑负载 "S1\tdevice\n" = 10 字节 (000a)，Windows 线上是 "S1\tdevice\r\n"
        assert!(dec.push(b"000aS1\tdevice\r").is_empty());
        let frames = dec.push(b"\n0000");
        assert_eq!(frames, vec!["S1\tdevice\n".to_string(), "".to_string()]);
    }

    #[test]
    fn parses_device_lines_with_model_and_skips_noise() {
        let text = "\
* daemon not running; starting now at tcp:5037\n\
List of devices attached\n\
9N9CN2G\tdevice\n\
192.168.1.9:5555       device product:lmi model:Redmi_K30_Pro transport_id:2\n\
ABC123\tunauthorized\n";
        let rows = parse_device_lines(text);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].serial, "9N9CN2G");
        assert_eq!(rows[0].transport, Transport::Usb);
        assert_eq!(rows[1].serial, "192.168.1.9:5555");
        assert_eq!(rows[1].transport, Transport::Wireless);
        assert_eq!(rows[1].model.as_deref(), Some("Redmi K30 Pro"));
        assert_eq!(rows[2].status, DeviceStatus::Unauthorized);
    }
}
