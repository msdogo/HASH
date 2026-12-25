//! 跨端统一错误码常量（与 `src/shared/errors.ts` 逐字一致）。
//!
//! 渲染层 `errorText(code)` 依赖这些精确字符串，任何拼写漂移都会导致前端退化成未知错误文案。

#![allow(dead_code)]

pub const E_NO_SERIAL: &str = "E_NO_SERIAL";
pub const E_TIMEOUT: &str = "E_TIMEOUT";
pub const E_ABORTED: &str = "E_ABORTED";
pub const E_SHUTDOWN: &str = "E_SHUTDOWN";
pub const E_INVALID_PATH: &str = "E_INVALID_PATH";
pub const E_ADB_NOT_FOUND: &str = "E_ADB_NOT_FOUND";
pub const E_ADB_NOT_EXECUTABLE: &str = "E_ADB_NOT_EXECUTABLE";
pub const E_ADB_BAD_OUTPUT: &str = "E_ADB_BAD_OUTPUT";
pub const E_ADB_TIMEOUT: &str = "E_ADB_TIMEOUT";
pub const E_ADB_SHIM_UNSUPPORTED: &str = "E_ADB_SHIM_UNSUPPORTED";
pub const E_NO_PERMISSION: &str = "E_NO_PERMISSION";
pub const E_NOT_FOUND: &str = "E_NOT_FOUND";
pub const E_PARSE_DEGRADED: &str = "E_PARSE_DEGRADED";
pub const E_BAD_ARGS: &str = "E_BAD_ARGS";
pub const E_LIST_FAILED: &str = "E_LIST_FAILED";
pub const E_UNKNOWN: &str = "E_UNKNOWN";
pub const E_LINK_UNRESOLVED: &str = "E_LINK_UNRESOLVED";
pub const E_LINK_CYCLE: &str = "E_LINK_CYCLE";
pub const E_NOT_A_DIRECTORY: &str = "E_NOT_A_DIRECTORY";
pub const E_SYNC_FAILED: &str = "E_SYNC_FAILED";
pub const E_DEVICE_OFFLINE: &str = "E_DEVICE_OFFLINE";

pub const E_PATH_UNSAFE: &str = "E_PATH_UNSAFE";
pub const E_PROTECTED_PATH: &str = "E_PROTECTED_PATH";
pub const E_ALREADY_EXISTS: &str = "E_ALREADY_EXISTS";
pub const E_OP_FAILED: &str = "E_OP_FAILED";
pub const E_READ_ONLY: &str = "E_READ_ONLY";
pub const E_NO_SPACE: &str = "E_NO_SPACE";
pub const E_INTO_SELF: &str = "E_INTO_SELF";
pub const E_CROSS_DEVICE: &str = "E_CROSS_DEVICE";
pub const E_OP_PARTIAL: &str = "E_OP_PARTIAL";

pub const E_BATCH_PARAM: &str = "E_BATCH_PARAM";
pub const E_BAD_COMMAND: &str = "E_BAD_COMMAND";

pub const E_RECORD_ACTIVE: &str = "E_RECORD_ACTIVE";
pub const E_NOT_RECORDING: &str = "E_NOT_RECORDING";

pub const E_MIRROR_START_FAILED: &str = "E_MIRROR_START_FAILED";
pub const E_SCRCPY_NOT_FOUND: &str = "E_SCRCPY_NOT_FOUND";
pub const E_SCRCPY_NOT_EXECUTABLE: &str = "E_SCRCPY_NOT_EXECUTABLE";
pub const E_SCRCPY_NO_ADB: &str = "E_SCRCPY_NO_ADB";
pub const E_MIRROR_ACTIVE: &str = "E_MIRROR_ACTIVE";
