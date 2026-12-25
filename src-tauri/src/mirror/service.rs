//! 跨平台投屏会话编排与窗口管理（Phase 5 Stage 1：Windows 嵌入式 + macOS 独立窗口与控制面板）。
//!
//! 生命周期铁律：
//! 1. 一台设备最多一个会话，重复 `start` 幂等聚焦既有窗口并返回会话；
//! 2. scrcpy 子进程自然退出或崩溃 → 自动清理会话、关闭投屏窗口并推送 `mirror:changed`；
//! 3. 设备掉线 / 拔线 / 应用退出 → 自动杀进程并关闭全部投屏窗口，不留孤儿进程。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::watch;

use crate::adb::binary::AdbState;
use crate::adb::client::configure_background_command;
use crate::capture::service::sanitize_serial;
use crate::device::{screen_of, ScreenSize};
use crate::devices::manager::now_ms;
use crate::devices::{DeviceManager, DeviceSession, DeviceStatus};
use crate::error::{E_ADB_NOT_FOUND, E_MIRROR_START_FAILED, E_NO_SERIAL};
use crate::mirror::args::{
    build_scrcpy_args, classify_scrcpy_failure, make_token, mirror_title_of,
    parse_scrcpy_extra_args, reset_content_size, scale_ratio, video_size_for, window_fit_size,
    ScrcpyArgsConfig, DEFAULT_MAX_SIZE, DEFAULT_WINDOW_MAX_HEIGHT,
};
use crate::mirror::binary::locate_scrcpy;
use crate::settings::store::{MirrorOrientation, MirrorWindowSize};
use crate::settings::SettingsStore;
use crate::window::manager::attach_maximize_listener;

#[cfg(target_os = "windows")]
use crate::mirror::args::{available_rect, fit_rect, SCRCPY_WINDOW_PREFIX};
#[cfg(target_os = "windows")]
use crate::mirror::embed_win;

pub const EVENT_MIRROR_CHANGED: &str = "mirror:changed";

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
    window_label: String,
    stop_tx: watch::Sender<bool>,
    #[allow(dead_code)]
    child_hwnd: Arc<AtomicIsize>,
    video_size: Arc<Mutex<ScreenSize>>,
    #[allow(dead_code)]
    rotation_armed: Arc<AtomicBool>,
    programmatic_resize_until: Arc<AtomicU64>,
}

pub struct MirrorService {
    app: AppHandle,
    resource_dirs: Vec<PathBuf>,
    devices: Arc<Mutex<DeviceManager>>,
    adb_state: Arc<Mutex<AdbState>>,
    settings: Arc<Mutex<SettingsStore>>,
    sessions: tokio::sync::Mutex<HashMap<String, ActiveMirror>>,
}

impl MirrorService {
    pub fn new(
        app: AppHandle,
        resource_dirs: Vec<PathBuf>,
        devices: Arc<Mutex<DeviceManager>>,
        adb_state: Arc<Mutex<AdbState>>,
        settings: Arc<Mutex<SettingsStore>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            app,
            resource_dirs,
            devices,
            adb_state,
            settings,
            sessions: tokio::sync::Mutex::new(HashMap::new()),
        })
    }

    pub async fn list(&self) -> Vec<MirrorSession> {
        let guard = self.sessions.lock().await;
        let mut list: Vec<MirrorSession> = guard.values().map(|a| a.session.clone()).collect();
        list.sort_by_key(|s| s.started_at);
        list
    }

    pub async fn start(self: &Arc<Self>, serial: &str) -> Result<MirrorSession, &'static str> {
        // 幂等：已在投屏 → 聚焦既有窗口并直接返回会话
        {
            let guard = self.sessions.lock().await;
            if let Some(existing) = guard.get(serial) {
                if let Some(win) = self.app.get_webview_window(&existing.window_label) {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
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

        let (raw_extra, clipboard_ctrl, win_scale, saved_size) = {
            let guard = self.settings.lock().ok();
            let orientation = if screen.is_portrait() {
                MirrorOrientation::Portrait
            } else {
                MirrorOrientation::Landscape
            };
            match guard {
                Some(s) => (
                    s.get_scrcpy_args(),
                    s.get_clipboard_ctrl_shortcuts(),
                    s.get_window_scale(),
                    s.get_mirror_size(serial, orientation),
                ),
                None => (
                    String::new(),
                    true,
                    crate::settings::MirrorWindowScale::Medium,
                    None,
                ),
            }
        };

        let (extra_args, _) = parse_scrcpy_extra_args(&raw_extra);
        let embedded = cfg!(target_os = "windows");
        let argv = build_scrcpy_args(&ScrcpyArgsConfig {
            serial,
            token: &token,
            display_title: &title,
            max_size: DEFAULT_MAX_SIZE,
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
            title: title.clone(),
            screen,
        };

        let window_label = format!("mirror-{}", sanitize_serial(serial));
        let video_initial = video_size_for(screen, DEFAULT_MAX_SIZE);
        let video_size = Arc::new(Mutex::new(video_initial));
        let child_hwnd = Arc::new(AtomicIsize::new(0));
        let rotation_armed = Arc::new(AtomicBool::new(false));
        let programmatic_resize_until = Arc::new(AtomicU64::new(now_ms() + 1_200));
        let (stop_tx, mut stop_rx) = watch::channel(false);

        // 先打开 Tauri 投屏窗口（Windows = 宿主嵌入窗口；macOS = 侧边独立控制面板）
        self.open_mirror_window(
            &window_label,
            serial,
            &title,
            video_initial,
            win_scale,
            saved_size,
            Arc::clone(&child_hwnd),
            Arc::clone(&video_size),
            Arc::clone(&programmatic_resize_until),
        );

        {
            let mut guard = self.sessions.lock().await;
            guard.insert(
                serial.to_string(),
                ActiveMirror {
                    session: session.clone(),
                    window_label: window_label.clone(),
                    stop_tx,
                    child_hwnd: Arc::clone(&child_hwnd),
                    video_size: Arc::clone(&video_size),
                    rotation_armed: Arc::clone(&rotation_armed),
                    programmatic_resize_until: Arc::clone(&programmatic_resize_until),
                },
            );
        }

        let _ = self.app.emit(
            EVENT_MIRROR_CHANGED,
            MirrorEvent::Started {
                session: session.clone(),
            },
        );

        // Windows 下后台定位 scrcpy HWND，等首帧尺寸稳定后再嵌入客户区 + 维护 z 序与自动转屏跟随
        #[cfg(target_os = "windows")]
        {
            let svc_embed = Arc::clone(self);
            let app_embed = self.app.clone();
            let label_embed = window_label.clone();
            let serial_embed = serial.to_string();
            let adb_embed = adb.clone();
            let needle = format!("{}{}", SCRCPY_WINDOW_PREFIX, token);
            let child_hwnd_embed = Arc::clone(&child_hwnd);
            let video_size_embed = Arc::clone(&video_size);
            let rotation_embed = Arc::clone(&rotation_armed);
            let prog_resize_embed = Arc::clone(&programmatic_resize_until);
            let had_saved_size = saved_size.is_some();
            let mut stop_embed = stop_rx.clone();

            tauri::async_runtime::spawn(async move {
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

                // 关键：等待 scrcpy 首帧撑开并稳定（跳过 SDL 初始 256×256 占位窗口）
                if let Some((w, h)) =
                    measure_stable_video_size(scrcpy_hwnd, &mut stop_embed).await
                {
                    if let Ok(mut vs) = video_size_embed.lock() {
                        *vs = ScreenSize {
                            width: w,
                            height: h,
                        };
                    }
                    // 若用户没有手拉记忆尺寸，按实测视频尺寸再精修一次宿主窗口尺寸（消除四周黑边）
                    if !had_saved_size {
                        if let Some(win) = app_embed.get_webview_window(&label_embed) {
                            let scale = win.scale_factor().unwrap_or(1.0);
                            let max_h = monitor_max_height(&win, scale);
                            let (fit_w, fit_h) = window_fit_size(
                                w,
                                h,
                                scale,
                                max_h,
                                scale_ratio(win_scale),
                            );
                            prog_resize_embed.store(now_ms() + 800, Ordering::SeqCst);
                            let _ = win.set_size(LogicalSize::new(fit_w as f64, fit_h as f64));
                            tokio::time::sleep(Duration::from_millis(40)).await;
                        }
                    }
                }

                let Some(win) = app_embed.get_webview_window(&label_embed) else {
                    return;
                };
                let Ok(raw_parent) = win.hwnd() else {
                    return;
                };
                let parent_hwnd = raw_parent.0 as isize;
                let rect = compute_embedded_rect(&win, &video_size_embed);
                if embed_win::embed_child(parent_hwnd, scrcpy_hwnd, rect) {
                    child_hwnd_embed.store(scrcpy_hwnd, Ordering::SeqCst);
                    if embed_win::is_host_foreground(parent_hwnd) {
                        let _ = win.run_on_main_thread(move || {
                            embed_win::focus_embedded(scrcpy_hwnd);
                        });
                    }
                }

                // 轻量化看门狗：维护 z 序、几何自愈、键盘焦点自愈、每 1.5s 跟随设备横竖屏
                let mut tick: u32 = 0;
                loop {
                    tokio::select! {
                        _ = stop_embed.changed() => break,
                        _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                    }
                    if !embed_win::is_valid_window(scrcpy_hwnd) {
                        break;
                    }
                    embed_win::clear_topmost(parent_hwnd);
                    // 幂等清理已松开但卡死在 SDL3 内的 Ctrl/Alt/Shift（防止双指镜像触点与反向滑动）
                    embed_win::release_stuck_modifiers(scrcpy_hwnd, false);
                    if !rotation_embed.load(Ordering::Relaxed) {
                        if let Some(win) = app_embed.get_webview_window(&label_embed) {
                            let expected = compute_embedded_rect(&win, &video_size_embed);
                            if !embed_win::child_size_matches(scrcpy_hwnd, expected) {
                                embed_win::position_child(parent_hwnd, scrcpy_hwnd, expected);
                            } else {
                                embed_win::ensure_z_order_top(parent_hwnd, scrcpy_hwnd);
                            }
                            // 宿主在前台且画面可见但键盘焦点掉回 WebView2 时，自动交回给 scrcpy
                            if embed_win::is_host_foreground(parent_hwnd)
                                && embed_win::is_child_visible(scrcpy_hwnd)
                                && !embed_win::is_embedded_focused(scrcpy_hwnd)
                            {
                                let _ = win.run_on_main_thread(move || {
                                    embed_win::focus_embedded(scrcpy_hwnd);
                                });
                            }
                        }
                    }
                    tick = tick.wrapping_add(1);
                    if tick % 6 == 0 && !rotation_embed.load(Ordering::Relaxed) {
                        let cur_portrait = video_size_embed
                            .lock()
                            .map(|v| v.is_portrait())
                            .unwrap_or(true);
                        let probed = screen_of(&serial_embed, &adb_embed).await;
                        if probed.is_portrait() != cur_portrait {
                            svc_embed.apply_rotated_screen(&serial_embed, probed).await;
                        }
                    }
                }
            });
        }

        // 后台监控 scrcpy 子进程生命周期与 stderr
        let svc = Arc::clone(self);
        let serial_watch = serial.to_string();
        let label_watch = window_label.clone();
        let hwnd_watch = Arc::clone(&child_hwnd);
        tauri::async_runtime::spawn(async move {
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

            // 若仍存在会话（非主动 stop），则清理并通知前端
            let was_active = {
                let mut guard = svc.sessions.lock().await;
                guard.remove(&serial_watch).is_some()
            };
            if was_active {
                if let Some(win) = svc.app.get_webview_window(&label_watch) {
                    let _ = win.close();
                }
                if exited_code == Some(0) {
                    let _ = svc.app.emit(
                        EVENT_MIRROR_CHANGED,
                        MirrorEvent::Exited {
                            serial: serial_watch,
                            code: exited_code,
                        },
                    );
                } else {
                    let code = classify_scrcpy_failure(&stderr_text).to_string();
                    let _ = svc.app.emit(
                        EVENT_MIRROR_CHANGED,
                        MirrorEvent::Failed {
                            serial: serial_watch,
                            code,
                        },
                    );
                }
            }
        });

        Ok(session)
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
        if let Some(win) = self.app.get_webview_window(&active.window_label) {
            let _ = win.close();
        }
        let _ = self.app.emit(
            EVENT_MIRROR_CHANGED,
            MirrorEvent::Exited {
                serial: serial.to_string(),
                code: None,
            },
        );
    }

    pub async fn reset_size(&self, serial: &str) {
        let (label, video_size, prog_resize) = {
            let guard = self.sessions.lock().await;
            let Some(active) = guard.get(serial) else {
                return;
            };
            let vs = active
                .video_size
                .lock()
                .map(|v| *v)
                .unwrap_or(active.session.screen);
            (
                active.window_label.clone(),
                vs,
                Arc::clone(&active.programmatic_resize_until),
            )
        };

        let Some(win) = self.app.get_webview_window(&label) else {
            return;
        };
        let scale = win.scale_factor().unwrap_or(1.0);
        let Ok(phys) = win.inner_size() else {
            return;
        };
        let cur_w = (phys.width as f64 / scale).round() as u32;
        let cur_h = (phys.height as f64 / scale).round() as u32;
        if let Some((next_w, next_h)) =
            reset_content_size(video_size.width, video_size.height, cur_w, cur_h)
        {
            if let Ok(mut store) = self.settings.lock() {
                store.clear_mirror_size(serial);
            }
            prog_resize.store(now_ms() + 800, Ordering::SeqCst);
            let _ = win.set_size(LogicalSize::new(next_w as f64, next_h as f64));
        }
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

    /// 旋转完成后根据新屏幕尺寸更新嵌入窗口比例并恢复可见。
    pub async fn apply_rotated_screen(&self, serial: &str, new_screen: ScreenSize) {
        let info = {
            let mut guard = self.sessions.lock().await;
            let Some(active) = guard.get_mut(serial) else {
                return;
            };
            active.session.screen = new_screen;
            let next_video = video_size_for(new_screen, DEFAULT_MAX_SIZE);
            if let Ok(mut vs) = active.video_size.lock() {
                *vs = next_video;
            }
            active.rotation_armed.store(false, Ordering::SeqCst);
            (
                active.window_label.clone(),
                next_video,
                Arc::clone(&active.child_hwnd),
                Arc::clone(&active.programmatic_resize_until),
            )
        };

        let (label, next_video, child_hwnd, prog_resize) = info;
        if let Some(win) = self.app.get_webview_window(&label) {
            let scale = win.scale_factor().unwrap_or(1.0);
            let max_h = monitor_max_height(&win, scale);
            let win_scale = self
                .settings
                .lock()
                .map(|s| s.get_window_scale())
                .unwrap_or(crate::settings::MirrorWindowScale::Medium);
            let (w, h) = window_fit_size(
                next_video.width,
                next_video.height,
                scale,
                max_h,
                scale_ratio(win_scale),
            );
            prog_resize.store(now_ms() + 800, Ordering::SeqCst);
            let _ = win.set_size(LogicalSize::new(w as f64, h as f64));

            #[cfg(target_os = "windows")]
            {
                let h_child = child_hwnd.load(Ordering::SeqCst);
                if h_child != 0 {
                    if let Ok(raw_parent) = win.hwnd() {
                        let avail = available_rect(
                            (w as f64 * scale).round() as u32,
                            (h as f64 * scale).round() as u32,
                            scale,
                        );
                        let rect = fit_rect(avail, next_video.width, next_video.height);
                        embed_win::position_child(raw_parent.0 as isize, h_child, rect);
                        embed_win::set_child_visible(h_child, true);
                        if embed_win::is_host_foreground(raw_parent.0 as isize) {
                            let _ = win.run_on_main_thread(move || {
                                embed_win::focus_embedded(h_child);
                            });
                        }
                    }
                }
            }
            #[cfg(not(target_os = "windows"))]
            let _ = child_hwnd;
        }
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

    #[allow(clippy::too_many_arguments)]
    fn open_mirror_window(
        self: &Arc<Self>,
        label: &str,
        serial: &str,
        title: &str,
        video: ScreenSize,
        win_scale: crate::settings::MirrorWindowScale,
        saved_size: Option<MirrorWindowSize>,
        child_hwnd: Arc<AtomicIsize>,
        video_size: Arc<Mutex<ScreenSize>>,
        programmatic_resize_until: Arc<AtomicU64>,
    ) {
        if let Some(existing) = self.app.get_webview_window(label) {
            let _ = existing.show();
            let _ = existing.set_focus();
            return;
        }

        let main_scale = self
            .app
            .get_webview_window("main")
            .and_then(|w| w.scale_factor().ok())
            .unwrap_or(1.0);
        let main_max_h = self
            .app
            .get_webview_window("main")
            .map(|w| monitor_max_height(&w, main_scale))
            .unwrap_or(DEFAULT_WINDOW_MAX_HEIGHT);

        let (init_w, init_h, resizable) = if cfg!(target_os = "windows") {
            let (w, h) = match saved_size {
                Some(sz) => (sz.width, sz.height),
                None => window_fit_size(
                    video.width,
                    video.height,
                    main_scale,
                    main_max_h,
                    scale_ratio(win_scale),
                ),
            };
            (w as f64, h as f64, true)
        } else {
            // macOS：scrcpy 原生独立窗口展示画面，配套精巧悬浮控制面板承载全部侧边按键
            (260.0, 460.0, false)
        };

        let encoded = url_encode_component(serial);
        let init_script = format!("window.__HASH_WINDOW_ROUTE__ = '#/mirror/{}';", encoded);

        let Ok(win) = WebviewWindowBuilder::new(
            &self.app,
            label,
            WebviewUrl::App("index.html".into()),
        )
        .initialization_script(&init_script)
        .title(title)
        .inner_size(init_w, init_h)
        .min_inner_size(220.0, 320.0)
        .background_color(tauri::window::Color(0xE9, 0xEC, 0xEE, 0xFF))
        .decorations(false)
        .resizable(resizable)
        .build() else {
            return;
        };

        attach_maximize_listener(&win);

        // Windows 下必须在主 UI 线程安装 WM_SIZING 子类钩子（跨线程 SetWindowSubclass 会被系统拒绝）
        #[cfg(target_os = "windows")]
        if let Ok(raw_hwnd) = win.hwnd() {
            let parent_hwnd = raw_hwnd.0 as isize;
            let vs_hook = Arc::clone(&video_size);
            let hwnd_hook = Arc::clone(&child_hwnd);
            let _ = win.run_on_main_thread(move || {
                embed_win::install_aspect_lock(parent_hwnd, vs_hook, hwnd_hook);
            });
        }

        // 监听窗口关闭与尺寸变化：关闭即停投屏，缩放实时重排嵌入 HWND 并记录用户尺寸偏好
        let svc_close = Arc::clone(self);
        let serial_close = serial.to_string();
        let win_ref = win.clone();
        let settings_ref = Arc::clone(&self.settings);
        let serial_resize = serial.to_string();
        let video_ref = video_size;
        let hwnd_ref = child_hwnd;

        win.on_window_event(move |event| match event {
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => {
                let svc = Arc::clone(&svc_close);
                let s = serial_close.clone();
                tauri::async_runtime::spawn(async move {
                    svc.stop(&s).await;
                });
            }
            WindowEvent::Resized(new_size) => {
                #[cfg(target_os = "windows")]
                {
                    let h = hwnd_ref.load(Ordering::SeqCst);
                    if h != 0 {
                        if let Ok(raw_parent) = win_ref.hwnd() {
                            let scale = win_ref.scale_factor().unwrap_or(1.0);
                            let avail = available_rect(new_size.width, new_size.height, scale);
                            let vs = video_ref
                                .lock()
                                .map(|v| *v)
                                .unwrap_or(ScreenSize {
                                    width: 1080,
                                    height: 1920,
                                });
                            let rect = fit_rect(avail, vs.width, vs.height);
                            embed_win::position_child(raw_parent.0 as isize, h, rect);
                        }
                    }
                }
                #[cfg(not(target_os = "windows"))]
                let _ = &hwnd_ref;

                if cfg!(target_os = "windows")
                    && !win_ref.is_maximized().unwrap_or(false)
                    && now_ms() >= programmatic_resize_until.load(Ordering::Relaxed)
                    && new_size.width > 0
                    && new_size.height > 0
                {
                    let scale = win_ref.scale_factor().unwrap_or(1.0);
                    let dip_w = (new_size.width as f64 / scale).round() as u32;
                    let dip_h = (new_size.height as f64 / scale).round() as u32;
                    let orientation = video_ref
                        .lock()
                        .map(|v| {
                            if v.is_portrait() {
                                MirrorOrientation::Portrait
                            } else {
                                MirrorOrientation::Landscape
                            }
                        })
                        .unwrap_or(MirrorOrientation::Portrait);
                    if let Ok(mut store) = settings_ref.lock() {
                        store.set_mirror_size(
                            &serial_resize,
                            orientation,
                            MirrorWindowSize {
                                width: dip_w,
                                height: dip_h,
                            },
                        );
                    }
                }
            }
            _ => {}
        });
    }
}

#[cfg(target_os = "windows")]
const MIN_TRUSTED_VIDEO_SIDE: u32 = 320;

/// 等待 scrcpy 原生窗口从初始 256×256 占位尺寸撑开到真实视频尺寸并连续两次稳定。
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

fn monitor_max_height(win: &tauri::WebviewWindow, scale: f64) -> u32 {
    let s = if scale > 0.0 { scale } else { 1.0 };
    if let Ok(Some(mon)) = win.current_monitor() {
        let mon_h = (mon.size().height as f64 / s).round() as u32;
        if mon_h > 120 {
            return (mon_h - 80).min(DEFAULT_WINDOW_MAX_HEIGHT);
        }
    }
    DEFAULT_WINDOW_MAX_HEIGHT
}

#[cfg(target_os = "windows")]
fn compute_embedded_rect(
    win: &tauri::WebviewWindow,
    video_size: &Arc<Mutex<ScreenSize>>,
) -> crate::mirror::args::Rect {
    let scale = win.scale_factor().unwrap_or(1.0);
    let phys = win
        .inner_size()
        .unwrap_or(tauri::PhysicalSize::new(420, 780));
    let avail = available_rect(phys.width, phys.height, scale);
    let vs = video_size
        .lock()
        .map(|v| *v)
        .unwrap_or(ScreenSize {
            width: 1080,
            height: 1920,
        });
    fit_rect(avail, vs.width, vs.height)
}

fn url_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}
