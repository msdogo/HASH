//! 全局共享状态与多窗口管理器（主窗口 / 设置窗口 / 多台设备投屏窗口）。

use std::collections::HashMap;
use std::sync::Arc;

use gpui_kit::base::Root;
use gpui_kit::component::TitleBar;
use gpui_kit::*;
use hash_core::mirror::args::{
    scale_ratio, video_size_for, window_fit_size, DEFAULT_MAX_SIZE, DEFAULT_WINDOW_MAX_HEIGHT,
};
use hash_core::mirror::MirrorSession;
use hash_core::CoreContext;

use crate::views::mirror_window::MirrorView;
use crate::views::settings_window::SettingsView;

pub struct HashGlobal {
    pub core: Arc<CoreContext>,
    pub settings_window: Option<WindowHandle<Root>>,
    pub mirror_windows: HashMap<String, WindowHandle<Root>>,
}

impl Global for HashGlobal {}

impl HashGlobal {
    pub fn core(cx: &App) -> Arc<CoreContext> {
        Arc::clone(&cx.global::<Self>().core)
    }
}

/// 打开或聚焦独立设置窗口（单实例）。
pub fn open_settings_window(cx: &mut App) {
    if let Some(existing) = cx.global::<HashGlobal>().settings_window {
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

    let core = HashGlobal::core(cx);
    let bounds = Bounds::centered(None, size(px(760.), px(700.)), cx);
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        window_min_size: Some(size(px(580.), px(460.))),
        window_decorations: Some(WindowDecorations::Client),
        ..TitleBar::window_options()
    };

    let task = cx.open_window(options, move |window, cx| {
        let view = cx.new(|cx| SettingsView::new(Arc::clone(&core), window, cx));
        cx.new(|cx| Root::new(view, window, cx))
    });
    cx.spawn(async move |cx| {
        if let Ok(handle) = task.await {
            let _ = cx.update(|cx| {
                cx.global_mut::<HashGlobal>().settings_window = Some(handle);
            });
        }
    })
    .detach();
}

/// 为指定投屏会话打开或聚焦独立原生 GPUI 投屏窗口。
pub fn open_mirror_window(session: MirrorSession, cx: &mut App) {
    let serial = session.serial.clone();
    if let Some(existing) = cx
        .global::<HashGlobal>()
        .mirror_windows
        .get(&serial)
        .copied()
    {
        if existing
            .update(cx, |_, window, _| {
                window.activate_window();
            })
            .is_ok()
        {
            return;
        }
        cx.global_mut::<HashGlobal>().mirror_windows.remove(&serial);
    }

    let core = HashGlobal::core(cx);
    let (win_w, win_h) = if cfg!(target_os = "windows") {
        let win_scale = core
            .settings
            .lock()
            .map(|s| s.get_window_scale())
            .unwrap_or(hash_core::settings::MirrorWindowScale::Medium);
        let video = video_size_for(session.screen, DEFAULT_MAX_SIZE);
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

    let bounds = Bounds::centered(None, size(px(win_w), px(win_h)), cx);
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        window_min_size: Some(size(px(220.), px(320.))),
        window_decorations: Some(WindowDecorations::Client),
        ..TitleBar::window_options()
    };

    let task = cx.open_window(options, move |window, cx| {
        let view = cx.new(|cx| MirrorView::new(Arc::clone(&core), session, window, cx));
        cx.new(|cx| Root::new(view, window, cx))
    });
    cx.spawn(async move |cx| {
        if let Ok(handle) = task.await {
            let _ = cx.update(|cx| {
                cx.global_mut::<HashGlobal>()
                    .mirror_windows
                    .insert(serial, handle);
            });
        }
    })
    .detach();
}

/// 关闭某台设备的投屏窗口（会话结束或设备掉线时调用）。
pub fn close_mirror_window(serial: &str, cx: &mut App) {
    if let Some(handle) = cx.global_mut::<HashGlobal>().mirror_windows.remove(serial) {
        let _ = handle.update(cx, |_, window, _| {
            window.remove_window();
        });
    }
}
