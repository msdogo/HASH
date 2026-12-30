//! `ls -lA` 与 `stat -c` 解析器（完整移植自 `electron/adb/list-parser.ts`）。
//!
//! 保留全部真机踩坑规则：
//! 1. 字符/块设备行 `主, 次` 尺寸列；
//! 2. 权限位含 `s/S/t/T` 及尾部 `.` / `+`；
//! 3. 属主/属组兼容数字 UID；
//! 4. 时间列后仅消费【一个】分隔空白，严格保留文件名前导空格；
//! 5. 软链接 `name -> target` 借助 `size == target.len()`（UTF-8 字节数）消歧。

use serde::{Deserialize, Serialize};

use crate::adb::shellsafe::is_expressible;

pub const STAT_FORMAT: &str = "%A|%U|%G|%s|%Y|%n";
const MAX_UNPARSED_SAMPLES: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub is_dir: bool,
    pub is_link: bool,
    pub size: u64,
    pub mtime: i64,
    pub mode: String,
    pub owner: String,
    pub group: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_target_resolved: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta_known: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct ParseStats {
    pub entries: Vec<FileEntry>,
    pub unparsed: usize,
    #[allow(dead_code)]
    pub unparsed_samples: Vec<String>,
}

/// 归一化绝对路径：折叠重复斜杠、消掉 `.`、`..` 在根处夹住。
pub fn normalize_absolute_path(input: &str, base: Option<&str>) -> String {
    let combined;
    let start = match base {
        Some(b) => {
            combined = format!("{}/{}", b, input);
            combined.as_str()
        }
        None => input,
    };
    let mut segments: Vec<&str> = Vec::new();
    for seg in start.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            segments.pop();
            continue;
        }
        segments.push(seg);
    }
    format!("/{}", segments.join("/"))
}

fn resolve_link_target(target: &str, dir: Option<&str>) -> Option<String> {
    if !is_expressible(target) {
        return None;
    }
    if target.starts_with('/') {
        return Some(normalize_absolute_path(target, None));
    }
    let d = dir?;
    if d.is_empty() {
        return None;
    }
    Some(normalize_absolute_path(target, Some(d)))
}

fn is_valid_mode(mode: &str) -> bool {
    let bytes = mode.as_bytes();
    if bytes.len() != 10 {
        return false;
    }
    if !matches!(bytes[0], b'-' | b'd' | b'l' | b'b' | b'c' | b'p' | b's') {
        return false;
    }
    bytes[1..].iter().all(|b| {
        matches!(
            b,
            b'r' | b'w' | b'x' | b's' | b'S' | b't' | b'T' | b'-'
        )
    })
}

fn consume_hspaces(s: &str) -> Option<&str> {
    let trimmed = s.trim_start_matches([' ', '\t']);
    if trimmed.len() == s.len() {
        None
    } else {
        Some(trimmed)
    }
}

fn take_token(s: &str) -> Option<(&str, &str)> {
    let end = s
        .find([' ', '\t'])
        .unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    Some((&s[..end], &s[end..]))
}

/// Howard Hinnant 算法：公历日期 → 距 1970-01-01 的天数（零外部时间 crate，跨平台确定值）。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn utc_ms(year: i64, month: i64, day: i64, hour: i64, minute: i64, second: i64) -> Option<i64> {
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3_600 + minute * 60 + second;
    Some(secs * 1_000)
}

fn current_utc_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn utc_year_of_ms(now_ms: i64) -> i64 {
    let secs = now_ms.div_euclid(1_000);
    let days = secs.div_euclid(86_400) + 719_468;
    let era = days.div_euclid(146_097);
    let doe = days - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 { y + 1 } else { y }
}

/// 推算无年份 `ls` 时间列（如 `Dec 20 11:10`）所属年份：
/// 若按当年拼出的时间戳比当前时间超前超过 24 小时，说明该文件修改于去年。
fn infer_recent_year_ms(month: i64, day: i64, hour: i64, minute: i64, second: i64, now_ms: i64) -> Option<i64> {
    let cur_year = utc_year_of_ms(now_ms);
    let candidate = utc_ms(cur_year, month, day, hour, minute, second)?;
    if candidate > now_ms + 86_400_000 {
        utc_ms(cur_year - 1, month, day, hour, minute, second)
    } else {
        Some(candidate)
    }
}

fn parse_month(word: &str) -> Option<i64> {
    match word.to_ascii_lowercase().as_str() {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => None,
    }
}

fn parse_hhmmss(token: &str) -> Option<(i64, i64, i64)> {
    let mut parts = token.split(':');
    let h: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let s: i64 = match parts.next() {
        Some(sec) => {
            if parts.next().is_some() {
                return None;
            }
            sec.parse().ok()?
        }
        None => 0,
    };
    Some((h, m, s))
}

fn parse_iso_date(token: &str) -> Option<(i64, i64, i64)> {
    let mut parts = token.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let mo: i64 = parts.next()?.parse().ok()?;
    let d: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || token.len() != 10 {
        return None;
    }
    Some((y, mo, d))
}

/// 解析时间列并返回 `(local_ms, 剩余切片)`。
/// 关键红线：时间列末尾**只消费一个**空格或制表符，剩下的前导空格归文件名本身。
fn parse_time_column(rest: &str) -> Option<(i64, &str)> {
    let (first, after_first) = take_token(rest)?;
    let first_byte = after_first.as_bytes().first().copied()?;
    if first_byte != b' ' && first_byte != b'\t' {
        return None;
    }

    // 1) ISO 日期：YYYY-MM-DD [HH:MM[:SS]]<单个空白>
    if let Some((y, mo, d)) = parse_iso_date(first) {
        let after_ws = after_first.trim_start_matches([' ', '\t']);
        if let Some((second, after_second)) = take_token(after_ws) {
            if let Some((h, mi, s)) = parse_hhmmss(second) {
                if let Some(&sep) = after_second.as_bytes().first() {
                    if sep == b' ' || sep == b'\t' {
                        let ms = utc_ms(y, mo, d, h, mi, s)?;
                        return Some((ms, &after_second[1..]));
                    }
                }
            }
        }
        // 只有日期：仅吃一个空白
        let ms = utc_ms(y, mo, d, 0, 0, 0)?;
        return Some((ms, &after_first[1..]));
    }

    // 2) 英文月名：Jan  5 11:10<单个空白> 或 Jan  5  2023<单个空白>
    if first.len() == 3 {
        let month = parse_month(first)?;
        let after_month = consume_hspaces(after_first)?;
        let (day_tok, after_day) = take_token(after_month)?;
        let day: i64 = day_tok.parse().ok()?;
        let after_day_ws = consume_hspaces(after_day)?;
        let (third, after_third) = take_token(after_day_ws)?;
        let sep = after_third.as_bytes().first().copied()?;
        if sep != b' ' && sep != b'\t' {
            return None;
        }
        if let Some((h, mi, s)) = parse_hhmmss(third) {
            let ms = infer_recent_year_ms(month, day, h, mi, s, current_utc_ms())?;
            return Some((ms, &after_third[1..]));
        }
        if third.len() == 4 {
            let year: i64 = third.parse().ok()?;
            let ms = utc_ms(year, month, day, 0, 0, 0)?;
            return Some((ms, &after_third[1..]));
        }
    }

    None
}

/// 拆分软链接 `name -> target`，用 `target.len() == size`（UTF-8 字节数）消歧。
pub fn split_link_line(rest: &str, size: u64) -> (&str, Option<&str>) {
    let mut fallback: Option<usize> = None;
    let mut search_end = rest.len();
    while let Some(idx) = rest[..search_end].rfind(" -> ") {
        let target = &rest[idx + 4..];
        if fallback.is_none() {
            fallback = Some(idx);
        }
        if target.len() as u64 == size {
            return (&rest[..idx], Some(target));
        }
        if idx == 0 {
            break;
        }
        search_end = idx;
    }
    match fallback {
        Some(idx) => (&rest[..idx], Some(&rest[idx + 4..])),
        None => (rest, None),
    }
}

fn parse_line(line: &str, dir: Option<&str>, tz_offset_minutes: i32) -> Option<FileEntry> {
    let (raw_mode, after_mode) = take_token(line)?;
    let mode_clean = raw_mode.trim_end_matches(['.', '+']);
    if !is_valid_mode(mode_clean) {
        return None;
    }
    let type_char = mode_clean.as_bytes()[0];
    let rest = consume_hspaces(after_mode)?;

    // 硬链接数
    let (nlink, rest) = take_token(rest)?;
    if !nlink.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let rest = consume_hspaces(rest)?;

    // 属主、属组
    let (owner, rest) = take_token(rest)?;
    let rest = consume_hspaces(rest)?;
    let (group, rest) = take_token(rest)?;
    let rest = consume_hspaces(rest)?;

    // 尺寸列（字符/块设备是 "major, minor"）
    let (size, rest): (u64, &str) = if type_char == b'c' || type_char == b'b' {
        let comma_idx = rest.find(',')?;
        let major_str = rest[..comma_idx].trim();
        let major: u64 = major_str.parse().ok()?;
        let after_comma = rest[comma_idx + 1..].trim_start_matches([' ', '\t']);
        let (minor_str, after_minor) = take_token(after_comma)?;
        if !minor_str.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        (major, consume_hspaces(after_minor)?)
    } else {
        let (size_tok, after_size) = take_token(rest)?;
        let size: u64 = size_tok.parse().ok()?;
        (size, consume_hspaces(after_size)?)
    };

    let (local_ms, name_rest) = parse_time_column(rest)?;
    if name_rest.is_empty() || !is_expressible(name_rest) {
        return None;
    }

    let is_link = type_char == b'l';
    let (final_name, link_target) = if is_link {
        let (n, t) = split_link_line(name_rest, size);
        if n.is_empty() {
            return None;
        }
        (n.to_string(), t.map(|s| s.to_string()))
    } else {
        (name_rest.to_string(), None)
    };

    let link_target_resolved = link_target
        .as_deref()
        .and_then(|t| resolve_link_target(t, dir));

    Some(FileEntry {
        name: final_name,
        is_dir: type_char == b'd',
        is_link,
        size,
        mtime: local_ms - (tz_offset_minutes as i64) * 60_000,
        mode: mode_clean.to_string(),
        owner: owner.to_string(),
        group: group.to_string(),
        link_target,
        link_target_resolved,
        meta_known: Some(true),
    })
}

fn is_total_line(line: &str) -> bool {
    let trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix("total") {
        let num = rest.trim();
        !num.is_empty() && num.bytes().all(|b| b.is_ascii_digit())
    } else {
        false
    }
}

pub fn parse_ls_long_with_stats(text: &str, dir: Option<&str>, tz_offset_minutes: i32) -> ParseStats {
    let mut entries = Vec::new();
    let mut unparsed_samples = Vec::new();
    let mut unparsed = 0usize;

    for raw in text.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if line.trim().is_empty() || is_total_line(line) {
            continue;
        }
        match parse_line(line, dir, tz_offset_minutes) {
            Some(entry) => entries.push(entry),
            None => {
                unparsed += 1;
                if unparsed_samples.len() < MAX_UNPARSED_SAMPLES {
                    unparsed_samples.push(line.to_string());
                }
            }
        }
    }

    ParseStats {
        entries,
        unparsed,
        unparsed_samples,
    }
}

pub fn parse_stat_with_format(text: &str) -> Vec<FileEntry> {
    let mut out = Vec::new();
    for raw in text.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.splitn(6, '|');
        let (Some(mode), Some(owner), Some(group), Some(size_s), Some(sec_s), Some(name)) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            continue;
        };
        let mode_clean = mode.get(..10).unwrap_or("");
        if !is_valid_mode(mode_clean) {
            continue;
        }
        let (Ok(size), Ok(secs)) = (size_s.parse::<u64>(), sec_s.parse::<i64>()) else {
            continue;
        };
        if name.is_empty() || !is_expressible(name) {
            continue;
        }
        let first = mode_clean.as_bytes()[0];
        out.push(FileEntry {
            name: name.to_string(),
            is_dir: first == b'd',
            is_link: first == b'l',
            size,
            mtime: secs * 1_000,
            mode: mode_clean.to_string(),
            owner: owner.to_string(),
            group: group.to_string(),
            link_target: None,
            link_target_resolved: None,
            meta_known: Some(true),
        });
    }
    out
}

pub fn base_name(full_path: &str) -> &str {
    let trimmed = if full_path != "/" {
        full_path.strip_suffix('/').unwrap_or(full_path)
    } else {
        full_path
    };
    match trimmed.rfind('/') {
        Some(idx) => &trimmed[idx + 1..],
        None => trimmed,
    }
}

pub fn unknown_entry(name: String) -> FileEntry {
    FileEntry {
        name,
        is_dir: false,
        is_link: false,
        size: 0,
        mtime: 0,
        mode: String::new(),
        owner: String::new(),
        group: String::new(),
        link_target: None,
        link_target_resolved: None,
        meta_known: Some(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_device_lines_preserving_leading_spaces_and_symlinks() {
        let sample = "\
total 24\r\n\
drwxrws--x 4 u0_a123 media_rw 4096 2026-11-18 16:54 DCIM\r\n\
-rw-rw---- 1 10123 10123 128 2026-11-18 16:54:33  lead space.txt\r\n\
crw-rw-rw- 1 root root 10,  52 1970-01-01 08:00 ashmem\r\n\
lrw-r--r-- 1 root root 19 2026-11-18 16:54 a -> b -> /storage/emulated/0\r\n";

        let stats = parse_ls_long_with_stats(sample, Some("/sdcard"), 480);
        assert_eq!(stats.unparsed, 0);
        assert_eq!(stats.entries.len(), 4);

        assert_eq!(stats.entries[0].name, "DCIM");
        assert!(stats.entries[0].is_dir);

        // 前导空格必须保留
        assert_eq!(stats.entries[1].name, " lead space.txt");
        assert_eq!(stats.entries[1].size, 128);

        // 1970-01-01 08:00 (+08:00) → epoch 0
        assert_eq!(stats.entries[2].name, "ashmem");
        assert_eq!(stats.entries[2].size, 10);
        assert_eq!(stats.entries[2].mtime, 0);

        // 软链接借助 size=19 消歧（"/storage/emulated/0".len() == 19）
        assert_eq!(stats.entries[3].name, "a -> b");
        assert!(stats.entries[3].is_link);
        assert!(!stats.entries[3].is_dir);
        assert_eq!(
            stats.entries[3].link_target.as_deref(),
            Some("/storage/emulated/0")
        );
        assert_eq!(
            stats.entries[3].link_target_resolved.as_deref(),
            Some("/storage/emulated/0")
        );
    }

    #[test]
    fn parses_stat_fallback_preserving_pipes_in_name() {
        let out = "-rw-r--r--|root|root|42|1700000000|/sdcard/a|b.txt\r\n";
        let list = parse_stat_with_format(out);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "/sdcard/a|b.txt");
        assert_eq!(base_name(&list[0].name), "a|b.txt");
        assert_eq!(list[0].mtime, 1_700_000_000_000);
    }

    #[test]
    fn infers_previous_year_for_recent_ls_month_day_across_new_year() {
        // 假定当前为 2026-01-05 12:00 UTC，文件时间戳为 "Dec 20 11:10" → 应推算为 2025-12-20
        let jan5 = utc_ms(2026, 1, 5, 12, 0, 0).unwrap();
        let dec20 = infer_recent_year_ms(12, 20, 11, 10, 0, jan5).unwrap();
        assert_eq!(dec20, utc_ms(2025, 12, 20, 11, 10, 0).unwrap());

        // 若为当年早些时候（Jan 3），保持 2026
        let jan3 = infer_recent_year_ms(1, 3, 9, 0, 0, jan5).unwrap();
        assert_eq!(jan3, utc_ms(2026, 1, 3, 9, 0, 0).unwrap());
    }
}
