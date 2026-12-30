//! 投屏参数拼接、红线参数过滤与窗口几何计算（完整移植自 `src/shared/mirror.ts`）。

#![allow(dead_code)]

use crate::device::ScreenSize;
use crate::error::{E_DEVICE_OFFLINE, E_MIRROR_START_FAILED, E_SCRCPY_NO_ADB};
use crate::settings::MirrorWindowScale;

pub const SCRCPY_WINDOW_PREFIX: &str = "adbfm-scrcpy-";
pub const SCRCPY_OFFSCREEN_X: i32 = -32000;
pub const SCRCPY_OFFSCREEN_Y: i32 = -32000;
pub const DEFAULT_MAX_SIZE: u32 = 1920;
pub const SCRCPY_SHORTCUT_MOD: &str = "lalt,lsuper";
pub const SCRCPY_LEGACY_CTRL_SHORTCUT_MOD: &str = "lalt,lsuper,lctrl";
pub const SCRCPY_KEYBOARD_MODE: &str = "uhid";

/// 与 `src/components/MirrorWindow.tsx` 保持一致：侧边栏 `w-14` (56px)，顶栏 `h-10` (40px)。
pub const SIDEBAR_WIDTH: u32 = 56;
pub const HEADER_HEIGHT: u32 = 40;
pub const DEFAULT_WINDOW_MAX_HEIGHT: u32 = 900;
const MIN_VIDEO_EXTENT: u32 = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// 窗口四边屏幕坐标（与 Win32 `RECT` 同形，供 `WM_SIZING` 实时锁比例使用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowEdges {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

/// 拖拽哪条边/角（数值与 Win32 `WMSZ_*` 常量一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResizeEdge {
    Left = 1,
    Right = 2,
    Top = 3,
    TopLeft = 4,
    TopRight = 5,
    Bottom = 6,
    BottomLeft = 7,
    BottomRight = 8,
}

impl ResizeEdge {
    pub fn from_wmsz(code: usize) -> Option<Self> {
        match code {
            1 => Some(Self::Left),
            2 => Some(Self::Right),
            3 => Some(Self::Top),
            4 => Some(Self::TopLeft),
            5 => Some(Self::TopRight),
            6 => Some(Self::Bottom),
            7 => Some(Self::BottomLeft),
            8 => Some(Self::BottomRight),
            _ => None,
        }
    }
}

/// 鼠标拖拉窗口边缘/四角时的无级等比例求解器（零黑边）。
///
/// 关键原则：
/// - 顶栏（`HEADER_HEIGHT * scale`）、侧边栏（`SIDEBAR_WIDTH * scale`）及系统外框
///   （`frame_w`, `frame_h`）尺寸恒定不缩，只对纯视频画面区锁定 `video_w / video_h` 比例；
/// - 拖左右边以宽推高，拖上下边以高推宽；
/// - 拖四角把鼠标提议的 `(vid_w, vid_h)` 正交投影到比例射线 `(aspect, 1)` 上，
///   无论外拉还是内缩都 100% 连续无顿挫，并严格锚定对角不漂移。
pub fn lock_aspect_edges(
    edge: ResizeEdge,
    proposed: WindowEdges,
    frame_w: i32,
    frame_h: i32,
    scale_factor: f64,
    video_w: u32,
    video_h: u32,
) -> WindowEdges {
    if video_w == 0 || video_h == 0 {
        return proposed;
    }
    let scale = if scale_factor > 0.0 { scale_factor } else { 1.0 };
    let sidebar_px = (SIDEBAR_WIDTH as f64 * scale).round() as i32;
    let header_px = (HEADER_HEIGHT as f64 * scale).round() as i32;
    let fixed_w = frame_w.max(0) + sidebar_px;
    let fixed_h = frame_h.max(0) + header_px;

    let aspect = video_w as f64 / video_h as f64;
    let min_side = (180.0 * scale).round();
    let min_vid_w = min_side.max(min_side * aspect);
    let min_vid_h = min_vid_w / aspect;

    let prop_vid_w = ((proposed.right - proposed.left) - fixed_w).max(1) as f64;
    let prop_vid_h = ((proposed.bottom - proposed.top) - fixed_h).max(1) as f64;

    let (mut vid_w, mut vid_h) = match edge {
        ResizeEdge::Left | ResizeEdge::Right => (prop_vid_w, prop_vid_w / aspect),
        ResizeEdge::Top | ResizeEdge::Bottom => (prop_vid_h * aspect, prop_vid_h),
        ResizeEdge::TopLeft
        | ResizeEdge::TopRight
        | ResizeEdge::BottomLeft
        | ResizeEdge::BottomRight => {
            // 正交投影到比例射线 t * (aspect, 1)：放大/缩小均无级顺滑，不卡手不跳变
            let t = (prop_vid_w * aspect + prop_vid_h) / (aspect * aspect + 1.0);
            (t * aspect, t)
        }
    };

    if vid_w < min_vid_w {
        vid_w = min_vid_w;
        vid_h = min_vid_h;
    }
    if vid_h < min_vid_h {
        vid_h = min_vid_h;
        vid_w = min_vid_w;
    }

    let target_w = vid_w.round() as i32 + fixed_w;
    let target_h = vid_h.round() as i32 + fixed_h;

    match edge {
        ResizeEdge::Left => WindowEdges {
            left: proposed.right - target_w,
            top: proposed.top,
            right: proposed.right,
            bottom: proposed.top + target_h,
        },
        ResizeEdge::Right => WindowEdges {
            left: proposed.left,
            top: proposed.top,
            right: proposed.left + target_w,
            bottom: proposed.top + target_h,
        },
        ResizeEdge::Top => WindowEdges {
            left: proposed.left,
            top: proposed.bottom - target_h,
            right: proposed.left + target_w,
            bottom: proposed.bottom,
        },
        ResizeEdge::Bottom => WindowEdges {
            left: proposed.left,
            top: proposed.top,
            right: proposed.left + target_w,
            bottom: proposed.top + target_h,
        },
        ResizeEdge::TopLeft => WindowEdges {
            left: proposed.right - target_w,
            top: proposed.bottom - target_h,
            right: proposed.right,
            bottom: proposed.bottom,
        },
        ResizeEdge::TopRight => WindowEdges {
            left: proposed.left,
            top: proposed.bottom - target_h,
            right: proposed.left + target_w,
            bottom: proposed.bottom,
        },
        ResizeEdge::BottomLeft => WindowEdges {
            left: proposed.right - target_w,
            top: proposed.top,
            right: proposed.right,
            bottom: proposed.top + target_h,
        },
        ResizeEdge::BottomRight => WindowEdges {
            left: proposed.left,
            top: proposed.top,
            right: proposed.left + target_w,
            bottom: proposed.top + target_h,
        },
    }
}

pub fn scale_ratio(scale: MirrorWindowScale) -> f64 {
    match scale {
        MirrorWindowScale::Small => 0.5,
        MirrorWindowScale::Medium => 0.7,
        MirrorWindowScale::Large => 1.0,
    }
}

pub fn make_token(serial: &str, now_ms: u64) -> String {
    let alnum: String = serial
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    let tail = if alnum.len() > 6 {
        &alnum[alnum.len() - 6..]
    } else {
        alnum.as_str()
    };
    format!("{}-{}", tail, now_ms)
}

pub fn mirror_title_of(serial: &str, model: Option<&str>) -> String {
    let tail = if serial.len() > 4 {
        &serial[serial.len() - 4..]
    } else {
        serial
    };
    let name = match model {
        Some(m) if !m.trim().is_empty() => m.trim(),
        _ => "设备",
    };
    format!("{} ({})", name, tail)
}

pub fn classify_scrcpy_failure(stderr: &str) -> &'static str {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("could not find any adb device") || lower.contains("could not find adb device")
    {
        return E_DEVICE_OFFLINE;
    }
    if lower.contains("could not start adb server")
        || (lower.contains("command not found: [") && lower.contains("adb"))
    {
        return E_SCRCPY_NO_ADB;
    }
    E_MIRROR_START_FAILED
}

pub fn parse_scrcpy_extra_args(raw: &str) -> (Vec<String>, Vec<String>) {
    let tokens = split_args(raw);
    let mut args = Vec::new();
    let mut ignored = Vec::new();
    let mut i = 0usize;
    while i < tokens.len() {
        let token = &tokens[i];
        if let Some(takes_value) = reserved_scrcpy_option(token) {
            ignored.push(token.clone());
            if takes_value && !token.contains('=') {
                if let Some(next) = tokens.get(i + 1) {
                    if !next.starts_with('-') {
                        ignored.push(next.clone());
                        i += 1;
                    }
                }
            }
        } else {
            args.push(token.clone());
        }
        i += 1;
    }
    (args, ignored)
}

fn split_args(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;

    for ch in raw.chars() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            started = true;
            continue;
        }
        if matches!(ch, ' ' | '\t' | '\r' | '\n') {
            if started || !current.is_empty() {
                out.push(std::mem::take(&mut current));
                started = false;
            }
            continue;
        }
        current.push(ch);
        started = true;
    }
    if started || !current.is_empty() {
        out.push(current);
    }
    out
}

fn reserved_scrcpy_option(token: &str) -> Option<bool> {
    if !token.starts_with('-') {
        return None;
    }
    let body = token.trim_start_matches('-');
    let name = body.split('=').next().unwrap_or("").to_ascii_lowercase();
    match name.as_str() {
        "s" | "serial" | "window-title" | "max-size" | "window-x" | "window-y" => Some(true),
        "window-borderless" => Some(false),
        _ => None,
    }
}

pub struct ScrcpyArgsConfig<'a> {
    pub serial: &'a str,
    pub token: &'a str,
    pub display_title: &'a str,
    pub max_size: u32,
    pub clipboard_ctrl_shortcuts: bool,
    pub extra_args: &'a [String],
    /// `true`（Windows）：无边框 + 屏幕外出生，供 Win32 `SetParent` 嵌入；
    /// `false`（macOS/Linux）：原生独立可见窗口 + 配套控制条窗口。
    pub embedded: bool,
}

pub fn build_scrcpy_args(cfg: &ScrcpyArgsConfig<'_>) -> Vec<String> {
    let mut argv = Vec::with_capacity(12 + cfg.extra_args.len());
    argv.push("-s".into());
    argv.push(cfg.serial.into());
    if cfg.embedded {
        argv.push("--window-borderless".into());
        argv.push(format!("--window-title={}{}", SCRCPY_WINDOW_PREFIX, cfg.token));
        argv.push(format!("--window-x={}", SCRCPY_OFFSCREEN_X));
        argv.push(format!("--window-y={}", SCRCPY_OFFSCREEN_Y));
    } else {
        argv.push(format!("--window-title=HASH · {}", cfg.display_title));
    }
    argv.push("--no-audio".into());
    if cfg.max_size > 0 {
        argv.push(format!("--max-size={}", cfg.max_size));
    }
    argv.push(format!(
        "--shortcut-mod={}",
        if cfg.clipboard_ctrl_shortcuts {
            SCRCPY_SHORTCUT_MOD
        } else {
            SCRCPY_LEGACY_CTRL_SHORTCUT_MOD
        }
    ));
    let has_keyboard = cfg
        .extra_args
        .iter()
        .any(|a| a == "--keyboard" || a.starts_with("--keyboard="));
    if !has_keyboard {
        argv.push(format!("--keyboard={}", SCRCPY_KEYBOARD_MODE));
    }
    argv.extend(cfg.extra_args.iter().cloned());
    argv
}

pub fn video_size_for(screen: ScreenSize, max_size: u32) -> ScreenSize {
    if screen.width == 0 || screen.height == 0 {
        return ScreenSize {
            width: 0,
            height: 0,
        };
    }
    let long_edge = screen.width.max(screen.height);
    if long_edge <= max_size || max_size == 0 {
        return screen;
    }
    let scale = max_size as f64 / long_edge as f64;
    ScreenSize {
        width: ((screen.width as f64 * scale).round() as u32).max(1),
        height: ((screen.height as f64 * scale).round() as u32).max(1),
    }
}

pub fn available_rect(content_width_phys: u32, content_height_phys: u32, scale_factor: f64) -> Rect {
    let scale = if scale_factor > 0.0 { scale_factor } else { 1.0 };
    let sidebar = (SIDEBAR_WIDTH as f64 * scale).round() as u32;
    let header = (HEADER_HEIGHT as f64 * scale).round() as u32;
    Rect {
        x: 0,
        y: header as i32,
        width: content_width_phys.saturating_sub(sidebar),
        height: content_height_phys.saturating_sub(header),
    }
}

pub fn fit_rect(available: Rect, video_width: u32, video_height: u32) -> Rect {
    if video_width == 0 || video_height == 0 || available.width == 0 || available.height == 0 {
        return available;
    }
    let scale = (available.width as f64 / video_width as f64)
        .min(available.height as f64 / video_height as f64);
    let width = ((video_width as f64 * scale).round() as u32).max(1);
    let height = ((video_height as f64 * scale).round() as u32).max(1);
    Rect {
        x: available.x + ((available.width.saturating_sub(width)) / 2) as i32,
        y: available.y + ((available.height.saturating_sub(height)) / 2) as i32,
        width,
        height,
    }
}

pub fn window_fit_size(
    video_width: u32,
    video_height: u32,
    scale_factor: f64,
    max_height: u32,
    ratio: f64,
) -> (u32, u32) {
    let scale = if scale_factor > 0.0 { scale_factor } else { 1.0 };
    if video_width == 0 || video_height == 0 {
        return (420, 780);
    }
    let shrink = if ratio > 0.0 && ratio <= 1.0 {
        ratio
    } else {
        1.0
    };
    let aspect = video_width as f64 / video_height as f64;
    // 只缩放视频画面区域，顶栏(40)与侧边栏(56)恒定不缩，确保画面与可用区宽高比严格一致（零黑边）
    let mut vid_w = (video_width as f64 * shrink) / scale;
    let mut vid_h = (video_height as f64 * shrink) / scale;

    if max_height > HEADER_HEIGHT {
        let max_vid_h = (max_height - HEADER_HEIGHT) as f64;
        if vid_h > max_vid_h {
            vid_h = max_vid_h;
            vid_w = vid_h * aspect;
        }
    }
    let min_vid_w = MIN_VIDEO_EXTENT as f64;
    if vid_w < min_vid_w {
        vid_w = min_vid_w;
        vid_h = vid_w / aspect;
    }

    (
        (vid_w.round() as u32) + SIDEBAR_WIDTH,
        (vid_h.round() as u32) + HEADER_HEIGHT,
    )
}

pub fn reset_content_size(
    video_width: u32,
    video_height: u32,
    current_width_dip: u32,
    current_height_dip: u32,
) -> Option<(u32, u32)> {
    if video_width == 0 || video_height == 0 || current_width_dip <= SIDEBAR_WIDTH || current_height_dip <= HEADER_HEIGHT {
        return None;
    }
    let usable_w = (current_width_dip - SIDEBAR_WIDTH) as f64;
    let usable_h = (current_height_dip - HEADER_HEIGHT) as f64;
    let ratio = video_width as f64 / video_height as f64;
    let bars_w = usable_w - usable_h * ratio;
    let bars_h = usable_h - usable_w / ratio;
    let min_w = SIDEBAR_WIDTH + MIN_VIDEO_EXTENT;
    let min_h = HEADER_HEIGHT + MIN_VIDEO_EXTENT;

    if bars_w > 1.0 {
        let next_w = ((usable_h * ratio).round() as u32 + SIDEBAR_WIDTH).max(min_w);
        if next_w < current_width_dip {
            return Some((next_w, current_height_dip));
        }
    } else if bars_h > 1.0 {
        let next_h = ((usable_w / ratio).round() as u32 + HEADER_HEIGHT).max(min_h);
        if next_h < current_height_dip {
            return Some((current_width_dip, next_h));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_reserved_scrcpy_options_and_eats_their_values() {
        let (args, ignored) =
            parse_scrcpy_extra_args("--no-mouse-hover -s EVIL --max-size=720 --window-borderless --bit-rate 8M");
        assert_eq!(args, vec!["--no-mouse-hover", "--bit-rate", "8M"]);
        assert_eq!(
            ignored,
            vec!["-s", "EVIL", "--max-size=720", "--window-borderless"]
        );
    }

    #[test]
    fn builds_embedded_vs_standalone_args_and_respects_user_keyboard() {
        let extra = vec!["--keyboard=sdk".to_string(), "--no-mouse-hover".to_string()];
        let embedded = build_scrcpy_args(&ScrcpyArgsConfig {
            serial: "ABC123",
            token: "tok1",
            display_title: "Redmi (C123)",
            max_size: DEFAULT_MAX_SIZE,
            clipboard_ctrl_shortcuts: true,
            extra_args: &extra,
            embedded: true,
        });
        assert!(embedded.contains(&"--window-borderless".to_string()));
        assert!(embedded.contains(&"--window-title=adbfm-scrcpy-tok1".to_string()));
        assert!(!embedded.contains(&"--keyboard=uhid".to_string()));
        assert!(embedded.contains(&"--keyboard=sdk".to_string()));

        let standalone = build_scrcpy_args(&ScrcpyArgsConfig {
            serial: "ABC123",
            token: "tok1",
            display_title: "Redmi (C123)",
            max_size: DEFAULT_MAX_SIZE,
            clipboard_ctrl_shortcuts: false,
            extra_args: &[],
            embedded: false,
        });
        assert!(!standalone.contains(&"--window-borderless".to_string()));
        assert!(standalone.contains(&"--window-title=HASH · Redmi (C123)".to_string()));
        assert!(standalone.contains(&"--shortcut-mod=lalt,lsuper,lctrl".to_string()));
        assert!(standalone.contains(&"--keyboard=uhid".to_string()));
    }

    #[test]
    fn computes_fit_rect_and_reset_size_preserving_aspect_ratio() {
        let avail = Rect {
            x: 0,
            y: 40,
            width: 800,
            height: 600,
        };
        let fitted = fit_rect(avail, 1000, 1000);
        assert_eq!(
            fitted,
            Rect {
                x: 100,
                y: 40,
                width: 600,
                height: 600
            }
        );
        // 画面 1:1，当前内容区宽 856 高 640 → 可用区 800x600，左右多 200px 黑边 → 收宽至 656
        assert_eq!(reset_content_size(1000, 1000, 856, 640), Some((656, 640)));

        // 竖屏 1080x2400（0.45 比例）在 max_height=900 下：可用高 860，可用宽 387，窗口 443x900（零黑边）
        let (w, h) = window_fit_size(864, 1920, 1.0, 900, 0.7);
        assert_eq!((w, h), (443, 900));
        assert_eq!(reset_content_size(864, 1920, w, h), None);
    }

    #[test]
    fn locks_aspect_ratio_on_all_edges_and_corners_with_zero_black_bars() {
        // 1080x2400 (0.45)，DPI 1.0，无额外外框：fixed_w=56, fixed_h=40
        // 1) 向右拖宽到 506 -> 视频宽 450 -> 视频高应为 1000 -> 窗口高 1040
        let right = lock_aspect_edges(
            ResizeEdge::Right,
            WindowEdges {
                left: 100,
                top: 50,
                right: 606,
                bottom: 950,
            },
            0,
            0,
            1.0,
            1080,
            2400,
        );
        assert_eq!(right.left, 100);
        assert_eq!(right.top, 50);
        assert_eq!(right.right - right.left, 506);
        assert_eq!(right.bottom - right.top, 1040);

        // 2) 拖左上角：必须锚定右下角 (right=500, bottom=940) 不漂移，且结果比例精准无黑边
        let tl = lock_aspect_edges(
            ResizeEdge::TopLeft,
            WindowEdges {
                left: 50,
                top: 40,
                right: 500,
                bottom: 940,
            },
            0,
            0,
            1.0,
            1080,
            2400,
        );
        assert_eq!(tl.right, 500);
        assert_eq!(tl.bottom, 940);
        let vid_w = (tl.right - tl.left) - SIDEBAR_WIDTH as i32;
        let vid_h = (tl.bottom - tl.top) - HEADER_HEIGHT as i32;
        let ratio = vid_w as f64 / vid_h as f64;
        assert!((ratio - 0.45).abs() < 0.005);
    }
}
