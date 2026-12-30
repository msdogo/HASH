//! Windows 平台 scrcpy 原生 HWND 嵌入模块（基于 `windows-sys` 零开销 Win32 FFI）。
//!
//! 严格遵循原 Electron 版实机验证过的 Win32 嵌入红线：
//! 1. 先改 `GWL_STYLE`：去掉 `WS_POPUP | WS_CAPTION | WS_THICKFRAME`，加上 `WS_CHILD`；
//! 2. 再 `SetParent(child, parent)` 并校验 `GetParent(child) == parent`；
//! 3. `SetWindowPos(..., SWP_FRAMECHANGED)` + `MoveWindow` + `ShowWindow(SW_SHOW)`；
//! 4. 定期/resize 后把 `child` 提到父窗口可见子窗口 z 序最顶（防止 WebView2 压住鼠标事件）。

use std::collections::HashMap;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, GetFocus, SetFocus};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClientRect, GetForegroundWindow, GetGUIThreadInfo, GetParent, GetWindow,
    GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsWindow,
    IsWindowVisible, MoveWindow, PostMessageW, SetParent, SetWindowLongPtrW, SetWindowPos,
    ShowWindow, GUITHREADINFO, GWL_EXSTYLE, GWL_STYLE, GW_CHILD, GW_HWNDNEXT, HWND_NOTOPMOST,
    HWND_TOP, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
    SWP_NOZORDER, SW_HIDE, SW_SHOW, WA_INACTIVE, WM_ACTIVATE, WM_EXITSIZEMOVE, WM_KEYUP,
    WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_NCDESTROY, WM_PARENTNOTIFY, WM_RBUTTONDOWN, WM_SETFOCUS,
    WM_SIZE, WM_SIZING, WM_XBUTTONDOWN, WS_CAPTION, WS_CHILD, WS_EX_TOPMOST, WS_POPUP,
    WS_THICKFRAME,
};

use crate::device::ScreenSize;
use crate::mirror::args::{
    available_rect, fit_rect, lock_aspect_edges, Rect, ResizeEdge, WindowEdges,
};

struct SearchCtx {
    needle: String,
    found: isize,
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam as *mut SearchCtx);
    let mut buf = [0u16; 512];
    let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
    if len > 0 {
        let title = OsString::from_wide(&buf[..len as usize])
            .to_string_lossy()
            .into_owned();
        if title.contains(&ctx.needle) {
            ctx.found = hwnd as isize;
            return 0; // stop enumerating
        }
    }
    1
}

/// 按窗口标题子串查找 scrcpy 顶层窗口句柄。
pub fn find_window_by_title(needle: &str) -> Option<isize> {
    let mut ctx = SearchCtx {
        needle: needle.to_string(),
        found: 0,
    };
    unsafe {
        EnumWindows(Some(enum_windows_proc), (&mut ctx as *mut SearchCtx) as LPARAM);
    }
    if ctx.found != 0 {
        Some(ctx.found)
    } else {
        None
    }
}

pub fn get_window_size(hwnd: isize) -> Option<(u32, u32)> {
    if hwnd == 0 {
        return None;
    }
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let ok = unsafe { GetWindowRect(hwnd as HWND, &mut rect) };
    if ok == 0 {
        return None;
    }
    let w = (rect.right - rect.left).max(0) as u32;
    let h = (rect.bottom - rect.top).max(0) as u32;
    if w > 0 && h > 0 {
        Some((w, h))
    } else {
        None
    }
}

pub fn is_valid_window(hwnd: isize) -> bool {
    hwnd != 0 && unsafe { IsWindow(hwnd as HWND) != 0 }
}

/// 核对子窗口当前尺寸是否与期望矩形一致（容差 2px，过滤 DPI 取整抖动）。
pub fn child_size_matches(child_hwnd: isize, expected: Rect) -> bool {
    match get_window_size(child_hwnd) {
        Some((w, h)) => {
            w.abs_diff(expected.width) <= 2 && h.abs_diff(expected.height) <= 2
        }
        None => false,
    }
}

/// 把 scrcpy 窗口嵌入到宿主 Tauri 窗口客户区。
pub fn embed_child(parent_hwnd: isize, child_hwnd: isize, rect: Rect) -> bool {
    if parent_hwnd == 0 || child_hwnd == 0 {
        return false;
    }
    unsafe {
        let parent = parent_hwnd as HWND;
        let child = child_hwnd as HWND;
        if IsWindow(parent) == 0 || IsWindow(child) == 0 {
            return false;
        }

        // ① 样式改 WS_CHILD（去掉 WS_POPUP / WS_CAPTION / WS_THICKFRAME）
        let style = GetWindowLongPtrW(child, GWL_STYLE) as u32;
        let next_style = (style & !(WS_POPUP | WS_CAPTION | WS_THICKFRAME)) | WS_CHILD;
        SetWindowLongPtrW(child, GWL_STYLE, next_style as isize);

        // ② SetParent 并核验 GetParent
        SetParent(child, parent);
        if GetParent(child) != parent {
            return false;
        }

        // ③ 刷新样式框架 + 摆位 + 显示 + 提 z 序
        SetWindowPos(
            child,
            HWND_TOP,
            rect.x,
            rect.y,
            rect.width as i32,
            rect.height as i32,
            SWP_FRAMECHANGED | SWP_NOACTIVATE,
        );
        MoveWindow(
            child,
            rect.x,
            rect.y,
            rect.width as i32,
            rect.height as i32,
            1,
        );
        ShowWindow(child, SW_SHOW);
        clear_topmost(parent_hwnd);
        true
    }
}

pub fn position_child(parent_hwnd: isize, child_hwnd: isize, rect: Rect) {
    if child_hwnd == 0 {
        return;
    }
    unsafe {
        let child = child_hwnd as HWND;
        if IsWindow(child) == 0 {
            return;
        }
        MoveWindow(
            child,
            rect.x,
            rect.y,
            rect.width as i32,
            rect.height as i32,
            1,
        );
    }
    ensure_z_order_top(parent_hwnd, child_hwnd);
}

pub fn set_child_visible(child_hwnd: isize, visible: bool) {
    if child_hwnd == 0 {
        return;
    }
    unsafe {
        let child = child_hwnd as HWND;
        if IsWindow(child) != 0 {
            ShowWindow(child, if visible { SW_SHOW } else { SW_HIDE });
        }
    }
}

/// 若宿主窗口里有其他可见子窗口（如 WebView2 Chrome_WidgetWin）跑到了 scrcpy 之上，把 scrcpy 提回最顶。
pub fn ensure_z_order_top(parent_hwnd: isize, child_hwnd: isize) {
    if parent_hwnd == 0 || child_hwnd == 0 {
        return;
    }
    unsafe {
        let parent = parent_hwnd as HWND;
        let child = child_hwnd as HWND;
        if IsWindow(parent) == 0 || IsWindow(child) == 0 || IsWindowVisible(child) == 0 {
            return;
        }
        let mut cursor = GetWindow(parent, GW_CHILD);
        let mut first_visible: HWND = std::ptr::null_mut();
        let mut found_child = false;
        while !cursor.is_null() {
            if IsWindowVisible(cursor) != 0 {
                if first_visible.is_null() {
                    first_visible = cursor;
                }
                if cursor == child {
                    found_child = true;
                    break;
                }
            }
            cursor = GetWindow(cursor, GW_HWNDNEXT);
        }
        if found_child && first_visible != child {
            SetWindowPos(
                child,
                HWND_TOP,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
            );
        }
    }
}

pub fn clear_topmost(hwnd: isize) {
    if hwnd == 0 {
        return;
    }
    unsafe {
        let h = hwnd as HWND;
        if IsWindow(h) == 0 {
            return;
        }
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32;
        if (ex & WS_EX_TOPMOST) != 0 {
            SetWindowPos(
                h,
                HWND_NOTOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }
}

pub fn detach_child(child_hwnd: isize) {
    if child_hwnd == 0 {
        return;
    }
    unsafe {
        let child = child_hwnd as HWND;
        if IsWindow(child) != 0 {
            ShowWindow(child, SW_HIDE);
            SetParent(child, std::ptr::null_mut());
        }
    }
}

/// 宿主投屏窗口当前是否处于系统前台（绝不在用户在其他软件打字时抢焦点）。
pub fn is_host_foreground(parent_hwnd: isize) -> bool {
    if parent_hwnd == 0 {
        return false;
    }
    unsafe { GetForegroundWindow() == parent_hwnd as HWND }
}

/// 嵌入的 scrcpy 子窗口当前是否可见。
pub fn is_child_visible(child_hwnd: isize) -> bool {
    child_hwnd != 0 && unsafe { IsWindowVisible(child_hwnd as HWND) != 0 }
}

/// 通过 `GetGUIThreadInfo` 实测键盘焦点当前是否确实落在 `scrcpy` 子窗口上。
pub fn is_embedded_focused(child_hwnd: isize) -> bool {
    if child_hwnd == 0 {
        return false;
    }
    unsafe {
        let child = child_hwnd as HWND;
        if IsWindow(child) == 0 {
            return false;
        }
        let target_tid = GetWindowThreadProcessId(child, std::ptr::null_mut());
        if target_tid == 0 {
            return false;
        }
        let mut info: GUITHREADINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
        if GetGUIThreadInfo(target_tid, &mut info) == 0 {
            return false;
        }
        info.hwndFocus == child
    }
}

/// 跨进程把 Win32 键盘焦点交给嵌入的 `scrcpy` 子窗口（`AttachThreadInput` + `SetFocus`）。
///
/// 必须在宿主 UI 线程调用：跨进程 `WS_CHILD` 窗口无法靠普通点击自动获取键盘焦点，
/// 必须先临时关联线程输入队列再调用 `SetFocus(child)`，随后立即解除关联。
pub fn focus_embedded(child_hwnd: isize) -> bool {
    if child_hwnd == 0 {
        return false;
    }
    unsafe {
        let child = child_hwnd as HWND;
        if IsWindow(child) == 0 || IsWindowVisible(child) == 0 {
            return false;
        }
        let self_tid = GetCurrentThreadId();
        let target_tid = GetWindowThreadProcessId(child, std::ptr::null_mut());
        if target_tid == 0 {
            return false;
        }
        if target_tid == self_tid {
            SetFocus(child);
            return GetFocus() == child;
        }
        if AttachThreadInput(self_tid, target_tid, 1) == 0 {
            return false;
        }
        SetFocus(child);
        let focused = GetFocus() == child;
        AttachThreadInput(self_tid, target_tid, 0);
        focused
    }
}

const WM_POINTERDOWN_MSG: u32 = 0x0246;

struct ModifierKeySpec {
    async_vk: i32,
    vk: usize,
    scan_code: u32,
    extended: bool,
}

/// 需防卡死的修饰键（左右 Ctrl / Alt / Shift）。
///
/// 嵌入成 `WS_CHILD` 的 SDL3 窗口收不到顶层 `WM_ACTIVATE`，Alt+Tab / 截图 / 切窗口时
/// 若丢掉 `WM_KEYUP`，Ctrl 会永久卡死在按下态，导致 scrcpy 每次点击/拖动都注入对称第二根
/// 虚拟手指（出现双触点、滑动方向完全相反）。
const MODIFIER_KEYS: &[ModifierKeySpec] = &[
    ModifierKeySpec { async_vk: 0xA2, vk: 0x11, scan_code: 0x1D, extended: false }, // LCTRL
    ModifierKeySpec { async_vk: 0xA3, vk: 0x11, scan_code: 0x1D, extended: true },  // RCTRL
    ModifierKeySpec { async_vk: 0xA4, vk: 0x12, scan_code: 0x38, extended: false }, // LALT
    ModifierKeySpec { async_vk: 0xA5, vk: 0x12, scan_code: 0x38, extended: true },  // RALT
    ModifierKeySpec { async_vk: 0xA0, vk: 0x10, scan_code: 0x2A, extended: false }, // LSHIFT
    ModifierKeySpec { async_vk: 0xA1, vk: 0x10, scan_code: 0x36, extended: false }, // RSHIFT
];

fn key_up_lparam(scan_code: u32, extended: bool) -> LPARAM {
    let raw: u32 = 1
        | ((scan_code & 0xFF) << 16)
        | if extended { 0x0100_0000 } else { 0 }
        | 0xC000_0000;
    raw as LPARAM
}

/// 向嵌入的 SDL3 子窗口补发缺失的 `WM_KEYUP`，彻底消除修饰键卡死。
///
/// - `force = false`：仅释放物理键盘当前未按下的修饰键（不打扰正常按住 Ctrl+C/V 或捏合缩放）；
/// - `force = true`：宿主失焦瞬间无条件释放全部修饰键（防止 Alt+Tab 切走时松键丢给别的窗口）。
pub fn release_stuck_modifiers(child_hwnd: isize, force: bool) {
    if child_hwnd == 0 {
        return;
    }
    unsafe {
        let child = child_hwnd as HWND;
        if IsWindow(child) == 0 {
            return;
        }
        for spec in MODIFIER_KEYS {
            if !force && (GetAsyncKeyState(spec.async_vk) as u16 & 0x8000) != 0 {
                continue;
            }
            PostMessageW(child, WM_KEYUP, spec.vk, key_up_lparam(spec.scan_code, spec.extended));
        }
    }
}

const ASPECT_SUBCLASS_ID: usize = 0x4841_5348; // "HASH"

struct AspectSubclassData {
    video_size: Arc<Mutex<ScreenSize>>,
    child_hwnd: Arc<AtomicIsize>,
}

fn dpi_scale_for(hwnd: HWND) -> f64 {
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    if dpi >= 96 {
        dpi as f64 / 96.0
    } else {
        1.0
    }
}

/// 实时查询指定窗口所在显示器的 DPI 缩放系数（支持多屏不同 DPI 拖动切换）。
pub fn dpi_scale_for_hwnd(hwnd: isize) -> f64 {
    if hwnd == 0 {
        return 1.0;
    }
    dpi_scale_for(hwnd as HWND)
}

unsafe extern "system" fn aspect_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    uid: usize,
    ref_data: usize,
) -> LRESULT {
    if ref_data == 0 {
        return DefSubclassProc(hwnd, msg, wparam, lparam);
    }
    let data = &*(ref_data as *const AspectSubclassData);

    match msg {
        WM_SIZING => {
            if let Some(edge) = ResizeEdge::from_wmsz(wparam) {
                if let Ok(vs) = data.video_size.lock() {
                    if vs.width > 0 && vs.height > 0 {
                        let rect = &mut *(lparam as *mut RECT);
                        let mut cur_win = RECT {
                            left: 0,
                            top: 0,
                            right: 0,
                            bottom: 0,
                        };
                        let mut cur_client = RECT {
                            left: 0,
                            top: 0,
                            right: 0,
                            bottom: 0,
                        };
                        let (frame_w, frame_h) = if GetWindowRect(hwnd, &mut cur_win) != 0
                            && GetClientRect(hwnd, &mut cur_client) != 0
                        {
                            (
                                ((cur_win.right - cur_win.left)
                                    - (cur_client.right - cur_client.left))
                                    .max(0),
                                ((cur_win.bottom - cur_win.top)
                                    - (cur_client.bottom - cur_client.top))
                                    .max(0),
                            )
                        } else {
                            (0, 0)
                        };
                        let scale = dpi_scale_for(hwnd);
                        let locked = lock_aspect_edges(
                            edge,
                            WindowEdges {
                                left: rect.left,
                                top: rect.top,
                                right: rect.right,
                                bottom: rect.bottom,
                            },
                            frame_w,
                            frame_h,
                            scale,
                            vs.width,
                            vs.height,
                        );
                        rect.left = locked.left;
                        rect.top = locked.top;
                        rect.right = locked.right;
                        rect.bottom = locked.bottom;
                        return 1; // TRUE: 已就地修正 RECT
                    }
                }
            }
        }
        WM_SIZE => {
            // 同帧紧跟同步 scrcpy 子窗口几何，拖拽过程中画面零延迟贴满、无黑边闪烁
            let child = data.child_hwnd.load(Ordering::Relaxed);
            if child != 0 && IsWindow(child as HWND) != 0 {
                let cw = (lparam & 0xFFFF) as u32;
                let ch = ((lparam >> 16) & 0xFFFF) as u32;
                if cw > 0 && ch > 0 {
                    let scale = dpi_scale_for(hwnd);
                    let avail = available_rect(cw, ch, scale);
                    let vs = data
                        .video_size
                        .lock()
                        .map(|v| *v)
                        .unwrap_or(ScreenSize {
                            width: 1080,
                            height: 1920,
                        });
                    let fitted = fit_rect(avail, vs.width, vs.height);
                    MoveWindow(
                        child as HWND,
                        fitted.x,
                        fitted.y,
                        fitted.width as i32,
                        fitted.height as i32,
                        1,
                    );
                }
            }
        }
        WM_PARENTNOTIFY => {
            // 用户点击视频区域时零延迟把键盘焦点交给 scrcpy 子窗口（点击顶栏/侧边栏不拦截）
            let event = (wparam & 0xFFFF) as u32;
            if matches!(
                event,
                WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN | WM_POINTERDOWN_MSG
            ) {
                let child = data.child_hwnd.load(Ordering::Relaxed);
                if child != 0 && IsWindow(child as HWND) != 0 {
                    let pt_x = (lparam & 0xFFFF) as i16 as i32;
                    let pt_y = ((lparam >> 16) & 0xFFFF) as i16 as i32;
                    let mut client = RECT {
                        left: 0,
                        top: 0,
                        right: 0,
                        bottom: 0,
                    };
                    if GetClientRect(hwnd, &mut client) != 0 {
                        let cw = (client.right - client.left).max(0) as u32;
                        let ch = (client.bottom - client.top).max(0) as u32;
                        let avail = available_rect(cw, ch, dpi_scale_for(hwnd));
                        if pt_x >= avail.x
                            && pt_y >= avail.y
                            && pt_x < avail.x + avail.width as i32
                            && pt_y < avail.y + avail.height as i32
                        {
                            release_stuck_modifiers(child, false);
                            focus_embedded(child);
                        }
                    }
                }
            }
        }
        WM_ACTIVATE => {
            let child = data.child_hwnd.load(Ordering::Relaxed);
            if (wparam & 0xFFFF) as u32 == WA_INACTIVE {
                // 宿主失焦瞬间无条件释放修饰键（防止 Alt+Tab / 截图快捷键卡死 Ctrl/Alt）
                if child != 0 {
                    release_stuck_modifiers(child, true);
                }
            } else {
                let res = DefSubclassProc(hwnd, msg, wparam, lparam);
                if child != 0 {
                    release_stuck_modifiers(child, false);
                    focus_embedded(child);
                }
                return res;
            }
        }
        WM_SETFOCUS | WM_EXITSIZEMOVE => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            let child = data.child_hwnd.load(Ordering::Relaxed);
            if child != 0 && GetForegroundWindow() == hwnd {
                release_stuck_modifiers(child, false);
                focus_embedded(child);
            }
            return res;
        }
        WM_NCDESTROY => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            RemoveWindowSubclass(hwnd, Some(aspect_subclass_proc), uid);
            drop(Box::from_raw(ref_data as *mut AspectSubclassData));
            return res;
        }
        _ => {}
    }

    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// 为宿主投屏窗口安装 Win32 子类钩子，实现鼠标拖拽边缘/四角时无级等比例缩放（零黑边）。
pub fn install_aspect_lock(
    parent_hwnd: isize,
    video_size: Arc<Mutex<ScreenSize>>,
    child_hwnd: Arc<AtomicIsize>,
) {
    if parent_hwnd == 0 {
        return;
    }
    let boxed = Box::new(AspectSubclassData {
        video_size,
        child_hwnd,
    });
    let raw = Box::into_raw(boxed);
    let ok = unsafe {
        SetWindowSubclass(
            parent_hwnd as HWND,
            Some(aspect_subclass_proc),
            ASPECT_SUBCLASS_ID,
            raw as usize,
        )
    };
    if ok == 0 {
        unsafe {
            drop(Box::from_raw(raw));
        }
    }
}

fn win_animation_gens() -> &'static Mutex<HashMap<isize, u64>> {
    static GENS: OnceLock<Mutex<HashMap<isize, u64>>> = OnceLock::new();
    GENS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_animation_gen(parent_hwnd: isize) -> u64 {
    let mut guard = win_animation_gens()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entry = guard.entry(parent_hwnd).or_insert(0);
    *entry = entry.wrapping_add(1);
    *entry
}

fn is_current_animation_gen(parent_hwnd: isize, gen: u64) -> bool {
    win_animation_gens()
        .lock()
        .map(|g| g.get(&parent_hwnd).copied() == Some(gen))
        .unwrap_or(false)
}

fn finish_animation_gen(parent_hwnd: isize, gen: u64) {
    if let Ok(mut guard) = win_animation_gens().lock() {
        if guard.get(&parent_hwnd).copied() == Some(gen) {
            guard.remove(&parent_hwnd);
        }
    }
}

fn ease_out_cubic(t: f64) -> f64 {
    let clamped = t.clamp(0.0, 1.0);
    let inv = 1.0 - clamped;
    1.0 - inv * inv * inv
}

fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

/// Windows 60fps `easeOutCubic` 280ms 平滑横竖屏窗口形变（以中心点为锚并钳进屏幕工作区），
/// 过渡结束后再重排并显示原生嵌入的 scrcpy 子窗口。
pub fn spawn_smooth_window_resize(
    parent_hwnd: isize,
    scale: f64,
    target_w_dip: u32,
    target_h_dip: u32,
    child_hwnd: isize,
    next_video: ScreenSize,
) {
    if parent_hwnd == 0 {
        return;
    }
    let scale = if scale > 0.0 {
        scale
    } else {
        dpi_scale_for_hwnd(parent_hwnd)
    };
    let gen = next_animation_gen(parent_hwnd);

    if child_hwnd != 0 {
        set_child_visible(child_hwnd, false);
    }

    let (from, to) = unsafe {
        let mut wr = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        let mut cr = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetWindowRect(parent_hwnd as HWND, &mut wr) == 0
            || GetClientRect(parent_hwnd as HWND, &mut cr) == 0
        {
            return;
        }
        let frame_w = ((wr.right - wr.left) - (cr.right - cr.left)).max(0) as f64;
        let frame_h = ((wr.bottom - wr.top) - (cr.bottom - cr.top)).max(0) as f64;
        let from_rect = (
            wr.left as f64,
            wr.top as f64,
            (wr.right - wr.left) as f64,
            (wr.bottom - wr.top) as f64,
        );

        let mut target_w = (target_w_dip as f64 * scale).round() + frame_w;
        let mut target_h = (target_h_dip as f64 * scale).round() + frame_h;

        let mon = MonitorFromWindow(parent_hwnd as HWND, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: core::mem::size_of::<MONITORINFO>() as u32,
            rcMonitor: RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            },
            rcWork: RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            },
            dwFlags: 0,
        };
        let work = if !mon.is_null() && GetMonitorInfoW(mon, &mut mi) != 0 {
            Some((
                mi.rcWork.left as f64,
                mi.rcWork.top as f64,
                (mi.rcWork.right - mi.rcWork.left) as f64,
                (mi.rcWork.bottom - mi.rcWork.top) as f64,
            ))
        } else {
            None
        };

        if let Some((_, _, ww, wh)) = work {
            if ww > 100.0 && wh > 100.0 && (target_w > ww || target_h > wh) {
                let ratio = (ww / target_w).min(wh / target_h).min(1.0);
                target_w = (target_w * ratio).round();
                target_h = (target_h * ratio).round();
            }
        }

        let cx = from_rect.0 + from_rect.2 / 2.0;
        let cy = from_rect.1 + from_rect.3 / 2.0;
        let mut tx = (cx - target_w / 2.0).round();
        let mut ty = (cy - target_h / 2.0).round();

        if let Some((wx, wy, ww, wh)) = work {
            tx = tx.clamp(wx, (wx + ww - target_w).max(wx));
            ty = ty.clamp(wy, (wy + wh - target_h).max(wy));
        }

        (from_rect, (tx, ty, target_w.round(), target_h.round()))
    };

    tokio::spawn(async move {
        let duration_ms = 280.0_f64;
        let start = tokio::time::Instant::now();
        let mut interval = tokio::time::interval(Duration::from_millis(16));
        loop {
            interval.tick().await;
            if !is_current_animation_gen(parent_hwnd, gen) || !is_valid_window(parent_hwnd) {
                finish_animation_gen(parent_hwnd, gen);
                break;
            }
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            let raw_t = (elapsed / duration_ms).min(1.0);
            let k = ease_out_cubic(raw_t);
            let sx = lerp(from.0, to.0, k).round() as i32;
            let sy = lerp(from.1, to.1, k).round() as i32;
            let sw = lerp(from.2, to.2, k).round() as i32;
            let sh = lerp(from.3, to.3, k).round() as i32;
            let is_done = raw_t >= 1.0;

            unsafe {
                let _ = SetWindowPos(
                    parent_hwnd as HWND,
                    core::ptr::null_mut(),
                    sx,
                    sy,
                    sw,
                    sh,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
            if is_done && child_hwnd != 0 && is_valid_window(child_hwnd) {
                let live_scale = dpi_scale_for_hwnd(parent_hwnd);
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
                        (
                            (target_w_dip as f64 * live_scale).round() as u32,
                            (target_h_dip as f64 * live_scale).round() as u32,
                        )
                    }
                };
                let avail = available_rect(cw, ch, live_scale);
                let rect = fit_rect(avail, next_video.width, next_video.height);
                position_child(parent_hwnd, child_hwnd, rect);
                set_child_visible(child_hwnd, true);
            }

            if is_done {
                finish_animation_gen(parent_hwnd, gen);
                break;
            }
        }
    });
}
