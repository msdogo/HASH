//! HASH 统一浅色设计系统与格式化工具（零 CSS / 零 WebView，纯 GPUI 原生着色）。

use gpui_kit::{rgb, Hsla};
use hash_core::devices::DeviceSession;

pub fn bg_shell() -> Hsla {
    rgb(0xE9ECEE).into()
}

pub fn bg_card() -> Hsla {
    rgb(0xFFFFFF).into()
}

pub fn bg_subtle() -> Hsla {
    rgb(0xF4F6F8).into()
}

pub fn bg_hover() -> Hsla {
    rgb(0xDFE4E7).into()
}

pub fn bg_selected() -> Hsla {
    rgb(0xE6EEF8).into()
}

pub fn border_color() -> Hsla {
    rgb(0xD8DDE1).into()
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

pub fn accent_dark() -> Hsla {
    rgb(0x141618).into()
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
