//! HASH 纯 Rust 原生桌面应用入口（GPUI + DirectX/Metal，100% 零 WebView）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_state;
mod theme;
#[cfg(target_os = "windows")]
mod tray_win;
mod views;

use std::collections::HashMap;
use std::sync::Arc;

use gpui_kit::base::Root;
use gpui_kit::component::theme::{Theme, ThemeMode};
use gpui_kit::component::TitleBar;
use gpui_kit::*;
#[cfg(target_os = "windows")]
use hash_core::i18n::Lang;
use hash_core::CoreContext;

#[cfg(target_os = "windows")]
use raw_window_handle::{HasWindowHandle as _, RawWindowHandle};

use crate::app_state::HashGlobal;
use crate::views::main_window::MainView;

fn main() {
    #[cfg(target_os = "windows")]
    if !tray_win::ensure_single_instance() {
        return;
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to initialize Tokio runtime");

    let core = CoreContext::bootstrap(rt.handle().clone());
    let core_for_app = Arc::clone(&core);

    gpui_kit::application()
        .with_assets(gpui_kit::assets::AllAssets)
        .run(move |cx| {
            gpui_kit::init(cx);
            Theme::change(ThemeMode::Light, None, cx);

            cx.set_global(HashGlobal {
                core: Arc::clone(&core_for_app),
                settings_window: None,
                mirror_windows: HashMap::new(),
            });

            let bounds = Bounds::centered(None, size(px(1360.), px(860.)), cx);
            let mut options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                window_min_size: Some(size(px(1020.), px(640.))),
                window_decorations: Some(WindowDecorations::Client),
                ..TitleBar::window_options()
            };
            if let Some(ref mut tb) = options.titlebar {
                tb.title = Some("HASH".into());
            }

            let core_main = Arc::clone(&core_for_app);
            cx.open_window(options, move |window, cx| {
                window.set_window_title("HASH");

                #[cfg(target_os = "windows")]
                if let Ok(handle) = window.window_handle() {
                    if let RawWindowHandle::Win32(win32) = handle.as_raw() {
                        let main_hwnd = win32.hwnd.get();
                        let init_lang = core_main
                            .settings
                            .lock()
                            .map(|s| Lang::from_code(&s.get_language()))
                            .unwrap_or(Lang::Zh);
                        tray_win::start_tray(main_hwnd, init_lang);
                    }
                }

                let core_quit = Arc::clone(&core_main);
                window.on_window_should_close(cx, move |_win, cx| {
                    #[cfg(target_os = "windows")]
                    if !tray_win::is_quitting() {
                        // 与 1.0.0 一致：关闭主窗口隐藏到系统托盘，仅托盘「退出」真正退出
                        tray_win::hide_main_window_to_tray();
                        return false;
                    }

                    #[cfg(target_os = "windows")]
                    tray_win::shutdown_tray();

                    let c = Arc::clone(&core_quit);
                    core_quit.rt.block_on(async move {
                        c.mirror.dispose_all().await;
                    });
                    cx.quit();
                    true
                });

                let view = cx.new(|cx| MainView::new(Arc::clone(&core_main), window, cx));
                cx.new(|cx| Root::new(view, window, cx))
            })
            .detach();
        });

    #[cfg(target_os = "windows")]
    tray_win::shutdown_tray();

    // 确保退出前清理所有 scrcpy 进程
    rt.block_on(async move {
        core.mirror.dispose_all().await;
    });
}
