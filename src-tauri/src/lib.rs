mod adb;
mod apps;
mod batch;
mod capture;
mod device;
mod devices;
mod drag;
mod error;
mod fs;
mod ipc;
mod mirror;
mod settings;
mod transfer;
mod window;

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use tauri::Manager;

use adb::{start_device_tracker, AdbState};
use apps::AppsService;
use batch::BatchService;
use capture::CaptureService;
use device::{KeyService, RotationService};
use devices::DeviceManager;
use drag::DragOutService;
use ipc::AppState;
use mirror::MirrorService;
use settings::{SettingsStore, SettingsStoreConfig};
use transfer::TransferManager;
use window::{attach_main_window_lifecycle, setup_tray};

fn collect_resource_dirs(handle: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(res_dir) = handle.path().resource_dir() {
        dirs.push(res_dir);
    }
    // 开发期（tauri dev）直接命中仓库根目录下的 resources/platform-tools 与 resources/scrcpy
    let dev_resources = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("resources");
    if dev_resources.is_dir() && !dirs.contains(&dev_resources) {
        dirs.push(dev_resources);
    }
    dirs
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let is_quitting = Arc::new(AtomicBool::new(false));
    let quitting_for_setup = Arc::clone(&is_quitting);

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|_app, _args, _cwd| {
            // 与原 Electron 版一致：二次启动静默忽略，不闪窗不抢焦点（用户可从托盘或任务栏恢复）
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let handle = app.handle();
            let user_data_dir = handle
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("hash"));
            let default_download_dir = handle
                .path()
                .download_dir()
                .unwrap_or_else(|_| std::env::temp_dir())
                .to_string_lossy()
                .to_string();
            let home_dir = handle
                .path()
                .home_dir()
                .unwrap_or_else(|_| std::env::temp_dir())
                .to_string_lossy()
                .to_string();

            let settings = Arc::new(Mutex::new(SettingsStore::open(
                SettingsStoreConfig::new(user_data_dir, default_download_dir),
            )));
            let devices = Arc::new(Mutex::new(DeviceManager::new()));
            let adb_state = Arc::new(Mutex::new(AdbState::Checking));
            let transfer = TransferManager::new(handle.clone(), Arc::clone(&adb_state));
            let capture = Arc::new(CaptureService::new(
                Arc::clone(&devices),
                Arc::clone(&adb_state),
                Arc::clone(&settings),
                Arc::clone(&transfer),
            ));
            let drag = Arc::new(DragOutService::new(handle.clone(), Arc::clone(&transfer)));
            let apps = Arc::new(AppsService::new(
                handle.clone(),
                Arc::clone(&devices),
                Arc::clone(&adb_state),
                Arc::clone(&settings),
                Arc::clone(&transfer),
            ));
            let batch = Arc::new(BatchService::new(
                Arc::clone(&devices),
                Arc::clone(&adb_state),
                Arc::clone(&transfer),
            ));
            let keys = Arc::new(KeyService::new(Arc::clone(&devices), Arc::clone(&adb_state)));
            let rotation = Arc::new(RotationService::new(
                Arc::clone(&devices),
                Arc::clone(&adb_state),
            ));
            let resource_dirs = collect_resource_dirs(handle);
            let mirror = MirrorService::new(
                handle.clone(),
                resource_dirs.clone(),
                Arc::clone(&devices),
                Arc::clone(&adb_state),
                Arc::clone(&settings),
            );

            app.manage(AppState {
                settings,
                devices: Arc::clone(&devices),
                transfer,
                capture,
                drag,
                apps,
                batch,
                keys,
                rotation,
                mirror: Arc::clone(&mirror),
                app_version: app.package_info().version.to_string(),
                adb_state: Arc::clone(&adb_state),
                local_start_dir: Arc::new(Mutex::new(home_dir)),
            });

            attach_main_window_lifecycle(handle, Arc::clone(&quitting_for_setup));
            setup_tray(handle, quitting_for_setup)?;

            // 启动后台 ADB 探测 + track-devices 设备实时跟踪
            start_device_tracker(handle.clone(), resource_dirs, devices, adb_state, mirror);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc::window_minimize,
            ipc::window_toggle_maximize,
            ipc::window_close,
            ipc::window_is_maximized,
            ipc::window_open_settings,
            ipc::settings_get,
            ipc::settings_set_download_dir,
            ipc::settings_pick_download_dir,
            ipc::settings_reset_download_dir,
            ipc::settings_set_scrcpy_args,
            ipc::settings_set_clipboard_shortcuts,
            ipc::settings_set_window_scale,
            ipc::settings_set_mirror_max_size,
            ipc::settings_set_mirror_max_fps,
            ipc::settings_set_language,
            ipc::settings_get_device_cwd,
            ipc::settings_set_device_cwd,
            ipc::devices_list,
            ipc::fs_list,
            ipc::fs_mkdir,
            ipc::fs_rename,
            ipc::fs_remove_facts,
            ipc::fs_remove,
            ipc::fs_copy,
            ipc::fs_move,
            ipc::local_list,
            ipc::local_pick_root,
            ipc::local_file_stat,
            ipc::transfer_enqueue,
            ipc::transfer_cancel,
            ipc::transfer_retry,
            ipc::transfer_list,
            ipc::transfer_clear,
            ipc::transfer_pick_files,
            ipc::transfer_begin_drag_out,
            ipc::batch_screenshot,
            ipc::batch_install,
            ipc::batch_push,
            ipc::batch_shell,
            ipc::batch_pick_directory,
            ipc::batch_pick_apk,
            ipc::capture_screenshot,
            ipc::capture_record_start,
            ipc::capture_record_stop,
            ipc::apps_list,
            ipc::apps_detail,
            ipc::apps_pull_apk,
            ipc::apps_install,
            ipc::apps_force_stop,
            ipc::apps_clear_data,
            ipc::apps_uninstall,
            ipc::apps_launch,
            ipc::apps_pick_apk,
            ipc::device_keyevent,
            ipc::device_power,
            ipc::device_rotate,
            ipc::mirror_start,
            ipc::mirror_stop,
            ipc::mirror_list,
            ipc::mirror_reset_size,
            ipc::mirror_prepare_rotation,
            ipc::mirror_cancel_rotation,
        ])
        .run(tauri::generate_context!())
        .expect("error while running HASH application");
}
