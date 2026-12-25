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
#[cfg(target_os = "macos")]
const MAC_WINDOW_CORNER_RADIUS: f64 = 12.0;

/// macOS 无边框窗口原生圆角（`contentView.layer.cornerRadius + masksToBounds` + 透明背景 + 原生阴影）。
#[cfg(target_os = "macos")]
pub fn apply_rounded_corners(win: &WebviewWindow, radius: f64) {
    let Ok(raw_ptr) = win.ns_window() else {
        return;
    };
    let ns_win_ptr = raw_ptr as usize;
    if ns_win_ptr == 0 {
        return;
    }
    let _ = win.run_on_main_thread(move || unsafe {
        use objc2::runtime::{AnyObject, Bool};
        use objc2::{class, msg_send};

        let ns_win = ns_win_ptr as *mut AnyObject;
        let clear_color: *mut AnyObject = msg_send![class!(NSColor), clearColor];
        let _: () = msg_send![ns_win, setOpaque: Bool::NO];
        let _: () = msg_send![ns_win, setBackgroundColor: clear_color];
        let _: () = msg_send![ns_win, setHasShadow: Bool::YES];

        let content_view: *mut AnyObject = msg_send![ns_win, contentView];
        if !content_view.is_null() {
            let _: () = msg_send![content_view, setWantsLayer: Bool::YES];
            let layer: *mut AnyObject = msg_send![content_view, layer];
            if !layer.is_null() {
                let _: () = msg_send![layer, setCornerRadius: radius];
                let _: () = msg_send![layer, setMasksToBounds: Bool::from(radius > 0.0)];
            }
        }
        let _: () = msg_send![ns_win, invalidateShadow];
    });
}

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

/// Windows 11 无边框窗口原生圆角（`DwmSetWindowAttribute` `DWMWCP_ROUND` / `DWMWCP_DONOTROUND`）。
/// Windows 10 不支持该属性时会安全返回错误码并被忽略，不影响运行。
#[cfg(target_os = "windows")]
pub fn apply_rounded_corners(win: &WebviewWindow, rounded: bool) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWMWCP_ROUND,
    };
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let pref: u32 = if rounded {
        DWMWCP_ROUND as u32
    } else {
        DWMWCP_DONOTROUND as u32
    };
    unsafe {
        let _ = DwmSetWindowAttribute(
            raw_hwnd.0 as windows_sys::Win32::Foundation::HWND,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            (&pref as *const u32).cast(),
            core::mem::size_of::<u32>() as u32,
        );
    }
}

/// 监听窗口尺寸变化，向该窗口推送 `window:maximized-changed`，并在 macOS / Windows 11 上统一应用原生窗口圆角。
pub fn attach_maximize_listener(win: &WebviewWindow) {
    let initially_maximized = win.is_maximized().unwrap_or(false);
    #[cfg(target_os = "macos")]
    apply_rounded_corners(
        win,
        if initially_maximized {
            0.0
        } else {
            MAC_WINDOW_CORNER_RADIUS
        },
    );
    #[cfg(target_os = "windows")]
    apply_rounded_corners(win, !initially_maximized);

    let win_clone = win.clone();
    let last_maximized = Arc::new(AtomicBool::new(initially_maximized));
    win.on_window_event(move |event| {
        if let WindowEvent::Resized(_) = event {
            if let Ok(now) = win_clone.is_maximized() {
                let prev = last_maximized.swap(now, Ordering::Relaxed);
                if prev != now {
                    #[cfg(target_os = "macos")]
                    apply_rounded_corners(
                        &win_clone,
                        if now { 0.0 } else { MAC_WINDOW_CORNER_RADIUS },
                    );
                    #[cfg(target_os = "windows")]
                    apply_rounded_corners(&win_clone, !now);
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
