//! HASH 无 WebView 纯 Rust 核心业务引擎（供 GPUI 原生界面层直接调用）。

pub mod adb;
pub mod apps;
pub mod batch;
pub mod capture;
pub mod device;
pub mod devices;
pub mod drag;
pub mod error;
pub mod events;
pub mod fs;
pub mod i18n;
pub mod mirror;
pub mod settings;
pub mod transfer;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use adb::{start_device_tracker, AdbState};
use apps::AppsService;
use batch::BatchService;
use capture::CaptureService;
use device::{KeyService, RotationService};
use devices::{DeviceManager, DeviceSession};
use drag::DragOutService;
use error::{E_ADB_NOT_FOUND, E_NO_SERIAL, E_UNKNOWN};
use events::{CoreEvent, EventBus};
use mirror::MirrorService;
use settings::{SettingsData, SettingsStore, SettingsStoreConfig};
use transfer::TransferManager;

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 整个 HASH 应用的共享无 UI 核心上下文。
pub struct CoreContext {
    pub rt: tokio::runtime::Handle,
    pub bus: EventBus,
    pub settings: Arc<Mutex<SettingsStore>>,
    pub devices: Arc<Mutex<DeviceManager>>,
    pub adb_state: Arc<Mutex<AdbState>>,
    pub transfer: Arc<TransferManager>,
    pub capture: Arc<CaptureService>,
    pub drag: Arc<DragOutService>,
    pub apps: Arc<AppsService>,
    pub batch: Arc<BatchService>,
    pub keys: Arc<KeyService>,
    pub rotation: Arc<RotationService>,
    pub mirror: Arc<MirrorService>,
    pub resource_dirs: Vec<PathBuf>,
    pub app_version: String,
}

impl CoreContext {
    pub fn bootstrap(rt: tokio::runtime::Handle) -> Arc<Self> {
        let user_data_dir = dirs::config_dir()
            .map(|d| d.join("com.msdogo.hash"))
            .unwrap_or_else(|| std::env::temp_dir().join("hash"));
        let default_download_dir = dirs::download_dir()
            .unwrap_or_else(std::env::temp_dir)
            .to_string_lossy()
            .to_string();

        let resource_dirs = discover_resource_dirs();
        let bus = EventBus::new();
        let transfer_history = user_data_dir.join("transfer-history.json");
        let app_icon_cache = user_data_dir.join("app-icons");
        let settings = Arc::new(Mutex::new(SettingsStore::open(
            SettingsStoreConfig::new(user_data_dir, default_download_dir),
        )));
        let devices = Arc::new(Mutex::new(DeviceManager::new()));
        let adb_state = Arc::new(Mutex::new(AdbState::Checking));
        let transfer = TransferManager::with_history(
            bus.clone(),
            Arc::clone(&adb_state),
            Some(transfer_history),
            Some(rt.clone()),
        );
        let capture = Arc::new(CaptureService::new(
            Arc::clone(&devices),
            Arc::clone(&adb_state),
            Arc::clone(&settings),
            Arc::clone(&transfer),
        ));
        let drag = Arc::new(DragOutService::new(bus.clone(), Arc::clone(&transfer)));
        let apps = Arc::new(AppsService::with_icon_cache(
            bus.clone(),
            Arc::clone(&devices),
            Arc::clone(&adb_state),
            Arc::clone(&settings),
            Arc::clone(&transfer),
            Some(app_icon_cache),
        ));
        let batch = Arc::new(BatchService::new(
            Arc::clone(&devices),
            Arc::clone(&adb_state),
            Arc::clone(&transfer),
        ));
        let keys = Arc::new(KeyService::new(
            Arc::clone(&devices),
            Arc::clone(&adb_state),
        ));
        let rotation = Arc::new(RotationService::new(
            Arc::clone(&devices),
            Arc::clone(&adb_state),
        ));
        let mirror = MirrorService::new(
            bus.clone(),
            resource_dirs.clone(),
            Arc::clone(&devices),
            Arc::clone(&adb_state),
            Arc::clone(&settings),
        );

        let ctx = Arc::new(Self {
            rt: rt.clone(),
            bus: bus.clone(),
            settings,
            devices: Arc::clone(&devices),
            adb_state: Arc::clone(&adb_state),
            transfer,
            capture: Arc::clone(&capture),
            drag,
            apps,
            batch,
            keys,
            rotation,
            mirror: Arc::clone(&mirror),
            resource_dirs: resource_dirs.clone(),
            app_version: APP_VERSION.to_string(),
        });

        let _guard = rt.enter();
        start_device_tracker(bus, resource_dirs, devices, adb_state, mirror, capture);
        ctx
    }

    pub fn settings_snapshot(&self) -> Result<SettingsData, &'static str> {
        let store = self.settings.lock().map_err(|_| E_UNKNOWN)?;
        let adb = self
            .adb_state
            .lock()
            .map_err(|_| E_UNKNOWN)?
            .to_settings_adb();
        Ok(store.snapshot(self.app_version.clone(), adb))
    }

    pub fn emit_settings(&self, snapshot: SettingsData) {
        self.bus.emit(CoreEvent::SettingsChanged(snapshot));
    }

    pub fn devices_list(&self) -> Vec<DeviceSession> {
        self.devices.lock().map(|m| m.list()).unwrap_or_default()
    }

    pub fn adb_snapshot(&self) -> AdbState {
        self.adb_state
            .lock()
            .map(|s| s.clone())
            .unwrap_or(AdbState::Checking)
    }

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

/// 定位内置工具目录（`platform-tools` / `scrcpy`）：
/// 1. 与可执行文件同目录或 `resources/` 子目录（Windows 便携版 / 安装版）；
/// 2. macOS `.app/Contents/Resources/`；
/// 3. 开发期仓库根目录下的 `resources/`。
fn discover_resource_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            dirs.push(exe_dir.to_path_buf());
            let sub_res = exe_dir.join("resources");
            if sub_res.is_dir() {
                dirs.push(sub_res);
            }
            // macOS: HASH.app/Contents/MacOS/hash -> HASH.app/Contents/Resources
            if let Some(contents) = exe_dir.parent() {
                let mac_res = contents.join("Resources");
                if mac_res.is_dir() && !dirs.contains(&mac_res) {
                    dirs.push(mac_res);
                }
            }
        }
    }
    #[cfg(debug_assertions)]
    {
        let dev_resources = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("resources");
        let dev_resources = std::fs::canonicalize(&dev_resources)
            .map(|p| {
                #[cfg(target_os = "windows")]
                if let Some(stripped) = p.to_string_lossy().strip_prefix(r"\\?\") {
                    return PathBuf::from(stripped);
                }
                p
            })
            .unwrap_or(dev_resources);
        if dev_resources.is_dir() && !dirs.contains(&dev_resources) {
            dirs.push(dev_resources);
        }
    }
    dirs
}
