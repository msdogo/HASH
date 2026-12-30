//! Windows 原生系统托盘与主窗口图标管理（零外部依赖，直接使用 Win32 `Shell_NotifyIconW`）。
//!
//! 行为与 1.0.0 版本完全一致：
//! - 托盘图标使用内置 `resources/icon.ico`（winresource 编译为资源 ID 1），提示文本为 `HASH`；
//! - 左键单击/双击托盘图标：恢复并置前主窗口；
//! - 右键托盘图标：弹出原生菜单「显示主窗口」/「退出」；
//! - 点击主窗口关闭按钮：隐藏到托盘，仅托盘「退出」触发真正退出并清理所有投屏进程。

#![cfg(target_os = "windows")]

use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU8, Ordering};

use hash_core::i18n::Lang;
use windows_sys::Win32::Foundation::{
    GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND, LPARAM, LRESULT, POINT, WPARAM,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DestroyWindow,
    DispatchMessageW, FindWindowW, GetCursorPos, GetMessageW, LoadIconW, LoadImageW, PostMessageW,
    PostQuitMessage, RegisterClassW, RegisterWindowMessageW, SendMessageW, SetForegroundWindow,
    ShowWindow, TrackPopupMenu, TranslateMessage, CW_USEDEFAULT, HICON, ICON_BIG, ICON_SMALL,
    IDI_APPLICATION, IMAGE_ICON, LR_DEFAULTSIZE, LR_SHARED, MF_SEPARATOR, MF_STRING, MSG, SW_HIDE,
    SW_RESTORE, SW_SHOW, TPM_BOTTOMALIGN, TPM_LEFTALIGN, TPM_RIGHTBUTTON, WM_APP, WM_CLOSE,
    WM_COMMAND, WM_CONTEXTMENU, WM_DESTROY, WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_RBUTTONUP,
    WM_SETICON, WNDCLASSW,
};

const WM_TRAY_CALLBACK: u32 = WM_APP + 42;
const WM_TRAY_SHUTDOWN: u32 = WM_APP + 43;
const WM_TRAY_ACTIVATE_MAIN: u32 = WM_APP + 44;
const TRAY_UID: u32 = 1;
const CMD_SHOW: usize = 1001;
const CMD_QUIT: usize = 1002;
const TRAY_CLASS_NAME: &str = "HashNativeTrayWindowClass";
const SINGLE_INSTANCE_MUTEX: &str = "Local\\HASH_PureRust_SingleInstance_v2";

static MAIN_HWND: AtomicIsize = AtomicIsize::new(0);
static TRAY_HWND: AtomicIsize = AtomicIsize::new(0);
static TRAY_STARTED: AtomicBool = AtomicBool::new(false);
static IS_QUITTING: AtomicBool = AtomicBool::new(false);
static TRAY_LANG_EN: AtomicU8 = AtomicU8::new(0);
static WM_TASKBAR_CREATED: AtomicU32 = AtomicU32::new(0);
static INSTANCE_MUTEX: AtomicIsize = AtomicIsize::new(0);

fn wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 进程级单实例检查：若已有 HASH 实例运行（包括藏在托盘中），向其托盘消息窗发送唤起消息并返回 `false`。
pub fn ensure_single_instance() -> bool {
    unsafe {
        let name = wide_null(SINGLE_INSTANCE_MUTEX);
        let handle: HANDLE = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        if !handle.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
            let cls = wide_null(TRAY_CLASS_NAME);
            let existing_tray = FindWindowW(cls.as_ptr(), std::ptr::null());
            if !existing_tray.is_null() {
                PostMessageW(existing_tray, WM_TRAY_ACTIVATE_MAIN, 0, 0);
            }
            return false;
        }
        INSTANCE_MUTEX.store(handle as isize, Ordering::SeqCst);
        true
    }
}

/// 更新托盘右键菜单语言（与设置页语言同步）。
pub fn set_lang(lang: Lang) {
    TRAY_LANG_EN.store(if lang == Lang::En { 1 } else { 0 }, Ordering::Relaxed);
}

unsafe fn load_app_icon(size: i32) -> HICON {
    let hinst = GetModuleHandleW(std::ptr::null());
    // winresource 编译的默认主图标资源 ID 为 1（等同于 Win32 MAKEINTRESOURCEW(1)）。
    // 注意：不能使用 std::ptr::dangling::<u16>()，其地址等于对齐值 2，会被当成资源 ID 2。
    let icon = LoadImageW(
        hinst,
        std::ptr::without_provenance::<u16>(1),
        IMAGE_ICON,
        size,
        size,
        LR_SHARED | if size == 0 { LR_DEFAULTSIZE } else { 0 },
    ) as HICON;
    if !icon.is_null() {
        icon
    } else {
        LoadIconW(std::ptr::null_mut(), IDI_APPLICATION)
    }
}

/// 为原生 Win32 窗口设置任务栏 / Alt-Tab 大图标与小图标。
pub fn apply_window_icon(hwnd: isize) {
    if hwnd == 0 {
        return;
    }
    unsafe {
        let h = hwnd as HWND;
        let big = load_app_icon(32);
        let small = load_app_icon(16);
        if !big.is_null() {
            SendMessageW(h, WM_SETICON, ICON_BIG as WPARAM, big as LPARAM);
        }
        if !small.is_null() {
            SendMessageW(h, WM_SETICON, ICON_SMALL as WPARAM, small as LPARAM);
        }
    }
}

/// 恢复并置前主窗口。
pub fn restore_main_window() {
    let raw = MAIN_HWND.load(Ordering::SeqCst);
    if raw == 0 {
        return;
    }
    unsafe {
        let h = raw as HWND;
        ShowWindow(h, SW_SHOW);
        ShowWindow(h, SW_RESTORE);
        SetForegroundWindow(h);
    }
}

/// 隐藏主窗口到系统托盘。
pub fn hide_main_window_to_tray() {
    let raw = MAIN_HWND.load(Ordering::SeqCst);
    if raw == 0 {
        return;
    }
    unsafe {
        ShowWindow(raw as HWND, SW_HIDE);
    }
}

/// 是否已由托盘「退出」触发真正退出。
pub fn is_quitting() -> bool {
    IS_QUITTING.load(Ordering::SeqCst)
}

/// 移除托盘图标并停止后台托盘消息循环。
pub fn shutdown_tray() {
    let tray = TRAY_HWND.swap(0, Ordering::SeqCst);
    if tray != 0 {
        unsafe {
            PostMessageW(tray as HWND, WM_TRAY_SHUTDOWN, 0, 0);
        }
    }
}

/// 启动 Windows 系统托盘线程（幂等：仅启动一次）。
pub fn start_tray(main_hwnd: isize, lang: Lang) {
    MAIN_HWND.store(main_hwnd, Ordering::SeqCst);
    set_lang(lang);
    apply_window_icon(main_hwnd);

    if TRAY_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }

    std::thread::Builder::new()
        .name("hash-win-tray".to_string())
        .spawn(move || unsafe {
            run_tray_loop();
        })
        .ok();
}

unsafe fn add_notify_icon(hwnd: HWND) {
    let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = TRAY_UID;
    nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    nid.uCallbackMessage = WM_TRAY_CALLBACK;
    nid.hIcon = load_app_icon(16);
    let tip = wide_null("HASH");
    let copy_len = tip.len().min(nid.szTip.len());
    nid.szTip[..copy_len].copy_from_slice(&tip[..copy_len]);
    Shell_NotifyIconW(NIM_ADD, &nid);
}

unsafe fn show_tray_menu(tray_hwnd: HWND) {
    let menu = CreatePopupMenu();
    if menu.is_null() {
        return;
    }
    let is_en = TRAY_LANG_EN.load(Ordering::Relaxed) != 0;
    let show_text = wide_null(if is_en { "Show Main Window" } else { "显示主窗口" });
    let quit_text = wide_null(if is_en { "Quit" } else { "退出" });
    AppendMenuW(menu, MF_STRING, CMD_SHOW, show_text.as_ptr());
    AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
    AppendMenuW(menu, MF_STRING, CMD_QUIT, quit_text.as_ptr());

    let mut pt = POINT { x: 0, y: 0 };
    GetCursorPos(&mut pt);
    // Win32 规范：弹出托盘菜单前需将隐藏消息窗口置前，点击菜单外才能自动收起
    SetForegroundWindow(tray_hwnd);
    TrackPopupMenu(
        menu,
        TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RIGHTBUTTON,
        pt.x,
        pt.y,
        0,
        tray_hwnd,
        std::ptr::null(),
    );
    DestroyMenu(menu);
}

unsafe extern "system" fn tray_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let taskbar_created = WM_TASKBAR_CREATED.load(Ordering::Relaxed);
    if taskbar_created != 0 && msg == taskbar_created {
        // Explorer 重启后自动重新注册托盘图标，避免藏于托盘的窗口失联
        add_notify_icon(hwnd);
        return 0;
    }

    match msg {
        WM_TRAY_ACTIVATE_MAIN => {
            restore_main_window();
            0
        }
        WM_TRAY_CALLBACK => {
            let ev = (lparam & 0xFFFF) as u32;
            match ev {
                WM_LBUTTONUP | WM_LBUTTONDBLCLK => {
                    restore_main_window();
                }
                WM_RBUTTONUP | WM_CONTEXTMENU => {
                    show_tray_menu(hwnd);
                }
                _ => {}
            }
            0
        }
        WM_COMMAND => {
            let cmd = wparam & 0xFFFF;
            match cmd {
                CMD_SHOW => restore_main_window(),
                CMD_QUIT => {
                    IS_QUITTING.store(true, Ordering::SeqCst);
                    remove_notify_icon(hwnd);
                    let main = MAIN_HWND.load(Ordering::SeqCst);
                    if main != 0 {
                        // 先确保窗口可见再投递 WM_CLOSE，保证 GPUI 事件循环立即处理退出
                        ShowWindow(main as HWND, SW_SHOW);
                        PostMessageW(main as HWND, WM_CLOSE, 0, 0);
                    }
                    DestroyWindow(hwnd);
                }
                _ => {}
            }
            0
        }
        WM_TRAY_SHUTDOWN => {
            remove_notify_icon(hwnd);
            DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            remove_notify_icon(hwnd);
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

unsafe fn remove_notify_icon(hwnd: HWND) {
    let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = TRAY_UID;
    Shell_NotifyIconW(NIM_DELETE, &nid);
}

unsafe fn run_tray_loop() {
    let hinst = GetModuleHandleW(std::ptr::null());
    let class_name = wide_null(TRAY_CLASS_NAME);
    let taskbar_msg_name = wide_null("TaskbarCreated");
    WM_TASKBAR_CREATED.store(
        RegisterWindowMessageW(taskbar_msg_name.as_ptr()),
        Ordering::Relaxed,
    );

    let wc = WNDCLASSW {
        style: 0,
        lpfnWndProc: Some(tray_wnd_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: hinst,
        hIcon: std::ptr::null_mut(),
        hCursor: std::ptr::null_mut(),
        hbrBackground: std::ptr::null_mut(),
        lpszMenuName: std::ptr::null(),
        lpszClassName: class_name.as_ptr(),
    };
    RegisterClassW(&wc);

    let title = wide_null("HASH Tray");
    let hwnd = CreateWindowExW(
        0,
        class_name.as_ptr(),
        title.as_ptr(),
        0,
        CW_USEDEFAULT,
        CW_USEDEFAULT,
        0,
        0,
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        hinst,
        std::ptr::null(),
    );
    if hwnd.is_null() {
        return;
    }
    TRAY_HWND.store(hwnd as isize, Ordering::SeqCst);
    add_notify_icon(hwnd);

    let mut msg: MSG = std::mem::zeroed();
    while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    TRAY_HWND.store(0, Ordering::SeqCst);
}
