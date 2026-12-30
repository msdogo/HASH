//! 全局共享状态与多窗口管理器（主窗口 / 设置窗口 / 多台设备投屏窗口）。

use std::collections::HashMap;
use std::sync::Arc;

use gpui_kit::base::Root;
use gpui_kit::component::TitleBar;
use gpui_kit::*;
use hash_core::i18n::Lang;
use hash_core::mirror::args::{
    scale_ratio, video_size_for, window_fit_size, DEFAULT_MAX_SIZE, DEFAULT_WINDOW_MAX_HEIGHT,
};
use hash_core::mirror::MirrorSession;
use hash_core::CoreContext;

use crate::views::mirror_window::MirrorView;
use crate::views::settings_window::SettingsView;

#[derive(Clone, Copy)]
pub enum WindowSlot {
    /// 窗口正在异步创建中，阻止并发重复打开
    Opening,
    /// 窗口已创建并持有有效句柄
    Open(WindowHandle<Root>),
}

pub struct HashGlobal {
    pub core: Arc<CoreContext>,
    pub settings_window: Option<WindowSlot>,
    pub mirror_windows: HashMap<String, WindowSlot>,
}

impl Global for HashGlobal {}

impl HashGlobal {
    pub fn core(cx: &App) -> Arc<CoreContext> {
        Arc::clone(&cx.global::<Self>().core)
    }
}

/// 打开或聚焦独立设置窗口（单实例）。
pub fn open_settings_window(cx: &mut App) {
    match cx.global::<HashGlobal>().settings_window {
        Some(WindowSlot::Opening) => return,
        Some(WindowSlot::Open(existing)) => {
            if existing
                .update(cx, |_, window, _| {
                    window.activate_window();
                })
                .is_ok()
            {
                return;
            }
            cx.global_mut::<HashGlobal>().settings_window = None;
        }
        None => {}
    }

    cx.global_mut::<HashGlobal>().settings_window = Some(WindowSlot::Opening);

    let core = HashGlobal::core(cx);
    let is_en = core
        .settings
        .lock()
        .map(|s| Lang::from_code(&s.get_language()) == Lang::En)
        .unwrap_or(false);
    let settings_title = if is_en { "HASH - Settings" } else { "HASH - 设置" };
    let bounds = Bounds::centered(None, size(px(760.), px(700.)), cx);
    let mut options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        window_min_size: Some(size(px(580.), px(460.))),
        window_decorations: Some(WindowDecorations::Client),
        ..TitleBar::window_options()
    };
    if let Some(ref mut tb) = options.titlebar {
        tb.title = Some(settings_title.into());
    }

    let task = cx.open_window(options, move |window, cx| {
        window.set_window_title(settings_title);
        #[cfg(target_os = "windows")]
        if let Ok(handle) = raw_window_handle::HasWindowHandle::window_handle(window) {
            if let raw_window_handle::RawWindowHandle::Win32(win32) = handle.as_raw() {
                crate::tray_win::apply_window_icon(win32.hwnd.get());
            }
        }
        let view = cx.new(|cx| SettingsView::new(Arc::clone(&core), window, cx));
        cx.new(|cx| Root::new(view, window, cx))
    });
    cx.spawn(async move |cx| match task.await {
        Ok(handle) => {
            cx.update(|cx| {
                let slot = &mut cx.global_mut::<HashGlobal>().settings_window;
                if matches!(slot, Some(WindowSlot::Opening)) {
                    *slot = Some(WindowSlot::Open(handle));
                } else {
                    let _ = handle.update(cx, |_, window, _| {
                        window.remove_window();
                    });
                }
            });
        }
        Err(_) => {
            cx.update(|cx| {
                let slot = &mut cx.global_mut::<HashGlobal>().settings_window;
                if matches!(slot, Some(WindowSlot::Opening)) {
                    *slot = None;
                }
            });
        }
    })
    .detach();
}

/// 如果该设备的投屏窗口已打开或正在打开，则聚焦（或等待其打开）并返回 `true`。
pub fn focus_mirror_window(serial: &str, cx: &mut App) -> bool {
    match cx.global::<HashGlobal>().mirror_windows.get(serial).copied() {
        Some(WindowSlot::Opening) => true,
        Some(WindowSlot::Open(existing)) => {
            if existing
                .update(cx, |_, window, _| {
                    window.activate_window();
                })
                .is_ok()
            {
                true
            } else {
                cx.global_mut::<HashGlobal>().mirror_windows.remove(serial);
                false
            }
        }
        None => false,
    }
}

/// 为指定投屏会话打开或聚焦独立原生 GPUI 投屏窗口（按设备单实例）。
pub fn open_mirror_window(session: MirrorSession, cx: &mut App) {
    let serial = session.serial.clone();
    if focus_mirror_window(&serial, cx) {
        return;
    }

    // 同步占位，避免 cx.open_window 异步完成前被重复调用（如事件总线 + start_mirror 并发或连点）
    cx.global_mut::<HashGlobal>()
        .mirror_windows
        .insert(serial.clone(), WindowSlot::Opening);

    let core = HashGlobal::core(cx);
    let (win_w, win_h) = if cfg!(target_os = "windows") {
        let (win_scale, max_size) = core
            .settings
            .lock()
            .map(|s| (s.get_window_scale(), s.get_mirror_max_size()))
            .unwrap_or((
                hash_core::settings::MirrorWindowScale::Medium,
                DEFAULT_MAX_SIZE,
            ));
        let video = video_size_for(session.screen, max_size);
        let (w, h) = window_fit_size(
            video.width,
            video.height,
            1.0,
            DEFAULT_WINDOW_MAX_HEIGHT,
            scale_ratio(win_scale),
        );
        (w as f32, h as f32)
    } else {
        (260.0, 480.0)
    };

    let mirror_title = session.title.clone();
    let bounds = Bounds::centered(None, size(px(win_w), px(win_h)), cx);
    let mut options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        window_min_size: Some(size(px(220.), px(320.))),
        window_decorations: Some(WindowDecorations::Client),
        ..TitleBar::window_options()
    };
    if let Some(ref mut tb) = options.titlebar {
        tb.title = Some(mirror_title.clone().into());
    }

    let task = cx.open_window(options, move |window, cx| {
        window.set_window_title(&mirror_title);
        let view = cx.new(|cx| MirrorView::new(Arc::clone(&core), session, window, cx));
        cx.new(|cx| Root::new(view, window, cx))
    });
    cx.spawn(async move |cx| match task.await {
        Ok(handle) => {
            cx.update(|cx| {
                let slots = &mut cx.global_mut::<HashGlobal>().mirror_windows;
                if matches!(slots.get(&serial), Some(WindowSlot::Opening)) {
                    slots.insert(serial, WindowSlot::Open(handle));
                } else {
                    // 窗口创建期间会话已结束或被主动关闭，立即销毁多余窗口
                    let _ = handle.update(cx, |_, window, _| {
                        window.remove_window();
                    });
                }
            });
        }
        Err(_) => {
            cx.update(|cx| {
                let slots = &mut cx.global_mut::<HashGlobal>().mirror_windows;
                if matches!(slots.get(&serial), Some(WindowSlot::Opening)) {
                    slots.remove(&serial);
                }
            });
        }
    })
    .detach();
}

/// 关闭某台设备的投屏窗口（会话结束或设备掉线时调用）。
pub fn close_mirror_window(serial: &str, cx: &mut App) {
    if let Some(WindowSlot::Open(handle)) =
        cx.global_mut::<HashGlobal>().mirror_windows.remove(serial)
    {
        let _ = handle.update(cx, |_, window, _| {
            window.remove_window();
        });
    }
}
