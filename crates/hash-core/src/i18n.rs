//! 中英文界面文案与错误码映射（零 JS / 零 WebView，纯 Rust 单源实现）。

use crate::error::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Zh,
    En,
}

impl Lang {
    pub fn from_code(code: &str) -> Self {
        if code.eq_ignore_ascii_case("en") {
            Self::En
        } else {
            Self::Zh
        }
    }

    pub fn as_code(self) -> &'static str {
        match self {
            Self::Zh => "zh",
            Self::En => "en",
        }
    }
}

pub fn error_text(lang: Lang, code: &str) -> &'static str {
    match lang {
        Lang::Zh => match code {
            E_ADB_NOT_FOUND => "未找到 adb，请检查内置工具或系统 PATH",
            E_ADB_NOT_EXECUTABLE => "adb 存在但无法执行",
            E_ADB_BAD_OUTPUT => "adb 输出格式异常",
            E_ADB_SHIM_UNSUPPORTED => "不支持批处理 shim 版 adb，请使用原生可执行文件",
            E_ADB_TIMEOUT | E_TIMEOUT => "操作超时，请检查设备连接",
            E_DEVICE_OFFLINE => "设备已离线，请检查 USB 连接",
            E_NO_PERMISSION => "权限不足或设备未授权 USB 调试",
            E_NO_SERIAL => "未找到目标设备会话",
            E_NOT_FOUND => "文件或目录不存在",
            E_NOT_A_DIRECTORY => "目标不是目录",
            E_ALREADY_EXISTS => "同名文件或目录已存在",
            E_PROTECTED_PATH => "受保护的系统路径，禁止修改",
            E_PATH_UNSAFE | E_INVALID_PATH => "路径不合法",
            E_INTO_SELF => "不能把目录复制或移动到自身内部",
            E_CROSS_DEVICE => "不支持跨分区直接移动，请先复制再删除",
            E_OP_PARTIAL => "部分项目操作失败",
            E_PARSE_DEGRADED => "目录列表解析异常",
            E_LINK_UNRESOLVED => "无法解析软链接目标",
            E_LINK_CYCLE => "检测到软链接循环",
            E_NO_SPACE => "设备存储空间不足",
            E_READ_ONLY => "目标文件系统为只读",
            E_BAD_ARGS | E_BATCH_PARAM => "参数不合法",
            E_BAD_COMMAND => "命令格式不合法（不支持多行命令）",
            E_RECORD_ACTIVE => "该设备正在录屏中",
            E_NOT_RECORDING => "当前未在录屏",
            E_SCRCPY_NOT_FOUND => "未找到 scrcpy，请先拉取内置 scrcpy 或配置 PATH",
            E_SCRCPY_NOT_EXECUTABLE => "scrcpy 存在但无法启动",
            E_SCRCPY_NO_ADB => "scrcpy 无法启动 adb 服务",
            E_MIRROR_START_FAILED => "投屏启动失败",
            E_MIRROR_ACTIVE => "该设备已在投屏中",
            E_SYNC_FAILED => "传输或设备通信失败",
            E_ABORTED => "操作已取消",
            E_OP_FAILED => "操作失败",
            _ => "操作失败，请稍后重试",
        },
        Lang::En => match code {
            E_ADB_NOT_FOUND => "adb not found. Check bundled platform-tools or PATH",
            E_ADB_NOT_EXECUTABLE => "adb found but cannot execute",
            E_ADB_BAD_OUTPUT => "Unexpected adb output",
            E_ADB_SHIM_UNSUPPORTED => "Batch shim adb is unsupported; use native adb binary",
            E_ADB_TIMEOUT | E_TIMEOUT => "Operation timed out",
            E_DEVICE_OFFLINE => "Device is offline",
            E_NO_PERMISSION => "Permission denied or USB debugging unauthorized",
            E_NO_SERIAL => "Device session not found",
            E_NOT_FOUND => "File or directory not found",
            E_NOT_A_DIRECTORY => "Target is not a directory",
            E_ALREADY_EXISTS => "Target already exists",
            E_PROTECTED_PATH => "Protected system path cannot be modified",
            E_PATH_UNSAFE | E_INVALID_PATH => "Invalid path",
            E_INTO_SELF => "Cannot copy or move a directory into itself",
            E_CROSS_DEVICE => "Cannot move across filesystems; copy then delete instead",
            E_OP_PARTIAL => "Some items failed to complete",
            E_PARSE_DEGRADED => "Failed to parse directory listing",
            E_LINK_UNRESOLVED => "Unable to resolve symlink target",
            E_LINK_CYCLE => "Symlink cycle detected",
            E_NO_SPACE => "Insufficient storage space",
            E_READ_ONLY => "Read-only file system",
            E_BAD_ARGS | E_BATCH_PARAM => "Invalid arguments",
            E_BAD_COMMAND => "Invalid command (multiline commands are not allowed)",
            E_RECORD_ACTIVE => "Recording is already active on this device",
            E_NOT_RECORDING => "No active recording on this device",
            E_SCRCPY_NOT_FOUND => "scrcpy not found. Run fetch-scrcpy or install scrcpy",
            E_SCRCPY_NOT_EXECUTABLE => "scrcpy found but failed to start",
            E_SCRCPY_NO_ADB => "scrcpy failed to connect to adb",
            E_MIRROR_START_FAILED => "Failed to start screen mirroring",
            E_MIRROR_ACTIVE => "Screen mirroring is already active on this device",
            E_SYNC_FAILED => "Transfer or device communication failed",
            E_ABORTED => "Operation canceled",
            E_OP_FAILED => "Operation failed",
            _ => "Operation failed",
        },
    }
}
