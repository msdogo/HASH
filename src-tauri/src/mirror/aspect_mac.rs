//! macOS 投屏窗口无级等比例拖拽缩放锁（零黑边）。
//!
//! 通过在 Tauri/tao 的 `NSWindowDelegate` 上动态挂接 `windowWillResize:toSize:`，
//! 在用户拖动窗口任意边或角时实时按「视频画面区宽高比 = video_w / video_h，顶栏 40pt 与侧边栏 56pt 恒定」
//! 计算目标 `NSSize`，实现 60/120Hz 无级等比例缩放且不破坏 tao 原有事件分发。

use std::collections::{HashMap, HashSet};
use std::ffi::CStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use objc2::ffi::{class_addMethod, class_getInstanceMethod, method_setImplementation, object_getClass};
use objc2::msg_send;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::sel;
use objc2_foundation::{NSPoint, NSRect, NSSize};

use crate::device::ScreenSize;
use crate::mirror::args::{HEADER_HEIGHT, SIDEBAR_WIDTH};

static ANIMATION_GEN: AtomicU64 = AtomicU64::new(0);

static LOCKED_WINDOWS: LazyLock<Mutex<HashMap<usize, Arc<Mutex<ScreenSize>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static HOOKED_CLASSES: LazyLock<Mutex<HashSet<usize>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

static ORIGINAL_IMPS: LazyLock<Mutex<HashMap<usize, Imp>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 纯函数：根据当前尺寸、鼠标提议尺寸与视频分辨率，计算严格锁定视频比例的窗口逻辑尺寸（零黑边）。
///
/// - 顶栏 `HEADER_HEIGHT` (40pt) 与侧边栏 `SIDEBAR_WIDTH` (56pt) 恒定不缩放；
/// - 拖左右边（仅宽变）以宽推高；拖上下边（仅高变）以高推宽；
/// - 拖四角把提议的视频尺寸正交投影到比例射线 `(aspect, 1)`，无论放大还是缩小都连续顺滑无跳变。
pub fn compute_locked_window_size(
    current_w: f64,
    current_h: f64,
    proposed_w: f64,
    proposed_h: f64,
    video_w: u32,
    video_h: u32,
) -> (f64, f64) {
    if video_w == 0 || video_h == 0 {
        return (proposed_w, proposed_h);
    }
    let fixed_w = SIDEBAR_WIDTH as f64;
    let fixed_h = HEADER_HEIGHT as f64;
    let aspect = video_w as f64 / video_h as f64;

    let min_side = 180.0_f64;
    let min_vid_w = min_side.max(min_side * aspect);
    let min_vid_h = min_vid_w / aspect;

    let prop_vid_w = (proposed_w - fixed_w).max(1.0);
    let prop_vid_h = (proposed_h - fixed_h).max(1.0);

    let dw = (proposed_w - current_w).abs();
    let dh = (proposed_h - current_h).abs();

    let (mut vid_w, mut vid_h) = if dh < 0.5 && dw >= 0.5 {
        // 仅拖左右边：以宽推高
        (prop_vid_w, prop_vid_w / aspect)
    } else if dw < 0.5 && dh >= 0.5 {
        // 仅拖上下边：以高推宽
        (prop_vid_h * aspect, prop_vid_h)
    } else {
        // 拖四角：正交投影到比例射线 t * (aspect, 1)
        let t = (prop_vid_w * aspect + prop_vid_h) / (aspect * aspect + 1.0);
        (t * aspect, t)
    };

    if vid_w < min_vid_w {
        vid_w = min_vid_w;
        vid_h = min_vid_h;
    }
    if vid_h < min_vid_h {
        vid_h = min_vid_h;
        vid_w = min_vid_w;
    }

    ((vid_w + fixed_w).round(), (vid_h + fixed_h).round())
}

unsafe extern "C" fn window_will_resize(
    this: *mut AnyObject,
    cmd: Sel,
    sender: *mut AnyObject,
    frame_size: NSSize,
) -> NSSize {
    let win_key = sender as usize;
    let locked = LOCKED_WINDOWS
        .lock()
        .ok()
        .and_then(|map| map.get(&win_key).cloned());

    if let Some(vs_arc) = locked {
        let vs = vs_arc
            .lock()
            .map(|v| *v)
            .unwrap_or(ScreenSize { width: 0, height: 0 });
        if vs.width > 0 && vs.height > 0 {
            let current_frame: NSRect = msg_send![sender, frame];
            let (w, h) = compute_locked_window_size(
                current_frame.size.width,
                current_frame.size.height,
                frame_size.width,
                frame_size.height,
                vs.width,
                vs.height,
            );
            return NSSize::new(w, h);
        }
    }

    // 非投屏窗口（如主窗口、设置窗口）：原样透传或调用原始实现
    let cls_key = object_getClass(this as *const AnyObject) as usize;
    let orig = ORIGINAL_IMPS
        .lock()
        .ok()
        .and_then(|m| m.get(&cls_key).copied());
    if let Some(orig_imp) = orig {
        let orig_fn: unsafe extern "C" fn(
            *mut AnyObject,
            Sel,
            *mut AnyObject,
            NSSize,
        ) -> NSSize = std::mem::transmute(orig_imp);
        return orig_fn(this, cmd, sender, frame_size);
    }
    frame_size
}

/// 为指定 `NSWindow` 安装等比例缩放锁（必须在主 UI 线程调用）。
pub fn install_aspect_lock(ns_window_ptr: usize, video_size: Arc<Mutex<ScreenSize>>) {
    if ns_window_ptr == 0 {
        return;
    }
    if let Ok(mut map) = LOCKED_WINDOWS.lock() {
        map.insert(ns_window_ptr, video_size);
    }

    unsafe {
        let ns_win = ns_window_ptr as *mut AnyObject;
        let delegate: *mut AnyObject = msg_send![ns_win, delegate];
        if delegate.is_null() {
            return;
        }
        let cls = object_getClass(delegate as *const AnyObject) as *mut AnyClass;
        if cls.is_null() {
            return;
        }
        let cls_key = cls as usize;
        if let Ok(mut hooked) = HOOKED_CLASSES.lock() {
            if !hooked.insert(cls_key) {
                return;
            }
        }

        let sel = sel!(windowWillResize:toSize:);
        let new_imp: Imp = std::mem::transmute(
            window_will_resize
                as unsafe extern "C" fn(*mut AnyObject, Sel, *mut AnyObject, NSSize) -> NSSize,
        );
        let existing = class_getInstanceMethod(cls, sel);
        if existing.is_null() {
            // ObjC type encoding: NSSize (ret) + id (self) + SEL (_cmd) + id (sender) + NSSize (frameSize)
            let types = CStr::from_bytes_with_nul_unchecked(b"{CGSize=dd}@:@{CGSize=dd}\0");
            let _ = class_addMethod(cls, sel, new_imp, types.as_ptr());
        } else if let Some(old_imp) = method_setImplementation(existing, new_imp) {
            if let Ok(mut origs) = ORIGINAL_IMPS.lock() {
                origs.insert(cls_key, old_imp);
            }
        }
    }
}

/// 窗口关闭/销毁时移除等比例缩放注册表，防止指针复用误锁。
pub fn uninstall_aspect_lock(ns_window_ptr: usize) {
    if ns_window_ptr == 0 {
        return;
    }
    if let Ok(mut map) = LOCKED_WINDOWS.lock() {
        map.remove(&ns_window_ptr);
    }
}

/// 纯函数：以当前窗口中心点为锚计算目标矩形，并钳进屏幕可用区域（不会把横屏窗口推出屏幕外）。
pub fn compute_centered_clamped_frame(
    current: (f64, f64, f64, f64), // (x, y, w, h)
    target_w: f64,
    target_h: f64,
    visible: Option<(f64, f64, f64, f64)>, // (vx, vy, vw, vh)
) -> (f64, f64, f64, f64) {
    let (cx_cur, cy_cur, cw, ch) = current;
    let mut w = target_w.max(220.0);
    let mut h = target_h.max(220.0);

    if let Some((_, _, vw, vh)) = visible {
        if vw > 100.0 && vh > 100.0 && (w > vw || h > vh) {
            let ratio = (vw / w).min(vh / h).min(1.0);
            w = (w * ratio).round().max(220.0);
            h = (h * ratio).round().max(220.0);
        }
    }

    let center_x = cx_cur + cw / 2.0;
    let center_y = cy_cur + ch / 2.0;
    let mut x = (center_x - w / 2.0).round();
    let mut y = (center_y - h / 2.0).round();

    if let Some((vx, vy, vw, vh)) = visible {
        let max_x = vx + vw - w;
        let max_y = vy + vh - h;
        x = x.clamp(vx, max_x.max(vx));
        y = y.clamp(vy, max_y.max(vy));
    }

    (x, y, w.round(), h.round())
}

fn ease_out_cubic(t: f64) -> f64 {
    let clamped = t.clamp(0.0, 1.0);
    let inv = 1.0 - clamped;
    1.0 - inv * inv * inv
}

fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

/// 读取当前窗口矩形与目标居中钳制矩形（必须在主 UI 线程调用）。
pub fn plan_window_animation(
    ns_window_ptr: usize,
    target_w: f64,
    target_h: f64,
) -> Option<((f64, f64, f64, f64), (f64, f64, f64, f64))> {
    if ns_window_ptr == 0 {
        return None;
    }
    unsafe {
        let ns_win = ns_window_ptr as *mut AnyObject;
        let current: NSRect = msg_send![ns_win, frame];
        let screen: *mut AnyObject = msg_send![ns_win, screen];
        let visible = if !screen.is_null() {
            let vf: NSRect = msg_send![screen, visibleFrame];
            Some((vf.origin.x, vf.origin.y, vf.size.width, vf.size.height))
        } else {
            None
        };
        let from = (
            current.origin.x,
            current.origin.y,
            current.size.width,
            current.size.height,
        );
        let to = compute_centered_clamped_frame(from, target_w, target_h, visible);
        Some((from, to))
    }
}

/// 立即设置单帧窗口矩形（非阻塞 `animate:NO`，供 60fps `easeOutCubic` 补间逐帧驱动，WebView 实时同步重绘）。
pub fn set_window_frame_immediate(ns_window_ptr: usize, rect: (f64, f64, f64, f64)) {
    if ns_window_ptr == 0 {
        return;
    }
    unsafe {
        let ns_win = ns_window_ptr as *mut AnyObject;
        let target_rect = NSRect::new(NSPoint::new(rect.0, rect.1), NSSize::new(rect.2, rect.3));
        let _: () = msg_send![ns_win, setFrame: target_rect, display: Bool::YES, animate: Bool::NO];
    }
}

/// 非阻塞 60fps `easeOutCubic` 平滑窗口形变（280ms），支持连续点击旋转时无缝打断接管。
pub fn spawn_smooth_window_resize(win: tauri::WebviewWindow, target_w: f64, target_h: f64) {
    let Ok(raw_ptr) = win.ns_window() else {
        return;
    };
    let ns_ptr = raw_ptr as usize;
    if ns_ptr == 0 {
        return;
    }
    let gen = ANIMATION_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = win.run_on_main_thread(move || {
        let _ = tx.send(plan_window_animation(ns_ptr, target_w, target_h));
    });

    tauri::async_runtime::spawn(async move {
        let Ok(Some((from, to))) = rx.await else {
            return;
        };
        let duration_ms = 280.0_f64;
        let start = tokio::time::Instant::now();
        let mut interval = tokio::time::interval(Duration::from_millis(16));
        loop {
            interval.tick().await;
            if ANIMATION_GEN.load(Ordering::SeqCst) != gen {
                break;
            }
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            let raw_t = (elapsed / duration_ms).min(1.0);
            let k = ease_out_cubic(raw_t);
            let step = (
                lerp(from.0, to.0, k).round(),
                lerp(from.1, to.1, k).round(),
                lerp(from.2, to.2, k).round(),
                lerp(from.3, to.3, k).round(),
            );
            let win_step = win.clone();
            let _ = win_step.run_on_main_thread(move || {
                if ANIMATION_GEN.load(Ordering::SeqCst) == gen {
                    set_window_frame_immediate(ns_ptr, step);
                }
            });
            if raw_t >= 1.0 {
                break;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locks_aspect_on_horizontal_vertical_and_corner_drag_with_zero_black_bars() {
        // 886x1920 竖屏（aspect ≈ 0.461458），fixed_w = 56, fixed_h = 40
        let aspect = 886.0 / 1920.0;

        // 1) 仅拖右边：宽从 400 拖到 506 -> 视频宽 450 -> 视频高 ≈ 975.17 -> 窗口高 1015
        let (w, h) = compute_locked_window_size(400.0, 800.0, 506.0, 800.0, 886, 1920);
        assert_eq!(w, 506.0);
        assert!(((w - 56.0) / (h - 40.0) - aspect).abs() < 0.002);

        // 2) 仅拖底边：高从 800 拖到 640 -> 视频高 600 -> 视频宽 ≈ 276.87 -> 窗口宽 333
        let (w2, h2) = compute_locked_window_size(400.0, 800.0, 400.0, 640.0, 886, 1920);
        assert_eq!(h2, 640.0);
        assert!(((w2 - 56.0) / (h2 - 40.0) - aspect).abs() < 0.002);

        // 3) 拖右下角：宽高同时变化，正交投影保持严格等比
        let (w3, h3) = compute_locked_window_size(400.0, 800.0, 520.0, 950.0, 886, 1920);
        assert!(((w3 - 56.0) / (h3 - 40.0) - aspect).abs() < 0.002);

        // 4) 横屏 1920x886（aspect ≈ 2.167）同样严丝合缝
        let land_aspect = 1920.0 / 886.0;
        let (wl, hl) = compute_locked_window_size(900.0, 430.0, 1100.0, 520.0, 1920, 886);
        assert!(((wl - 56.0) / (hl - 40.0) - land_aspect).abs() < 0.005);
    }

    #[test]
    fn centers_and_clamps_animated_rotation_frame_within_screen() {
        // 竖屏 400x800 位于屏幕右侧 (x=1200, y=100)，切横屏 900x450（屏幕 1512x982）
        let (x, y, w, h) = compute_centered_clamped_frame(
            (1200.0, 100.0, 400.0, 800.0),
            900.0,
            450.0,
            Some((0.0, 0.0, 1512.0, 982.0)),
        );
        assert_eq!((w, h), (900.0, 450.0));
        assert!(x >= 0.0 && x + w <= 1512.0);
        assert!(y >= 0.0 && y + h <= 982.0);
    }
}
