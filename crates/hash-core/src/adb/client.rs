//! 跨平台异步 ADB 命令执行器（对应原 `electron/adb/client.ts`）。
//!
//! - Windows 下统一附带 `CREATE_NO_WINDOW`，彻底杜绝控制台黑框闪烁；
//! - 支持单命令超时与 stdout 字节上限保护，超时自动杀子进程；
//! - 输出使用 UTF-8 容错解码，永不因设备侧非 UTF-8 文件名 panic。

use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::error::{E_TIMEOUT, E_UNKNOWN};

#[cfg(target_os = "windows")]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 为 `tokio::process::Command` 配置跨平台无窗口选项。
pub fn configure_background_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

#[derive(Debug, Clone)]
pub struct RunResult {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone)]
pub struct CappedRunResult {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_overflow: bool,
}

#[derive(Debug, Clone)]
pub struct AdbClient {
    pub serial: Option<String>,
}

impl AdbClient {
    pub fn for_serial(serial: impl Into<String>) -> Self {
        Self {
            serial: Some(serial.into()),
        }
    }

    pub fn host() -> Self {
        Self { serial: None }
    }

    pub async fn run(
        &self,
        adb_path: &str,
        args: &[&str],
        timeout_ms: u64,
    ) -> Result<RunResult, &'static str> {
        let owned: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
        self.run_owned(adb_path, &owned, timeout_ms).await
    }

    pub async fn run_owned(
        &self,
        adb_path: &str,
        args: &[String],
        timeout_ms: u64,
    ) -> Result<RunResult, &'static str> {
        let mut full_args: Vec<&str> = Vec::with_capacity(args.len() + 2);
        if let Some(ref serial) = self.serial {
            full_args.push("-s");
            full_args.push(serial.as_str());
        }
        for arg in args {
            full_args.push(arg.as_str());
        }

        let mut cmd = Command::new(adb_path);
        cmd.args(&full_args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        configure_background_command(&mut cmd);

        let mut child = cmd.spawn().map_err(|_| E_UNKNOWN)?;
        let mut stdout_pipe = child.stdout.take();
        let mut stderr_pipe = child.stderr.take();

        let read_stdout = async {
            let mut buf = Vec::new();
            if let Some(ref mut pipe) = stdout_pipe {
                let _ = pipe.read_to_end(&mut buf).await;
            }
            buf
        };
        let read_stderr = async {
            let mut buf = Vec::new();
            if let Some(ref mut pipe) = stderr_pipe {
                let _ = pipe.read_to_end(&mut buf).await;
            }
            buf
        };

        let wait_all = async {
            let (out_bytes, err_bytes, status) = tokio::join!(read_stdout, read_stderr, child.wait());
            (out_bytes, err_bytes, status)
        };

        match tokio::time::timeout(Duration::from_millis(timeout_ms), wait_all).await {
            Ok((out_bytes, err_bytes, status_res)) => {
                let code = status_res.ok().and_then(|s| s.code());
                Ok(RunResult {
                    code,
                    stdout: String::from_utf8_lossy(&out_bytes).into_owned(),
                    stderr: String::from_utf8_lossy(&err_bytes).into_owned(),
                })
            }
            Err(_) => {
                let _ = child.kill().await;
                Err(E_TIMEOUT)
            }
        }
    }

    /// 流式封顶读取 stdout（对应 `electron/batch/service.ts` 的 8 KB 内存预算）。
    ///
    /// 一旦 stdout 累积超过 `max_stdout_bytes`，立刻杀掉子进程并返回已保留的前缀与
    /// `stdout_overflow = true`，防止长输出（如 `logcat` / `yes`）撑爆主进程内存。
    pub async fn run_capped_stdout(
        &self,
        adb_path: &str,
        args: &[&str],
        timeout_ms: u64,
        max_stdout_bytes: usize,
    ) -> Result<CappedRunResult, &'static str> {
        let mut full_args: Vec<&str> = Vec::with_capacity(args.len() + 2);
        if let Some(ref serial) = self.serial {
            full_args.push("-s");
            full_args.push(serial.as_str());
        }
        full_args.extend_from_slice(args);

        let mut cmd = Command::new(adb_path);
        cmd.args(&full_args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        configure_background_command(&mut cmd);

        let mut child = cmd.spawn().map_err(|_| E_UNKNOWN)?;
        let mut stdout_pipe = child.stdout.take();
        let mut stderr_pipe = child.stderr.take();

        let stderr_handle = tokio::spawn(async move {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 2048];
            if let Some(ref mut pipe) = stderr_pipe {
                loop {
                    match pipe.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let remain = 16 * 1024usize.saturating_sub(buf.len());
                            if remain > 0 {
                                buf.extend_from_slice(&chunk[..n.min(remain)]);
                            }
                        }
                    }
                }
            }
            String::from_utf8_lossy(&buf).into_owned()
        });
        let stderr_abort = stderr_handle.abort_handle();

        let exec = async {
            let mut out_buf: Vec<u8> = Vec::with_capacity(max_stdout_bytes.min(8192));
            let mut overflow = false;
            if let Some(ref mut pipe) = stdout_pipe {
                let mut chunk = [0u8; 2048];
                loop {
                    match pipe.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let remain = max_stdout_bytes.saturating_sub(out_buf.len());
                            if n > remain {
                                out_buf.extend_from_slice(&chunk[..remain]);
                                overflow = true;
                                break;
                            }
                            out_buf.extend_from_slice(&chunk[..n]);
                        }
                    }
                }
            }
            drop(stdout_pipe);
            let code = if overflow {
                let _ = child.kill().await;
                let _ = child.wait().await;
                None
            } else {
                child.wait().await.ok().and_then(|s| s.code())
            };
            let stderr = stderr_handle.await.unwrap_or_default();
            // 若恰巧在 UTF-8 多字节字符中间截断，回退掉末尾最多 3 字节的不完整 UTF-8 尾部，避免末尾 U+FFFD
            if overflow {
                trim_incomplete_utf8_tail(&mut out_buf);
            }
            CappedRunResult {
                code,
                stdout: String::from_utf8_lossy(&out_buf).into_owned(),
                stderr,
                stdout_overflow: overflow,
            }
        };

        match tokio::time::timeout(Duration::from_millis(timeout_ms), exec).await {
            Ok(res) => Ok(res),
            Err(_) => {
                stderr_abort.abort();
                let _ = child.kill().await;
                Err(E_TIMEOUT)
            }
        }
    }
}

fn trim_incomplete_utf8_tail(buf: &mut Vec<u8>) {
    let check_start = buf.len().saturating_sub(4);
    for i in (check_start..buf.len()).rev() {
        let b = buf[i];
        // ASCII 字节本身完整，无需继续向前看
        if b < 0x80 {
            break;
        }
        // 找到最后一个 UTF-8 首字节（非续字节 10xxxxxx）
        if (b & 0xC0) != 0x80 {
            let expected_len = if (b & 0xE0) == 0xC0 {
                2
            } else if (b & 0xF0) == 0xE0 {
                3
            } else if (b & 0xF8) == 0xF0 {
                4
            } else {
                break;
            };
            if buf.len() - i < expected_len {
                buf.truncate(i);
            }
            break;
        }
    }
}
