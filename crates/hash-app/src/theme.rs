//! HASH 统一浅色设计系统与格式化工具（零 CSS / 零 WebView，纯 GPUI 原生着色）。

use gpui_kit::{hsla, rgb, Hsla};
use hash_core::devices::DeviceSession;

pub fn bg_shell() -> Hsla {
    rgb(0xE9ECEE).into()
}

pub fn bg_card() -> Hsla {
    rgb(0xFFFFFF).into()
}

pub fn bg_subtle() -> Hsla {
    rgb(0xF7F8F9).into()
}

pub fn bg_pill() -> Hsla {
    rgb(0xEFF1F3).into()
}

pub fn bg_hover() -> Hsla {
    rgb(0xDFE4E7).into()
}

/// 1.0.0 工业信号橙浅暖选中背景
pub fn bg_selected() -> Hsla {
    rgb(0xFFF4F0).into()
}

pub fn border_color() -> Hsla {
    rgb(0xD8DDE1).into()
}

pub fn border_subtle() -> Hsla {
    rgb(0xE5E8EB).into()
}

pub fn text_primary() -> Hsla {
    rgb(0x141618).into()
}

pub fn text_secondary() -> Hsla {
    rgb(0x4E565E).into()
}

pub fn text_muted() -> Hsla {
    rgb(0x7C858E).into()
}

/// 1.0.0 工业信号橙主强调色
pub fn accent_orange() -> Hsla {
    rgb(0xE8491D).into()
}

pub fn accent_orange_hover() -> Hsla {
    rgb(0xD23C14).into()
}

pub fn green_image() -> Hsla {
    rgb(0x15803D).into()
}

pub fn green_done() -> Hsla {
    rgb(0x16A34A).into()
}

pub fn orange_track() -> Hsla {
    rgb(0xF5CFC3).into()
}

pub fn white_alpha(alpha: f32) -> Hsla {
    hsla(0.0, 0.0, 1.0, alpha)
}

/// 底部悬浮菜单栏深色磨砂玻璃底色与高光描边
pub fn glass_bar_bg() -> Hsla {
    hsla(210.0 / 360.0, 0.12, 0.11, 0.78)
}

pub fn glass_bar_border() -> Hsla {
    hsla(0.0, 0.0, 1.0, 0.24)
}

/// 为暂无光栅图标的应用生成柔和的确定性占位徽章配色 `(bg, fg)`。
pub fn app_monogram_colors(pkg: &str) -> (Hsla, Hsla) {
    const PALETTE: &[(u32, u32)] = &[
        (0xFFF0EB, 0xD23C14), // 橙
        (0xECFDF5, 0x047857), // 绿
        (0xEFF6FF, 0x1D4ED8), // 蓝
        (0xF5F3FF, 0x6D28D9), // 紫
        (0xFEF3C7, 0xB45309), // 琥珀
        (0xECFEFF, 0x0E7490), // 青
    ];
    let hash = pkg
        .bytes()
        .fold(0usize, |acc, b| acc.wrapping_mul(31).wrapping_add(b as usize));
    let (bg, fg) = PALETTE[hash % PALETTE.len()];
    (rgb(bg).into(), rgb(fg).into())
}

pub fn emerald() -> Hsla {
    rgb(0x10B981).into()
}

pub fn amber() -> Hsla {
    rgb(0xF59E0B).into()
}

pub fn danger() -> Hsla {
    rgb(0xDC2626).into()
}

pub fn danger_bg() -> Hsla {
    rgb(0xFEF2F2).into()
}

pub fn mirror_stage() -> Hsla {
    rgb(0x171717).into()
}

pub fn serial_tail(serial: &str) -> &str {
    if serial.len() > 4 {
        &serial[serial.len() - 4..]
    } else {
        serial
    }
}

pub fn device_label(device: &DeviceSession) -> String {
    match device.model.as_deref() {
        Some(m) if !m.trim().is_empty() => m.trim().to_string(),
        _ => device.serial.clone(),
    }
}

pub fn format_size(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{} B", bytes);
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut val = bytes as f64 / 1024.0;
    let mut idx = 0usize;
    while val >= 1024.0 && idx + 1 < units.len() {
        val /= 1024.0;
        idx += 1;
    }
    format!("{:.1} {}", val, units[idx])
}

/// 按设备时区把毫秒时间戳格式化成 `YYYY-MM-DD HH:MM`。
pub fn format_mtime(mtime_ms: i64, tz_offset_minutes: i32) -> String {
    let total_secs = (mtime_ms / 1000) + (tz_offset_minutes as i64) * 60;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;

    // Howard Hinnant inverse civil algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{:04}-{:02}-{:02} {:02}:{:02}", year, m, d, hour, min)
}

/// 格式化传输记录时间戳为 `MM-DD HH:MM:SS`。
pub fn format_transfer_time(ts_ms: u64, tz_offset_minutes: i32) -> String {
    let total_secs = (ts_ms as i64 / 1000) + (tz_offset_minutes as i64) * 60;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;
    let sec = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };

    format!("{:02}-{:02} {:02}:{:02}:{:02}", m, d, hour, min, sec)
}

/// 格式化传输耗时（如 `0.3s`、`12.4s`、`1m 05s`）。
pub fn format_duration_ms(ms: u64) -> String {
    if ms < 100 {
        return "<0.1s".to_string();
    }
    if ms < 60_000 {
        return format!("{:.1}s", ms as f64 / 1000.0);
    }
    let total_secs = ms / 1000;
    let mins = total_secs / 60;
    let secs = total_secs % 60;
    format!("{}m {:02}s", mins, secs)
}

pub fn path_segments(cwd: &str) -> Vec<(String, String)> {
    let mut out = vec![("/".to_string(), "/".to_string())];
    let mut acc = String::new();
    for seg in cwd.split('/').filter(|s| !s.is_empty()) {
        acc.push('/');
        acc.push_str(seg);
        out.push((seg.to_string(), acc.clone()));
    }
    out
}

pub fn parent_dir(cwd: &str) -> Option<String> {
    let trimmed = cwd.trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.rfind('/') {
        Some(0) | None => Some("/".to_string()),
        Some(idx) => Some(trimmed[..idx].to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_transfer_time_and_duration() {
        assert_eq!(format_duration_ms(40), "<0.1s");
        assert_eq!(format_duration_ms(420), "0.4s");
        assert_eq!(format_duration_ms(65_000), "1m 05s");
        // 2026-12-29 03:46:33 UTC -> +08:00 = 12-29 11:46:33
        assert_eq!(
            format_transfer_time(1_798_515_993_000, 480),
            "12-29 11:46:33"
        );
    }
}
