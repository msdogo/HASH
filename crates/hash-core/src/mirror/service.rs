//! 无 WebView / 无框架耦合的投屏会话管理服务。
//!
//! - 负责定位 `scrcpy`、探测屏幕尺寸、拉起与监控 `scrcpy` 子进程、广播 `CoreEvent::MirrorChanged`；
//! - Windows 下与 GPUI 原生 `MirrorWindow` 协同：GPUI 打开原生窗口并把其 Win32 `HWND` 交给
//!   `attach_host_hwnd()`，由 `embed_win` 完成 `SetParent`、`WM_SIZING` 无级锁比例、跨进程焦点交接、
//!   `release_stuck_modifiers` 以及 1.5s 横竖屏自动跟随；
//! - macOS 下直接拉起原生 `scrcpy` 独立窗口，并与 GPUI 侧边控制窗联动生命周期。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::watch;

use crate::adb::binary::AdbState;
use crate::adb::client::configure_background_command;
use crate::device::{screen_of, ScreenSize};
#[cfg(target_os = "windows")]
use crate::device::try_screen_of;
use crate::devices::manager::now_ms;
use crate::devices::{DeviceManager, DeviceSession, DeviceStatus};
use crate::error::{E_ADB_NOT_FOUND, E_MIRROR_START_FAILED, E_NO_SERIAL};
use crate::events::{CoreEvent, EventBus};
use crate::mirror::args::{
    build_scrcpy_args, classify_scrcpy_failure, make_token, mirror_title_of,
    parse_scrcpy_extra_args, scale_ratio, video_size_for, window_fit_size, ScrcpyArgsConfig,
    DEFAULT_MAX_SIZE, DEFAULT_WINDOW_MAX_HEIGHT,
};
use crate::mirror::binary::locate_scrcpy;
use crate::settings::SettingsStore;

#[cfg(target_os = "windows")]
use crate::mirror::args::{available_rect, fit_rect, SCRCPY_WINDOW_PREFIX};
#[cfg(target_os = "windows")]
use crate::mirror::embed_win;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorSession {
    pub serial: String,
    pub pid: Option<u32>,
    pub started_at: u64,
    pub token: String,
    pub source: String,
    pub version: String,
    pub title: String,
    pub screen: ScreenSize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum MirrorEvent {
    Started {
        session: MirrorSession,
    },
    Exited {
        serial: String,
        code: Option<i32>,
    },
    Failed {
        serial: String,
        code: String,
    },
}

struct ActiveMirror {
    session: MirrorSession,
    stop_tx: watch::Sender<bool>,
    #[allow(dead_code)]
    child_hwnd: Arc<AtomicIsize>,
    #[allow(dead_code)]
    parent_hwnd: Arc<AtomicIsize>,
    video_size: Arc<Mutex<ScreenSize>>,
    #[allow(dead_code)]
    rotation_armed: Arc<AtomicBool>,
    #[allow(dead_code)]
    adb_path: String,
    #[allow(dead_code)]
    max_size: u32,
}

pub struct MirrorService {
    bus: EventBus,
    resource_dirs: Vec<PathBuf>,
    devices: Arc<Mutex<DeviceManager>>,
    adb_state: Arc<Mutex<AdbState>>,
    settings: Arc<Mutex<SettingsStore>>,
    sessions: tokio::sync::Mutex<HashMap<String, ActiveMirror>>,
    start_locks: tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl MirrorService {
    pub fn new(
        bus: EventBus,
        resource_dirs: Vec<PathBuf>,
        devices: Arc<Mutex<DeviceManager>>,
        adb_state: Arc<Mutex<AdbState>>,
        settings: Arc<Mutex<SettingsStore>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            bus,
            resource_dirs,
            devices,
            adb_state,
            settings,
            sessions: tokio::sync::Mutex::new(HashMap::new()),
            start_locks: tokio::sync::Mutex::new(HashMap::new()),
        })
    }

    pub async fn list(&self) -> Vec<MirrorSession> {
        let guard = self.sessions.lock().await;
        let mut list: Vec<MirrorSession> = guard.values().map(|a| a.session.clone()).collect();
        list.sort_by_key(|s| s.started_at);
        list
    }

    /// 供 GPUI 投屏窗口获取该会话的实时视频尺寸引用（驱动 `WM_SIZING` 锁比例与窗口尺寸计算）。
    pub async fn session_handles(
        &self,
        serial: &str,
    ) -> Option<(Arc<Mutex<ScreenSize>>, Arc<AtomicIsize>)> {
        let guard = self.sessions.lock().await;
        guard
            .get(serial)
            .map(|a| (Arc::clone(&a.video_size), Arc::clone(&a.child_hwnd)))
    }

    pub async fn start(self: &Arc<Self>, serial: &str) -> Result<MirrorSession, &'static str> {
        // 按设备串行化启动流程，防止快速连点在 screen_of / spawn 期间拉起多个 scrcpy 进程
        let serial_lock = {
            let mut locks = self.start_locks.lock().await;
            Arc::clone(
                locks
                    .entry(serial.to_string())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        };
        let _start_guard = serial_lock.lock().await;

        {
            let guard = self.sessions.lock().await;
            if let Some(existing) = guard.get(serial) {
                return Ok(existing.session.clone());
            }
        }

        let adb = self
            .adb_state
            .lock()
            .ok()
            .and_then(|s| s.adb_path().map(|p| p.to_string()))
            .ok_or(E_ADB_NOT_FOUND)?;

        let device = self
            .devices
            .lock()
            .ok()
            .and_then(|m| m.get(serial))
            .ok_or(E_NO_SERIAL)?;

        let located = locate_scrcpy(&self.resource_dirs).await?;
        let screen = screen_of(serial, &adb).await;
        let started_at = now_ms();
        let token = make_token(serial, started_at);
        let title = mirror_title_of(serial, device.model.as_deref());

        let (raw_extra, clipboard_ctrl, max_size, max_fps) = {
            match self.settings.lock() {
                Ok(s) => (
                    s.get_scrcpy_args(),
                    s.get_clipboard_ctrl_shortcuts(),
                    s.get_mirror_max_size(),
                    s.get_mirror_max_fps(),
                ),
                Err(_) => (String::new(), true, DEFAULT_MAX_SIZE, 60),
            }
        };

        let (mut extra_args, _) = parse_scrcpy_extra_args(&raw_extra);
        if max_fps > 0 && !extra_args.iter().any(|a| a.starts_with("--max-fps")) {
            extra_args.push(format!("--max-fps={}", max_fps));
        }

        // max_size == 0 表示原生分辨率（scrcpy 不传 --max-size，video_size_for(screen, 0) 原样返回 screen）
        let effective_max_size = max_size;

        let embedded = cfg!(target_os = "windows");
        let argv = build_scrcpy_args(&ScrcpyArgsConfig {
            serial,
            token: &token,
            display_title: &title,
            max_size: effective_max_size,
            clipboard_ctrl_shortcuts: clipboard_ctrl,
            extra_args: &extra_args,
            embedded,
        });

        let mut cmd = Command::new(&located.path);
        cmd.args(&argv)
            .env("ADB", &adb)
            .env("SDL_MOUSE_TOUCH_EVENTS", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        configure_background_command(&mut cmd);

        let mut child = cmd.spawn().map_err(|_| E_MIRROR_START_FAILED)?;
        let pid = child.id();
        let mut stderr_pipe = child.stderr.take();

        let session = MirrorSession {
            serial: serial.to_string(),
            pid,
            started_at,
            token: token.clone(),
            source: located.source.to_string(),
            version: located.version.clone(),
            title,
            screen,
        };

        let video_initial = video_size_for(screen, effective_max_size);
        let video_size = Arc::new(Mutex::new(video_initial));
        let child_hwnd = Arc::new(AtomicIsize::new(0));
        let parent_hwnd = Arc::new(AtomicIsize::new(0));
        let rotation_armed = Arc::new(AtomicBool::new(false));
        let (stop_tx, mut stop_rx) = watch::channel(false);

        {
            let mut guard = self.sessions.lock().await;
            guard.insert(
                serial.to_string(),
                ActiveMirror {
                    session: session.clone(),
                    stop_tx,
                    child_hwnd: Arc::clone(&child_hwnd),
                    parent_hwnd: Arc::clone(&parent_hwnd),
                    video_size: Arc::clone(&video_size),
                    rotation_armed: Arc::clone(&rotation_armed),
                    adb_path: adb,
                    max_size: effective_max_size,
                },
            );
        }

        self.bus.emit(CoreEvent::MirrorChanged(MirrorEvent::Started {
            session: session.clone(),
        }));

        // 后台监控 scrcpy 子进程退出
        let svc = Arc::clone(self);
        let serial_watch = serial.to_string();
        let token_watch = token;
        let hwnd_watch = Arc::clone(&child_hwnd);
        tokio::spawn(async move {
            let stderr_task = tokio::spawn(async move {
                let mut tail = Vec::new();
                let mut chunk = [0u8; 2048];
                if let Some(ref mut pipe) = stderr_pipe {
                    loop {
                        match pipe.read(&mut chunk).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                tail.extend_from_slice(&chunk[..n]);
                                if tail.len() > 8192 {
                                    let drop_n = tail.len() - 8192;
                                    tail.drain(..drop_n);
                                }
                            }
                        }
                    }
                }
                String::from_utf8_lossy(&tail).into_owned()
            });

            let exited_code = tokio::select! {
                _ = async {
                    while !*stop_rx.borrow() {
                        if stop_rx.changed().await.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                } => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    None
                }
                status = child.wait() => {
                    status.ok().and_then(|s| s.code())
                }
            };

            let stderr_text = stderr_task.await.unwrap_or_default();

            #[cfg(target_os = "windows")]
            {
                let h = hwnd_watch.swap(0, Ordering::SeqCst);
                if h != 0 {
                    embed_win::detach_child(h);
                }
            }
            #[cfg(not(target_os = "windows"))]
            let _ = hwnd_watch;

            let was_active = {
                let mut guard = svc.sessions.lock().await;
                if guard
                    .get(&serial_watch)
                    .is_some_and(|active| active.session.token == token_watch)
                {
                    guard.remove(&serial_watch).is_some()
                } else {
                    false
                }
            };
            if was_active {
                if exited_code == Some(0) {
                    svc.bus.emit(CoreEvent::MirrorChanged(MirrorEvent::Exited {
                        serial: serial_watch,
                        code: exited_code,
                    }));
                } else {
                    let code = classify_scrcpy_failure(&stderr_text).to_string();
                    svc.bus.emit(CoreEvent::MirrorChanged(MirrorEvent::Failed {
                        serial: serial_watch,
                        code,
                    }));
                }
            }
        });

        Ok(session)
    }

    /// Windows 专属：把 GPUI 投屏窗口的原生 `HWND` 绑定到会话，后台寻找 `scrcpy` 窗口并完成嵌入与看门狗守护。
    #[cfg(target_os = "windows")]
    pub async fn attach_windows_host(
        self: &Arc<Self>,
        serial: &str,
        host_hwnd: isize,
        _initial_scale_factor: f64,
    ) {
        let Some((token, child_hwnd_arc, parent_hwnd_arc, video_size_arc, rotation_arc, stop_rx, adb_path)) = ({
            let guard = self.sessions.lock().await;
            guard.get(serial).map(|a| {
                a.parent_hwnd.store(host_hwnd, Ordering::SeqCst);
                (
                    a.session.token.clone(),
                    Arc::clone(&a.child_hwnd),
                    Arc::clone(&a.parent_hwnd),
                    Arc::clone(&a.video_size),
                    Arc::clone(&a.rotation_armed),
                    a.stop_tx.subscribe(),
                    a.adb_path.clone(),
                )
            })
        }) else {
            return;
        };

        let svc_embed = Arc::clone(self);
        let serial_embed = serial.to_string();
        let needle = format!("{}{}", SCRCPY_WINDOW_PREFIX, token);
        let mut stop_embed = stop_rx;

        tokio::spawn(async move {
            let mut found: Option<isize> = None;
            for _ in 0..200 {
                if *stop_embed.borrow() {
                    return;
                }
                if let Some(hwnd) = embed_win::find_window_by_title(&needle) {
                    found = Some(hwnd);
                    break;
                }
                tokio::select! {
                    _ = stop_embed.changed() => return,
                    _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                }
            }
            let Some(scrcpy_hwnd) = found else {
                return;
            };

            if let Some((w, h)) = measure_stable_video_size(scrcpy_hwnd, &mut stop_embed).await {
                if let Ok(mut vs) = video_size_arc.lock() {
                    *vs = ScreenSize { width: w, height: h };
                }
            }

            let parent_hwnd = parent_hwnd_arc.load(Ordering::SeqCst);
            if parent_hwnd == 0 || !embed_win::is_valid_window(parent_hwnd) {
                return;
            }

            let live_scale = embed_win::dpi_scale_for_hwnd(parent_hwnd);
            let rect = compute_host_embedded_rect(parent_hwnd, live_scale, &video_size_arc);
            if embed_win::embed_child(parent_hwnd, scrcpy_hwnd, rect) {
                child_hwnd_arc.store(scrcpy_hwnd, Ordering::SeqCst);
            }

            // 250ms 看门狗：维护 z 序、实时 DPI 几何自愈、修饰键防卡死、1.5s 横竖屏跟随
            let mut tick: u32 = 0;
            loop {
                tokio::select! {
                    _ = stop_embed.changed() => break,
                    _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                }
                if !embed_win::is_valid_window(scrcpy_hwnd)
                    || !embed_win::is_valid_window(parent_hwnd)
                {
                    break;
                }
                embed_win::clear_topmost(parent_hwnd);
                embed_win::release_stuck_modifiers(scrcpy_hwnd, false);
                let live_scale = embed_win::dpi_scale_for_hwnd(parent_hwnd);
                if !rotation_arc.load(Ordering::Relaxed) {
                    let expected =
                        compute_host_embedded_rect(parent_hwnd, live_scale, &video_size_arc);
                    if !embed_win::child_size_matches(scrcpy_hwnd, expected) {
                        embed_win::position_child(parent_hwnd, scrcpy_hwnd, expected);
                    } else {
                        embed_win::ensure_z_order_top(parent_hwnd, scrcpy_hwnd);
                    }
                }
                tick = tick.wrapping_add(1);
                if tick % 6 == 0 && !rotation_arc.load(Ordering::Relaxed) {
                    let cur_portrait = video_size_arc
                        .lock()
                        .map(|v| v.is_portrait())
                        .unwrap_or(true);
                    // 仅在 ADB 探测成功时判断横竖屏变化，超时/抖动绝不回退默认竖屏误翻转
                    if let Some(probed) = try_screen_of(&serial_embed, &adb_path).await {
                        if probed.is_portrait() != cur_portrait {
                            let scale_now = embed_win::dpi_scale_for_hwnd(parent_hwnd);
                            svc_embed
                                .apply_rotated_screen(&serial_embed, probed, scale_now)
                                .await;
                        }
                    }
                }
            }
        });
    }

    pub async fn stop(&self, serial: &str) {
        let removed = {
            let mut guard = self.sessions.lock().await;
            guard.remove(serial)
        };
        let Some(active) = removed else {
            return;
        };

        #[cfg(target_os = "windows")]
        {
            let h = active.child_hwnd.swap(0, Ordering::SeqCst);
            if h != 0 {
                embed_win::detach_child(h);
            }
        }

        let _ = active.stop_tx.send(true);
        self.bus.emit(CoreEvent::MirrorChanged(MirrorEvent::Exited {
            serial: serial.to_string(),
            code: None,
        }));
    }

    pub async fn prepare_rotation(&self, serial: &str) {
        let guard = self.sessions.lock().await;
        if let Some(active) = guard.get(serial) {
            active.rotation_armed.store(true, Ordering::SeqCst);
            #[cfg(target_os = "windows")]
            {
                let h = active.child_hwnd.load(Ordering::SeqCst);
                if h != 0 {
                    embed_win::set_child_visible(h, false);
                }
            }
        }
    }

    pub async fn cancel_rotation(&self, serial: &str) {
        let guard = self.sessions.lock().await;
        if let Some(active) = guard.get(serial) {
            active.rotation_armed.store(false, Ordering::SeqCst);
            #[cfg(target_os = "windows")]
            {
                let h = active.child_hwnd.load(Ordering::SeqCst);
                if h != 0 {
                    embed_win::set_child_visible(h, true);
                }
            }
        }
    }

    pub async fn apply_rotated_screen(
        &self,
        serial: &str,
        new_screen: ScreenSize,
        scale_factor: f64,
    ) {
        let info = {
            let mut guard = self.sessions.lock().await;
            let Some(active) = guard.get_mut(serial) else {
                return;
            };
            active.session.screen = new_screen;
            let next_video = video_size_for(new_screen, active.max_size);
            if let Ok(mut vs) = active.video_size.lock() {
                *vs = next_video;
            }
            active.rotation_armed.store(false, Ordering::SeqCst);
            (
                next_video,
                active.parent_hwnd.load(Ordering::SeqCst),
                active.child_hwnd.load(Ordering::SeqCst),
            )
        };

        let (next_video, parent_hwnd, child_hwnd) = info;
        #[cfg(target_os = "windows")]
        if parent_hwnd != 0 {
            let win_scale = self
                .settings
                .lock()
                .map(|s| s.get_window_scale())
                .unwrap_or(crate::settings::MirrorWindowScale::Medium);
            let (w, h) = window_fit_size(
                next_video.width,
                next_video.height,
                scale_factor,
                DEFAULT_WINDOW_MAX_HEIGHT,
                scale_ratio(win_scale),
            );
            embed_win::spawn_smooth_window_resize(
                parent_hwnd,
                scale_factor,
                w,
                h,
                child_hwnd,
                next_video,
            );
        }
        #[cfg(not(target_os = "windows"))]
        let _ = (next_video, parent_hwnd, child_hwnd, scale_factor);
    }

    /// 把投屏窗口恢复到当前设置比例对应的默认尺寸（不留黑边，Windows 60fps 平滑缩放）。
    pub async fn reset_window_size(&self, serial: &str, scale_factor: f64) {
        let info = {
            let guard = self.sessions.lock().await;
            let Some(active) = guard.get(serial) else {
                return;
            };
            let video = active
                .video_size
                .lock()
                .map(|v| *v)
                .unwrap_or(active.session.screen);
            (
                video,
                active.parent_hwnd.load(Ordering::SeqCst),
                active.child_hwnd.load(Ordering::SeqCst),
            )
        };
        let (video, parent_hwnd, child_hwnd) = info;
        #[cfg(target_os = "windows")]
        if parent_hwnd != 0 {
            let win_scale = self
                .settings
                .lock()
                .map(|s| s.get_window_scale())
                .unwrap_or(crate::settings::MirrorWindowScale::Medium);
            let (w, h) = window_fit_size(
                video.width,
                video.height,
                scale_factor,
                DEFAULT_WINDOW_MAX_HEIGHT,
                scale_ratio(win_scale),
            );
            embed_win::spawn_smooth_window_resize(
                parent_hwnd,
                scale_factor,
                w,
                h,
                child_hwnd,
                video,
            );
        }
        #[cfg(not(target_os = "windows"))]
        let _ = (video, parent_hwnd, child_hwnd, scale_factor);
    }

    pub async fn on_devices_changed(&self, changed: &[DeviceSession], removed: &[String]) {
        let mut gone: Vec<String> = removed.to_vec();
        for dev in changed {
            if dev.status != DeviceStatus::Device {
                gone.push(dev.serial.clone());
            }
        }
        for serial in gone {
            self.stop(&serial).await;
        }
    }

    pub async fn dispose_all(&self) {
        let serials: Vec<String> = {
            let guard = self.sessions.lock().await;
            guard.keys().cloned().collect()
        };
        for serial in serials {
            self.stop(&serial).await;
        }
    }
}

#[cfg(target_os = "windows")]
const MIN_TRUSTED_VIDEO_SIDE: u32 = 320;

#[cfg(target_os = "windows")]
async fn measure_stable_video_size(
    hwnd: isize,
    stop_rx: &mut watch::Receiver<bool>,
) -> Option<(u32, u32)> {
    let mut prev: Option<(u32, u32)> = None;
    for _ in 0..24 {
        if *stop_rx.borrow() || !embed_win::is_valid_window(hwnd) {
            return None;
        }
        if let Some((w, h)) = embed_win::get_window_size(hwnd) {
            if prev == Some((w, h)) && w >= MIN_TRUSTED_VIDEO_SIDE && h >= MIN_TRUSTED_VIDEO_SIDE {
                return Some((w, h));
            }
            prev = Some((w, h));
        }
        tokio::select! {
            _ = stop_rx.changed() => return None,
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
    embed_win::get_window_size(hwnd)
        .filter(|&(w, h)| w >= MIN_TRUSTED_VIDEO_SIDE && h >= MIN_TRUSTED_VIDEO_SIDE)
}

#[cfg(target_os = "windows")]
fn compute_host_embedded_rect(
    parent_hwnd: isize,
    scale_factor: f64,
    video_size: &Arc<Mutex<ScreenSize>>,
) -> crate::mirror::args::Rect {
    use windows_sys::Win32::Foundation::{HWND, RECT};
    use windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect;

    let mut cr = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let (cw, ch) = unsafe {
        if GetClientRect(parent_hwnd as HWND, &mut cr) != 0 {
            (
                (cr.right - cr.left).max(0) as u32,
                (cr.bottom - cr.top).max(0) as u32,
            )
        } else {
            (420, 780)
        }
    };
    let avail = available_rect(cw, ch, scale_factor);
    let vs = video_size
        .lock()
        .map(|v| *v)
        .unwrap_or(ScreenSize {
            width: 1080,
            height: 1920,
        });
    fit_rect(avail, vs.width, vs.height)
}
