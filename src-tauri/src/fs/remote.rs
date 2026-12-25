//! 远程目录列举与设备时区缓存（完整移植自 `electron/fs/remote.ts`）。

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

use crate::adb::client::AdbClient;
use crate::adb::list_parser::{
    base_name, normalize_absolute_path, parse_ls_long_with_stats, parse_stat_with_format,
    unknown_entry, FileEntry, STAT_FORMAT,
};
use crate::adb::shellsafe::{is_expressible, shell_quote};
use crate::error::{
    E_INVALID_PATH, E_LIST_FAILED, E_NOT_A_DIRECTORY, E_NOT_FOUND, E_NO_PERMISSION,
    E_PARSE_DEGRADED,
};

pub const PARSE_DEGRADE_RATIO: f64 = 0.2;
pub const LIST_TIMEOUT_MS: u64 = 60_000;
const STAT_BATCH_COUNT: usize = 64;
const STAT_BATCH_CHARS: usize = 3_000;
const READLINK_BATCH_COUNT: usize = 64;
const TZ_COMMAND: &str = "date +%z";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsListData {
    pub serial: String,
    pub dir: String,
    pub entries: Vec<FileEntry>,
    pub degraded: bool,
    pub unparsed: usize,
    pub used_fallback: bool,
    pub exit_code: Option<i32>,
    pub tz_offset_minutes: i32,
}

fn tz_cache() -> &'static Mutex<HashMap<String, i32>> {
    static CACHE: OnceLock<Mutex<HashMap<String, i32>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn clear_device_tz_cache(serial: &str) {
    if serial.is_empty() {
        return;
    }
    if let Ok(mut guard) = tz_cache().lock() {
        guard.remove(serial);
    }
}

pub fn parse_tz_offset(text: &str) -> Option<i32> {
    let trimmed = text.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 5 {
        return None;
    }
    let sign = match bytes[0] {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let rest = &trimmed[1..];
    let (h_str, m_str) = if rest.len() == 4 {
        (&rest[..2], &rest[2..4])
    } else if rest.len() == 5 && rest.as_bytes()[2] == b':' {
        (&rest[..2], &rest[3..5])
    } else {
        return None;
    };
    let hours: i32 = h_str.parse().ok()?;
    let mins: i32 = m_str.parse().ok()?;
    if hours > 14 || mins > 59 {
        return None;
    }
    Some(sign * (hours * 60 + mins))
}

pub async fn resolve_device_tz(client: &AdbClient, adb_path: &str) -> i32 {
    let key = client
        .serial
        .clone()
        .unwrap_or_else(|| adb_path.to_string());
    if let Ok(guard) = tz_cache().lock() {
        if let Some(&cached) = guard.get(&key) {
            return cached;
        }
    }
    if let Ok(res) = client.run(adb_path, &["shell", TZ_COMMAND], 10_000).await {
        if let Some(parsed) = parse_tz_offset(&res.stdout) {
            if let Ok(mut guard) = tz_cache().lock() {
                guard.insert(key, parsed);
            }
            return parsed;
        }
    }
    0
}

pub fn normalize_dir(dir: &str) -> Result<String, &'static str> {
    if !is_expressible(dir) || dir.trim().is_empty() {
        return Err(E_INVALID_PATH);
    }
    Ok(normalize_absolute_path(dir, None))
}

pub fn join_path(base: &str, name: &str) -> Result<String, &'static str> {
    if !is_expressible(base) || !is_expressible(name) {
        return Err(E_INVALID_PATH);
    }
    if name.starts_with('/') {
        Ok(normalize_absolute_path(name, None))
    } else {
        Ok(normalize_absolute_path(name, Some(base)))
    }
}

/// 补尾斜杠：`/sdcard`、`/storage/self/primary` 是符号链接，必须带 `/` 才会列举目录内容。
pub fn ls_operand(dir: &str) -> Result<String, &'static str> {
    let normalized = normalize_dir(dir)?;
    if normalized == "/" {
        Ok("/".to_string())
    } else {
        Ok(format!("{}/", normalized))
    }
}

fn classify_error(stderr: &str) -> &'static str {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("permission denied") {
        return E_NO_PERMISSION;
    }
    if lower.contains("not a directory") {
        return E_NOT_A_DIRECTORY;
    }
    if lower.contains("no such file or directory") {
        return E_NOT_FOUND;
    }
    E_LIST_FAILED
}

fn unique_names(text: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in text.split('\n') {
        let name = raw.strip_suffix('\r').unwrap_or(raw);
        if name.is_empty() || !seen.insert(name.to_string()) {
            continue;
        }
        out.push(name.to_string());
    }
    out
}

fn chunk_names(names: &[String], dir: &str) -> Vec<Vec<String>> {
    let mut batches = Vec::new();
    let mut current = Vec::new();
    let mut chars = 0usize;
    for name in names {
        let Ok(full) = join_path(dir, name) else {
            continue;
        };
        if current.len() >= STAT_BATCH_COUNT
            || (!current.is_empty() && chars + full.len() > STAT_BATCH_CHARS)
        {
            batches.push(std::mem::take(&mut current));
            chars = 0;
        }
        chars += full.len();
        current.push(full);
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

async fn fill_link_targets(
    client: &AdbClient,
    adb_path: &str,
    dir: &str,
    links: &[String],
) -> HashMap<String, String> {
    let mut targets = HashMap::new();
    for batch in links.chunks(READLINK_BATCH_COUNT) {
        let mut quoted = Vec::with_capacity(batch.len());
        let mut ok = true;
        for name in batch {
            match join_path(dir, name).and_then(|p| shell_quote(&p)) {
                Ok(q) => quoted.push(q),
                Err(_) => {
                    ok = false;
                    break;
                }
            }
        }
        if !ok {
            continue;
        }
        let cmd = format!("readlink -- {}", quoted.join(" "));
        let Ok(res) = client.run(adb_path, &["shell", &cmd], LIST_TIMEOUT_MS).await else {
            continue;
        };
        let mut lines: Vec<&str> = res
            .stdout
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l))
            .collect();
        if lines.last() == Some(&"") {
            lines.pop();
        }
        if lines.len() != batch.len() {
            continue;
        }
        for (name, target) in batch.iter().zip(lines.into_iter()) {
            if !target.is_empty() {
                targets.insert(name.clone(), target.to_string());
            }
        }
    }
    targets
}

async fn fallback_list(
    client: &AdbClient,
    adb_path: &str,
    dir: &str,
) -> Option<Vec<FileEntry>> {
    let operand = ls_operand(dir).ok()?;
    let quoted_op = shell_quote(&operand).ok()?;
    let cmd = format!("LC_ALL=C ls -1A -- {}", quoted_op);
    let names_res = client.run(adb_path, &["shell", &cmd], LIST_TIMEOUT_MS).await.ok()?;
    let names = unique_names(&names_res.stdout);
    if names.is_empty() {
        return None;
    }

    let mut by_name: HashMap<String, FileEntry> = HashMap::new();
    let fmt_quoted = shell_quote(STAT_FORMAT).ok()?;
    for batch in chunk_names(&names, dir) {
        let quoted: Vec<String> = batch
            .iter()
            .filter_map(|p| shell_quote(p).ok())
            .collect();
        if quoted.is_empty() {
            continue;
        }
        let stat_cmd = format!("LC_ALL=C stat -c {} -- {}", fmt_quoted, quoted.join(" "));
        if let Ok(res) = client.run(adb_path, &["shell", &stat_cmd], LIST_TIMEOUT_MS).await {
            for entry in parse_stat_with_format(&res.stdout) {
                let bname = base_name(&entry.name).to_string();
                by_name.insert(bname, entry);
            }
        }
    }

    let link_names: Vec<String> = names
        .iter()
        .filter(|n| by_name.get(*n).is_some_and(|e| e.is_link))
        .cloned()
        .collect();
    let link_targets = if link_names.is_empty() {
        HashMap::new()
    } else {
        fill_link_targets(client, adb_path, dir, &link_names).await
    };

    Some(
        names
            .into_iter()
            .map(|name| match by_name.get(&name) {
                Some(found) => {
                    let mut entry = found.clone();
                    entry.name = name.clone();
                    if entry.is_link {
                        if let Some(target) = link_targets.get(&name) {
                            entry.link_target = Some(target.clone());
                            entry.link_target_resolved = join_path(dir, target).ok();
                        }
                    }
                    entry
                }
                None => unknown_entry(name),
            })
            .collect(),
    )
}

/// 列举远程目录（保留半可读容错与 `ls -1A + stat` 降级链）。
pub async fn list_dir_detailed(
    serial: &str,
    adb_path: &str,
    dir: &str,
) -> Result<FsListData, &'static str> {
    let normalized = normalize_dir(dir)?;
    let client = AdbClient::for_serial(serial);
    let tz_offset_minutes = resolve_device_tz(&client, adb_path).await;

    let operand = ls_operand(&normalized)?;
    let cmd = format!("LC_ALL=C ls -lA -- {}", shell_quote(&operand)?);
    let list_res = client
        .run(adb_path, &["shell", &cmd], LIST_TIMEOUT_MS)
        .await?;

    let parsed = parse_ls_long_with_stats(&list_res.stdout, Some(&normalized), tz_offset_minutes);
    let total = parsed.entries.len() + parsed.unparsed;

    if list_res.code != Some(0) && total == 0 {
        return Err(classify_error(&list_res.stderr));
    }

    if total == 0 {
        return Ok(FsListData {
            serial: serial.to_string(),
            dir: normalized,
            entries: vec![],
            degraded: false,
            unparsed: 0,
            used_fallback: false,
            exit_code: list_res.code,
            tz_offset_minutes,
        });
    }

    let ratio = (parsed.unparsed as f64) / (total as f64);
    if ratio <= PARSE_DEGRADE_RATIO {
        return Ok(FsListData {
            serial: serial.to_string(),
            dir: normalized,
            entries: parsed.entries,
            degraded: false,
            unparsed: parsed.unparsed,
            used_fallback: false,
            exit_code: list_res.code,
            tz_offset_minutes,
        });
    }

    let Some(filled) = fallback_list(&client, adb_path, &normalized).await else {
        if parsed.entries.is_empty() {
            return Err(E_PARSE_DEGRADED);
        }
        return Ok(FsListData {
            serial: serial.to_string(),
            dir: normalized,
            entries: parsed.entries,
            degraded: true,
            unparsed: parsed.unparsed,
            used_fallback: true,
            exit_code: list_res.code,
            tz_offset_minutes,
        });
    };

    let parsed_by_name: HashMap<String, FileEntry> = parsed
        .entries
        .iter()
        .map(|e| (e.name.clone(), e.clone()))
        .collect();
    let mut filled_names = HashSet::new();
    let mut merged: Vec<FileEntry> = filled
        .into_iter()
        .map(|e| {
            filled_names.insert(e.name.clone());
            parsed_by_name.get(&e.name).cloned().unwrap_or(e)
        })
        .collect();
    for entry in parsed.entries {
        if !filled_names.contains(&entry.name) {
            merged.push(entry);
        }
    }
    if merged.is_empty() {
        return Err(E_PARSE_DEGRADED);
    }

    Ok(FsListData {
        serial: serial.to_string(),
        dir: normalized,
        entries: merged,
        degraded: true,
        unparsed: parsed.unparsed,
        used_fallback: true,
        exit_code: list_res.code,
        tz_offset_minutes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tz_offset_formats() {
        assert_eq!(parse_tz_offset("+0800\r\n"), Some(480));
        assert_eq!(parse_tz_offset("-05:30"), Some(-330));
        assert_eq!(parse_tz_offset("+0000"), Some(0));
        assert_eq!(parse_tz_offset("invalid"), None);
    }

    #[test]
    fn ls_operand_adds_trailing_slash_except_root() {
        assert_eq!(ls_operand("/"), Ok("/".into()));
        assert_eq!(ls_operand("/sdcard"), Ok("/sdcard/".into()));
        assert_eq!(ls_operand("/sdcard/DCIM/"), Ok("/sdcard/DCIM/".into()));
    }
}
