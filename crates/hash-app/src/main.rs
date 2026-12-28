//! HASH 纯 Rust 原生桌面应用入口（GPUI + DirectX/Metal，100% 零 WebView）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_state;
mod theme;
mod views;

use std::collections::HashMap;
use std::sync::Arc;

use gpui_kit::base::Root;
use gpui_kit::component::theme::{Theme, ThemeMode};
use gpui_kit::component::TitleBar;
use gpui_kit::*;
use hash_core::CoreContext;

use crate::app_state::HashGlobal;
use crate::views::main_window::MainView;

fn main() {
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
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                window_min_size: Some(size(px(1020.), px(640.))),
                window_decorations: Some(WindowDecorations::Client),
                ..TitleBar::window_options()
            };

            let core_main = Arc::clone(&core_for_app);
            cx.open_window(options, move |window, cx| {
                let core_quit = Arc::clone(&core_main);
                window.on_window_should_close(cx, move |_win, cx| {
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

    // 确保退出前清理所有 scrcpy 进程
    rt.block_on(async move {
        core.mirror.dispose_all().await;
    });
}
