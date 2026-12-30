//! 远程文件写操作服务（完整移植自 `electron/fs/operations.ts` + `electron/fs/op-service.ts`）。
//!
//! - `mkdir` / `rename` / `remove_facts` / `remove` / `copy` / `move`；
//! - 全路径经过 `path_guard`（防穿越、防删受保护路径、防复制系统区、防复制到自身子目录、防跨 FS 不可回滚移动）；
//! - 批量复制/移动同名自动生成 `stem (1).ext`，绝不静默覆盖。

use std::collections::HashSet;

use serde::Serialize;

use crate::adb::client::{AdbClient, RunResult};
use crate::adb::shellsafe::shell_quote;
use crate::error::{
    E_ALREADY_EXISTS, E_CROSS_DEVICE, E_INTO_SELF, E_INVALID_PATH, E_NOT_FOUND, E_NO_PERMISSION,
    E_NO_SPACE, E_OP_FAILED, E_PATH_UNSAFE, E_PROTECTED_PATH, E_READ_ONLY,
};
use crate::fs::path_guard::{
    check_name, check_remote_path, is_protected_remote_path, is_protected_transfer_path,
    is_remote_inside, numbered_sibling_name, remote_base_name, remote_join, remote_parent,
};

pub const OPS_TIMEOUT_MS: u64 = 60_000;
const REMOVE_FACTS_BUDGET: usize = 24 * 1024;
const CONFIRM_PREVIEW_LIMIT: usize = 3;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpItemResult {
    pub name: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining: Option<u64>,
}

impl OpItemResult {
    pub fn ok(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            ok: true,
            code: None,
            removed: None,
            remaining: None,
        }
    }

    pub fn fail(name: impl Into<String>, code: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            ok: false,
            code: Some(code.into()),
            removed: None,
            remaining: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsOpData {
    pub results: Vec<OpItemResult>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsRemoveFactsData {
    pub count: usize,
    pub names: Vec<String>,
    pub truncated: bool,
    pub has_non_empty_dir: bool,
    pub blocked: Vec<OpItemResult>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteKind {
    File,
    Dir,
    Link,
}

fn classify_kind(stdout: &str) -> RemoteKind {
    let lower = stdout.trim().to_ascii_lowercase();
    if lower.contains("symbolic link") {
        RemoteKind::Link
    } else if lower.contains("directory") {
        RemoteKind::Dir
    } else {
        RemoteKind::File
    }
}

fn classify_failure(stderr: &str) -> &'static str {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("permission denied") || lower.contains("operation not permitted") {
        return E_NO_PERMISSION;
    }
    if lower.contains("no such file or directory") || lower.contains("not found") {
        return E_NOT_FOUND;
    }
    if lower.contains("read-only file system") {
        return E_READ_ONLY;
    }
    if lower.contains("no space left") {
        return E_NO_SPACE;
    }
    E_OP_FAILED
}

fn gate_path(path: &str) -> Result<String, &'static str> {
    if path.split('/').any(|s| s == "..") {
        return Err(E_PATH_UNSAFE);
    }
    if is_protected_transfer_path(path) {
        return Err(E_PROTECTED_PATH);
    }
    check_remote_path(path)
}

/// 校验作为“父目标目录”的远程路径（允许 `/sdcard`、`/storage/emulated/0` 根目录，但阻止 `/`、`/system`、`/data`、`Android/data` 等受保护目录）。
fn gate_parent_dir(path: &str) -> Result<String, &'static str> {
    if path.split('/').any(|s| s == "..") {
        return Err(E_PATH_UNSAFE);
    }
    let normalized = check_remote_path(path)?;
    if crate::transfer::manager::is_protected_transfer_directory(&normalized) {
        return Err(E_PROTECTED_PATH);
    }
    Ok(normalized)
}

async fn run_shell(client: &AdbClient, adb_path: &str, command: &str) -> RunResult {
    match client
        .run(adb_path, &["shell", command], OPS_TIMEOUT_MS)
        .await
    {
        Ok(res) => res,
        Err(code) => RunResult {
            code: None,
            stdout: String::new(),
            stderr: code.to_string(),
        },
    }
}

async fn stat_kind(client: &AdbClient, adb_path: &str, path: &str) -> Option<RemoteKind> {
    let safe = check_remote_path(path).ok()?;
    let quoted = shell_quote(&safe).ok()?;
    let cmd = format!("stat -c %F -- {}", quoted);
    let res = run_shell(client, adb_path, &cmd).await;
    if res.code != Some(0) {
        return None;
    }
    Some(classify_kind(&res.stdout))
}

async fn stat_device(client: &AdbClient, adb_path: &str, path: &str) -> Option<u64> {
    let safe = check_remote_path(path).ok()?;
    let quoted = shell_quote(&safe).ok()?;
    // 必须带 -L 跟随符号链接（如 /sdcard -> /storage/self/primary），否则会误取到根文件系统 dev_id 导致误报 E_CROSS_DEVICE
    let cmd = format!("stat -L -c %d -- {}", quoted);
    let res = run_shell(client, adb_path, &cmd).await;
    if res.code != Some(0) {
        return None;
    }
    res.stdout.trim().parse::<u64>().ok()
}

pub async fn mkdir(
    serial: &str,
    adb_path: &str,
    dir: &str,
    name: &str,
) -> Result<(), &'static str> {
    check_name(name)?;
    let dir_safe = gate_parent_dir(dir)?;
    let target = check_remote_path(&remote_join(&dir_safe, name))?;
    if is_protected_remote_path(&target) {
        return Err(E_PROTECTED_PATH);
    }
    let client = AdbClient::for_serial(serial);
    if stat_kind(&client, adb_path, &target).await.is_some() {
        return Err(E_ALREADY_EXISTS);
    }
    let cmd = format!("mkdir -- {}", shell_quote(&target)?);
    let res = run_shell(&client, adb_path, &cmd).await;
    if res.code != Some(0) {
        return Err(classify_failure(&res.stderr));
    }
    if stat_kind(&client, adb_path, &target).await == Some(RemoteKind::Dir) {
        Ok(())
    } else {
        Err(E_OP_FAILED)
    }
}

async fn move_one(
    client: &AdbClient,
    adb_path: &str,
    source: &str,
    target: &str,
) -> Result<(), &'static str> {
    let from = gate_path(source)?;
    let to = gate_path(target)?;
    if is_remote_inside(&from, &to) {
        return Err(E_INTO_SELF);
    }
    if stat_kind(client, adb_path, &from).await.is_none() {
        return Err(E_NOT_FOUND);
    }
    if stat_kind(client, adb_path, &to).await.is_some() {
        return Err(E_ALREADY_EXISTS);
    }
    let to_parent = remote_parent(&to).unwrap_or_else(|| to.clone());
    let (from_dev, to_dev) = tokio::join!(
        stat_device(client, adb_path, &from),
        stat_device(client, adb_path, &to_parent)
    );
    if let (Some(a), Some(b)) = (from_dev, to_dev) {
        if a != b {
            return Err(E_CROSS_DEVICE);
        }
    }
    let cmd = format!("mv -n -- {} {}", shell_quote(&from)?, shell_quote(&to)?);
    let res = run_shell(client, adb_path, &cmd).await;
    if res.code != Some(0) {
        return Err(classify_failure(&res.stderr));
    }
    let after_src = stat_kind(client, adb_path, &from).await;
    let after_dst = stat_kind(client, adb_path, &to).await;
    if after_src.is_some() || after_dst.is_none() {
        return Err(E_OP_FAILED);
    }
    Ok(())
}

async fn copy_one(
    client: &AdbClient,
    adb_path: &str,
    source: &str,
    target: &str,
) -> Result<(), &'static str> {
    let from = gate_path(source)?;
    let to = gate_path(target)?;
    if is_remote_inside(&from, &to) {
        return Err(E_INTO_SELF);
    }
    if stat_kind(client, adb_path, &from).await.is_none() {
        return Err(E_NOT_FOUND);
    }
    if stat_kind(client, adb_path, &to).await.is_some() {
        return Err(E_ALREADY_EXISTS);
    }
    // Android `/sdcard`（FUSE/sdcardfs/vfat）不支持保留 uid/gid/权限，`cp -a` 容易返回 EPERM 误判失败；
    // 改用 POSIX `cp -R -P` 递归复制并保留软链接，不强行 chown/chmod。
    let cmd = format!("cp -R -P -- {} {}", shell_quote(&from)?, shell_quote(&to)?);
    let res = run_shell(client, adb_path, &cmd).await;
    if res.code != Some(0) {
        return Err(classify_failure(&res.stderr));
    }
    if stat_kind(client, adb_path, &to).await.is_some() {
        Ok(())
    } else {
        Err(E_OP_FAILED)
    }
}

pub async fn rename(
    serial: &str,
    adb_path: &str,
    from: &str,
    new_name: &str,
) -> Result<(), &'static str> {
    check_name(new_name)?;
    let from_safe = gate_path(from)?;
    let parent = remote_parent(&from_safe).ok_or(E_INVALID_PATH)?;
    let target = remote_join(&parent, new_name);
    let client = AdbClient::for_serial(serial);
    move_one(&client, adb_path, &from_safe, &target).await
}

async fn resolve_unique_target(
    client: &AdbClient,
    adb_path: &str,
    dst_dir: &str,
    base_name: &str,
) -> Result<String, &'static str> {
    for n in 0..=999usize {
        let candidate_name = numbered_sibling_name(base_name, n);
        check_name(&candidate_name)?;
        let target = check_remote_path(&remote_join(dst_dir, &candidate_name))?;
        if stat_kind(client, adb_path, &target).await.is_none() {
            return Ok(target);
        }
    }
    Err(E_OP_FAILED)
}

pub async fn copy_or_move(
    serial: &str,
    adb_path: &str,
    sources: &[String],
    dst_dir: Option<&str>,
    is_move: bool,
) -> FsOpData {
    let Some(dst_raw) = dst_dir else {
        return FsOpData {
            results: sources
                .iter()
                .map(|s| {
                    let label = remote_base_name(s);
                    OpItemResult::fail(if label.is_empty() { s.clone() } else { label }, E_INVALID_PATH)
                })
                .collect(),
        };
    };
    let dst_safe = match gate_parent_dir(dst_raw) {
        Ok(p) => p,
        Err(code) => {
            return FsOpData {
                results: sources
                    .iter()
                    .map(|s| {
                        let label = remote_base_name(s);
                        OpItemResult::fail(if label.is_empty() { s.clone() } else { label }, code)
                    })
                    .collect(),
            };
        }
    };

    let client = AdbClient::for_serial(serial);
    let mut results = Vec::with_capacity(sources.len());

    for source in sources {
        let fallback_name = {
            let b = remote_base_name(source);
            if b.is_empty() { source.clone() } else { b }
        };
        let src_safe = match gate_path(source) {
            Ok(p) => p,
            Err(code) => {
                results.push(OpItemResult::fail(fallback_name, code));
                continue;
            }
        };
        if is_protected_transfer_path(&src_safe) {
            results.push(OpItemResult::fail(fallback_name, E_PROTECTED_PATH));
            continue;
        }
        let name = remote_base_name(&src_safe);
        if name.is_empty() {
            results.push(OpItemResult::fail(source.clone(), E_INVALID_PATH));
            continue;
        }
        let target = match resolve_unique_target(&client, adb_path, &dst_safe, &name).await {
            Ok(t) => t,
            Err(code) => {
                results.push(OpItemResult::fail(name, code));
                continue;
            }
        };
        let outcome = if is_move {
            move_one(&client, adb_path, &src_safe, &target).await
        } else {
            copy_one(&client, adb_path, &src_safe, &target).await
        };
        match outcome {
            Ok(()) => results.push(OpItemResult::ok(name)),
            Err(code) => results.push(OpItemResult::fail(name, code)),
        }
    }

    FsOpData { results }
}

fn build_probe_script(paths: &[String]) -> Result<String, &'static str> {
    let mut quoted = Vec::with_capacity(paths.len());
    for p in paths {
        let safe = check_remote_path(p)?;
        quoted.push(shell_quote(&safe)?);
    }
    Ok(format!(
        "# rf-probe\n\
         for p in {}; do\n\
           k=$(stat -c %F -- \"$p\" 2>/dev/null) || {{ printf 'M\\n'; continue; }}\n\
           case \"$k\" in\n\
             *symbolic*link*|*Symbolic*link*) printf 'L\\n' ;;\n\
             *directory*|*Directory*)\n\
               line=$(LC_ALL=C ls -1A -- \"$p/\" 2>/dev/null | head -n 1)\n\
               if [ ! -r \"$p\" ] || [ ! -x \"$p\" ]; then printf 'N\\n'\n\
               elif [ -n \"$line\" ]; then printf 'N\\n'\n\
               else printf 'D\\n'\n\
               fi\n\
               ;;\n\
             *) printf 'F\\n' ;;\n\
           esac\n\
         done\n",
        quoted.join(" ")
    ))
}

pub async fn remove_facts(
    serial: &str,
    adb_path: &str,
    targets: &[String],
) -> Result<FsRemoveFactsData, &'static str> {
    let mut blocked = Vec::new();
    let mut runnable = Vec::new();
    for target in targets {
        match gate_path(target) {
            Ok(p) => runnable.push(p),
            Err(code) => {
                let label = remote_base_name(target);
                blocked.push(OpItemResult::fail(
                    if label.is_empty() { target.clone() } else { label },
                    code,
                ));
            }
        }
    }

    let client = AdbClient::for_serial(serial);
    let mut chunks: Vec<Vec<String>> = Vec::new();
    let mut cur: Vec<String> = Vec::new();
    for p in runnable {
        let mut next = cur.clone();
        next.push(p.clone());
        let too_big = !cur.is_empty()
            && build_probe_script(&next)
                .map(|s| s.len() > REMOVE_FACTS_BUDGET)
                .unwrap_or(true);
        if too_big {
            chunks.push(std::mem::take(&mut cur));
            cur.push(p);
        } else {
            cur = next;
        }
    }
    if !cur.is_empty() {
        chunks.push(cur);
    }

    let mut count = 0usize;
    let mut names = Vec::new();
    let mut has_non_empty_dir = false;

    for chunk in chunks {
        let script = build_probe_script(&chunk)?;
        let res = run_shell(&client, adb_path, &script).await;
        let lines: Vec<&str> = res
            .stdout
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .collect();
        if lines.len() != chunk.len() {
            return Err(E_OP_FAILED);
        }
        for (path, code) in chunk.iter().zip(lines) {
            match code {
                "M" => blocked.push(OpItemResult::fail(remote_base_name(path), E_NOT_FOUND)),
                "F" | "L" | "D" | "N" => {
                    count += 1;
                    if names.len() < CONFIRM_PREVIEW_LIMIT {
                        names.push(remote_base_name(path));
                    }
                    if code == "N" {
                        has_non_empty_dir = true;
                    }
                }
                _ => return Err(E_OP_FAILED),
            }
        }
    }

    Ok(FsRemoveFactsData {
        count,
        truncated: count > CONFIRM_PREVIEW_LIMIT,
        names,
        has_non_empty_dir,
        blocked,
    })
}

pub async fn remove(
    serial: &str,
    adb_path: &str,
    targets: &[String],
    directories: &[String],
) -> FsOpData {
    let dir_set: HashSet<&str> = directories.iter().map(|s| s.as_str()).collect();
    let client = AdbClient::for_serial(serial);
    let mut results = Vec::with_capacity(targets.len());

    for target in targets {
        let label = {
            let b = remote_base_name(target);
            if b.is_empty() { target.clone() } else { b }
        };
        let safe = match gate_path(target) {
            Ok(p) => p,
            Err(code) => {
                results.push(OpItemResult::fail(label, code));
                continue;
            }
        };
        let recursive = dir_set.contains(target.as_str()) || dir_set.contains(safe.as_str());
        let quoted = match shell_quote(&safe) {
            Ok(q) => q,
            Err(code) => {
                results.push(OpItemResult::fail(label, code));
                continue;
            }
        };
        let cmd = if recursive {
            format!("rm -rf -- {}", quoted)
        } else {
            format!("rm -f -- {}", quoted)
        };
        let res = run_shell(&client, adb_path, &cmd).await;
        if res.code == Some(0) {
            results.push(OpItemResult::ok(remote_base_name(&safe)));
        } else {
            results.push(OpItemResult::fail(
                remote_base_name(&safe),
                classify_failure(&res.stderr),
            ));
        }
    }

    FsOpData { results }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gate_parent_dir_allows_user_storage_root_and_blocks_protected_dirs() {
        assert_eq!(gate_parent_dir("/sdcard").as_deref(), Ok("/sdcard"));
        assert_eq!(
            gate_parent_dir("/storage/emulated/0").as_deref(),
            Ok("/storage/emulated/0")
        );
        assert_eq!(gate_parent_dir("/sdcard/TJH").as_deref(), Ok("/sdcard/TJH"));

        assert_eq!(gate_parent_dir("/"), Err(E_INVALID_PATH));
        assert_eq!(gate_parent_dir("/system"), Err(E_PROTECTED_PATH));
        assert_eq!(gate_parent_dir("/data/local/tmp"), Err(E_PROTECTED_PATH));
        assert_eq!(
            gate_parent_dir("/sdcard/Android/data"),
            Err(E_PROTECTED_PATH)
        );
        assert_eq!(gate_parent_dir("/sdcard/../system"), Err(E_PATH_UNSAFE));
    }

    #[test]
    fn gate_path_blocks_system_subtrees_and_allows_user_files() {
        assert_eq!(gate_path("/system/build.prop"), Err(E_PROTECTED_PATH));
        assert_eq!(gate_path("/data/local/tmp/foo"), Err(E_PROTECTED_PATH));
        assert_eq!(gate_path("/vendor/etc/hosts"), Err(E_PROTECTED_PATH));
        assert_eq!(gate_path("/sdcard"), Err(E_PROTECTED_PATH));
        assert_eq!(
            gate_path("/sdcard/Download/photo.jpg").as_deref(),
            Ok("/sdcard/Download/photo.jpg")
        );
    }
}
