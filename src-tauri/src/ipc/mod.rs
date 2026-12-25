//! Tauri v2 IPC Command 注册（与 `src/bridge/tauri-api.ts` 的 `TAURI_CMD` 逐字对齐）。
//!
//! 阶段状态：
//! - Phase 1（已完成）：`window_*`、`settings_*`（含全窗口 `settings:changed` 广播）
//! - Phase 2（已完成）：`devices_list`、`fs_*`、`local_*`
//! - Phase 3～5（占位兜底，后续阶段逐一替换）：`transfer_*`、`batch_*`、`capture_*`、`apps_*`、`device_*`、`mirror_*`

pub mod result;

use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::adb::AdbState;
use crate::apps::{AppDetail, AppEntry, AppsService, PullApkResult};
use crate::batch::{BatchRunData, BatchService};
use crate::capture::{CaptureResult, CaptureService, RecordStarted};
use crate::device::{DeviceKey, DevicePowerAction, KeyService, RotationService, ScreenSize};
use crate::devices::{DeviceManager, DeviceSession};
use crate::drag::DragOutService;
use crate::error::{E_ADB_NOT_FOUND, E_BAD_ARGS, E_NO_SERIAL, E_UNKNOWN};
use crate::fs::local::{file_stat, list_local, LocalFileStat, LocalListData};
use crate::fs::operations::{self, FsOpData, FsRemoveFactsData, OpItemResult};
use crate::fs::remote::{list_dir_detailed, FsListData};
use crate::mirror::{MirrorService, MirrorSession};
use crate::settings::{MirrorWindowScale, SettingsData, SettingsStore};
use crate::transfer::{Direction, EnqueueIntent, TransferManager, TransferSnapshot, TransferTask};
use crate::window::{open_settings_window, SETTINGS_WINDOW_LABEL};
use result::{parse_payload, IpcResult};

pub const EVENT_SETTINGS_CHANGED: &str = "settings:changed";

const MAX_SCRCPY_ARGS_LEN: usize = 500;

/// 应用级共享状态（由 `tauri::Builder::manage` 托管）。
pub struct AppState {
    pub settings: Arc<Mutex<SettingsStore>>,
    pub devices: Arc<Mutex<DeviceManager>>,
    pub transfer: Arc<TransferManager>,
    pub capture: Arc<CaptureService>,
    pub drag: Arc<DragOutService>,
    pub apps: Arc<AppsService>,
    pub batch: Arc<BatchService>,
    pub keys: Arc<KeyService>,
    pub rotation: Arc<RotationService>,
    pub mirror: Arc<MirrorService>,
    pub app_version: String,
    pub adb_state: Arc<Mutex<AdbState>>,
    pub local_start_dir: Arc<Mutex<String>>,
}

impl AppState {
    pub fn settings_snapshot(&self) -> Result<SettingsData, &'static str> {
        let store = self.settings.lock().map_err(|_| E_UNKNOWN)?;
        let adb = self
            .adb_state
            .lock()
            .map_err(|_| E_UNKNOWN)?
            .to_settings_adb();
        Ok(store.snapshot(self.app_version.clone(), adb))
    }

    pub fn emit_settings(&self, app: &AppHandle, snapshot: &SettingsData) {
        let _ = app.emit(EVENT_SETTINGS_CHANGED, snapshot);
    }

    /// 写操作/列表前置检查：serial 必须在主进程设备会话表里，且 adb 已就绪。
    pub fn require_device_and_adb(&self, serial: &str) -> Result<String, &'static str> {
        {
            let mgr = self.devices.lock().map_err(|_| E_UNKNOWN)?;
            if mgr.get(serial).is_none() {
                return Err(E_NO_SERIAL);
            }
        }
        let guard = self.adb_state.lock().map_err(|_| E_UNKNOWN)?;
        guard
            .adb_path()
            .map(|p| p.to_string())
            .ok_or(E_ADB_NOT_FOUND)
    }
}

/* ============ 窗口控制（Phase 1：完整实现） ============ */

#[tauri::command]
pub fn window_minimize(window: WebviewWindow) -> IpcResult<()> {
    let _ = window.minimize();
    IpcResult::ok(())
}

#[tauri::command]
pub fn window_toggle_maximize(window: WebviewWindow) -> IpcResult<bool> {
    let currently = window.is_maximized().unwrap_or(false);
    let next = if currently {
        let _ = window.unmaximize();
        false
    } else {
        let _ = window.maximize();
        true
    };
    IpcResult::ok(next)
}

#[tauri::command]
pub fn window_close(window: WebviewWindow) -> IpcResult<()> {
    let _ = window.close();
    IpcResult::ok(())
}

#[tauri::command]
pub fn window_is_maximized(window: WebviewWindow) -> IpcResult<bool> {
    IpcResult::ok(window.is_maximized().unwrap_or(false))
}

/// 注意必须是 `async` 命令：在 Windows (WebView2) 上，从同步命令（主线程）里
/// 调用 `WebviewWindowBuilder::build()` 会阻塞 WebView2 初始化导致新窗口永远空白。
#[tauri::command]
pub async fn window_open_settings(app: AppHandle) -> IpcResult<()> {
    match open_settings_window(&app) {
        Ok(()) => IpcResult::ok(()),
        Err(_) => IpcResult::err(E_UNKNOWN),
    }
}

/* ============ 设置（Phase 1：完整实现 + 跨窗口广播） ============ */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetDownloadDirInput {
    download_dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetScrcpyArgsInput {
    scrcpy_args: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetClipboardShortcutsInput {
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetWindowScaleInput {
    scale: MirrorWindowScale,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetMirrorMaxSizeInput {
    max_size: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetMirrorMaxFpsInput {
    max_fps: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetLanguageInput {
    language: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetDeviceCwdInput {
    serial: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetDeviceCwdInput {
    serial: String,
    cwd: String,
}

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> IpcResult<SettingsData> {
    match state.settings_snapshot() {
        Ok(snapshot) => IpcResult::ok(snapshot),
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub fn settings_set_download_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<SettingsData> {
    let input: SetDownloadDirInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    if input.download_dir.is_empty() {
        return IpcResult::err(E_BAD_ARGS);
    }
    {
        let Ok(mut store) = state.settings.lock() else {
            return IpcResult::err(E_UNKNOWN);
        };
        if let Err(code) = store.set_download_dir(&input.download_dir) {
            return IpcResult::err(code);
        }
    }
    match state.settings_snapshot() {
        Ok(snapshot) => {
            state.emit_settings(&app, &snapshot);
            IpcResult::ok(snapshot)
        }
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub async fn settings_pick_download_dir(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<IpcResult<String>, ()> {
    let current = state
        .settings
        .lock()
        .map(|s| s.get_download_dir())
        .unwrap_or_default();

    let mut dialog = app.dialog().file().set_title("选择默认下载目录");
    if !current.is_empty() {
        dialog = dialog.set_directory(current);
    }
    if let Some(settings_win) = app.get_webview_window(SETTINGS_WINDOW_LABEL) {
        dialog = dialog.set_parent(&settings_win);
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |picked| {
        let path = picked
            .and_then(|fp| fp.into_path().ok())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let _ = tx.send(path);
    });

    Ok(match rx.await {
        Ok(path) => IpcResult::ok(path),
        Err(_) => IpcResult::ok(String::new()),
    })
}

#[tauri::command]
pub fn settings_reset_download_dir(
    app: AppHandle,
    state: State<'_, AppState>,
) -> IpcResult<SettingsData> {
    {
        let Ok(mut store) = state.settings.lock() else {
            return IpcResult::err(E_UNKNOWN);
        };
        if let Err(code) = store.reset_download_dir() {
            return IpcResult::err(code);
        }
    }
    match state.settings_snapshot() {
        Ok(snapshot) => {
            state.emit_settings(&app, &snapshot);
            IpcResult::ok(snapshot)
        }
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub fn settings_set_scrcpy_args(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<SettingsData> {
    let input: SetScrcpyArgsInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    if input.scrcpy_args.chars().count() > MAX_SCRCPY_ARGS_LEN {
        return IpcResult::err(E_BAD_ARGS);
    }
    {
        let Ok(mut store) = state.settings.lock() else {
            return IpcResult::err(E_UNKNOWN);
        };
        if let Err(code) = store.set_scrcpy_args(&input.scrcpy_args) {
            return IpcResult::err(code);
        }
    }
    match state.settings_snapshot() {
        Ok(snapshot) => {
            state.emit_settings(&app, &snapshot);
            IpcResult::ok(snapshot)
        }
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub fn settings_set_clipboard_shortcuts(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<SettingsData> {
    let input: SetClipboardShortcutsInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    {
        let Ok(mut store) = state.settings.lock() else {
            return IpcResult::err(E_UNKNOWN);
        };
        if let Err(code) = store.set_clipboard_ctrl_shortcuts(input.enabled) {
            return IpcResult::err(code);
        }
    }
    match state.settings_snapshot() {
        Ok(snapshot) => {
            state.emit_settings(&app, &snapshot);
            IpcResult::ok(snapshot)
        }
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub fn settings_set_window_scale(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<SettingsData> {
    let input: SetWindowScaleInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    {
        let Ok(mut store) = state.settings.lock() else {
            return IpcResult::err(E_UNKNOWN);
        };
        if let Err(code) = store.set_window_scale(input.scale) {
            return IpcResult::err(code);
        }
    }
    match state.settings_snapshot() {
        Ok(snapshot) => {
            state.emit_settings(&app, &snapshot);
            IpcResult::ok(snapshot)
        }
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub fn settings_set_mirror_max_size(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<SettingsData> {
    let input: SetMirrorMaxSizeInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    {
        let Ok(mut store) = state.settings.lock() else {
            return IpcResult::err(E_UNKNOWN);
        };
        if let Err(code) = store.set_mirror_max_size(input.max_size) {
            return IpcResult::err(code);
        }
    }
    match state.settings_snapshot() {
        Ok(snapshot) => {
            state.emit_settings(&app, &snapshot);
            IpcResult::ok(snapshot)
        }
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub fn settings_set_mirror_max_fps(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<SettingsData> {
    let input: SetMirrorMaxFpsInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    {
        let Ok(mut store) = state.settings.lock() else {
            return IpcResult::err(E_UNKNOWN);
        };
        if let Err(code) = store.set_mirror_max_fps(input.max_fps) {
            return IpcResult::err(code);
        }
    }
    match state.settings_snapshot() {
        Ok(snapshot) => {
            state.emit_settings(&app, &snapshot);
            IpcResult::ok(snapshot)
        }
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub fn settings_set_language(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<SettingsData> {
    let input: SetLanguageInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    {
        let Ok(mut store) = state.settings.lock() else {
            return IpcResult::err(E_UNKNOWN);
        };
        if let Err(code) = store.set_language(&input.language) {
            return IpcResult::err(code);
        }
    }
    match state.settings_snapshot() {
        Ok(snapshot) => {
            state.emit_settings(&app, &snapshot);
            IpcResult::ok(snapshot)
        }
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub fn settings_get_device_cwd(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<String> {
    let input: GetDeviceCwdInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    if input.serial.is_empty() {
        return IpcResult::err(E_BAD_ARGS);
    }
    let Ok(store) = state.settings.lock() else {
        return IpcResult::err(E_UNKNOWN);
    };
    IpcResult::ok(store.get_device_cwd(&input.serial).unwrap_or_default())
}

#[tauri::command]
pub fn settings_set_device_cwd(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<()> {
    let input: SetDeviceCwdInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    if input.serial.is_empty() || input.cwd.is_empty() {
        return IpcResult::err(E_BAD_ARGS);
    }
    let Ok(mut store) = state.settings.lock() else {
        return IpcResult::err(E_UNKNOWN);
    };
    store.set_device_cwd(&input.serial, &input.cwd);
    IpcResult::ok(())
}

/* ============ 设备与文件系统（Phase 2：完整实现） ============ */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicesListData {
    pub devices: Vec<DeviceSession>,
    pub adb: AdbState,
}

#[tauri::command]
pub fn devices_list(state: State<'_, AppState>) -> IpcResult<DevicesListData> {
    let devices = state
        .devices
        .lock()
        .map(|m| m.list())
        .unwrap_or_default();
    let adb = state
        .adb_state
        .lock()
        .map(|s| s.clone())
        .unwrap_or(AdbState::Checking);
    IpcResult::ok(DevicesListData { devices, adb })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FsListInput {
    serial: String,
    dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FsMkdirInput {
    serial: String,
    dir: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FsRenameInput {
    serial: String,
    from: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FsRemoveFactsInput {
    serial: String,
    targets: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FsRemoveInput {
    serial: String,
    targets: Vec<String>,
    #[serde(default)]
    directories: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FsBatchInput {
    serial: String,
    sources: Vec<String>,
    dst_dir: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalListInput {
    dir: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalFileStatInput {
    dir: String,
    name: String,
}

#[tauri::command]
pub async fn fs_list(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<FsListData>, ()> {
    let input: FsListInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.dir.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    let adb_path = match state.require_device_and_adb(&input.serial) {
        Ok(p) => p,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    Ok(match list_dir_detailed(&input.serial, &adb_path, &input.dir).await {
        Ok(data) => IpcResult::ok(data),
        Err(code) => IpcResult::err(code),
    })
}

#[tauri::command]
pub async fn fs_mkdir(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<FsOpData>, ()> {
    let input: FsMkdirInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.dir.is_empty() || input.name.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    let adb_path = match state.require_device_and_adb(&input.serial) {
        Ok(p) => p,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    let item = match operations::mkdir(&input.serial, &adb_path, &input.dir, &input.name).await {
        Ok(()) => OpItemResult::ok(input.name),
        Err(code) => OpItemResult::fail(input.name, code),
    };
    Ok(IpcResult::ok(FsOpData {
        results: vec![item],
    }))
}

#[tauri::command]
pub async fn fs_rename(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<FsOpData>, ()> {
    let input: FsRenameInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.from.is_empty() || input.name.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    let adb_path = match state.require_device_and_adb(&input.serial) {
        Ok(p) => p,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    let item = match operations::rename(&input.serial, &adb_path, &input.from, &input.name).await {
        Ok(()) => OpItemResult::ok(input.name),
        Err(code) => OpItemResult::fail(input.name, code),
    };
    Ok(IpcResult::ok(FsOpData {
        results: vec![item],
    }))
}

#[tauri::command]
pub async fn fs_remove_facts(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<FsRemoveFactsData>, ()> {
    let input: FsRemoveFactsInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.targets.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    let adb_path = match state.require_device_and_adb(&input.serial) {
        Ok(p) => p,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    Ok(match operations::remove_facts(&input.serial, &adb_path, &input.targets).await {
        Ok(data) => IpcResult::ok(data),
        Err(code) => IpcResult::err(code),
    })
}

#[tauri::command]
pub async fn fs_remove(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<FsOpData>, ()> {
    let input: FsRemoveInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.targets.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    let adb_path = match state.require_device_and_adb(&input.serial) {
        Ok(p) => p,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    let data =
        operations::remove(&input.serial, &adb_path, &input.targets, &input.directories).await;
    Ok(IpcResult::ok(data))
}

#[tauri::command]
pub async fn fs_copy(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<FsOpData>, ()> {
    let input: FsBatchInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.sources.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    let adb_path = match state.require_device_and_adb(&input.serial) {
        Ok(p) => p,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    let data = operations::copy_or_move(
        &input.serial,
        &adb_path,
        &input.sources,
        input.dst_dir.as_deref(),
        false,
    )
    .await;
    Ok(IpcResult::ok(data))
}

#[tauri::command]
pub async fn fs_move(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<FsOpData>, ()> {
    let input: FsBatchInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.sources.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    let adb_path = match state.require_device_and_adb(&input.serial) {
        Ok(p) => p,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    let data = operations::copy_or_move(
        &input.serial,
        &adb_path,
        &input.sources,
        input.dst_dir.as_deref(),
        true,
    )
    .await;
    Ok(IpcResult::ok(data))
}

#[tauri::command]
pub fn local_list(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<LocalListData> {
    let input: LocalListInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    let start_dir = state
        .local_start_dir
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default();
    match list_local(input.dir.as_deref(), &start_dir) {
        Ok(data) => IpcResult::ok(data),
        Err(code) => IpcResult::err(code),
    }
}

#[tauri::command]
pub async fn local_pick_root(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<IpcResult<String>, ()> {
    let current = state
        .local_start_dir
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default();

    let mut dialog = app.dialog().file().set_title("选择本地栏的起始目录");
    if !current.is_empty() {
        dialog = dialog.set_directory(current);
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |picked| {
        let path = picked
            .and_then(|fp| fp.into_path().ok())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let _ = tx.send(path);
    });

    let chosen = rx.await.unwrap_or_default();
    if !chosen.is_empty() {
        if let Ok(mut guard) = state.local_start_dir.lock() {
            *guard = chosen.clone();
        }
    }
    Ok(IpcResult::ok(chosen))
}

#[tauri::command]
pub fn local_file_stat(payload: Option<Value>) -> IpcResult<LocalFileStat> {
    let input: LocalFileStatInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    if input.dir.is_empty() || input.name.is_empty() {
        return IpcResult::err(E_BAD_ARGS);
    }
    IpcResult::ok(file_stat(&input.dir, &input.name))
}

/* ============ 传输队列、拖出、单机截图与录屏（Phase 3：完整实现） ============ */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransferEnqueueInput {
    serial: String,
    direction: Direction,
    src: String,
    dst_dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransferIdInput {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DragOutInput {
    serial: String,
    paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptureDstInput {
    serial: String,
    dst_dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptureStopInput {
    serial: String,
}

#[tauri::command]
pub fn transfer_list(state: State<'_, AppState>) -> IpcResult<TransferSnapshot> {
    IpcResult::ok(state.transfer.snapshot())
}

#[tauri::command]
pub async fn transfer_enqueue(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<TransferTask>, ()> {
    let input: TransferEnqueueInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.src.is_empty() || input.dst_dir.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    if let Err(code) = state.require_device_and_adb(&input.serial) {
        return Ok(IpcResult::err(code));
    }
    Ok(
        match state
            .transfer
            .enqueue(EnqueueIntent {
                serial: input.serial,
                direction: input.direction,
                src: input.src,
                dst_dir: input.dst_dir,
            })
            .await
        {
            Ok(task) => IpcResult::ok(task),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub fn transfer_cancel(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<TransferTask> {
    let input: TransferIdInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    if input.id.is_empty() {
        return IpcResult::err(E_BAD_ARGS);
    }
    match state.transfer.cancel(&input.id) {
        Some(task) => IpcResult::ok(task),
        None => IpcResult::err(crate::error::E_NOT_FOUND),
    }
}

#[tauri::command]
pub fn transfer_retry(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> IpcResult<TransferTask> {
    let input: TransferIdInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return IpcResult::err(code),
    };
    if input.id.is_empty() {
        return IpcResult::err(E_BAD_ARGS);
    }
    match state.transfer.retry(&input.id) {
        Some(task) => IpcResult::ok(task),
        None => IpcResult::err(crate::error::E_NOT_FOUND),
    }
}

#[tauri::command]
pub fn transfer_clear(state: State<'_, AppState>) -> IpcResult<TransferSnapshot> {
    IpcResult::ok(state.transfer.clear_finished())
}

#[tauri::command]
pub async fn transfer_pick_files(app: AppHandle) -> Result<IpcResult<Vec<String>>, ()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择要上传到手机的文件")
        .pick_files(move |picked| {
            let paths = picked
                .unwrap_or_default()
                .into_iter()
                .filter_map(|fp| fp.into_path().ok())
                .map(|p| p.to_string_lossy().to_string())
                .collect::<Vec<_>>();
            let _ = tx.send(paths);
        });
    Ok(IpcResult::ok(rx.await.unwrap_or_default()))
}

#[tauri::command]
pub async fn transfer_begin_drag_out(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: DragOutInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.paths.is_empty() || input.paths.len() > 100 {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    if let Err(code) = state.require_device_and_adb(&input.serial) {
        return Ok(IpcResult::err(code));
    }
    Ok(match state.drag.drag_out(&input.serial, &input.paths).await {
        Ok(()) => IpcResult::ok(()),
        Err(code) => IpcResult::err(code),
    })
}

#[tauri::command]
pub async fn capture_screenshot(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<CaptureResult>, ()> {
    let input: CaptureDstInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state.capture.screenshot(&input.serial, &input.dst_dir).await {
            Ok(data) => IpcResult::ok(data),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn capture_record_start(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<RecordStarted>, ()> {
    let input: CaptureDstInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state.capture.start_record(&input.serial, &input.dst_dir).await {
            Ok(data) => IpcResult::ok(data),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn capture_record_stop(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<CaptureResult>, ()> {
    let input: CaptureStopInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(match state.capture.stop_record(&input.serial).await {
        Ok(data) => IpcResult::ok(data),
        Err(code) => IpcResult::err(code),
    })
}

/* ============ 批量操作与应用管理（Phase 4：完整实现） ============ */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchScreenshotInput {
    serials: Vec<String>,
    dst_dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchInstallInput {
    serials: Vec<String>,
    apk_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchPushInput {
    serials: Vec<String>,
    files: Vec<String>,
    dst_dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchShellInput {
    serials: Vec<String>,
    command: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppsListInput {
    serial: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppsPackageInput {
    serial: String,
    package_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppsPullApkInput {
    serial: String,
    package_name: String,
    dst_dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppsInstallInput {
    serial: String,
    apk_path: String,
}

fn valid_batch_serials(serials: &[String]) -> bool {
    !serials.is_empty() && serials.len() <= 16 && serials.iter().all(|s| !s.is_empty())
}

#[tauri::command]
pub async fn batch_screenshot(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<BatchRunData>, ()> {
    let input: BatchScreenshotInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if !valid_batch_serials(&input.serials) || input.dst_dir.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(IpcResult::ok(
        state.batch.screenshot(&input.serials, &input.dst_dir).await,
    ))
}

#[tauri::command]
pub async fn batch_install(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<BatchRunData>, ()> {
    let input: BatchInstallInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if !valid_batch_serials(&input.serials) || input.apk_path.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(IpcResult::ok(
        state.batch.install(&input.serials, &input.apk_path).await,
    ))
}

#[tauri::command]
pub async fn batch_push(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<BatchRunData>, ()> {
    let input: BatchPushInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if !valid_batch_serials(&input.serials)
        || input.files.is_empty()
        || input.files.len() > 50
        || input.dst_dir.is_empty()
    {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(IpcResult::ok(
        state
            .batch
            .push(&input.serials, &input.files, &input.dst_dir)
            .await,
    ))
}

#[tauri::command]
pub async fn batch_shell(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<BatchRunData>, ()> {
    let input: BatchShellInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if !valid_batch_serials(&input.serials)
        || input.command.is_empty()
        || input.command.chars().count() > 4096
    {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(IpcResult::ok(
        state.batch.shell(&input.serials, &input.command).await,
    ))
}

#[tauri::command]
pub async fn batch_pick_directory(app: AppHandle) -> Result<IpcResult<String>, ()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择批量截图保存目录")
        .pick_folder(move |picked| {
            let path = picked
                .and_then(|fp| fp.into_path().ok())
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            let _ = tx.send(path);
        });
    Ok(IpcResult::ok(rx.await.unwrap_or_default()))
}

#[tauri::command]
pub async fn batch_pick_apk(app: AppHandle) -> Result<IpcResult<String>, ()> {
    pick_single_apk(&app, "选择要批量安装的 APK").await
}

async fn pick_single_apk(app: &AppHandle, title: &str) -> Result<IpcResult<String>, ()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title(title)
        .add_filter("Android 安装包", &["apk"])
        .pick_file(move |picked| {
            let path = picked
                .and_then(|fp| fp.into_path().ok())
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            let _ = tx.send(path);
        });
    Ok(IpcResult::ok(rx.await.unwrap_or_default()))
}

#[tauri::command]
pub async fn apps_list(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<Vec<AppEntry>>, ()> {
    let input: AppsListInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(match state.apps.list_apps(&input.serial).await {
        Ok(list) => IpcResult::ok(list),
        Err(code) => IpcResult::err(code),
    })
}

#[tauri::command]
pub async fn apps_detail(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<AppDetail>, ()> {
    let input: AppsPackageInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.package_name.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state
            .apps
            .app_detail(&input.serial, &input.package_name)
            .await
        {
            Ok(detail) => IpcResult::ok(detail),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn apps_pull_apk(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<PullApkResult>, ()> {
    let input: AppsPullApkInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.package_name.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state
            .apps
            .pull_apk(&input.serial, &input.package_name, &input.dst_dir)
            .await
        {
            Ok(res) => IpcResult::ok(res),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn apps_install(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: AppsInstallInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.apk_path.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state
            .apps
            .install_apk(&input.serial, &input.apk_path)
            .await
        {
            Ok(()) => IpcResult::ok(()),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn apps_force_stop(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: AppsPackageInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.package_name.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state
            .apps
            .force_stop(&input.serial, &input.package_name)
            .await
        {
            Ok(()) => IpcResult::ok(()),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn apps_clear_data(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: AppsPackageInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.package_name.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state
            .apps
            .clear_data(&input.serial, &input.package_name)
            .await
        {
            Ok(()) => IpcResult::ok(()),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn apps_uninstall(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: AppsPackageInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.package_name.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state
            .apps
            .uninstall(&input.serial, &input.package_name)
            .await
        {
            Ok(()) => IpcResult::ok(()),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn apps_launch(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: AppsPackageInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() || input.package_name.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state
            .apps
            .launch(&input.serial, &input.package_name)
            .await
        {
            Ok(()) => IpcResult::ok(()),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn apps_pick_apk(app: AppHandle) -> Result<IpcResult<String>, ()> {
    pick_single_apk(&app, "选择要安装的 APK").await
}

/* ============ 设备按键、电源、旋转与投屏（Phase 5：完整实现） ============ */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceKeyeventInput {
    serial: String,
    key: DeviceKey,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DevicePowerInput {
    serial: String,
    action: DevicePowerAction,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SerialOnlyInput {
    serial: String,
}

#[tauri::command]
pub async fn device_keyevent(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: DeviceKeyeventInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(match state.keys.press(&input.serial, input.key).await {
        Ok(()) => IpcResult::ok(()),
        Err(code) => IpcResult::err(code),
    })
}

#[tauri::command]
pub async fn device_power(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: DevicePowerInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(
        match state.keys.power_action(&input.serial, input.action).await {
            Ok(()) => IpcResult::ok(()),
            Err(code) => IpcResult::err(code),
        },
    )
}

#[tauri::command]
pub async fn device_rotate(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<ScreenSize>, ()> {
    let input: SerialOnlyInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(match state.rotation.rotate(&input.serial).await {
        Ok(screen) => {
            state.mirror.apply_rotated_screen(&input.serial, screen).await;
            IpcResult::ok(screen)
        }
        Err(code) => IpcResult::err(code),
    })
}

#[tauri::command]
pub async fn mirror_start(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<MirrorSession>, ()> {
    let input: SerialOnlyInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    Ok(match state.mirror.start(&input.serial).await {
        Ok(session) => IpcResult::ok(session),
        Err(code) => IpcResult::err(code),
    })
}

#[tauri::command]
pub async fn mirror_stop(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: SerialOnlyInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    state.mirror.stop(&input.serial).await;
    Ok(IpcResult::ok(()))
}

#[tauri::command]
pub async fn mirror_list(state: State<'_, AppState>) -> Result<IpcResult<Vec<MirrorSession>>, ()> {
    Ok(IpcResult::ok(state.mirror.list().await))
}

#[tauri::command]
pub async fn mirror_reset_size(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: SerialOnlyInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    state.mirror.reset_size(&input.serial).await;
    Ok(IpcResult::ok(()))
}

#[tauri::command]
pub async fn mirror_prepare_rotation(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: SerialOnlyInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    state.mirror.prepare_rotation(&input.serial).await;
    Ok(IpcResult::ok(()))
}

#[tauri::command]
pub async fn mirror_cancel_rotation(
    state: State<'_, AppState>,
    payload: Option<Value>,
) -> Result<IpcResult<()>, ()> {
    let input: SerialOnlyInput = match parse_payload(payload) {
        Ok(v) => v,
        Err(code) => return Ok(IpcResult::err(code)),
    };
    if input.serial.is_empty() {
        return Ok(IpcResult::err(E_BAD_ARGS));
    }
    state.mirror.cancel_rotation(&input.serial).await;
    Ok(IpcResult::ok(()))
}
