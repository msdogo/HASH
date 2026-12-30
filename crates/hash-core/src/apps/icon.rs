//! 纯 Rust Android APK 应用图标提取与本地缓存（零外部 crate，直接基于 `adb exec-out unzip`）。
//!
//! 策略（兼顾速度与覆盖率）：
//! 1. 先命中本地磁盘缓存 `app-icons/<pkg>_<version_code>.(png|webp)`（毫秒级）；
//! 2. 快速路径：`unzip -l <base.apk>` 匹配标准 `ic_launcher` / `app_icon` 光栅图，按密度择优；
//! 3. 精准路径（适配 AAPT2 资源名混淆，如 `res/-6.webp` 与自适应图标 XML）：
//!    流式读取 `AndroidManifest.xml`（二进制 AXML）解析 `<application android:icon>` 的 `res_id`，
//!    再在 `resources.arsc`（支持标准/16-bit 紧凑/稀疏条目表）中反查全部密度配置下的 `.png` / `.webp` 路径；
//!    若指向自适应图标 `.xml`，自动追踪 `<foreground>` 的 `res_id` 继续反查；
//! 4. 通过 `adb exec-out unzip -p <apk> <entry>` 原始二进制流提取并校验 PNG/WebP 魔数后落盘缓存。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::adb::client::{configure_background_command, AdbClient};
use crate::adb::shellsafe::shell_quote;

const ICON_CMD_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_ARSC_BYTES: usize = 24 * 1024 * 1024;
const MAX_ICON_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppIconFormat {
    Png,
    Webp,
}

#[derive(Debug, Clone)]
pub struct AppIconData {
    pub format: AppIconFormat,
    pub bytes: Vec<u8>,
}

/// 校验字节流是否为有效 PNG 或 WebP 图像。
pub fn detect_icon_format(bytes: &[u8]) -> Option<AppIconFormat> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some(AppIconFormat::Png);
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(AppIconFormat::Webp);
    }
    None
}

fn cache_file_base(cache_dir: &Path, pkg: &str, version_code: i64) -> String {
    let safe_pkg: String = pkg
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let _ = cache_dir;
    format!("{}_{}", safe_pkg, version_code)
}

pub fn load_cached_icon(cache_dir: &Path, pkg: &str, version_code: i64) -> Option<AppIconData> {
    let base = cache_file_base(cache_dir, pkg, version_code);
    for (ext, fmt) in [("png", AppIconFormat::Png), ("webp", AppIconFormat::Webp)] {
        let p = cache_dir.join(format!("{}.{}", base, ext));
        if let Ok(bytes) = fs::read(&p) {
            if detect_icon_format(&bytes) == Some(fmt) {
                return Some(AppIconData { format: fmt, bytes });
            }
        }
    }
    None
}

static ICON_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn save_cached_icon(cache_dir: &Path, pkg: &str, version_code: i64, icon: &AppIconData) {
    let _ = fs::create_dir_all(cache_dir);
    let base = cache_file_base(cache_dir, pkg, version_code);
    let ext = match icon.format {
        AppIconFormat::Png => "png",
        AppIconFormat::Webp => "webp",
    };
    let path: PathBuf = cache_dir.join(format!("{}.{}", base, ext));
    let seq = ICON_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = cache_dir.join(format!("{}.{}.{}.tmp", base, std::process::id(), seq));
    if fs::write(&tmp, &icon.bytes).is_ok() && fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&tmp);
        let _ = fs::write(&path, &icon.bytes);
    }
}

/// 通过 `adb -s <serial> exec-out unzip -p <apk> <entry>` 原始二进制流读取 APK 内指定文件（流式封顶，防止超大文件撑爆内存）。
async fn exec_out_unzip_entry(
    serial: &str,
    adb_path: &str,
    apk_path: &str,
    entry: &str,
    max_bytes: usize,
) -> Option<Vec<u8>> {
    let q_apk = shell_quote(apk_path).ok()?;
    let q_entry = shell_quote(entry).ok()?;
    let shell_cmd = format!("unzip -p {} {}", q_apk, q_entry);

    let mut cmd = Command::new(adb_path);
    cmd.args(["-s", serial, "exec-out", &shell_cmd])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let mut child = cmd.spawn().ok()?;
    let mut stdout_pipe = child.stdout.take()?;

    let read_res = tokio::time::timeout(ICON_CMD_TIMEOUT, async {
        let mut buf = Vec::with_capacity(max_bytes.min(64 * 1024));
        let mut chunk = [0u8; 8192];
        loop {
            match stdout_pipe.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    if buf.len().saturating_add(n) > max_bytes {
                        return None;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                Err(_) => return None,
            }
        }
        let status = child.wait().await.ok()?;
        if !status.success() || buf.is_empty() {
            return None;
        }
        Some(buf)
    })
    .await;

    match read_res {
        Ok(Some(bytes)) => Some(bytes),
        _ => {
            let _ = child.kill().await;
            None
        }
    }
}

/// 从设备提取指定应用的图标（带磁盘缓存）。
pub async fn extract_app_icon(
    serial: &str,
    adb_path: &str,
    pkg: &str,
    version_code: i64,
    cache_dir: Option<&Path>,
) -> Option<AppIconData> {
    if let Some(dir) = cache_dir {
        if let Some(cached) = load_cached_icon(dir, pkg, version_code) {
            return Some(cached);
        }
    }

    let client = AdbClient::for_serial(serial);
    let q_pkg = shell_quote(pkg).ok()?;
    let pm_out = client
        .run(adb_path, &["shell", &format!("pm path {}", q_pkg)], 10_000)
        .await
        .ok()?;
    let apk_path = pm_out
        .stdout
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:"))
        .map(str::trim)
        .find(|p| p.ends_with(".apk"))?
        .to_string();

    // 1) 快速路径：通过 unzip -l 寻找明确命名的 launcher 光栅图
    let q_apk = shell_quote(&apk_path).ok()?;
    if let Ok(list_out) = client
        .run(adb_path, &["shell", &format!("unzip -l {}", q_apk)], 10_000)
        .await
    {
        if let Some(best_entry) = pick_launcher_entry_from_listing(&list_out.stdout) {
            if let Some(bytes) =
                exec_out_unzip_entry(serial, adb_path, &apk_path, &best_entry, MAX_ICON_BYTES).await
            {
                if let Some(format) = detect_icon_format(&bytes) {
                    let icon = AppIconData { format, bytes };
                    if let Some(dir) = cache_dir {
                        save_cached_icon(dir, pkg, version_code, &icon);
                    }
                    return Some(icon);
                }
            }
        }
    }

    // 2) 精准路径：解析 AndroidManifest.xml + resources.arsc（适配 AAPT2 资源名混淆与自适应图标）
    let manifest = exec_out_unzip_entry(
        serial,
        adb_path,
        &apk_path,
        "AndroidManifest.xml",
        MAX_MANIFEST_BYTES,
    )
    .await?;
    let icon_res_ids = parse_manifest_icon_res_ids(&manifest);
    if icon_res_ids.is_empty() {
        return None;
    }

    let arsc = exec_out_unzip_entry(
        serial,
        adb_path,
        &apk_path,
        "resources.arsc",
        MAX_ARSC_BYTES,
    )
    .await?;

    let mut candidate_paths = Vec::new();
    let mut xml_paths = Vec::new();
    for res_id in &icon_res_ids {
        for p in lookup_arsc_string_values(&arsc, *res_id) {
            let low = p.to_ascii_lowercase();
            if low.ends_with(".png") || low.ends_with(".webp") {
                candidate_paths.push(p);
            } else if low.ends_with(".xml") {
                xml_paths.push(p);
            }
        }
    }

    // 若图标指向自适应图标 XML，追踪其 foreground 对应的 res_id
    if candidate_paths.is_empty() {
        for xml_path in xml_paths.into_iter().take(2) {
            if let Some(xml_bytes) =
                exec_out_unzip_entry(serial, adb_path, &apk_path, &xml_path, 256 * 1024).await
            {
                for fg_id in parse_adaptive_icon_drawable_ids(&xml_bytes) {
                    for p in lookup_arsc_string_values(&arsc, fg_id) {
                        let low = p.to_ascii_lowercase();
                        if low.ends_with(".png") || low.ends_with(".webp") {
                            candidate_paths.push(p);
                        }
                    }
                }
            }
            if !candidate_paths.is_empty() {
                break;
            }
        }
    }

    candidate_paths.sort_by_key(|p| std::cmp::Reverse(score_entry_path(p)));
    for entry in candidate_paths.into_iter().take(3) {
        if let Some(bytes) =
            exec_out_unzip_entry(serial, adb_path, &apk_path, &entry, MAX_ICON_BYTES).await
        {
            if let Some(format) = detect_icon_format(&bytes) {
                let icon = AppIconData { format, bytes };
                if let Some(dir) = cache_dir {
                    save_cached_icon(dir, pkg, version_code, &icon);
                }
                return Some(icon);
            }
        }
    }

    None
}

/* ============ 快速路径：unzip -l 列表评分 ============ */

fn pick_launcher_entry_from_listing(listing: &str) -> Option<String> {
    let mut best: Option<(i32, String)> = None;
    for line in listing.lines() {
        // unzip -l 行格式: "  25325  1981-01-01 01:01   res/mipmap-xxhdpi-v4/ic_launcher.png"
        let trimmed = line.trim();
        let mut parts = trimmed.splitn(4, char::is_whitespace);
        let Some(size_str) = parts.next() else { continue };
        let Ok(size) = size_str.parse::<usize>() else { continue };
        if size == 0 || size > MAX_ICON_BYTES {
            continue;
        }
        let Some(path) = trimmed.split_whitespace().nth(3) else {
            continue;
        };
        let low = path.to_ascii_lowercase();
        if !(low.ends_with(".png") || low.ends_with(".webp")) || low.ends_with(".9.png") {
            continue;
        }
        if !low.starts_with("res/") {
            continue;
        }
        let file_name = low.rsplit('/').next().unwrap_or("");
        let is_launcher_name = file_name.starts_with("ic_launcher")
            || file_name.contains("_ic_launcher")
            || file_name == "app_icon.png"
            || file_name == "app_icon.webp"
            || file_name == "icon.png"
            || file_name == "icon.webp";
        if !is_launcher_name {
            continue;
        }
        // 排除背景、单色、夜间、通知栏小图
        if file_name.contains("background")
            || file_name.contains("monochrome")
            || file_name.contains("notif")
            || low.contains("-night")
        {
            continue;
        }

        let mut score = score_entry_path(&low);
        if file_name == "ic_launcher.png" || file_name == "ic_launcher.webp" {
            score += 100;
        } else if file_name == "ic_launcher_round.png" || file_name == "ic_launcher_round.webp" {
            score += 90;
        } else if file_name.contains("foreground") {
            score += 40;
        } else if file_name.contains("ic_launcher") {
            score += 75;
        } else {
            score += 60;
        }
        if best.as_ref().is_none_or(|(s, _)| score > *s) {
            best = Some((score, path.to_string()));
        }
    }
    best.map(|(_, p)| p)
}

fn score_entry_path(path: &str) -> i32 {
    let low = path.to_ascii_lowercase();
    let mut score = 0i32;
    if low.contains("mipmap") {
        score += 30;
    }
    if low.contains("xxhdpi") && !low.contains("xxxhdpi") {
        score += 50;
    } else if low.contains("xxxhdpi") {
        score += 48;
    } else if low.contains("xhdpi") {
        score += 40;
    } else if low.contains("hdpi") && !low.contains("mdpi") {
        score += 30;
    } else if low.contains("mdpi") {
        score += 15;
    }
    if low.ends_with(".png") {
        score += 5;
    } else if low.ends_with(".webp") {
        score += 4;
    }
    score
}

/* ============ 二进制 AXML / ARSC 解析器 ============ */

fn read_u16(b: &[u8], off: usize) -> Option<u16> {
    let slice = b.get(off..off + 2)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32(b: &[u8], off: usize) -> Option<u32> {
    let slice = b.get(off..off + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// 解析 Android 二进制 StringPool（UTF-8 / UTF-16LE）。
fn parse_string_pool(chunk: &[u8]) -> Vec<String> {
    let Some(string_count) = read_u32(chunk, 8).map(|v| v as usize) else {
        return Vec::new();
    };
    let Some(flags) = read_u32(chunk, 16) else {
        return Vec::new();
    };
    let Some(strings_start) = read_u32(chunk, 20).map(|v| v as usize) else {
        return Vec::new();
    };
    let is_utf8 = (flags & (1 << 8)) != 0;
    let offsets_base = 28usize;

    let mut out = Vec::with_capacity(string_count.min(65536));
    for i in 0..string_count {
        let Some(rel_off) = read_u32(chunk, offsets_base + i * 4).map(|v| v as usize) else {
            break;
        };
        let pos = strings_start.saturating_add(rel_off);
        if pos >= chunk.len() {
            out.push(String::new());
            continue;
        }
        if is_utf8 {
            // UTF-8 格式：字符长度（1或2字节）+ 字节长度（1或2字节）+ UTF-8 内容
            let mut p = pos;
            let Some(&b0) = chunk.get(p) else {
                out.push(String::new());
                continue;
            };
            p += if (b0 & 0x80) != 0 { 2 } else { 1 };
            let Some(&l0) = chunk.get(p) else {
                out.push(String::new());
                continue;
            };
            let byte_len = if (l0 & 0x80) != 0 {
                let Some(&l1) = chunk.get(p + 1) else {
                    out.push(String::new());
                    continue;
                };
                p += 2;
                (((l0 & 0x7f) as usize) << 8) | (l1 as usize)
            } else {
                p += 1;
                l0 as usize
            };
            let s = chunk
                .get(p..p.saturating_add(byte_len))
                .map(|sl| String::from_utf8_lossy(sl).into_owned())
                .unwrap_or_default();
            out.push(s);
        } else {
            // UTF-16LE 格式：字符长度（2或4字节）+ UTF-16LE 内容
            let Some(u0) = read_u16(chunk, pos) else {
                out.push(String::new());
                continue;
            };
            let (p, char_len) = if (u0 & 0x8000) != 0 {
                let Some(u1) = read_u16(chunk, pos + 2) else {
                    out.push(String::new());
                    continue;
                };
                (pos + 4, (((u0 & 0x7fff) as usize) << 16) | (u1 as usize))
            } else {
                (pos + 2, u0 as usize)
            };
            let byte_len = char_len.saturating_mul(2);
            if let Some(sl) = chunk.get(p..p.saturating_add(byte_len)) {
                let units: Vec<u16> = sl
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|c| u16::from_le_bytes(*c))
                    .collect();
                out.push(String::from_utf16_lossy(&units));
            } else {
                out.push(String::new());
            }
        }
    }
    out
}

/// 解析二进制 `AndroidManifest.xml`，返回 `<application>` 的 `android:icon` / `android:roundIcon` 资源 ID。
fn parse_manifest_icon_res_ids(axml: &[u8]) -> Vec<u32> {
    const RES_XML_TYPE: u16 = 0x0003;
    const RES_STRING_POOL_TYPE: u16 = 0x0001;
    const RES_XML_RESOURCE_MAP_TYPE: u16 = 0x0180;
    const RES_XML_START_ELEMENT_TYPE: u16 = 0x0102;
    const ATTR_ICON: u32 = 0x0101_0002;
    const ATTR_ROUND_ICON: u32 = 0x0101_052c;

    if read_u16(axml, 0) != Some(RES_XML_TYPE) {
        return Vec::new();
    }
    let Some(mut pos) = read_u16(axml, 2).map(|v| v as usize) else {
        return Vec::new();
    };

    let mut strings: Vec<String> = Vec::new();
    let mut res_map: Vec<u32> = Vec::new();
    let mut icon_id: Option<u32> = None;
    let mut round_icon_id: Option<u32> = None;

    while pos + 8 <= axml.len() {
        let Some(ctype) = read_u16(axml, pos) else { break };
        let Some(header_size) = read_u16(axml, pos + 2).map(|v| v as usize) else { break };
        let Some(chunk_size) = read_u32(axml, pos + 4).map(|v| v as usize) else { break };
        if chunk_size < 8 || pos + chunk_size > axml.len() {
            break;
        }
        let chunk = &axml[pos..pos + chunk_size];

        match ctype {
            RES_STRING_POOL_TYPE => {
                strings = parse_string_pool(chunk);
            }
            RES_XML_RESOURCE_MAP_TYPE => {
                let mut off = header_size;
                while off + 4 <= chunk.len() {
                    if let Some(id) = read_u32(chunk, off) {
                        res_map.push(id);
                    }
                    off += 4;
                }
            }
            RES_XML_START_ELEMENT_TYPE => {
                let Some(name_idx) = read_u32(chunk, header_size + 4).map(|v| v as usize) else {
                    pos += chunk_size;
                    continue;
                };
                let elem_name = strings.get(name_idx).map(String::as_str).unwrap_or("");
                if elem_name == "application" {
                    let attr_start = read_u16(chunk, header_size + 8).unwrap_or(0) as usize;
                    let attr_size = read_u16(chunk, header_size + 10).unwrap_or(20) as usize;
                    let attr_count = read_u16(chunk, header_size + 12).unwrap_or(0) as usize;
                    let base = header_size + attr_start;
                    for i in 0..attr_count {
                        let a_off = base + i * attr_size;
                        if a_off + 20 > chunk.len() {
                            break;
                        }
                        let a_name_idx = read_u32(chunk, a_off + 4).unwrap_or(u32::MAX) as usize;
                        let a_res_id = res_map.get(a_name_idx).copied().unwrap_or(0);
                        let a_name = strings.get(a_name_idx).map(String::as_str).unwrap_or("");
                        let val_type = chunk.get(a_off + 15).copied().unwrap_or(0);
                        let val_data = read_u32(chunk, a_off + 16).unwrap_or(0);
                        // TYPE_REFERENCE = 0x01
                        if val_type == 0x01 && val_data != 0 {
                            if a_res_id == ATTR_ICON || a_name == "icon" {
                                icon_id = Some(val_data);
                            } else if a_res_id == ATTR_ROUND_ICON || a_name == "roundIcon" {
                                round_icon_id = Some(val_data);
                            }
                        }
                    }
                    break;
                }
            }
            _ => {}
        }

        pos += chunk_size;
    }

    let mut out = Vec::new();
    if let Some(id) = icon_id {
        out.push(id);
    }
    if let Some(id) = round_icon_id {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

/// 解析自适应图标二进制 XML（`<adaptive-icon>`），提取 `<foreground>` 引用的 drawable 资源 ID。
fn parse_adaptive_icon_drawable_ids(axml: &[u8]) -> Vec<u32> {
    const RES_XML_TYPE: u16 = 0x0003;
    const RES_STRING_POOL_TYPE: u16 = 0x0001;
    const RES_XML_RESOURCE_MAP_TYPE: u16 = 0x0180;
    const RES_XML_START_ELEMENT_TYPE: u16 = 0x0102;
    const ATTR_DRAWABLE: u32 = 0x0101_0199;

    if read_u16(axml, 0) != Some(RES_XML_TYPE) {
        return Vec::new();
    }
    let Some(mut pos) = read_u16(axml, 2).map(|v| v as usize) else {
        return Vec::new();
    };
    let mut strings: Vec<String> = Vec::new();
    let mut res_map: Vec<u32> = Vec::new();
    let mut out = Vec::new();

    while pos + 8 <= axml.len() {
        let Some(ctype) = read_u16(axml, pos) else { break };
        let Some(header_size) = read_u16(axml, pos + 2).map(|v| v as usize) else { break };
        let Some(chunk_size) = read_u32(axml, pos + 4).map(|v| v as usize) else { break };
        if chunk_size < 8 || pos + chunk_size > axml.len() {
            break;
        }
        let chunk = &axml[pos..pos + chunk_size];
        match ctype {
            RES_STRING_POOL_TYPE => strings = parse_string_pool(chunk),
            RES_XML_RESOURCE_MAP_TYPE => {
                let mut off = header_size;
                while off + 4 <= chunk.len() {
                    if let Some(id) = read_u32(chunk, off) {
                        res_map.push(id);
                    }
                    off += 4;
                }
            }
            RES_XML_START_ELEMENT_TYPE => {
                let name_idx = read_u32(chunk, header_size + 4).unwrap_or(u32::MAX) as usize;
                let elem_name = strings.get(name_idx).map(String::as_str).unwrap_or("");
                if elem_name == "foreground" || elem_name == "bitmap" || elem_name == "item" {
                    let attr_start = read_u16(chunk, header_size + 8).unwrap_or(0) as usize;
                    let attr_size = read_u16(chunk, header_size + 10).unwrap_or(20) as usize;
                    let attr_count = read_u16(chunk, header_size + 12).unwrap_or(0) as usize;
                    let base = header_size + attr_start;
                    for i in 0..attr_count {
                        let a_off = base + i * attr_size;
                        if a_off + 20 > chunk.len() {
                            break;
                        }
                        let a_name_idx = read_u32(chunk, a_off + 4).unwrap_or(u32::MAX) as usize;
                        let a_res_id = res_map.get(a_name_idx).copied().unwrap_or(0);
                        let a_name = strings.get(a_name_idx).map(String::as_str).unwrap_or("");
                        let val_type = chunk.get(a_off + 15).copied().unwrap_or(0);
                        let val_data = read_u32(chunk, a_off + 16).unwrap_or(0);
                        if val_type == 0x01
                            && val_data != 0
                            && (a_res_id == ATTR_DRAWABLE || a_name == "drawable" || a_name == "src")
                            && !out.contains(&val_data)
                        {
                            out.push(val_data);
                        }
                    }
                }
            }
            _ => {}
        }
        pos += chunk_size;
    }
    out
}

/// 在 `resources.arsc` 中按 `res_id`（`0xPPTTNNNN`）反查所有密度配置对应的资源路径字符串。
fn lookup_arsc_string_values(arsc: &[u8], res_id: u32) -> Vec<String> {
    const RES_TABLE_TYPE: u16 = 0x0002;
    const RES_STRING_POOL_TYPE: u16 = 0x0001;
    const RES_TABLE_PACKAGE_TYPE: u16 = 0x0200;
    const RES_TABLE_TYPE_TYPE: u16 = 0x0201;
    const FLAG_SPARSE: u8 = 0x01;
    const FLAG_OFFSET16: u8 = 0x02;
    const ENTRY_FLAG_COMPLEX: u16 = 0x0001;
    const ENTRY_FLAG_COMPACT: u16 = 0x0008;

    let target_pkg = (res_id >> 24) & 0xff;
    let target_type = ((res_id >> 16) & 0xff) as u8;
    let target_entry = (res_id & 0xffff) as u16;

    if read_u16(arsc, 0) != Some(RES_TABLE_TYPE) {
        return Vec::new();
    }
    let Some(mut pos) = read_u16(arsc, 2).map(|v| v as usize) else {
        return Vec::new();
    };

    let mut global_strings: Vec<String> = Vec::new();
    let mut results: Vec<String> = Vec::new();

    while pos + 8 <= arsc.len() {
        let Some(ctype) = read_u16(arsc, pos) else { break };
        let Some(header_size) = read_u16(arsc, pos + 2).map(|v| v as usize) else { break };
        let Some(chunk_size) = read_u32(arsc, pos + 4).map(|v| v as usize) else { break };
        if chunk_size < 8 || pos + chunk_size > arsc.len() {
            break;
        }
        let chunk = &arsc[pos..pos + chunk_size];

        if ctype == RES_STRING_POOL_TYPE && global_strings.is_empty() {
            global_strings = parse_string_pool(chunk);
        } else if ctype == RES_TABLE_PACKAGE_TYPE {
            let pkg_id = read_u32(chunk, 8).unwrap_or(0);
            if pkg_id == target_pkg {
                let mut sub = header_size;
                while sub + 8 <= chunk.len() {
                    let Some(stype) = read_u16(chunk, sub) else { break };
                    let Some(sheader) = read_u16(chunk, sub + 2).map(|v| v as usize) else { break };
                    let Some(ssize) = read_u32(chunk, sub + 4).map(|v| v as usize) else { break };
                    if ssize < 8 || sub + ssize > chunk.len() {
                        break;
                    }
                    if stype == RES_TABLE_TYPE_TYPE {
                        let tchunk = &chunk[sub..sub + ssize];
                        let tid = tchunk.get(8).copied().unwrap_or(0);
                        let tflags = tchunk.get(9).copied().unwrap_or(0);
                        let entry_count = read_u32(tchunk, 12).unwrap_or(0) as usize;
                        let entries_start = read_u32(tchunk, 16).unwrap_or(0) as usize;

                        if tid == target_type && sheader <= tchunk.len() && entries_start <= tchunk.len() {
                            let entry_rel: Option<usize> = if (tflags & FLAG_SPARSE) != 0 {
                                // 稀疏表：每项 4 字节 (u16 idx, u16 offset/4)
                                let mut found = None;
                                for i in 0..entry_count {
                                    let off = sheader + i * 4;
                                    let Some(idx) = read_u16(tchunk, off) else { break };
                                    if idx == target_entry {
                                        if let Some(o16) = read_u16(tchunk, off + 2) {
                                            if o16 != 0xffff {
                                                found = Some((o16 as usize) * 4);
                                            }
                                        }
                                        break;
                                    }
                                }
                                found
                            } else if (tflags & FLAG_OFFSET16) != 0 {
                                if (target_entry as usize) < entry_count {
                                    read_u16(tchunk, sheader + (target_entry as usize) * 2)
                                        .filter(|&v| v != 0xffff)
                                        .map(|v| (v as usize) * 4)
                                } else {
                                    None
                                }
                            } else if (target_entry as usize) < entry_count {
                                read_u32(tchunk, sheader + (target_entry as usize) * 4)
                                    .filter(|&v| v != 0xffff_ffff)
                                    .map(|v| v as usize)
                            } else {
                                None
                            };

                            if let Some(rel) = entry_rel {
                                let e_pos = entries_start + rel;
                                if e_pos + 8 <= tchunk.len() {
                                    let e_flags = read_u16(tchunk, e_pos + 2).unwrap_or(0);
                                    if (e_flags & ENTRY_FLAG_COMPACT) != 0 {
                                        // Android 12+ 紧凑条目：8 字节内直接包含 type(u8 at +1? 实际在 flags 高字节) 与 data(u32 at +4)
                                        let val_type = ((e_flags >> 8) & 0xff) as u8;
                                        let val_data = read_u32(tchunk, e_pos + 4).unwrap_or(0) as usize;
                                        if val_type == 0x03 {
                                            if let Some(s) = global_strings.get(val_data) {
                                                if !s.is_empty() && !results.contains(s) {
                                                    results.push(s.clone());
                                                }
                                            }
                                        }
                                    } else if (e_flags & ENTRY_FLAG_COMPLEX) == 0 && e_pos + 16 <= tchunk.len() {
                                        let e_size = read_u16(tchunk, e_pos).unwrap_or(8) as usize;
                                        let v_pos = e_pos + e_size;
                                        if v_pos + 8 <= tchunk.len() {
                                            let val_type = tchunk.get(v_pos + 3).copied().unwrap_or(0);
                                            let val_data = read_u32(tchunk, v_pos + 4).unwrap_or(0) as usize;
                                            // TYPE_STRING = 0x03
                                            if val_type == 0x03 {
                                                if let Some(s) = global_strings.get(val_data) {
                                                    if !s.is_empty() && !results.contains(s) {
                                                        results.push(s.clone());
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    sub += ssize;
                }
            }
        }
        pos += chunk_size;
    }

    results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_best_density_launcher_icon_from_unzip_listing() {
        let listing = "\
  Archive: base.apk
   Length      Date    Time    Name
  ---------  ---------- -----   ----
      4095  1981-01-01 01:01   res/mipmap-mdpi-v4/ic_launcher.png
     12458  1981-01-01 01:01   res/mipmap-xhdpi-v4/ic_launcher.png
     25325  1981-01-01 01:01   res/mipmap-xxhdpi-v4/ic_launcher.png
     36577  1981-01-01 01:01   res/drawable-xxhdpi-v4/ic_launcher_foreground.png
       900  1981-01-01 01:01   res/mipmap-xxhdpi-v4/ic_launcher_background.png
";
        assert_eq!(
            pick_launcher_entry_from_listing(listing).as_deref(),
            Some("res/mipmap-xxhdpi-v4/ic_launcher.png")
        );
    }

    #[test]
    fn detects_png_and_webp_magic() {
        assert_eq!(
            detect_icon_format(b"\x89PNG\r\n\x1a\nxxxx"),
            Some(AppIconFormat::Png)
        );
        assert_eq!(
            detect_icon_format(b"RIFF1234WEBPxxxx"),
            Some(AppIconFormat::Webp)
        );
        assert_eq!(detect_icon_format(b"<xml/>"), None);
    }

    /// 真机实测：验证标准命名 APK 与 AAPT2 混淆资源名 APK 均可提取出有效 PNG/WebP 图标并缓存。
    #[tokio::test]
    #[ignore]
    async fn live_device_extracts_real_app_icons() {
        let adb_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("resources")
            .join("platform-tools")
            .join(if cfg!(windows) { "adb.exe" } else { "adb" });
        let adb_str = adb_path.to_string_lossy().to_string();
        let out = tokio::process::Command::new(&adb_str)
            .arg("devices")
            .output()
            .await
            .unwrap();
        let serial = String::from_utf8_lossy(&out.stdout)
            .lines()
            .skip(1)
            .filter_map(|l| {
                let mut p = l.split_whitespace();
                let s = p.next()?;
                if p.next()? == "device" {
                    Some(s.to_string())
                } else {
                    None
                }
            })
            .next()
            .expect("no online device");

        let cache = tempfile::tempdir().unwrap();
        let pkgs = [
            "com.bytedance.android.doubaoime",
            "com.gopro.smarty",
            "com.tjh.gopro3",
            "com.diplay.song",
            "cn.wps.moffice_eng.xiaomi.lite",
        ];
        let mut extracted = 0usize;
        for pkg in pkgs {
            let icon = extract_app_icon(&serial, &adb_str, pkg, 1, Some(cache.path())).await;
            println!(
                "icon [{}] => {:?}",
                pkg,
                icon.as_ref().map(|i| (i.format, i.bytes.len()))
            );
            if icon.is_some() {
                extracted += 1;
                // 验证缓存命中
                assert!(load_cached_icon(cache.path(), pkg, 1).is_some());
            }
        }
        assert!(
            extracted >= 4,
            "expected at least 4/5 real app icons extracted, got {}",
            extracted
        );
    }
}
