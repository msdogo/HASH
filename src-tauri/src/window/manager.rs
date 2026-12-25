//! 窗口与系统托盘管理（对应原 `electron/main.ts` + `electron/window/controller.ts`）。
//!
//! 关键行为与 Electron 版保持一致：
//! - 主窗口点关闭 → 最小化到后台（退到托盘），只有托盘菜单「退出」真正退出；
//! - 设置窗口为独立子窗口（`label = "settings"`，加载 `#/settings`），单实例不重复创建；
//! - 最大化状态变化推送 `window:maximized-changed` 给对应窗口。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const SETTINGS_WINDOW_LABEL: &str = "settings";
pub const EVENT_WINDOW_MAXIMIZED_CHANGED: &str = "window:maximized-changed";

/// 把主窗口从最小化/隐藏状态恢复到前台。
pub fn restore_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

/// 打开或聚焦独立设置子窗口（`#/settings`）。
pub fn open_settings_window(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(SETTINGS_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(());
    }

    let builder = WebviewWindowBuilder::new(
        app,
        SETTINGS_WINDOW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .initialization_script("window.__HASH_WINDOW_ROUTE__ = '#/settings';")
    .title("设置")
    .inner_size(760.0, 620.0)
    .min_inner_size(560.0, 420.0)
    .background_color(tauri::window::Color(0xE9, 0xEC, 0xEE, 0xFF))
    .decorations(false)
    .maximizable(false)
    .resizable(true);

    let win = builder.build().map_err(|e| e.to_string())?;
    attach_maximize_listener(&win);
    Ok(())
}

/// 监听窗口尺寸变化，向该窗口推送 `window:maximized-changed`。
pub fn attach_maximize_listener(win: &WebviewWindow) {
    let win_clone = win.clone();
    let last_maximized = Arc::new(AtomicBool::new(win.is_maximized().unwrap_or(false)));
    win.on_window_event(move |event| {
        if let WindowEvent::Resized(_) = event {
            if let Ok(now) = win_clone.is_maximized() {
                let prev = last_maximized.swap(now, Ordering::Relaxed);
                if prev != now {
                    let _ = win_clone.emit(EVENT_WINDOW_MAXIMIZED_CHANGED, now);
                }
            }
        }
    });
}

/// 为主窗口挂载关闭拦截（关闭 = 最小化到后台；仅托盘「退出」真退出）与最大化状态推送。
pub fn attach_main_window_lifecycle(app: &AppHandle, is_quitting: Arc<AtomicBool>) {
    let Some(main_win) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    attach_maximize_listener(&main_win);

    let app_handle = app.clone();
    let win_clone = main_win.clone();
    main_win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            if !is_quitting.load(Ordering::SeqCst) {
                api.prevent_close();
                if let Some(settings_win) = app_handle.get_webview_window(SETTINGS_WINDOW_LABEL) {
                    let _ = settings_win.minimize();
                }
                let _ = win_clone.minimize();
            } else if let Some(settings_win) = app_handle.get_webview_window(SETTINGS_WINDOW_LABEL) {
                let _ = settings_win.close();
            }
        }
    });
}

/// 创建系统托盘（显示窗口 / 退出；左键点击恢复主窗口）。
pub fn setup_tray(app: &AppHandle, is_quitting: Arc<AtomicBool>) -> Result<(), tauri::Error> {
    let show_item = MenuItem::with_id(app, "tray-show", "显示主窗口", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "tray-quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &separator, &quit_item])?;

    let mut builder = TrayIconBuilder::new()
        .tooltip("HASH")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "tray-show" => restore_main_window(app),
            "tray-quit" => {
                is_quitting.store(true, Ordering::SeqCst);
                let app_clone = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(state) = app_clone.try_state::<crate::ipc::AppState>() {
                        state.mirror.dispose_all().await;
                    }
                    app_clone.exit(0);
                });
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                restore_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}
