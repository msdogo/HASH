//! HASH 纯 Rust GPUI 主窗口（零 WebView）：
//! - 顶栏：品牌标识 + 设置入口 + 原生窗口控制按钮
//! - 左侧设备栏：全部设备总览 + 实时在线/离线设备列表（支持一键投屏）
//! - 主工作区：文件管理（面包屑/搜索/排序/多选/双击下载/拖入上传/新建/重命名/复制移动/删除）、
//!   应用管理（列表/详情/提取 APK/带真实进度的安装/启动/强停/清数据/卸载）、全设备批量操作
//! - 底栏：可展开实时传输队列抽屉（进度条/取消/重试/清除已完成）

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

use gpui_kit::assets::IconName;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::theme::ActiveTheme as _;
use gpui_kit::component::{Disableable as _, Icon, Sizable as _, TitleBar};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use hash_core::adb::list_parser::FileEntry;
use hash_core::adb::AdbState;
use hash_core::apps::service::{AppDetail, AppEntry, InstallPhase, InstallProgress};
use hash_core::batch::service::BatchRunData;
use hash_core::devices::{DeviceSession, DeviceStatus, Transport};
use hash_core::events::CoreEvent;
use hash_core::fs::local::{file_stat, LocalFileStat};
use hash_core::fs::operations;
use hash_core::fs::path_guard::remote_join;
use hash_core::fs::remote::list_dir_detailed;
use hash_core::i18n::{error_text, Lang};
use hash_core::mirror::MirrorEvent;
use hash_core::settings::SettingsData;
use hash_core::transfer::manager::TransferStatus;
use hash_core::transfer::{Direction, EnqueueIntent, TransferSnapshot};
use hash_core::CoreContext;

use crate::app_state::{
    close_mirror_window, focus_mirror_window, open_mirror_window, open_settings_window,
};
use crate::theme;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ActivePage {
    Overview,
    Files,
    Apps,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SortKey {
    Name,
    Size,
    Time,
}

#[derive(Debug, Clone)]
enum InlinePrompt {
    Mkdir,
    Rename { from_path: String, old_name: String },
    ConfirmDelete { paths: Vec<String>, dirs: Vec<String> },
}

#[derive(Debug, Clone)]
struct FileClipboard {
    serial: String,
    is_cut: bool,
    sources: Vec<String>,
}

pub struct MainView {
    core: Arc<CoreContext>,
    lang: Lang,
    synced_placeholder_lang: Lang,
    app_icon: Arc<Image>,
    settings: SettingsData,
    adb: AdbState,
    devices: Vec<DeviceSession>,
    selected_serial: Option<String>,
    page: ActivePage,

    // 异步请求代际号（防止快速切设备或目录时旧响应覆盖新状态）
    dir_req_id: u64,
    apps_req_id: u64,
    app_detail_req_id: u64,

    // 文件页状态
    cwd: String,
    entries: Vec<FileEntry>,
    tz_offset_minutes: i32,
    local_tz_offset_minutes: i32,
    files_loading: bool,
    show_hidden: bool,
    sort_key: SortKey,
    sort_asc: bool,
    selected_names: HashSet<String>,
    last_selected_name: Option<String>,
    drag_select_anchor: Option<usize>,
    drag_select_base: HashSet<String>,
    drag_select_moved: bool,
    file_search_input: Entity<InputState>,
    prompt_input: Entity<InputState>,
    inline_prompt: Option<InlinePrompt>,
    clipboard: Option<FileClipboard>,

    // 侧栏可拖拽分栏宽度
    sidebar_width: f32,
    resizing_sidebar: bool,

    // 应用页状态
    apps: Vec<AppEntry>,
    apps_loading: bool,
    app_search_input: Entity<InputState>,
    expanded_app: Option<String>,
    app_details: HashMap<String, AppDetail>,
    app_icons: HashMap<String, Arc<Image>>,
    app_icons_loading: HashSet<String>,
    install_progress: Option<InstallProgress>,
    pending_app_danger: Option<(String, &'static str)>,

    // 批量总览页状态
    batch_picked: HashSet<String>,
    batch_shell_input: Entity<InputState>,
    batch_running: bool,
    batch_result: Option<BatchRunData>,

    // 录屏 & 投屏 & 传输队列 & 提示条
    recording_serials: HashSet<String>,
    mirroring_serials: HashSet<String>,
    mirror_starting: HashSet<String>,
    transfer_snap: TransferSnapshot,
    completed_fs_ids: HashSet<String>,
    transfer_open: bool,
    transfer_pinned: bool,
    transfer_auto_hide_gen: u64,
    banner: Option<(bool, String)>, // (is_error, text)

    _subscriptions: Vec<Subscription>,
    _event_task: Task<()>,
}

impl MainView {
    pub fn new(core: Arc<CoreContext>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let settings = core.settings_snapshot().unwrap_or_else(|_| SettingsData {
            download_dir: String::new(),
            default_download_dir: String::new(),
            app_version: core.app_version.clone(),
            adb: hash_core::settings::SettingsAdb::Checking,
            scrcpy_args: String::new(),
            default_scrcpy_args: String::new(),
            clipboard_ctrl_shortcuts: true,
            window_scale: hash_core::settings::MirrorWindowScale::Medium,
            mirror_max_size: 1920,
            mirror_max_fps: 60,
            language: "zh".into(),
        });
        let lang = Lang::from_code(&settings.language);
        let is_en = lang == Lang::En;
        let devices = core.devices_list();
        let adb = core.adb_snapshot();
        let transfer_snap = core.transfer.snapshot();
        let completed_fs_ids: HashSet<String> = transfer_snap
            .tasks
            .iter()
            .filter(|t| {
                t.status == TransferStatus::Done
                    && matches!(t.direction, Direction::Push | Direction::Copy | Direction::Move)
            })
            .map(|t| t.id.clone())
            .collect();

        let file_search_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(if is_en {
                "Search files in current directory..."
            } else {
                "搜索当前目录文件名..."
            })
        });
        let prompt_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(if is_en {
                "Enter name..."
            } else {
                "输入名称..."
            })
        });
        let app_search_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(if is_en {
                "Search package name..."
            } else {
                "搜索包名..."
            })
        });
        let batch_shell_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(if is_en {
                "Enter adb shell command, e.g. getprop ro.product.model"
            } else {
                "输入 adb shell 命令，例如 getprop ro.product.model"
            })
        });

        let mut subscriptions = Vec::new();
        subscriptions.push(cx.subscribe(&file_search_input, |_this, _, ev: &InputEvent, cx| {
            if matches!(ev, InputEvent::Change) {
                cx.notify();
            }
        }));
        subscriptions.push(cx.subscribe(&app_search_input, |_this, _, ev: &InputEvent, cx| {
            if matches!(ev, InputEvent::Change) {
                cx.notify();
            }
        }));
        subscriptions.push(cx.subscribe_in(
            &prompt_input,
            window,
            |this, _, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::PressEnter { .. }) {
                    this.confirm_inline_prompt(cx);
                }
            },
        ));
        subscriptions.push(cx.subscribe_in(
            &batch_shell_input,
            window,
            |this, _, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::PressEnter { .. }) {
                    this.run_batch_shell(cx);
                }
            },
        ));

        // 订阅 hash-core 事件总线
        let mut rx = core.bus.subscribe();
        let core_ev = Arc::clone(&core);
        let event_task = cx.spawn(async move |this, cx| {
            loop {
                match rx.recv().await {
                    Ok(CoreEvent::DevicesChanged(batch)) => {
                        let list = core_ev.devices_list();
                        let _ = this.update(cx, |view, cx| {
                            view.adb = batch.adb;
                            view.devices = list;
                            // 掉线/移除设备同步清理录屏中状态，避免按钮卡死在「停止录屏」
                            view.recording_serials.retain(|s| {
                                view.devices
                                    .iter()
                                    .any(|d| d.serial == *s && d.status == DeviceStatus::Device)
                            });
                            // 若当前未选中设备且有在线设备，自动选中第一台并加载目录
                            if view.selected_serial.is_none() {
                                if let Some(first) = view
                                    .devices
                                    .iter()
                                    .find(|d| d.status == DeviceStatus::Device)
                                {
                                    let s = first.serial.clone();
                                    view.select_device(s, cx);
                                }
                            }
                            cx.notify();
                        });
                    }
                    Ok(CoreEvent::SettingsChanged(snap)) => {
                        let _ = this.update(cx, |view, cx| {
                            view.lang = Lang::from_code(&snap.language);
                            #[cfg(target_os = "windows")]
                            crate::tray_win::set_lang(view.lang);
                            view.settings = snap;
                            cx.notify();
                        });
                    }
                    Ok(CoreEvent::TransferChanged(snap)) => {
                        let _ = this.update(cx, |view, cx| {
                            let had_active = view.transfer_snap.running + view.transfer_snap.queued;
                            let now_active = snap.running + snap.queued;
                            let mut cur_device_fs_completed = false;
                            let active_serial = view.selected_serial.as_deref();
                            for t in &snap.tasks {
                                if t.status == TransferStatus::Done
                                    && matches!(
                                        t.direction,
                                        Direction::Push | Direction::Copy | Direction::Move
                                    )
                                    && view.completed_fs_ids.insert(t.id.clone())
                                    && active_serial == Some(t.serial.as_str())
                                {
                                    cur_device_fs_completed = true;
                                }
                            }
                            // 同步淘汰已从队列移除的历史任务 ID，防止集合无限增长
                            let live_ids: HashSet<&str> =
                                snap.tasks.iter().map(|t| t.id.as_str()).collect();
                            view.completed_fs_ids
                                .retain(|id| live_ids.contains(id.as_str()));

                            view.transfer_snap = snap;
                            if had_active == 0 && now_active > 0 {
                                view.open_transfer_auto(cx);
                            } else if had_active > 0
                                && now_active == 0
                                && view.transfer_open
                                && !view.transfer_pinned
                            {
                                view.schedule_transfer_auto_hide(cx);
                            }
                            if cur_device_fs_completed && view.page == ActivePage::Files {
                                let reload = view.cwd.clone();
                                view.load_dir(reload, cx);
                            }
                            cx.notify();
                        });
                    }
                    Ok(CoreEvent::AppsInstallProgress(prog)) => {
                        let _ = this.update(cx, |view, cx| {
                            if prog.percent >= 100 {
                                view.install_progress = None;
                            } else {
                                view.install_progress = Some(prog);
                            }
                            cx.notify();
                        });
                    }
                    Ok(CoreEvent::MirrorChanged(ev)) => {
                        let _ = this.update(cx, |view, cx| {
                            match ev {
                                MirrorEvent::Started { session } => {
                                    view.mirroring_serials.insert(session.serial.clone());
                                    open_mirror_window(session, cx);
                                }
                                MirrorEvent::Exited { serial, .. } => {
                                    view.mirroring_serials.remove(&serial);
                                    close_mirror_window(&serial, cx);
                                }
                                MirrorEvent::Failed { serial, code } => {
                                    view.mirroring_serials.remove(&serial);
                                    close_mirror_window(&serial, cx);
                                    view.banner =
                                        Some((true, error_text(view.lang, &code).to_string()));
                                }
                            }
                            cx.notify();
                        });
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                    _ => {}
                }
            }
        });

        let app_icon = Arc::new(Image::from_bytes(
            ImageFormat::Png,
            include_bytes!("../../../../resources/icon.png").to_vec(),
        ));
        let sidebar_width = core
            .settings
            .lock()
            .map(|s| s.get_sidebar_width())
            .unwrap_or(hash_core::settings::DEFAULT_SIDEBAR_WIDTH);

        let local_tz = theme::local_tz_offset_minutes();
        let mut view = Self {
            core,
            lang,
            synced_placeholder_lang: lang,
            app_icon,
            settings,
            adb,
            devices,
            selected_serial: None,
            page: ActivePage::Files,
            dir_req_id: 0,
            apps_req_id: 0,
            app_detail_req_id: 0,
            cwd: "/sdcard".to_string(),
            entries: Vec::new(),
            tz_offset_minutes: local_tz,
            local_tz_offset_minutes: local_tz,
            files_loading: false,
            show_hidden: false,
            sort_key: SortKey::Name,
            sort_asc: true,
            selected_names: HashSet::new(),
            last_selected_name: None,
            drag_select_anchor: None,
            drag_select_base: HashSet::new(),
            drag_select_moved: false,
            file_search_input,
            prompt_input,
            inline_prompt: None,
            clipboard: None,
            sidebar_width,
            resizing_sidebar: false,
            apps: Vec::new(),
            apps_loading: false,
            app_search_input,
            expanded_app: None,
            app_details: HashMap::new(),
            app_icons: HashMap::new(),
            app_icons_loading: HashSet::new(),
            install_progress: None,
            pending_app_danger: None,
            batch_picked: HashSet::new(),
            batch_shell_input,
            batch_running: false,
            batch_result: None,
            recording_serials: HashSet::new(),
            mirroring_serials: HashSet::new(),
            mirror_starting: HashSet::new(),
            transfer_snap,
            completed_fs_ids,
            transfer_open: false,
            transfer_pinned: false,
            transfer_auto_hide_gen: 0,
            banner: None,
            _subscriptions: subscriptions,
            _event_task: event_task,
        };

        if let Some(first) = view
            .devices
            .iter()
            .find(|d| d.status == DeviceStatus::Device)
            .map(|d| d.serial.clone())
        {
            view.select_device(first, cx);
        }
        view
    }

    fn t(&self, zh: &'static str, en: &'static str) -> &'static str {
        if self.lang == Lang::En {
            en
        } else {
            zh
        }
    }

    /// 非手动点击触发的传输队列自动展开：若用户未手动固定，则在空闲 10 秒后自动收起。
    fn open_transfer_auto(&mut self, cx: &mut Context<Self>) {
        self.transfer_open = true;
        if !self.transfer_pinned {
            self.schedule_transfer_auto_hide(cx);
        }
    }

    fn schedule_transfer_auto_hide(&mut self, cx: &mut Context<Self>) {
        self.transfer_auto_hide_gen = self.transfer_auto_hide_gen.wrapping_add(1);
        let gen = self.transfer_auto_hide_gen;
        let rt = self.core.rt.clone();
        cx.spawn(async move |this, cx| {
            let _ = rt
                .spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                })
                .await;
            let _ = this.update(cx, |view, cx| {
                let active = view.transfer_snap.running + view.transfer_snap.queued;
                if !view.transfer_pinned && view.transfer_auto_hide_gen == gen && active == 0 {
                    view.transfer_open = false;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn current_device(&self) -> Option<&DeviceSession> {
        let serial = self.selected_serial.as_deref()?;
        self.devices.iter().find(|d| d.serial == serial)
    }

    fn select_device(&mut self, serial: String, cx: &mut Context<Self>) {
        self.selected_serial = Some(serial.clone());
        if self.page == ActivePage::Overview {
            self.page = ActivePage::Files;
        }
        let remembered = self
            .core
            .settings
            .lock()
            .ok()
            .and_then(|s| s.get_device_cwd(&serial))
            .filter(|p| !p.is_empty())
            .unwrap_or_else(|| "/sdcard".to_string());
        self.cwd = remembered.clone();
        self.selected_names.clear();
        self.last_selected_name = None;
        self.inline_prompt = None;
        self.expanded_app = None;
        self.app_details.clear();
        self.banner = None;
        match self.page {
            ActivePage::Files => self.load_dir(remembered, cx),
            ActivePage::Apps => self.load_apps(cx),
            ActivePage::Overview => {}
        }
        cx.notify();
    }

    /* ============ 文件页操作 ============ */

    fn load_dir(&mut self, target_dir: String, cx: &mut Context<Self>) {
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let Ok(adb_path) = self.core.require_device_and_adb(&serial) else {
            return;
        };
        self.dir_req_id = self.dir_req_id.wrapping_add(1);
        let req_id = self.dir_req_id;
        let req_serial = serial.clone();
        self.files_loading = true;
        self.selected_names.clear();
        self.last_selected_name = None;
        cx.notify();

        let core = Arc::clone(&self.core);
        let dir_req = target_dir.clone();
        cx.spawn(async move |this, cx| {
            let res = core
                .rt
                .spawn(async move { list_dir_detailed(&serial, &adb_path, &dir_req).await })
                .await
                .unwrap_or(Err(hash_core::error::E_LIST_FAILED));

            let _ = this.update(cx, |view, cx| {
                if view.dir_req_id != req_id
                    || view.selected_serial.as_deref() != Some(req_serial.as_str())
                {
                    return;
                }
                view.files_loading = false;
                match res {
                    Ok(data) => {
                        view.cwd = data.dir.clone();
                        view.entries = data.entries;
                        view.tz_offset_minutes = data.tz_offset_minutes;
                        view.banner = None;
                        if let Ok(mut store) = view.core.settings.lock() {
                            store.set_device_cwd(&req_serial, &data.dir);
                        }
                    }
                    Err(code) => {
                        view.banner = Some((true, error_text(view.lang, code).to_string()));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn visible_entries(&self, cx: &App) -> Vec<FileEntry> {
        let query = self.file_search_input.read(cx).value().trim().to_ascii_lowercase();
        let mut list: Vec<FileEntry> = self
            .entries
            .iter()
            .filter(|e| e.name != "." && e.name != "..")
            .filter(|e| self.show_hidden || !e.name.starts_with('.'))
            .filter(|e| query.is_empty() || e.name.to_ascii_lowercase().contains(&query))
            .cloned()
            .collect();

        list.sort_by(|a, b| {
            let dir_ord = b.is_dir.cmp(&a.is_dir);
            if dir_ord != std::cmp::Ordering::Equal {
                return dir_ord;
            }
            let ord = match self.sort_key {
                SortKey::Name => a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()),
                SortKey::Size => a.size.cmp(&b.size),
                SortKey::Time => a.mtime.cmp(&b.mtime),
            };
            if self.sort_asc {
                ord
            } else {
                ord.reverse()
            }
        });
        list
    }

    fn open_or_download_entry(&mut self, entry: &FileEntry, cx: &mut Context<Self>) {
        if entry.is_dir {
            let next = remote_join(&self.cwd, &entry.name);
            self.load_dir(next, cx);
            return;
        }
        if entry.is_link {
            if let Some(ref target) = entry.link_target_resolved {
                let Some(serial) = self.selected_serial.clone() else {
                    return;
                };
                let Ok(adb_path) = self.core.require_device_and_adb(&serial) else {
                    return;
                };
                self.dir_req_id = self.dir_req_id.wrapping_add(1);
                let req_id = self.dir_req_id;
                let req_serial = serial.clone();
                let target_dir = target.clone();
                let link_path = remote_join(&self.cwd, &entry.name);
                self.files_loading = true;
                cx.notify();

                let core = Arc::clone(&self.core);
                cx.spawn(async move |this, cx| {
                    let res = core
                        .rt
                        .spawn(async move {
                            list_dir_detailed(&serial, &adb_path, &target_dir).await
                        })
                        .await
                        .unwrap_or(Err(hash_core::error::E_LIST_FAILED));

                    let _ = this.update(cx, |view, cx| {
                        if view.dir_req_id != req_id
                            || view.selected_serial.as_deref() != Some(req_serial.as_str())
                        {
                            return;
                        }
                        view.files_loading = false;
                        match res {
                            Ok(data) => {
                                view.cwd = data.dir.clone();
                                view.entries = data.entries;
                                view.tz_offset_minutes = data.tz_offset_minutes;
                                view.selected_names.clear();
                                view.last_selected_name = None;
                                view.banner = None;
                                if let Ok(mut store) = view.core.settings.lock() {
                                    store.set_device_cwd(&req_serial, &data.dir);
                                }
                            }
                            // 指向普通文件的软链接：自动回退为下载该文件
                            Err(hash_core::error::E_NOT_A_DIRECTORY) => {
                                view.enqueue_download_paths(vec![link_path], cx);
                            }
                            Err(code) => {
                                view.banner = Some((true, error_text(view.lang, code).to_string()));
                            }
                        }
                        cx.notify();
                    });
                })
                .detach();
                return;
            }
        }
        // 双击普通文件：检查最新默认下载目录是否已有同名同大小文件，避免重复下载
        let dl_dir = self
            .core
            .settings
            .lock()
            .map(|s| s.get_download_dir())
            .unwrap_or_else(|_| self.settings.download_dir.clone());
        let st = file_stat(&dl_dir, &entry.name);
        if matches!(st, LocalFileStat::Exists { size, .. } if size == entry.size) {
            self.banner = Some((
                false,
                format!(
                    "{}: {}",
                    self.t("文件已存在于默认下载目录，跳过重复下载", "File already exists in download folder"),
                    entry.name
                ),
            ));
            cx.notify();
            return;
        }
        self.enqueue_download_paths(vec![remote_join(&self.cwd, &entry.name)], cx);
    }

    fn enqueue_download_paths(&mut self, remote_paths: Vec<String>, cx: &mut Context<Self>) {
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let dl_dir = self
            .core
            .settings
            .lock()
            .map(|s| s.get_download_dir())
            .unwrap_or_else(|_| self.settings.download_dir.clone());
        let core = Arc::clone(&self.core);
        self.open_transfer_auto(cx);
        cx.notify();

        cx.spawn(async move |this, cx| {
            let mut failed: Option<&'static str> = None;
            let core_run = Arc::clone(&core);
            let res = core
                .rt
                .spawn(async move {
                    for src in remote_paths {
                        if let Err(code) = core_run
                            .transfer
                            .enqueue(EnqueueIntent {
                                serial: serial.clone(),
                                direction: Direction::Pull,
                                src,
                                dst_dir: dl_dir.clone(),
                            })
                            .await
                        {
                            failed = Some(code);
                        }
                    }
                    failed
                })
                .await
                .unwrap_or(Some(hash_core::error::E_SYNC_FAILED));

            let _ = this.update(cx, |view, cx| {
                if let Some(code) = res {
                    view.banner = Some((true, error_text(view.lang, code).to_string()));
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn upload_local_files(&mut self, paths: Vec<std::path::PathBuf>, cx: &mut Context<Self>) {
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let total = paths.len();
        let files: Vec<String> = paths
            .into_iter()
            .filter(|p| p.is_file())
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        if files.is_empty() {
            if total > 0 {
                self.banner = Some((
                    false,
                    self.t(
                        "暂不支持直接上传文件夹，请拖入或选择文件",
                        "Folder upload is not supported yet; drop or select files instead",
                    )
                    .to_string(),
                ));
                cx.notify();
            }
            return;
        }
        let dst_dir = self.cwd.clone();
        let core = Arc::clone(&self.core);
        self.open_transfer_auto(cx);
        cx.notify();

        cx.spawn(async move |this, cx| {
            let core_run = Arc::clone(&core);
            let err_opt = core
                .rt
                .spawn(async move {
                    let mut err = None;
                    for src in files {
                        if let Err(code) = core_run
                            .transfer
                            .enqueue(EnqueueIntent {
                                serial: serial.clone(),
                                direction: Direction::Push,
                                src,
                                dst_dir: dst_dir.clone(),
                            })
                            .await
                        {
                            err = Some(code);
                        }
                    }
                    err
                })
                .await
                .unwrap_or(Some(hash_core::error::E_SYNC_FAILED));

            let _ = this.update(cx, |view, cx| {
                if let Some(code) = err_opt {
                    view.banner = Some((true, error_text(view.lang, code).to_string()));
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn pick_and_upload(&mut self, cx: &mut Context<Self>) {
        let rt = self.core.rt.clone();
        cx.spawn(async move |this, cx| {
            let picked = rt
                .spawn(async move {
                    rfd::AsyncFileDialog::new()
                        .pick_files()
                        .await
                        .map(|list| list.into_iter().map(|h| h.path().to_path_buf()).collect::<Vec<_>>())
                })
                .await
                .ok()
                .flatten();
            if let Some(files) = picked {
                let _ = this.update(cx, |view, cx| {
                    view.upload_local_files(files, cx);
                });
            }
        })
        .detach();
    }

    fn start_mkdir(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.prompt_input.update(cx, |inp, cx| {
            inp.set_value("", window, cx);
            inp.focus(window, cx);
        });
        self.inline_prompt = Some(InlinePrompt::Mkdir);
        cx.notify();
    }

    fn start_rename(&mut self, entry: &FileEntry, window: &mut Window, cx: &mut Context<Self>) {
        let old = entry.name.clone();
        self.prompt_input.update(cx, |inp, cx| {
            inp.set_value(old.clone(), window, cx);
            inp.focus(window, cx);
        });
        self.inline_prompt = Some(InlinePrompt::Rename {
            from_path: remote_join(&self.cwd, &entry.name),
            old_name: old,
        });
        cx.notify();
    }

    fn start_delete_selected(&mut self, cx: &mut Context<Self>) {
        let mut paths = Vec::new();
        let mut dirs = Vec::new();
        for e in &self.entries {
            if self.selected_names.contains(&e.name) {
                let p = remote_join(&self.cwd, &e.name);
                if e.is_dir {
                    dirs.push(p.clone());
                }
                paths.push(p);
            }
        }
        if paths.is_empty() {
            return;
        }
        self.inline_prompt = Some(InlinePrompt::ConfirmDelete { paths, dirs });
        cx.notify();
    }

    fn confirm_inline_prompt(&mut self, cx: &mut Context<Self>) {
        let Some(prompt) = self.inline_prompt.take() else {
            return;
        };
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let Ok(adb) = self.core.require_device_and_adb(&serial) else {
            return;
        };
        let cwd = self.cwd.clone();
        let core = Arc::clone(&self.core);
        let input_val = self.prompt_input.read(cx).value().trim().to_string();

        cx.spawn(async move |this, cx| {
            let err_opt: Option<String> = match prompt {
                InlinePrompt::Mkdir => {
                    if input_val.is_empty() {
                        Some(hash_core::error::E_BAD_ARGS.to_string())
                    } else {
                        core.rt
                            .spawn(async move { operations::mkdir(&serial, &adb, &cwd, &input_val).await })
                            .await
                            .unwrap_or(Err(hash_core::error::E_OP_FAILED))
                            .err()
                            .map(str::to_string)
                    }
                }
                InlinePrompt::Rename { from_path, .. } => {
                    if input_val.is_empty() {
                        Some(hash_core::error::E_BAD_ARGS.to_string())
                    } else {
                        core.rt
                            .spawn(async move {
                                operations::rename(&serial, &adb, &from_path, &input_val).await
                            })
                            .await
                            .unwrap_or(Err(hash_core::error::E_OP_FAILED))
                            .err()
                            .map(str::to_string)
                    }
                }
                InlinePrompt::ConfirmDelete { paths, dirs } => {
                    let data = core
                        .rt
                        .spawn(async move { operations::remove(&serial, &adb, &paths, &dirs).await })
                        .await;
                    match data {
                        Ok(res) => {
                            let failed: Vec<_> =
                                res.results.iter().filter(|r| !r.ok).collect();
                            if failed.is_empty() {
                                None
                            } else if failed.len() < res.results.len() {
                                Some(hash_core::error::E_OP_PARTIAL.to_string())
                            } else {
                                Some(
                                    failed[0]
                                        .code
                                        .clone()
                                        .unwrap_or_else(|| hash_core::error::E_OP_FAILED.to_string()),
                                )
                            }
                        }
                        Err(_) => Some(hash_core::error::E_OP_FAILED.to_string()),
                    }
                }
            };

            let _ = this.update(cx, |view, cx| {
                if let Some(code) = err_opt {
                    view.banner = Some((true, error_text(view.lang, &code).to_string()));
                }
                let reload_dir = view.cwd.clone();
                view.load_dir(reload_dir, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn set_clipboard_selected(&mut self, is_cut: bool, cx: &mut Context<Self>) {
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let sources: Vec<String> = self
            .entries
            .iter()
            .filter(|e| self.selected_names.contains(&e.name))
            .map(|e| remote_join(&self.cwd, &e.name))
            .collect();
        if sources.is_empty() {
            return;
        }
        self.clipboard = Some(FileClipboard {
            serial,
            is_cut,
            sources,
        });
        // 复制/剪切后清空多选态，底部浮动栏立即直接切入「粘贴到此目录」确认态
        self.selected_names.clear();
        self.last_selected_name = None;
        cx.notify();
    }

    fn paste_clipboard(&mut self, cx: &mut Context<Self>) {
        let Some(clip) = self.clipboard.clone() else {
            return;
        };
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        if clip.serial != serial {
            return;
        }
        let dst = self.cwd.clone();
        let direction = if clip.is_cut {
            Direction::Move
        } else {
            Direction::Copy
        };
        let core = Arc::clone(&self.core);
        self.clipboard = None;
        self.open_transfer_auto(cx);
        cx.notify();

        cx.spawn(async move |this, cx| {
            let core_run = Arc::clone(&core);
            let err_opt = core
                .rt
                .spawn(async move {
                    let mut failed: Option<&'static str> = None;
                    for src in clip.sources {
                        if let Err(code) = core_run
                            .transfer
                            .enqueue(EnqueueIntent {
                                serial: serial.clone(),
                                direction,
                                src,
                                dst_dir: dst.clone(),
                            })
                            .await
                        {
                            failed = Some(code);
                        }
                    }
                    failed
                })
                .await
                .unwrap_or(Some(hash_core::error::E_SYNC_FAILED));

            let _ = this.update(cx, |view, cx| {
                if let Some(code) = err_opt {
                    view.banner = Some((true, error_text(view.lang, code).to_string()));
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /* ============ 单机截录屏 & 投屏 ============ */

    fn start_mirror(&mut self, serial: String, cx: &mut Context<Self>) {
        // 已有窗口（或正在打开）时直接聚焦，避免重复发起启动
        if focus_mirror_window(&serial, cx) {
            return;
        }
        // 正在启动中时忽略重复点击
        if !self.mirror_starting.insert(serial.clone()) {
            return;
        }
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        let serial_key = serial.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.mirror.start(&serial).await })
                .await
                .unwrap_or(Err(hash_core::error::E_MIRROR_START_FAILED));
            let _ = this.update(cx, |view, cx| {
                view.mirror_starting.remove(&serial_key);
                match res {
                    Ok(session) => {
                        view.mirroring_serials.insert(session.serial.clone());
                        open_mirror_window(session, cx);
                    }
                    Err(code) => {
                        view.banner = Some((true, error_text(view.lang, code).to_string()));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn take_screenshot(&mut self, cx: &mut Context<Self>) {
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        self.open_transfer_auto(cx);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.capture.screenshot(&serial, "").await })
                .await
                .unwrap_or(Err(hash_core::error::E_SYNC_FAILED));
            let _ = this.update(cx, |view, cx| {
                match res {
                    Ok(r) => {
                        view.banner = Some((
                            false,
                            format!("{}: {}", view.t("截图已保存", "Screenshot queued"), r.local_path),
                        ));
                    }
                    Err(code) => {
                        view.banner = Some((true, error_text(view.lang, code).to_string()));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn toggle_record(&mut self, cx: &mut Context<Self>) {
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let is_rec = self.recording_serials.contains(&serial);
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            if is_rec {
                let serial_s = serial.clone();
                let res = rt
                    .spawn(async move { core.capture.stop_record(&serial_s).await })
                    .await
                    .unwrap_or(Err(hash_core::error::E_SYNC_FAILED));
                let _ = this.update(cx, |view, cx| {
                    view.recording_serials.remove(&serial);
                    match res {
                        Ok(r) => {
                            view.open_transfer_auto(cx);
                            view.banner = Some((
                                false,
                                format!("{}: {}", view.t("录屏已拉回", "Recording queued"), r.local_path),
                            ));
                        }
                        Err(code) => {
                            view.banner = Some((true, error_text(view.lang, code).to_string()));
                        }
                    }
                    cx.notify();
                });
            } else {
                let serial_s = serial.clone();
                let res = rt
                    .spawn(async move { core.capture.start_record(&serial_s, "").await })
                    .await
                    .unwrap_or(Err(hash_core::error::E_SYNC_FAILED));
                let _ = this.update(cx, |view, cx| {
                    match res {
                        Ok(_) => {
                            view.recording_serials.insert(serial);
                            view.banner = Some((false, view.t("正在录屏（最长 180 秒）...", "Recording (max 180s)...").into()));
                        }
                        Err(code) => {
                            view.banner = Some((true, error_text(view.lang, code).to_string()));
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /* ============ 应用页操作 ============ */

    fn load_apps(&mut self, cx: &mut Context<Self>) {
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        self.apps_req_id = self.apps_req_id.wrapping_add(1);
        let req_id = self.apps_req_id;
        let req_serial = serial.clone();
        self.apps_loading = true;
        cx.notify();
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        let serial_for_icons = serial.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.apps.list_apps(&serial).await })
                .await
                .unwrap_or(Err(hash_core::error::E_OP_FAILED));
            let _ = this.update(cx, |view, cx| {
                if view.apps_req_id != req_id
                    || view.selected_serial.as_deref() != Some(req_serial.as_str())
                {
                    return;
                }
                view.apps_loading = false;
                match res {
                    Ok(list) => {
                        view.apps = list;
                        view.fetch_missing_app_icons(serial_for_icons, cx);
                    }
                    Err(code) => {
                        view.banner = Some((true, error_text(view.lang, code).to_string()));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn fetch_missing_app_icons(&mut self, serial: String, cx: &mut Context<Self>) {
        let mut pending: Vec<(String, String, i64)> = Vec::new();
        for app in &self.apps {
            let key = format!("{}@{}", app.package_name, app.version_code);
            if !self.app_icons.contains_key(&key) && self.app_icons_loading.insert(key.clone()) {
                pending.push((key, app.package_name.clone(), app.version_code));
            }
        }
        if pending.is_empty() {
            return;
        }

        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        let (tx, mut rx) =
            tokio::sync::mpsc::unbounded_channel::<(String, Option<hash_core::apps::AppIconData>)>();

        rt.spawn(async move {
            let sem = Arc::new(tokio::sync::Semaphore::new(4));
            for (key, pkg, vc) in pending {
                let Ok(permit) = Arc::clone(&sem).acquire_owned().await else {
                    break;
                };
                let core_c = Arc::clone(&core);
                let serial_c = serial.clone();
                let tx_c = tx.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let icon = core_c.apps.app_icon(&serial_c, &pkg, vc).await;
                    let _ = tx_c.send((key, icon));
                });
            }
        });

        cx.spawn(async move |this, cx| {
            while let Some((key, icon_opt)) = rx.recv().await {
                let img_opt = icon_opt.map(|data| {
                    let fmt = match data.format {
                        hash_core::apps::AppIconFormat::Png => ImageFormat::Png,
                        hash_core::apps::AppIconFormat::Webp => ImageFormat::Webp,
                    };
                    Arc::new(Image::from_bytes(fmt, data.bytes))
                });
                let updated = this.update(cx, |view, cx| {
                    view.app_icons_loading.remove(&key);
                    // 仅缓存成功提取的图标，临时断线/超时失败不永久写死 None，便于重连或刷新后重试
                    if let Some(img) = img_opt {
                        view.app_icons.insert(key, img);
                        cx.notify();
                    }
                });
                if updated.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    fn toggle_app_detail(&mut self, pkg: String, cx: &mut Context<Self>) {
        if self.expanded_app.as_deref() == Some(pkg.as_str()) {
            self.expanded_app = None;
            cx.notify();
            return;
        }
        self.expanded_app = Some(pkg.clone());
        cx.notify();
        if self.app_details.contains_key(&pkg) {
            return;
        }
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        self.app_detail_req_id = self.app_detail_req_id.wrapping_add(1);
        let req_id = self.app_detail_req_id;
        let req_serial = serial.clone();
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        let pkg_req = pkg.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.apps.app_detail(&serial, &pkg_req).await })
                .await
                .unwrap_or(Err(hash_core::error::E_OP_FAILED));
            let _ = this.update(cx, |view, cx| {
                if view.app_detail_req_id != req_id
                    || view.selected_serial.as_deref() != Some(req_serial.as_str())
                {
                    return;
                }
                if let Ok(detail) = res {
                    view.app_details.insert(pkg, detail);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn install_apk(&mut self, cx: &mut Context<Self>) {
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let picked = rt
                .spawn(async move {
                    rfd::AsyncFileDialog::new()
                        .add_filter("Android APK", &["apk"])
                        .pick_file()
                        .await
                        .map(|h| h.path().to_path_buf())
                })
                .await
                .ok()
                .flatten();
            let Some(apk) = picked else {
                return;
            };
            let apk_str = apk.to_string_lossy().to_string();
            let res = rt
                .spawn(async move { core.apps.install_apk(&serial, &apk_str).await })
                .await
                .unwrap_or(Err(hash_core::error::E_OP_FAILED));
            let _ = this.update(cx, |view, cx| {
                view.install_progress = None;
                match res {
                    Ok(()) => {
                        view.banner = Some((false, view.t("APK 安装成功", "APK installed").into()));
                        view.load_apps(cx);
                    }
                    Err(code) => {
                        view.banner = Some((true, error_text(view.lang, code).to_string()));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn run_app_action(&mut self, pkg: String, action: &'static str, cx: &mut Context<Self>) {
        if matches!(action, "clear" | "uninstall") {
            if self.pending_app_danger.as_ref() != Some(&(pkg.clone(), action)) {
                self.pending_app_danger = Some((pkg.clone(), action));
                self.banner = Some((
                    true,
                    format!(
                        "{}: {}",
                        if action == "uninstall" {
                            self.t("再次点击「卸载」确认卸载", "Click Uninstall again to confirm")
                        } else {
                            self.t("再次点击「清数据」确认清空", "Click Clear again to confirm")
                        },
                        pkg
                    ),
                ));
                cx.notify();
                return;
            }
            self.pending_app_danger = None;
        }
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let res: Result<String, &'static str> = rt
                .spawn(async move {
                    match action {
                        "launch" => core.apps.launch(&serial, &pkg).await.map(|_| pkg),
                        "stop" => core.apps.force_stop(&serial, &pkg).await.map(|_| pkg),
                        "pull" => core
                            .apps
                            .pull_apk(&serial, &pkg, "")
                            .await
                            .map(|r| format!("{} ({} APK)", r.package_name, r.files.len())),
                        "clear" => core.apps.clear_data(&serial, &pkg).await.map(|_| pkg),
                        "uninstall" => core.apps.uninstall(&serial, &pkg).await.map(|_| pkg),
                        _ => Err(hash_core::error::E_BAD_ARGS),
                    }
                })
                .await
                .unwrap_or(Err(hash_core::error::E_OP_FAILED));

            let _ = this.update(cx, |view, cx| {
                match res {
                    Ok(info) => {
                        if action == "pull" {
                            view.open_transfer_auto(cx);
                        }
                        if action == "uninstall" {
                            view.load_apps(cx);
                        }
                        let action_label = match action {
                            "launch" => view.t("已启动", "Launched"),
                            "stop" => view.t("已强制停止", "Force stopped"),
                            "pull" => view.t("已加入 APK 提取队列", "APK pull queued"),
                            "clear" => view.t("已清除应用数据", "Cleared data"),
                            "uninstall" => view.t("已卸载", "Uninstalled"),
                            _ => action,
                        };
                        view.banner = Some((false, format!("{} · {}", action_label, info)));
                    }
                    Err(code) => {
                        view.banner = Some((true, error_text(view.lang, code).to_string()));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    /* ============ 批量页操作 ============ */

    fn selected_batch_serials(&self) -> Vec<String> {
        self.devices
            .iter()
            .filter(|d| self.batch_picked.contains(&d.serial))
            .map(|d| d.serial.clone())
            .collect()
    }

    fn run_batch_screenshot(&mut self, cx: &mut Context<Self>) {
        let serials = self.selected_batch_serials();
        if serials.is_empty() || self.batch_running {
            return;
        }
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let picked = rt
                .spawn(async move {
                    rfd::AsyncFileDialog::new()
                        .pick_folder()
                        .await
                        .map(|h| h.path().to_path_buf())
                })
                .await
                .ok()
                .flatten();
            let Some(dir) = picked else {
                return;
            };
            let dst = dir.to_string_lossy().to_string();
            let started = this
                .update(cx, |view, cx| {
                    if view.batch_running {
                        return false;
                    }
                    view.batch_running = true;
                    view.open_transfer_auto(cx);
                    cx.notify();
                    true
                })
                .unwrap_or(false);
            if !started {
                return;
            }
            let res = rt
                .spawn(async move { core.batch.screenshot(&serials, &dst).await })
                .await
                .ok();
            let _ = this.update(cx, |view, cx| {
                view.batch_running = false;
                view.batch_result = res;
                cx.notify();
            });
        })
        .detach();
    }

    fn run_batch_install(&mut self, cx: &mut Context<Self>) {
        let serials = self.selected_batch_serials();
        if serials.is_empty() || self.batch_running {
            return;
        }
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let picked = rt
                .spawn(async move {
                    rfd::AsyncFileDialog::new()
                        .add_filter("Android APK", &["apk"])
                        .pick_file()
                        .await
                        .map(|h| h.path().to_path_buf())
                })
                .await
                .ok()
                .flatten();
            let Some(apk) = picked else {
                return;
            };
            let apk_str = apk.to_string_lossy().to_string();
            let started = this
                .update(cx, |view, cx| {
                    if view.batch_running {
                        return false;
                    }
                    view.batch_running = true;
                    cx.notify();
                    true
                })
                .unwrap_or(false);
            if !started {
                return;
            }
            let res = rt
                .spawn(async move { core.batch.install(&serials, &apk_str).await })
                .await
                .ok();
            let _ = this.update(cx, |view, cx| {
                view.batch_running = false;
                view.batch_result = res;
                cx.notify();
            });
        })
        .detach();
    }

    fn run_batch_push(&mut self, cx: &mut Context<Self>) {
        let serials = self.selected_batch_serials();
        if serials.is_empty() || self.batch_running {
            return;
        }
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let picked = rt
                .spawn(async move {
                    rfd::AsyncFileDialog::new()
                        .pick_files()
                        .await
                        .map(|list| {
                            list.into_iter()
                                .map(|h| h.path().to_string_lossy().to_string())
                                .collect::<Vec<_>>()
                        })
                })
                .await
                .ok()
                .flatten();
            let Some(files) = picked.filter(|f| !f.is_empty()) else {
                return;
            };
            let started = this
                .update(cx, |view, cx| {
                    if view.batch_running {
                        return false;
                    }
                    view.batch_running = true;
                    view.open_transfer_auto(cx);
                    cx.notify();
                    true
                })
                .unwrap_or(false);
            if !started {
                return;
            }
            let res = rt
                .spawn(async move { core.batch.push(&serials, &files, "/sdcard/Download").await })
                .await
                .ok();
            let _ = this.update(cx, |view, cx| {
                view.batch_running = false;
                view.batch_result = res;
                cx.notify();
            });
        })
        .detach();
    }

    fn run_batch_shell(&mut self, cx: &mut Context<Self>) {
        let serials = self.selected_batch_serials();
        let cmd = self.batch_shell_input.read(cx).value().trim().to_string();
        if serials.is_empty() || cmd.is_empty() || self.batch_running {
            return;
        }
        self.batch_running = true;
        cx.notify();
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.batch.shell(&serials, &cmd).await })
                .await
                .ok();
            let _ = this.update(cx, |view, cx| {
                view.batch_running = false;
                view.batch_result = res;
                cx.notify();
            });
        })
        .detach();
    }

    /* ============ 渲染区块 ============ */

    fn render_device_rail(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let total = self.devices.len();
        let online = self
            .devices
            .iter()
            .filter(|d| d.status == DeviceStatus::Device)
            .count();

        let adb_hint = match &self.adb {
            AdbState::Checking => Some(self.t("正在查找 adb...", "Searching for adb...").to_string()),
            AdbState::Error { code, .. } => Some(error_text(self.lang, code).to_string()),
            AdbState::Ok { .. } => None,
        };

        div()
            .w(px(self.sidebar_width))
            .flex_shrink_0()
            .flex()
            .flex_col()
            .h_full()
            .px_2p5()
            .gap_2()
            // 全部设备总览按钮
            .child(
                div()
                    .id("nav-overview")
                    .flex()
                    .items_center()
                    .justify_between()
                    .px_3()
                    .py_2()
                    .rounded_lg()
                    .cursor_pointer()
                    .when(self.page == ActivePage::Overview, |d| {
                        d.bg(theme::bg_card())
                            .border_1()
                            .border_color(theme::border_color())
                    })
                    .hover(|s| s.bg(theme::bg_hover()))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.page = ActivePage::Overview;
                        cx.notify();
                    }))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .child(IconName::LayoutGrid)
                            .child(self.t("全部设备", "All Devices")),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(theme::text_muted())
                            .child(total.to_string()),
                    ),
            )
            // 标题行
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px_2()
                    .pt_1()
                    .text_xs()
                    .text_color(theme::text_muted())
                    .child(self.t("设备", "Devices"))
                    .child(self.t("右侧可投屏", "Mirror")),
            )
            // 设备列表
            .child(
                div()
                    .id("device-rail-list")
                    .flex_1()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_1p5()
                    .when(self.devices.is_empty(), |d| {
                        d.child(
                            div()
                                .px_2()
                                .py_3()
                                .text_xs()
                                .text_color(theme::text_muted())
                                .child(self.t(
                                    "尚未发现设备，请用 USB 连接手机并开启 USB 调试",
                                    "No devices found. Connect via USB and enable USB debugging.",
                                )),
                        )
                    })
                    .children(self.devices.iter().map(|dev| {
                        let serial = dev.serial.clone();
                        let is_selected = self.page != ActivePage::Overview
                            && self.selected_serial.as_deref() == Some(serial.as_str());
                        let is_online = dev.status == DeviceStatus::Device;
                        let dot_color = match dev.status {
                            DeviceStatus::Device => theme::emerald(),
                            DeviceStatus::Unauthorized => theme::amber(),
                            _ => theme::text_muted(),
                        };
                        let transport = match dev.transport {
                            Transport::Usb => "USB",
                            Transport::Wireless => "Wi-Fi",
                        };
                        let label = theme::device_label(dev);
                        let sub = format!("{} · {}", transport, theme::serial_tail(&serial));
                        let serial_click = serial.clone();
                        let serial_mirror = serial.clone();

                        div()
                            .id(SharedString::from(format!("dev-{}", serial)))
                            .flex()
                            .relative()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .pl_3()
                            .pr_2p5()
                            .py_2()
                            .rounded(px(10.))
                            .cursor_pointer()
                            .border_1()
                            .when(is_selected, |d| {
                                d.bg(theme::bg_card())
                                    .border_color(theme::border_color())
                                    .shadow_xs()
                                    .child(
                                        div()
                                            .absolute()
                                            .left_0()
                                            .top_2()
                                            .bottom_2()
                                            .w(px(3.))
                                            .rounded_r(px(3.))
                                            .bg(theme::accent_orange()),
                                    )
                            })
                            .when(!is_selected, |d| {
                                d.border_color(gpui_kit::transparent_black())
                                    .hover(|s| s.bg(theme::bg_hover()))
                            })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.select_device(serial_click.clone(), cx);
                            }))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .min_w_0()
                                    .flex_1()
                                    .child(div().size(px(8.)).rounded_full().bg(dot_color).flex_shrink_0())
                                    .child(
                                        div()
                                            .flex()
                                            .flex_col()
                                            .min_w_0()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(theme::text_primary())
                                                    .truncate()
                                                    .child(label),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(theme::text_muted())
                                                    .child(sub),
                                            ),
                                    ),
                            )
                            .when(is_online, |d| {
                                d.child(
                                    Button::new(SharedString::from(format!("rail-m-{}", serial)))
                                        .ghost()
                                        .xsmall()
                                        .icon(IconName::Monitor)
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            this.start_mirror(serial_mirror.clone(), cx);
                                        })),
                                )
                            })
                    }))
                    .when_some(adb_hint, |d, msg| {
                        d.child(
                            div()
                                .px_2()
                                .py_2()
                                .text_xs()
                                .text_color(theme::danger())
                                .child(msg),
                        )
                    }),
            )
            // 1.0.0 风格：左侧设备栏内嵌传输队列面板（不遮挡右侧文件区）
            .when(self.transfer_open, |rail| {
                rail.child(self.render_transfer_queue_panel(cx))
            })
            // 底部设备统计（与右侧文件栏底部分隔线对齐同一水平线）
            .child(
                div()
                    .h(px(30.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .px_2()
                    .border_t_1()
                    .border_color(theme::border_color())
                    .text_xs()
                    .text_color(theme::text_muted())
                    .child(if self.lang == Lang::En {
                        format!("{} total · {} online", total, online)
                    } else {
                        format!("共 {} 台设备 · {} 台在线", total, online)
                    }),
            )
    }

    fn render_device_header(&self, dev: &DeviceSession, cx: &mut Context<Self>) -> impl IntoElement {
        let serial = dev.serial.clone();
        let is_online = dev.status == DeviceStatus::Device;
        let is_rec = self.recording_serials.contains(&serial);
        let title = theme::device_label(dev);
        let android_badge = dev
            .android
            .as_deref()
            .map(|v| format!("Android {}", v))
            .unwrap_or_default();

        div()
            .flex()
            .items_center()
            .justify_between()
            .px_4()
            .py_2p5()
            .border_b_1()
            .border_color(theme::border_color())
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(theme::text_primary())
                            .child(title),
                    )
                    .when(!android_badge.is_empty(), |d| {
                        d.child(
                            div()
                                .text_xs()
                                .text_color(theme::text_muted())
                                .child(android_badge),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_0p5()
                            .p(px(3.))
                            .rounded(px(9.))
                            .bg(theme::bg_pill())
                            .child(
                                div()
                                    .id("tab-files")
                                    .flex()
                                    .items_center()
                                    .gap_1p5()
                                    .px_3p5()
                                    .py_1()
                                    .rounded(px(7.))
                                    .cursor_pointer()
                                    .text_xs()
                                    .when(self.page == ActivePage::Files, |d| {
                                        d.bg(theme::bg_card())
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(theme::text_primary())
                                            .shadow_xs()
                                    })
                                    .when(self.page != ActivePage::Files, |d| {
                                        d.font_weight(FontWeight::MEDIUM)
                                            .text_color(theme::text_secondary())
                                            .hover(|s| s.text_color(theme::text_primary()))
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.page = ActivePage::Files;
                                        let dir = this.cwd.clone();
                                        this.load_dir(dir, cx);
                                        cx.notify();
                                    }))
                                    .child(Icon::new(IconName::Folder).size(px(14.)))
                                    .child(self.t("文件", "Files")),
                            )
                            .child(
                                div()
                                    .id("tab-apps")
                                    .flex()
                                    .items_center()
                                    .gap_1p5()
                                    .px_3p5()
                                    .py_1()
                                    .rounded(px(7.))
                                    .cursor_pointer()
                                    .text_xs()
                                    .when(self.page == ActivePage::Apps, |d| {
                                        d.bg(theme::bg_card())
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(theme::text_primary())
                                            .shadow_xs()
                                    })
                                    .when(self.page != ActivePage::Apps, |d| {
                                        d.font_weight(FontWeight::MEDIUM)
                                            .text_color(theme::text_secondary())
                                            .hover(|s| s.text_color(theme::text_primary()))
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.page = ActivePage::Apps;
                                        this.load_apps(cx);
                                        cx.notify();
                                    }))
                                    .child(Icon::new(IconName::Package).size(px(14.)))
                                    .child(self.t("应用", "Apps")),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .id("hdr-mirror")
                            .h(px(34.))
                            .px_3p5()
                            .rounded_lg()
                            .border_1()
                            .border_color(theme::border_color())
                            .bg(theme::bg_card())
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .when(is_online, |b| {
                                b.cursor_pointer()
                                    .text_color(theme::text_primary())
                                    .hover(|s| {
                                        s.bg(theme::bg_subtle())
                                            .border_color(theme::text_muted())
                                    })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.start_mirror(serial.clone(), cx);
                                    }))
                            })
                            .when(!is_online, |b| b.opacity(0.4).text_color(theme::text_muted()))
                            .child(Icon::new(IconName::Smartphone).size(px(15.)))
                            .child(self.t("投屏", "Mirror")),
                    )
                    .child(
                        div()
                            .id("hdr-shot")
                            .h(px(34.))
                            .px_3()
                            .rounded_lg()
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .when(is_online, |b| {
                                b.cursor_pointer()
                                    .text_color(theme::text_secondary())
                                    .hover(|s| {
                                        s.bg(theme::bg_pill())
                                            .text_color(theme::text_primary())
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.take_screenshot(cx);
                                    }))
                            })
                            .when(!is_online, |b| b.opacity(0.4).text_color(theme::text_muted()))
                            .child(Icon::new(IconName::Camera).size(px(15.)))
                            .child(self.t("截图", "Screenshot")),
                    )
                    .child(
                        div()
                            .id("hdr-rec")
                            .h(px(34.))
                            .px_3()
                            .rounded_lg()
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .when(is_rec, |b| {
                                b.border_1()
                                    .border_color(theme::danger())
                                    .bg(theme::danger_bg())
                                    .text_color(theme::danger())
                            })
                            .when(!is_rec && is_online, |b| {
                                b.text_color(theme::text_secondary()).hover(|s| {
                                    s.bg(theme::bg_pill())
                                        .text_color(theme::text_primary())
                                })
                            })
                            .when(is_online, |b| {
                                b.cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.toggle_record(cx);
                                    }))
                            })
                            .when(!is_online, |b| b.opacity(0.4).text_color(theme::text_muted()))
                            .child(
                                Icon::new(if is_rec {
                                    IconName::Square
                                } else {
                                    IconName::CircleDot
                                })
                                .size(px(15.)),
                            )
                            .child(if is_rec {
                                self.t("停止录屏", "Stop Rec")
                            } else {
                                self.t("录屏", "Record")
                            }),
                    ),
            )
    }

    fn render_files_body(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let visible = self.visible_entries(cx);
        let visible_names: Rc<Vec<String>> =
            Rc::new(visible.iter().map(|e| e.name.clone()).collect());
        let dir_count = visible.iter().filter(|e| e.is_dir).count();
        let file_count = visible.len() - dir_count;
        let sel_count = self.selected_names.len();
        let all_selected = !visible.is_empty()
            && visible.iter().all(|e| self.selected_names.contains(&e.name));
        let segments = theme::path_segments(&self.cwd);
        let can_up = theme::parent_dir(&self.cwd).is_some();
        let tz = self.tz_offset_minutes;
        let active_clipboard = self
            .clipboard
            .as_ref()
            .filter(|c| Some(c.serial.as_str()) == self.selected_serial.as_deref())
            .cloned();
        let single_entry = if sel_count == 1 {
            self.entries
                .iter()
                .find(|e| self.selected_names.contains(&e.name))
                .cloned()
        } else {
            None
        };

        div()
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            // 原生 OS 拖拽文件上传（无需 WebView！）
            .on_drop(cx.listener(|this, paths: &ExternalPaths, _window, cx| {
                this.upload_local_files(paths.paths().to_vec(), cx);
            }))
            // 工具栏：上级 + 面包屑 + 搜索 + 隐藏/刷新/新建/上传
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .px_5()
                    .py_2p5()
                    .border_b_1()
                    .border_color(theme::border_subtle())
                    .child(
                        Button::new("btn-up")
                            .ghost()
                            .small()
                            .icon(IconName::ArrowUp)
                            .disabled(!can_up)
                            .on_click(cx.listener(|this, _, _, cx| {
                                if let Some(p) = theme::parent_dir(&this.cwd) {
                                    this.load_dir(p, cx);
                                }
                            })),
                    )
                    .child(
                        div()
                            .flex_1()
                            .flex()
                            .items_center()
                            .gap_1()
                            .px_2p5()
                            .py_1()
                            .rounded_lg()
                            .bg(theme::bg_subtle())
                            .border_1()
                            .border_color(theme::border_subtle())
                            .overflow_hidden()
                            .children(segments.into_iter().enumerate().map(|(i, (label, path))| {
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .when(i > 0, |d| {
                                        d.child(
                                            div()
                                                .text_xs()
                                                .text_color(theme::text_muted())
                                                .child(">"),
                                        )
                                    })
                                    .child(
                                        div()
                                            .id(SharedString::from(format!("crumb-{}", i)))
                                            .px_1()
                                            .rounded_sm()
                                            .cursor_pointer()
                                            .text_xs()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme::text_primary())
                                            .hover(|s| s.bg(theme::bg_hover()))
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.load_dir(path.clone(), cx);
                                            }))
                                            .child(label),
                                    )
                            })),
                    )
                    .child(div().w(px(196.)).child(Input::new(&self.file_search_input).small()))
                    .child(
                        Button::new("btn-hidden")
                            .ghost()
                            .small()
                            .icon(if self.show_hidden {
                                IconName::Eye
                            } else {
                                IconName::EyeOff
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.show_hidden = !this.show_hidden;
                                cx.notify();
                            })),
                    )
                    .child(
                        Button::new("btn-refresh")
                            .ghost()
                            .small()
                            .icon(IconName::RefreshCw)
                            .on_click(cx.listener(|this, _, _, cx| {
                                let d = this.cwd.clone();
                                this.load_dir(d, cx);
                            })),
                    )
                    .child(
                        Button::new("btn-mkdir")
                            .small()
                            .icon(IconName::FolderPlus)
                            .label(self.t("新建", "New"))
                            .on_click(cx.listener(|this, _, win, cx| {
                                this.start_mkdir(win, cx);
                            })),
                    )
                    .child(
                        Button::new("btn-upload")
                            .small()
                            .primary()
                            .icon(IconName::Upload)
                            .label(self.t("上传", "Upload"))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.pick_and_upload(cx);
                            })),
                    ),
            )
            // 内联新建/重命名输入框（删除确认与剪贴板粘贴已统一收拢至底部浮动菜单栏）
            .when_some(
                self.inline_prompt
                    .clone()
                    .filter(|p| !matches!(p, InlinePrompt::ConfirmDelete { .. })),
                |d, prompt| {
                    let title = match &prompt {
                        InlinePrompt::Mkdir => {
                            self.t("新建文件夹名称：", "New folder name:").to_string()
                        }
                        InlinePrompt::Rename { old_name, .. } => {
                            format!("{} {} ->", self.t("重命名", "Rename"), old_name)
                        }
                        InlinePrompt::ConfirmDelete { .. } => unreachable!(),
                    };
                    d.child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .px_4()
                            .py_2()
                            .bg(theme::bg_subtle())
                            .border_b_1()
                            .border_color(theme::border_color())
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(theme::text_primary())
                                    .child(title),
                            )
                            .child(div().w(px(260.)).child(Input::new(&self.prompt_input).small()))
                            .child(
                                Button::new("prompt-ok")
                                    .xsmall()
                                    .primary()
                                    .label(self.t("确定", "Confirm"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.confirm_inline_prompt(cx);
                                    })),
                            )
                            .child(
                                Button::new("prompt-cancel")
                                    .xsmall()
                                    .ghost()
                                    .label(self.t("取消", "Cancel"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.inline_prompt = None;
                                        cx.notify();
                                    })),
                            ),
                    )
                },
            )
            // 表头（还原 1.0.0：全选复选框 + 排序箭头）
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .px_5()
                    .py_2()
                    .bg(theme::bg_subtle())
                    .border_b_1()
                    .border_color(theme::border_subtle())
                    .text_xs()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(theme::text_muted())
                    .child({
                        let all_names = Rc::clone(&visible_names);
                        div()
                            .w(px(20.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(
                                div()
                                    .id("chk-select-all")
                                    .size(px(15.))
                                    .rounded(px(4.))
                                    .border_1()
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .when(all_selected, |b| {
                                        b.border_color(theme::accent_orange())
                                            .bg(theme::accent_orange())
                                            .text_color(theme::bg_card())
                                    })
                                    .when(!all_selected, |b| {
                                        b.border_color(theme::border_color())
                                            .bg(theme::bg_card())
                                            .hover(|s| s.border_color(theme::accent_orange()))
                                    })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if all_selected {
                                            this.selected_names.clear();
                                            this.last_selected_name = None;
                                        } else {
                                            this.selected_names =
                                                all_names.iter().cloned().collect();
                                        }
                                        cx.notify();
                                    }))
                                    .when(all_selected, |b| {
                                        b.child(Icon::new(IconName::Check).size(px(10.)))
                                    }),
                            )
                    })
                    .child(
                        div()
                            .id("sort-name")
                            .flex_1()
                            .flex()
                            .items_center()
                            .gap_1()
                            .cursor_pointer()
                            .when(self.sort_key == SortKey::Name, |d| {
                                d.text_color(theme::text_primary())
                            })
                            .hover(|s| s.text_color(theme::text_primary()))
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.sort_key == SortKey::Name {
                                    this.sort_asc = !this.sort_asc;
                                } else {
                                    this.sort_key = SortKey::Name;
                                    this.sort_asc = true;
                                }
                                cx.notify();
                            }))
                            .child(self.t("名称", "Name"))
                            .when(self.sort_key == SortKey::Name, |d| {
                                d.child(
                                    Icon::new(if self.sort_asc {
                                        IconName::ArrowUp
                                    } else {
                                        IconName::ArrowDown
                                    })
                                    .size(px(12.)),
                                )
                            }),
                    )
                    .child(
                        div()
                            .id("sort-size")
                            .w(px(96.))
                            .flex()
                            .items_center()
                            .justify_end()
                            .gap_1()
                            .cursor_pointer()
                            .when(self.sort_key == SortKey::Size, |d| {
                                d.text_color(theme::text_primary())
                            })
                            .hover(|s| s.text_color(theme::text_primary()))
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.sort_key == SortKey::Size {
                                    this.sort_asc = !this.sort_asc;
                                } else {
                                    this.sort_key = SortKey::Size;
                                    this.sort_asc = false;
                                }
                                cx.notify();
                            }))
                            .child(self.t("大小", "Size"))
                            .when(self.sort_key == SortKey::Size, |d| {
                                d.child(
                                    Icon::new(if self.sort_asc {
                                        IconName::ArrowUp
                                    } else {
                                        IconName::ArrowDown
                                    })
                                    .size(px(12.)),
                                )
                            }),
                    )
                    .child(
                        div()
                            .id("sort-time")
                            .w(px(144.))
                            .flex()
                            .items_center()
                            .justify_end()
                            .gap_1()
                            .cursor_pointer()
                            .when(self.sort_key == SortKey::Time, |d| {
                                d.text_color(theme::text_primary())
                            })
                            .hover(|s| s.text_color(theme::text_primary()))
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.sort_key == SortKey::Time {
                                    this.sort_asc = !this.sort_asc;
                                } else {
                                    this.sort_key = SortKey::Time;
                                    this.sort_asc = false;
                                }
                                cx.notify();
                            }))
                            .child(self.t("修改时间", "Modified"))
                            .when(self.sort_key == SortKey::Time, |d| {
                                d.child(
                                    Icon::new(if self.sort_asc {
                                        IconName::ArrowUp
                                    } else {
                                        IconName::ArrowDown
                                    })
                                    .size(px(12.)),
                                )
                            }),
                    ),
            )
            // 文件行列表（支持复选框直接多选 / Ctrl+点击 / Shift+范围选择）
            .child(
                div()
                    .id("files-list-scroll")
                    .flex_1()
                    .overflow_y_scroll()
                    .px_2()
                    .pt_1()
                    .pb(px(64.))
                    .when(self.files_loading, |d| {
                        d.child(
                            div()
                                .p_6()
                                .text_xs()
                                .text_color(theme::text_muted())
                                .child(self.t("正在读取目录...", "Loading directory...")),
                        )
                    })
                    .when(!self.files_loading && visible.is_empty(), |d| {
                        d.child(
                            div()
                                .p_8()
                                .text_xs()
                                .text_color(theme::text_muted())
                                .child(self.t(
                                    "当前目录为空（可将本地文件直接拖入此处上传）",
                                    "Empty directory (drag files here to upload)",
                                )),
                        )
                    })
                    .children(visible.into_iter().enumerate().map(|(idx, entry)| {
                        let selected = self.selected_names.contains(&entry.name);
                        let ext = entry
                            .name
                            .rsplit_once('.')
                            .map(|(_, e)| e.to_ascii_lowercase())
                            .unwrap_or_default();
                        let (icon_name, icon_color) = if entry.is_dir {
                            (IconName::Folder, theme::text_primary())
                        } else if matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp" | "gif") {
                            (IconName::Image, theme::green_image())
                        } else if ext == "apk" {
                            (IconName::Package, theme::accent_orange())
                        } else {
                            (IconName::FileText, theme::text_muted())
                        };
                        let size_str = if entry.is_dir {
                            "—".to_string()
                        } else {
                            theme::format_size(entry.size)
                        };
                        let time_str = theme::format_mtime(entry.mtime, tz);
                        let entry_down = entry.clone();
                        let entry_chk_name = entry.name.clone();
                        let row_names_down = Rc::clone(&visible_names);
                        let row_names_move = Rc::clone(&visible_names);

                        div()
                            .id(SharedString::from(format!("frow-{}", idx)))
                            .flex()
                            .items_center()
                            .gap_3()
                            .px_3()
                            .h(px(36.))
                            .rounded_lg()
                            .cursor_pointer()
                            .when(selected, |r| r.bg(theme::bg_selected()))
                            .when(!selected, |r| r.hover(|s| s.bg(theme::bg_subtle())))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, ev: &MouseDownEvent, _win, cx| {
                                    if ev.click_count >= 2 {
                                        this.drag_select_anchor = None;
                                        this.drag_select_moved = false;
                                        this.open_or_download_entry(&entry_down, cx);
                                        return;
                                    }
                                    let mods = ev.modifiers;
                                    this.drag_select_anchor = Some(idx);
                                    this.drag_select_moved = false;
                                    if mods.shift {
                                        if let Some(anchor) = this.last_selected_name.as_deref() {
                                            if let (Some(a), Some(b)) = (
                                                row_names_down.iter().position(|n| n == anchor),
                                                row_names_down
                                                    .iter()
                                                    .position(|n| n == &entry_down.name),
                                            ) {
                                                let (lo, hi) =
                                                    if a <= b { (a, b) } else { (b, a) };
                                                if !(mods.control || mods.platform) {
                                                    this.selected_names.clear();
                                                }
                                                for name in &row_names_down[lo..=hi] {
                                                    this.selected_names.insert(name.clone());
                                                }
                                                this.drag_select_base = this.selected_names.clone();
                                                cx.notify();
                                                return;
                                            }
                                        }
                                        this.selected_names.insert(entry_down.name.clone());
                                        this.drag_select_base = this.selected_names.clone();
                                        this.last_selected_name = Some(entry_down.name.clone());
                                    } else if mods.control || mods.platform {
                                        if !this.selected_names.remove(&entry_down.name) {
                                            this.selected_names.insert(entry_down.name.clone());
                                        }
                                        this.drag_select_base = this.selected_names.clone();
                                        this.last_selected_name = Some(entry_down.name.clone());
                                    } else {
                                        this.selected_names.clear();
                                        this.selected_names.insert(entry_down.name.clone());
                                        this.drag_select_base.clear();
                                        this.last_selected_name = Some(entry_down.name.clone());
                                    }
                                    cx.notify();
                                }),
                            )
                            .on_mouse_move(cx.listener(
                                move |this, ev: &MouseMoveEvent, _win, cx| {
                                    if ev.pressed_button != Some(MouseButton::Left) {
                                        return;
                                    }
                                    let Some(anchor) = this.drag_select_anchor else {
                                        return;
                                    };
                                    if idx != anchor || this.drag_select_moved {
                                        this.drag_select_moved = true;
                                        let (lo, hi) = if anchor <= idx {
                                            (anchor, idx)
                                        } else {
                                            (idx, anchor)
                                        };
                                        let mut next = this.drag_select_base.clone();
                                        for name in &row_names_move[lo..=hi] {
                                            next.insert(name.clone());
                                        }
                                        if next != this.selected_names {
                                            this.selected_names = next;
                                            if let Some(cur) = row_names_move.get(idx) {
                                                this.last_selected_name = Some(cur.clone());
                                            }
                                            cx.notify();
                                        }
                                    }
                                },
                            ))
                            // 行内多选复选框（直接勾选即可多选）
                            .child(
                                div()
                                    .w(px(20.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .child(
                                        div()
                                            .id(SharedString::from(format!("fchk-{}", idx)))
                                            .size(px(15.))
                                            .rounded(px(4.))
                                            .border_1()
                                            .cursor_pointer()
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .when(selected, |b| {
                                                b.border_color(theme::accent_orange())
                                                    .bg(theme::accent_orange())
                                                    .text_color(theme::bg_card())
                                            })
                                            .when(!selected, |b| {
                                                b.border_color(theme::border_color())
                                                    .bg(theme::bg_card())
                                                    .hover(|s| {
                                                        s.border_color(theme::accent_orange())
                                                    })
                                            })
                                            .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                                cx.stop_propagation();
                                            })
                                            .on_click(cx.listener(
                                                move |this, _ev: &ClickEvent, _win, cx| {
                                                    cx.stop_propagation();
                                                    if !this.selected_names.remove(&entry_chk_name)
                                                    {
                                                        this.selected_names
                                                            .insert(entry_chk_name.clone());
                                                    }
                                                    this.last_selected_name =
                                                        Some(entry_chk_name.clone());
                                                    cx.notify();
                                                },
                                            ))
                                            .when(selected, |b| {
                                                b.child(Icon::new(IconName::Check).size(px(10.)))
                                            }),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .text_color(icon_color)
                                            .flex()
                                            .items_center()
                                            .child(Icon::new(icon_name).size(px(16.))),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .when(entry.is_dir, |d| {
                                                d.font_weight(FontWeight::MEDIUM)
                                            })
                                            .text_color(theme::text_primary())
                                            .truncate()
                                            .child(entry.name),
                                    ),
                            )
                            .child(
                                div()
                                    .w(px(96.))
                                    .text_right()
                                    .text_xs()
                                    .text_color(theme::text_muted())
                                    .child(size_str),
                            )
                            .child(
                                div()
                                    .w(px(144.))
                                    .text_right()
                                    .text_xs()
                                    .text_color(theme::text_muted())
                                    .child(time_str),
                            )
                    })),
            )
            // 底部居中液态玻璃（Liquid Glass）悬浮胶囊菜单栏：立体折光渐变 + 顶部镜面高光线 + 多层光学阴影 + 拦截事件防透传
            .when(
                matches!(self.inline_prompt, Some(InlinePrompt::ConfirmDelete { .. }))
                    || sel_count > 0
                    || active_clipboard.is_some(),
                |d| {
                    let confirm_delete_count = match &self.inline_prompt {
                        Some(InlinePrompt::ConfirmDelete { paths, .. }) => Some(paths.len()),
                        _ => None,
                    };
                    let clipboard_snap = active_clipboard.clone();

                    d.child(
                        div()
                            .absolute()
                            .bottom(px(38.))
                            .left_0()
                            .right_0()
                            .flex()
                            .justify_center()
                            .child(
                                div()
                                    .id("float-action-bar")
                                    .relative()
                                    .occlude()
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                        cx.stop_propagation();
                                    })
                                    .on_mouse_up(MouseButton::Left, |_, _, cx| {
                                        cx.stop_propagation();
                                    })
                                    .on_mouse_move(|_, _, cx| {
                                        cx.stop_propagation();
                                    })
                                    .flex()
                                    .items_center()
                                    .gap_1()
                                    .py(px(6.))
                                    .pl(px(14.))
                                    .pr(px(8.))
                                    .rounded_full()
                                    .bg(theme::liquid_glass_bg())
                                    .border_1()
                                    .border_color(theme::liquid_glass_rim())
                                    .shadow(theme::liquid_glass_shadows())
                                    .text_color(theme::text_primary())
                                    // 顶部镜面高光折射弧线
                                    .child(
                                        div()
                                            .absolute()
                                            .top_0()
                                            .left(px(18.))
                                            .right(px(18.))
                                            .h(px(1.))
                                            .rounded_full()
                                            .bg(theme::white_alpha(0.95)),
                                    )
                                    // 底部柔和透光反光线
                                    .child(
                                        div()
                                            .absolute()
                                            .bottom_0()
                                            .left(px(24.))
                                            .right(px(24.))
                                            .h(px(1.))
                                            .rounded_full()
                                            .bg(theme::white_alpha(0.55)),
                                    )
                                    // 优先级 1：删除确认模式
                                    .when_some(confirm_delete_count, |bar, del_n| {
                                        bar.child(
                                            div()
                                                .mr_1()
                                                .text_xs()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(theme::text_primary())
                                                .child(if self.lang == Lang::En {
                                                    format!("Delete {} item(s)?", del_n)
                                                } else {
                                                    format!("确认永久删除 {} 项？", del_n)
                                                }),
                                        )
                                        .child(
                                            div()
                                                .mx_1()
                                                .h(px(16.))
                                                .w(px(1.))
                                                .bg(theme::liquid_divider()),
                                        )
                                        .child(
                                            div()
                                                .id("float-del-confirm")
                                                .flex()
                                                .items_center()
                                                .gap_1()
                                                .h(px(28.))
                                                .px_3()
                                                .rounded_full()
                                                .bg(theme::liquid_danger_bg())
                                                .border_1()
                                                .border_color(theme::white_alpha(0.28))
                                                .shadow(theme::liquid_danger_shadow())
                                                .cursor_pointer()
                                                .text_xs()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(theme::bg_card())
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.confirm_inline_prompt(cx);
                                                }))
                                                .child(Icon::new(IconName::Trash).size(px(14.)))
                                                .child(self.t("确认删除", "Delete")),
                                        )
                                        .child(
                                            div()
                                                .id("float-del-cancel")
                                                .flex()
                                                .items_center()
                                                .h(px(28.))
                                                .px_2p5()
                                                .rounded_full()
                                                .cursor_pointer()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(theme::text_secondary())
                                                .hover(|s| {
                                                    s.bg(theme::liquid_chip_hover())
                                                        .text_color(theme::text_primary())
                                                })
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.inline_prompt = None;
                                                    cx.notify();
                                                }))
                                                .child(self.t("取消", "Cancel")),
                                        )
                                    })
                                    // 优先级 2：剪贴板粘贴模式（复制/剪切后直接显示，简单直达）
                                    .when(
                                        confirm_delete_count.is_none()
                                            && clipboard_snap.is_some()
                                            && sel_count == 0,
                                        |bar| {
                                            bar.when_some(clipboard_snap.clone(), |b, clip| {
                                                b.child(
                                                    div()
                                                        .mr_1()
                                                        .text_xs()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(theme::text_primary())
                                                        .child(format!(
                                                            "{} {} {}",
                                                            if clip.is_cut {
                                                                self.t("已剪切", "Cut")
                                                            } else {
                                                                self.t("已复制", "Copied")
                                                            },
                                                            clip.sources.len(),
                                                            self.t("项", "item(s)")
                                                        )),
                                                )
                                                .child(
                                                    div()
                                                        .mx_1()
                                                        .h(px(16.))
                                                        .w(px(1.))
                                                        .bg(theme::liquid_divider()),
                                                )
                                                .child(
                                                    div()
                                                        .id("float-paste")
                                                        .flex()
                                                        .items_center()
                                                        .gap_1()
                                                        .h(px(28.))
                                                        .px_3()
                                                        .rounded_full()
                                                        .bg(theme::liquid_orange_bg())
                                                        .border_1()
                                                        .border_color(theme::white_alpha(0.32))
                                                        .shadow(theme::liquid_orange_shadow())
                                                        .hover(|s| {
                                                            s.bg(theme::liquid_orange_hover_bg())
                                                        })
                                                        .cursor_pointer()
                                                        .text_xs()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(theme::bg_card())
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.paste_clipboard(cx);
                                                        }))
                                                        .child(
                                                            self.t("粘贴到此目录", "Paste Here"),
                                                        ),
                                                )
                                                .child(
                                                    div()
                                                        .id("float-clip-cancel")
                                                        .flex()
                                                        .items_center()
                                                        .h(px(28.))
                                                        .px_2p5()
                                                        .rounded_full()
                                                        .cursor_pointer()
                                                        .text_xs()
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(theme::text_secondary())
                                                        .hover(|s| {
                                                            s.bg(theme::liquid_chip_hover())
                                                                .text_color(theme::text_primary())
                                                        })
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.clipboard = None;
                                                            cx.notify();
                                                        }))
                                                        .child(self.t("取消", "Cancel")),
                                                )
                                            })
                                        },
                                    )
                                    // 优先级 3：多选操作模式
                                    .when(
                                        confirm_delete_count.is_none() && sel_count > 0,
                                        |bar| {
                                            bar.child(
                                                div()
                                                    .mr_1()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(theme::text_primary())
                                                    .child(if self.lang == Lang::En {
                                                        format!("{} selected", sel_count)
                                                    } else {
                                                        format!("已选 {} 项", sel_count)
                                                    }),
                                            )
                                            .child(
                                                div()
                                                    .mx_1()
                                                    .h(px(16.))
                                                    .w(px(1.))
                                                    .bg(theme::liquid_divider()),
                                            )
                                            .child(
                                                div()
                                                    .id("float-dl")
                                                    .flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .h(px(28.))
                                                    .px_3()
                                                    .rounded_full()
                                                    .bg(theme::liquid_orange_bg())
                                                    .border_1()
                                                    .border_color(theme::white_alpha(0.32))
                                                    .shadow(theme::liquid_orange_shadow())
                                                    .hover(|s| {
                                                        s.bg(theme::liquid_orange_hover_bg())
                                                    })
                                                    .cursor_pointer()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(theme::bg_card())
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        let paths: Vec<String> = this
                                                            .entries
                                                            .iter()
                                                            .filter(|e| {
                                                                !e.is_dir
                                                                    && this
                                                                        .selected_names
                                                                        .contains(&e.name)
                                                            })
                                                            .map(|e| remote_join(&this.cwd, &e.name))
                                                            .collect();
                                                        if !paths.is_empty() {
                                                            this.enqueue_download_paths(paths, cx);
                                                        } else {
                                                            this.banner = Some((
                                                                false,
                                                                this.t(
                                                                    "暂不支持直接下载文件夹，请选择文件",
                                                                    "Folder download is not supported yet; select files instead",
                                                                )
                                                                .to_string(),
                                                            ));
                                                            cx.notify();
                                                        }
                                                    }))
                                                    .child(
                                                        Icon::new(IconName::ArrowDownToLine)
                                                            .size(px(14.)),
                                                    )
                                                    .child(self.t("下载", "Download")),
                                            )
                                            .child(
                                                div()
                                                    .id("float-copy")
                                                    .flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .h(px(28.))
                                                    .px_2p5()
                                                    .rounded_full()
                                                    .cursor_pointer()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme::text_secondary())
                                                    .hover(|s| {
                                                        s.bg(theme::liquid_chip_hover())
                                                            .text_color(theme::text_primary())
                                                    })
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.set_clipboard_selected(false, cx);
                                                    }))
                                                    .child(Icon::new(IconName::Copy).size(px(14.)))
                                                    .child(self.t("复制", "Copy")),
                                            )
                                            .child(
                                                div()
                                                    .id("float-cut")
                                                    .flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .h(px(28.))
                                                    .px_2p5()
                                                    .rounded_full()
                                                    .cursor_pointer()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme::text_secondary())
                                                    .hover(|s| {
                                                        s.bg(theme::liquid_chip_hover())
                                                            .text_color(theme::text_primary())
                                                    })
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.set_clipboard_selected(true, cx);
                                                    }))
                                                    .child(
                                                        Icon::new(IconName::Scissors).size(px(14.)),
                                                    )
                                                    .child(self.t("剪切", "Cut")),
                                            )
                                            .when_some(single_entry, |bar, entry| {
                                                bar.child(
                                                    div()
                                                        .id("float-rename")
                                                        .flex()
                                                        .items_center()
                                                        .gap_1()
                                                        .h(px(28.))
                                                        .px_2p5()
                                                        .rounded_full()
                                                        .cursor_pointer()
                                                        .text_xs()
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(theme::text_secondary())
                                                        .hover(|s| {
                                                            s.bg(theme::liquid_chip_hover())
                                                                .text_color(theme::text_primary())
                                                        })
                                                        .on_click(cx.listener(
                                                            move |this, _, win, cx| {
                                                                this.start_rename(&entry, win, cx);
                                                            },
                                                        ))
                                                        .child(
                                                            Icon::new(IconName::Pencil)
                                                                .size(px(14.)),
                                                        )
                                                        .child(self.t("重命名", "Rename")),
                                                )
                                            })
                                            .child(
                                                div()
                                                    .id("float-delete")
                                                    .flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .h(px(28.))
                                                    .px_2p5()
                                                    .rounded_full()
                                                    .cursor_pointer()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme::text_secondary())
                                                    .hover(|s| {
                                                        s.bg(theme::liquid_danger_hover_bg())
                                                            .text_color(theme::danger())
                                                    })
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.start_delete_selected(cx);
                                                    }))
                                                    .child(Icon::new(IconName::Trash).size(px(14.)))
                                                    .child(self.t("删除", "Delete")),
                                            )
                                            .child(
                                                div()
                                                    .mx_1()
                                                    .h(px(16.))
                                                    .w(px(1.))
                                                    .bg(theme::liquid_divider()),
                                            )
                                            .child(
                                                div()
                                                    .id("float-clear-sel")
                                                    .size(px(28.))
                                                    .rounded_full()
                                                    .cursor_pointer()
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .text_color(theme::text_muted())
                                                    .hover(|s| {
                                                        s.bg(theme::liquid_chip_hover())
                                                            .text_color(theme::text_primary())
                                                    })
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.selected_names.clear();
                                                        this.last_selected_name = None;
                                                        cx.notify();
                                                    }))
                                                    .child(Icon::new(IconName::X).size(px(14.))),
                                            )
                                        },
                                    ),
                            ),
                    )
                },
            )
            // 底部统计条（29px + 卡片底部 1px 边框 = 30px，与左侧底部分隔线精确对齐）
            .child(
                div()
                    .h(px(29.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .px_4()
                    .border_t_1()
                    .border_color(theme::border_color())
                    .text_xs()
                    .text_color(theme::text_muted())
                    .child(if self.lang == Lang::En {
                        format!("{} folders · {} files", dir_count, file_count)
                    } else {
                        format!("{} 个文件夹 · {} 个文件", dir_count, file_count)
                    }),
            )
    }

    fn render_apps_body(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let q = self.app_search_input.read(cx).value().trim().to_ascii_lowercase();
        let filtered: Vec<AppEntry> = self
            .apps
            .iter()
            .filter(|a| q.is_empty() || a.package_name.to_ascii_lowercase().contains(&q))
            .cloned()
            .collect();
        let total_apps = filtered.len();

        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .px_5()
                    .py_2p5()
                    .border_b_1()
                    .border_color(theme::border_subtle())
                    .child(div().flex_1().child(Input::new(&self.app_search_input).small()))
                    .child(
                        Button::new("apps-refresh")
                            .ghost()
                            .small()
                            .icon(IconName::RefreshCw)
                            .on_click(cx.listener(|this, _, _, cx| this.load_apps(cx))),
                    )
                    .child(
                        Button::new("apps-install")
                            .small()
                            .primary()
                            .icon(IconName::Upload)
                            .label(self.t("安装 APK", "Install APK"))
                            .on_click(cx.listener(|this, _, _, cx| this.install_apk(cx))),
                    ),
            )
            .when_some(self.install_progress.clone(), |d, prog| {
                let phase_text = match prog.phase {
                    InstallPhase::Preparing => self.t("准备中", "Preparing"),
                    InstallPhase::Pushing => self.t("推送中", "Pushing"),
                    InstallPhase::Installing => self.t("安装中", "Installing"),
                    InstallPhase::Done => self.t("已完成", "Done"),
                };
                d.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .px_5()
                        .py_2()
                        .bg(theme::bg_selected())
                        .border_b_1()
                        .border_color(theme::border_subtle())
                        .text_xs()
                        .child(format!("{} · {}", prog.apk_name, phase_text))
                        .child(format!("{}%", prog.percent)),
                )
            })
            .child(
                div()
                    .id("apps-scroll")
                    .flex_1()
                    .overflow_y_scroll()
                    .px_3()
                    .py_2()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .when(self.apps_loading, |d| {
                        d.child(
                            div()
                                .p_6()
                                .text_xs()
                                .text_color(theme::text_muted())
                                .child(self.t("正在加载已安装应用...", "Loading installed apps...")),
                        )
                    })
                    .when(!self.apps_loading && filtered.is_empty(), |d| {
                        d.child(
                            div()
                                .p_8()
                                .text_center()
                                .text_xs()
                                .text_color(theme::text_muted())
                                .child(self.t("未找到匹配应用", "No matching apps found")),
                        )
                    })
                    .children(filtered.into_iter().enumerate().map(|(i, app)| {
                        let pkg = app.package_name.clone();
                        let icon_key = format!("{}@{}", pkg, app.version_code);
                        let app_icon = self.app_icons.get(&icon_key).cloned();
                        let (mono_bg, mono_fg) = theme::app_monogram_colors(&pkg);
                        let short_name = pkg
                            .rsplit('.')
                            .find(|s| !s.is_empty() && *s != "android" && *s != "app")
                            .unwrap_or(&pkg)
                            .to_string();
                        let initial = short_name
                            .chars()
                            .next()
                            .map(|c| c.to_ascii_uppercase().to_string())
                            .unwrap_or_else(|| "A".to_string());
                        let expanded = self.expanded_app.as_deref() == Some(pkg.as_str());
                        let detail = self.app_details.get(&pkg).cloned();
                        let is_pending_clear = self.pending_app_danger.as_ref()
                            == Some(&(pkg.clone(), "clear"));
                        let is_pending_uninst = self.pending_app_danger.as_ref()
                            == Some(&(pkg.clone(), "uninstall"));
                        let pkg_toggle = pkg.clone();
                        let pkg_launch = pkg.clone();
                        let pkg_stop = pkg.clone();
                        let pkg_pull = pkg.clone();
                        let pkg_clear = pkg.clone();
                        let pkg_uninst = pkg.clone();

                        div()
                            .flex()
                            .flex_col()
                            .rounded_lg()
                            .border_1()
                            .when(expanded, |c| {
                                c.border_color(theme::border_color()).bg(theme::bg_subtle())
                            })
                            .when(!expanded, |c| {
                                c.border_color(gpui_kit::transparent_black())
                            })
                            .child(
                                div()
                                    .id(SharedString::from(format!("app-row-{}", i)))
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap_3()
                                    .px_3()
                                    .py_2()
                                    .rounded_lg()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(theme::bg_subtle()))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.toggle_app_detail(pkg_toggle.clone(), cx);
                                    }))
                                    // 左侧：真实应用图标（或柔和首字母徽章）+ 包名与版本徽标
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_3()
                                            .min_w_0()
                                            .flex_1()
                                            .child(match app_icon {
                                                Some(icon_img) => div()
                                                    .size(px(34.))
                                                    .flex_shrink_0()
                                                    .rounded(px(9.))
                                                    .overflow_hidden()
                                                    .border_1()
                                                    .border_color(theme::border_subtle())
                                                    .bg(theme::bg_card())
                                                    .child(img(icon_img).size_full()),
                                                None => div()
                                                    .size(px(34.))
                                                    .flex_shrink_0()
                                                    .rounded(px(9.))
                                                    .bg(mono_bg)
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .text_sm()
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(mono_fg)
                                                    .child(initial),
                                            })
                                            .child(
                                                div()
                                                    .flex()
                                                    .flex_col()
                                                    .min_w_0()
                                                    .flex_1()
                                                    .gap_0p5()
                                                    .child(
                                                        div()
                                                            .flex()
                                                            .items_center()
                                                            .gap_2()
                                                            .min_w_0()
                                                            .child(
                                                                div()
                                                                    .text_xs()
                                                                    .font_weight(
                                                                        FontWeight::SEMIBOLD,
                                                                    )
                                                                    .text_color(
                                                                        theme::text_primary(),
                                                                    )
                                                                    .truncate()
                                                                    .child(pkg.clone()),
                                                            )
                                                            .child(
                                                                div()
                                                                    .flex_shrink_0()
                                                                    .px_1p5()
                                                                    .rounded_md()
                                                                    .bg(theme::bg_pill())
                                                                    .text_xs()
                                                                    .text_color(theme::text_muted())
                                                                    .child(format!(
                                                                        "v{}",
                                                                        app.version_code
                                                                    )),
                                                            ),
                                                    ),
                                            ),
                                    )
                                    // 右侧：重新设计的分组胶囊操作栏（日常操作 | 危险操作）
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_1p5()
                                            .flex_shrink_0()
                                            .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                                cx.stop_propagation();
                                            })
                                            // 1. 启动（白底描边主操作，悬停亮信号橙）
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!("a-run-{}", i)))
                                                    .h(px(28.))
                                                    .px_2p5()
                                                    .rounded_lg()
                                                    .border_1()
                                                    .border_color(theme::border_color())
                                                    .bg(theme::bg_card())
                                                    .cursor_pointer()
                                                    .flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme::text_primary())
                                                    .hover(|s| {
                                                        s.border_color(theme::accent_orange())
                                                            .bg(theme::bg_selected())
                                                            .text_color(theme::accent_orange())
                                                    })
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(
                                                            pkg_launch.clone(),
                                                            "launch",
                                                            cx,
                                                        );
                                                    }))
                                                    .child(Icon::new(IconName::Play).size(px(12.)))
                                                    .child(self.t("启动", "Launch")),
                                            )
                                            // 2. 强停
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!("a-stp-{}", i)))
                                                    .h(px(28.))
                                                    .px_2p5()
                                                    .rounded_lg()
                                                    .bg(theme::bg_subtle())
                                                    .cursor_pointer()
                                                    .flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme::text_secondary())
                                                    .hover(|s| {
                                                        s.bg(theme::bg_pill())
                                                            .text_color(theme::text_primary())
                                                    })
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(
                                                            pkg_stop.clone(),
                                                            "stop",
                                                            cx,
                                                        );
                                                    }))
                                                    .child(
                                                        Icon::new(IconName::CircleStop)
                                                            .size(px(13.)),
                                                    )
                                                    .child(self.t("强停", "Stop")),
                                            )
                                            // 3. 提取 APK
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!("a-apk-{}", i)))
                                                    .h(px(28.))
                                                    .px_2p5()
                                                    .rounded_lg()
                                                    .bg(theme::bg_subtle())
                                                    .cursor_pointer()
                                                    .flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme::text_secondary())
                                                    .hover(|s| {
                                                        s.bg(theme::bg_pill())
                                                            .text_color(theme::text_primary())
                                                    })
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(
                                                            pkg_pull.clone(),
                                                            "pull",
                                                            cx,
                                                        );
                                                    }))
                                                    .child(
                                                        Icon::new(IconName::Download).size(px(13.)),
                                                    )
                                                    .child(self.t("提取", "APK")),
                                            )
                                            // 分隔线
                                            .child(
                                                div()
                                                    .mx_0p5()
                                                    .h(px(16.))
                                                    .w(px(1.))
                                                    .bg(theme::border_subtle()),
                                            )
                                            // 4. 清数据（默认克制，悬停/待确认高亮）
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!("a-clr-{}", i)))
                                                    .h(px(28.))
                                                    .px_2p5()
                                                    .rounded_lg()
                                                    .cursor_pointer()
                                                    .flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .when(is_pending_clear, |b| {
                                                        b.bg(theme::danger())
                                                            .text_color(theme::bg_card())
                                                    })
                                                    .when(!is_pending_clear, |b| {
                                                        b.text_color(theme::text_secondary())
                                                            .hover(|s| {
                                                                s.bg(theme::danger_bg())
                                                                    .text_color(theme::danger())
                                                            })
                                                    })
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(
                                                            pkg_clear.clone(),
                                                            "clear",
                                                            cx,
                                                        );
                                                    }))
                                                    .child(
                                                        Icon::new(IconName::Eraser).size(px(13.)),
                                                    )
                                                    .child(if is_pending_clear {
                                                        self.t("确认清空", "Confirm")
                                                    } else {
                                                        self.t("清数据", "Clear")
                                                    }),
                                            )
                                            // 5. 卸载（默认克制，悬停/待确认显红）
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!("a-del-{}", i)))
                                                    .h(px(28.))
                                                    .px_2p5()
                                                    .rounded_lg()
                                                    .cursor_pointer()
                                                    .flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .when(is_pending_uninst, |b| {
                                                        b.bg(theme::danger())
                                                            .text_color(theme::bg_card())
                                                    })
                                                    .when(!is_pending_uninst, |b| {
                                                        b.text_color(theme::text_muted()).hover(
                                                            |s| {
                                                                s.bg(theme::danger())
                                                                    .text_color(theme::bg_card())
                                                            },
                                                        )
                                                    })
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(
                                                            pkg_uninst.clone(),
                                                            "uninstall",
                                                            cx,
                                                        );
                                                    }))
                                                    .child(Icon::new(IconName::Trash).size(px(13.)))
                                                    .child(if is_pending_uninst {
                                                        self.t("确认卸载", "Confirm")
                                                    } else {
                                                        self.t("卸载", "Uninstall")
                                                    }),
                                            ),
                                    ),
                            )
                            .when(expanded, |row| {
                                let info_text = match detail {
                                    Some(d) => format!(
                                        "versionName: {} · versionCode: {}",
                                        d.version_name.as_deref().unwrap_or("—"),
                                        d.version_code
                                            .map(|v| v.to_string())
                                            .unwrap_or_else(|| "—".into())
                                    ),
                                    None => self.t("正在读取详情...", "Loading details...").into(),
                                };
                                row.child(
                                    div()
                                        .px_4()
                                        .pb_2p5()
                                        .pt_1()
                                        .border_t_1()
                                        .border_color(theme::border_subtle())
                                        .text_xs()
                                        .text_color(theme::text_secondary())
                                        .child(info_text),
                                )
                            })
                    })),
            )
            // 底部统计条（与左侧底部分隔线对齐同一水平线）
            .child(
                div()
                    .h(px(29.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .px_4()
                    .border_t_1()
                    .border_color(theme::border_color())
                    .text_xs()
                    .text_color(theme::text_muted())
                    .child(if self.lang == Lang::En {
                        format!("{} apps", total_apps)
                    } else {
                        format!("共 {} 个应用", total_apps)
                    }),
            )
    }

    fn render_overview_body(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let picked_count = self.selected_batch_serials().len();
        let disabled = picked_count == 0 || self.batch_running;

        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .p_4()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(self.t("全设备批量操作", "Batch Operations")),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .child(
                                Button::new("batch-all")
                                    .xsmall()
                                    .label(self.t("全选", "Select All"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.batch_picked =
                                            this.devices.iter().map(|d| d.serial.clone()).collect();
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("batch-none")
                                    .xsmall()
                                    .ghost()
                                    .label(self.t("清空", "Clear"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.batch_picked.clear();
                                        cx.notify();
                                    })),
                            ),
                    ),
            )
            // 批量按钮区
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("b-shot")
                            .small()
                            .icon(IconName::Camera)
                            .disabled(disabled)
                            .label(self.t("批量截图", "Batch Screenshot"))
                            .on_click(cx.listener(|this, _, _, cx| this.run_batch_screenshot(cx))),
                    )
                    .child(
                        Button::new("b-inst")
                            .small()
                            .icon(IconName::Package)
                            .disabled(disabled)
                            .label(self.t("批量安装", "Batch Install"))
                            .on_click(cx.listener(|this, _, _, cx| this.run_batch_install(cx))),
                    )
                    .child(
                        Button::new("b-push")
                            .small()
                            .icon(IconName::Upload)
                            .disabled(disabled)
                            .label(self.t("批量推送", "Batch Push"))
                            .on_click(cx.listener(|this, _, _, cx| this.run_batch_push(cx))),
                    )
                    .child(div().flex_1().child(Input::new(&self.batch_shell_input).small()))
                    .child(
                        Button::new("b-shell")
                            .small()
                            .primary()
                            .icon(IconName::Terminal)
                            .disabled(disabled)
                            .label(self.t("执行命令", "Run Shell"))
                            .on_click(cx.listener(|this, _, _, cx| this.run_batch_shell(cx))),
                    ),
            )
            // 设备勾选表
            .child(
                div()
                    .id("overview-devices")
                    .flex_1()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_1p5()
                    .children(self.devices.iter().enumerate().map(|(i, dev)| {
                        let serial = dev.serial.clone();
                        let checked = self.batch_picked.contains(&serial);
                        let serial_cb = serial.clone();
                        let result_item = self
                            .batch_result
                            .as_ref()
                            .and_then(|r| r.results.iter().find(|it| it.serial == serial))
                            .cloned();

                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .px_3()
                            .py_2()
                            .rounded_lg()
                            .bg(theme::bg_subtle())
                            .border_1()
                            .border_color(theme::border_color())
                            .child(
                                Checkbox::new(SharedString::from(format!("bchk-{}", i)))
                                    .checked(checked)
                                    .label(format!("{} ({})", theme::device_label(dev), serial))
                                    .on_click(cx.listener(move |this, is_checked: &bool, _, cx| {
                                        if *is_checked {
                                            this.batch_picked.insert(serial_cb.clone());
                                        } else {
                                            this.batch_picked.remove(&serial_cb);
                                        }
                                        cx.notify();
                                    })),
                            )
                            .when_some(result_item, |row, item| {
                                let txt = if item.ok {
                                    item.detail
                                        .unwrap_or_else(|| self.t("成功", "OK").into())
                                } else {
                                    item.code
                                        .as_deref()
                                        .map(|c| error_text(self.lang, c).to_string())
                                        .unwrap_or_else(|| self.t("失败", "Failed").into())
                                };
                                row.child(
                                    div()
                                        .text_xs()
                                        .text_color(if item.ok {
                                            theme::emerald()
                                        } else {
                                            theme::danger()
                                        })
                                        .child(txt),
                                )
                            })
                    })),
            )
    }

    /// 1.0.0 风格：左侧设备栏底部内嵌传输队列卡片（宽度跟随左侧栏，不挤压右侧文件区）。
    fn render_transfer_queue_panel(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let has_finished = self
            .transfer_snap
            .tasks
            .iter()
            .any(|t| t.status.is_terminal());

        div()
            .mt_2()
            .max_h(px(280.))
            .w_full()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .rounded(px(10.))
            .bg(theme::bg_card())
            .border_1()
            .border_color(theme::border_color())
            .shadow_xs()
            // 头部：传输队列 + 清除 + 关闭
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_1()
                    .px_2p5()
                    .py_2()
                    .border_b_1()
                    .border_color(theme::border_subtle())
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(theme::text_primary())
                            .child(self.t("传输队列", "Transfer Queue")),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_0p5()
                            .child(
                                div()
                                    .id("tq-clear")
                                    .px_1p5()
                                    .py_0p5()
                                    .rounded_md()
                                    .text_xs()
                                    .when(has_finished, |b| {
                                        b.cursor_pointer()
                                            .text_color(theme::text_secondary())
                                            .hover(|s| {
                                                s.bg(theme::bg_pill())
                                                    .text_color(theme::text_primary())
                                            })
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.transfer_snap =
                                                    this.core.transfer.clear_finished();
                                                cx.notify();
                                            }))
                                    })
                                    .when(!has_finished, |b| b.text_color(theme::text_muted()))
                                    .child(self.t("清除", "Clear")),
                            )
                            .child(
                                div()
                                    .id("tq-close")
                                    .size(px(22.))
                                    .rounded_md()
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_color(theme::text_muted())
                                    .hover(|s| {
                                        s.bg(theme::bg_pill())
                                            .text_color(theme::text_primary())
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.transfer_open = false;
                                        this.transfer_pinned = false;
                                        cx.notify();
                                    }))
                                    .child(Icon::new(IconName::X).size(px(13.))),
                            ),
                    ),
            )
            // 任务卡片列表
            .child(
                div()
                    .id("transfer-scroll")
                    .flex_1()
                    .min_h(px(72.))
                    .overflow_y_scroll()
                    .p_2()
                    .flex()
                    .flex_col()
                    .gap_1p5()
                    .when(self.transfer_snap.tasks.is_empty(), |d| {
                        d.child(
                            div()
                                .py_5()
                                .text_center()
                                .text_xs()
                                .text_color(theme::text_muted())
                                .child(self.t("暂无传输任务", "No transfer tasks")),
                        )
                    })
                    .children(self.transfer_snap.tasks.iter().rev().map(|task| {
                        let id_cancel = task.id.clone();
                        let id_retry = task.id.clone();
                        let is_done = task.status == TransferStatus::Done;
                        let (dir_icon, dir_color) = match task.direction {
                            Direction::Push => (IconName::ArrowUpFromLine, theme::accent_orange()),
                            Direction::Pull => (IconName::ArrowDownToLine, theme::green_image()),
                            Direction::Copy => (IconName::Copy, theme::accent_orange()),
                            Direction::Move => (IconName::Scissors, theme::accent_orange()),
                        };
                        let pct: Option<u32> = if is_done {
                            Some(100)
                        } else {
                            task.total_bytes.filter(|&t| t > 0).map(|t| {
                                ((task.done_bytes as f64 / t as f64) * 100.0)
                                    .clamp(0.0, 100.0)
                                    .round() as u32
                            })
                        };
                        let name = task
                            .src
                            .rsplit(['/', '\\'])
                            .next()
                            .unwrap_or(&task.src)
                            .to_string();
                        let status_label = match (task.direction, task.status) {
                            (_, TransferStatus::Queued) => self.t("排队中", "Queued"),
                            (Direction::Copy, TransferStatus::Running) => self.t("复制中", "Copying"),
                            (Direction::Move, TransferStatus::Running) => self.t("移动中", "Moving"),
                            (_, TransferStatus::Running) => self.t("传输中", "Running"),
                            (_, TransferStatus::Done) => self.t("已完成", "Done"),
                            (_, TransferStatus::Failed) => self.t("失败", "Failed"),
                            (_, TransferStatus::Canceled) => self.t("已取消", "Canceled"),
                        };
                        let progress_text = match pct {
                            Some(p) => format!("{}%", p),
                            None => theme::format_size(task.done_bytes),
                        };
                        let serial_tail = theme::serial_tail(&task.serial).to_string();
                        let time_str = theme::format_transfer_time(
                            task.finished_at.unwrap_or(task.created_at),
                            self.local_tz_offset_minutes,
                        );
                        let duration_str = task.finished_at.map(|fin| {
                            let start = task.started_at.unwrap_or(task.created_at);
                            let elapsed = fin.saturating_sub(start);
                            if self.lang == Lang::En {
                                theme::format_duration_ms(elapsed)
                            } else {
                                format!("用时 {}", theme::format_duration_ms(elapsed))
                            }
                        });
                        let err_msg = task
                            .error
                            .as_deref()
                            .map(|c| error_text(self.lang, c).to_string());
                        let can_cancel = matches!(
                            task.status,
                            TransferStatus::Queued | TransferStatus::Running
                        );
                        let can_retry = matches!(
                            task.status,
                            TransferStatus::Failed | TransferStatus::Canceled
                        );

                        div()
                            .flex()
                            .flex_col()
                            .gap_1p5()
                            .rounded_lg()
                            .bg(theme::bg_subtle())
                            .px_2p5()
                            .py_2()
                            .text_xs()
                            // 行1：方向图标 + 文件名 + 取消/重试按钮
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_1p5()
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .text_color(dir_color)
                                            .child(Icon::new(dir_icon).size(px(13.))),
                                    )
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .truncate()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(theme::text_primary())
                                            .child(name),
                                    )
                                    .when(can_cancel, |row| {
                                        row.child(
                                            div()
                                                .id(SharedString::from(format!(
                                                    "tc-{}",
                                                    task.id
                                                )))
                                                .p_0p5()
                                                .rounded_sm()
                                                .cursor_pointer()
                                                .text_color(theme::text_secondary())
                                                .hover(|s| {
                                                    s.bg(theme::bg_pill())
                                                        .text_color(theme::text_primary())
                                                })
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.core.transfer.cancel(&id_cancel);
                                                    cx.notify();
                                                }))
                                                .child(Icon::new(IconName::Ban).size(px(13.))),
                                        )
                                    })
                                    .when(can_retry, |row| {
                                        row.child(
                                            div()
                                                .id(SharedString::from(format!(
                                                    "tr-{}",
                                                    task.id
                                                )))
                                                .p_0p5()
                                                .rounded_sm()
                                                .cursor_pointer()
                                                .text_color(theme::text_secondary())
                                                .hover(|s| {
                                                    s.bg(theme::bg_pill())
                                                        .text_color(theme::text_primary())
                                                })
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.core.transfer.retry(&id_retry);
                                                    cx.notify();
                                                }))
                                                .child(
                                                    Icon::new(IconName::RefreshCw).size(px(13.)),
                                                ),
                                        )
                                    }),
                            )
                            // 行2：细进度条（已完成绿色，传输中工业信号橙）
                            .when_some(pct, |card, p| {
                                card.child(
                                    div()
                                        .h(px(4.))
                                        .w_full()
                                        .overflow_hidden()
                                        .rounded_full()
                                        .bg(theme::border_color())
                                        .child(
                                            div()
                                                .h_full()
                                                .rounded_full()
                                                .w(relative(p as f32 / 100.0))
                                                .bg(if is_done {
                                                    theme::green_done()
                                                } else {
                                                    theme::accent_orange()
                                                }),
                                        ),
                                )
                            })
                            // 行3：设备尾号 · 状态 · 百分比
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .text_xs()
                                    .text_color(theme::text_muted())
                                    .child(serial_tail)
                                    .child(status_label)
                                    .child(
                                        div()
                                            .flex_1()
                                            .text_right()
                                            .child(progress_text),
                                    ),
                            )
                            // 行4：记录时间 · 传输用时
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap_2()
                                    .text_xs()
                                    .text_color(theme::text_muted())
                                    .child(time_str)
                                    .when_some(duration_str, |row, dur| row.child(dur)),
                            )
                            // 失败错误提示
                            .when_some(err_msg, |card, msg| {
                                card.child(
                                    div()
                                        .truncate()
                                        .text_xs()
                                        .text_color(theme::danger())
                                        .child(msg),
                                )
                            })
                    })),
            )
    }

    fn render_transfer_dock(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let running = self.transfer_snap.running;
        let queued = self.transfer_snap.queued;
        let active_jobs = running + queued;
        let total_tasks = self.transfer_snap.tasks.len();

        let active_pct: Option<u32> = if active_jobs > 0 {
            let mut sum_done = 0u64;
            let mut sum_total = 0u64;
            for t in &self.transfer_snap.tasks {
                if matches!(t.status, TransferStatus::Running | TransferStatus::Queued) {
                    if let Some(tot) = t.total_bytes.filter(|&v| v > 0) {
                        sum_done += t.done_bytes.min(tot);
                        sum_total += tot;
                    }
                }
            }
            if sum_total > 0 {
                Some(((sum_done as f64 / sum_total as f64) * 100.0).round() as u32)
            } else {
                None
            }
        } else {
            None
        };

        let left_label = if active_jobs > 0 {
            if self.lang == Lang::En {
                format!("{} running · {} queued", running, queued)
            } else {
                format!("传输中 {} · 排队 {}", running, queued)
            }
        } else if total_tasks > 0 {
            if self.lang == Lang::En {
                format!("Transfers ({})", total_tasks)
            } else {
                format!("传输队列 ({})", total_tasks)
            }
        } else {
            self.t("传输队列", "Transfers").to_string()
        };

        let right_summary = if active_jobs > 0 {
            if self.lang == Lang::En {
                format!("{} running · {} queued", running, queued)
            } else {
                format!("传输中 {} · 排队 {}", running, queued)
            }
        } else {
            self.t("传输空闲", "Idle").to_string()
        };

        div()
            .flex()
            .items_center()
            .justify_between()
            .px_3p5()
            .h(px(36.))
            .bg(theme::bg_shell())
            .child(
                div()
                    .id("transfer-dock-bar")
                    .flex()
                    .items_center()
                    .gap_2()
                    .px_2()
                    .py_1()
                    .rounded_md()
                    .cursor_pointer()
                    .text_xs()
                    .when(active_jobs > 0, |b| {
                        b.bg(theme::bg_selected())
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(theme::accent_orange())
                    })
                    .when(active_jobs == 0 && self.transfer_open, |b| {
                        b.bg(theme::bg_card())
                            .border_1()
                            .border_color(theme::border_color())
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme::text_primary())
                    })
                    .when(active_jobs == 0 && !self.transfer_open, |b| {
                        b.font_weight(FontWeight::MEDIUM)
                            .text_color(theme::text_secondary())
                            .hover(|s| {
                                s.bg(theme::bg_hover())
                                    .text_color(theme::text_primary())
                            })
                    })
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.transfer_open = !this.transfer_open;
                        this.transfer_pinned = this.transfer_open;
                        cx.notify();
                    }))
                    .child(Icon::new(IconName::ArrowDownToLine).size(px(14.)))
                    .child(left_label)
                    .when_some(active_pct, |b, p| {
                        b.child(
                            div()
                                .h(px(4.))
                                .w(px(48.))
                                .overflow_hidden()
                                .rounded_full()
                                .bg(theme::orange_track())
                                .child(
                                    div()
                                        .h_full()
                                        .rounded_full()
                                        .w(relative(p as f32 / 100.0))
                                        .bg(theme::accent_orange()),
                                ),
                        )
                    }),
            )
            .child(
                div()
                    .text_xs()
                    .text_color(theme::text_muted())
                    .child(right_summary),
            )
    }
}

impl Render for MainView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.lang != self.synced_placeholder_lang {
            self.synced_placeholder_lang = self.lang;
            let is_en = self.lang == Lang::En;
            self.file_search_input.update(cx, |inp, cx| {
                inp.set_placeholder(
                    if is_en {
                        "Search files in current directory..."
                    } else {
                        "搜索当前目录文件名..."
                    },
                    window,
                    cx,
                );
            });
            self.prompt_input.update(cx, |inp, cx| {
                inp.set_placeholder(if is_en { "Enter name..." } else { "输入名称..." }, window, cx);
            });
            self.app_search_input.update(cx, |inp, cx| {
                inp.set_placeholder(
                    if is_en {
                        "Search package name..."
                    } else {
                        "搜索包名..."
                    },
                    window,
                    cx,
                );
            });
            self.batch_shell_input.update(cx, |inp, cx| {
                inp.set_placeholder(
                    if is_en {
                        "Enter adb shell command, e.g. getprop ro.product.model"
                    } else {
                        "输入 adb shell 命令，例如 getprop ro.product.model"
                    },
                    window,
                    cx,
                );
            });
        }

        let active_dev = self.current_device().cloned();
        let win_ctrl_hover_bg = cx.theme().secondary_hover;
        let win_ctrl_active_bg = cx.theme().secondary_active;
        let win_ctrl_fg = cx.theme().secondary_foreground;

        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(theme::bg_shell())
            .text_color(theme::text_primary())
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, _, cx| {
                if this.resizing_sidebar {
                    if ev.pressed_button != Some(MouseButton::Left) {
                        // 鼠标在窗口外松开左键后回来，立即结束拖拽并持久化宽度，避免侧栏粘住光标
                        this.resizing_sidebar = false;
                        let w = this.sidebar_width;
                        if let Ok(mut store) = this.core.settings.lock() {
                            this.sidebar_width = store.set_sidebar_width(w);
                        }
                        cx.notify();
                        return;
                    }
                    let x: f32 = ev.position.x.into();
                    let next = x.clamp(
                        hash_core::settings::MIN_SIDEBAR_WIDTH,
                        hash_core::settings::MAX_SIDEBAR_WIDTH,
                    );
                    if (next - this.sidebar_width).abs() > 0.5 {
                        this.sidebar_width = next;
                        cx.notify();
                    }
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _, _, cx| {
                    let was_resizing = this.resizing_sidebar;
                    let changed = was_resizing || this.drag_select_anchor.is_some();
                    this.resizing_sidebar = false;
                    this.drag_select_anchor = None;
                    this.drag_select_moved = false;
                    if was_resizing {
                        let w = this.sidebar_width;
                        if let Ok(mut store) = this.core.settings.lock() {
                            this.sidebar_width = store.set_sidebar_width(w);
                        }
                    }
                    if changed {
                        cx.notify();
                    }
                }),
            )
            // 顶栏
            .child(
                TitleBar::new().child(
                    div()
                        .flex()
                        .flex_1()
                        .h_full()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(
                                    img(Arc::clone(&self.app_icon))
                                        .size(px(22.))
                                        .rounded(px(6.)),
                                )
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::BOLD)
                                        .child("HASH"),
                                ),
                        )
                        .child(
                            div()
                                .h_full()
                                .flex()
                                .items_center()
                                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                    cx.stop_propagation();
                                })
                                .child(
                                    div()
                                        .id("open-settings-btn")
                                        .h_full()
                                        .px_3()
                                        .mr_2()
                                        .flex()
                                        .items_center()
                                        .gap_1p5()
                                        .cursor_pointer()
                                        .text_xs()
                                        .text_color(cx.theme().foreground)
                                        .hover(move |s| {
                                            s.bg(win_ctrl_hover_bg).text_color(win_ctrl_fg)
                                        })
                                        .active(move |s| {
                                            s.bg(win_ctrl_active_bg).text_color(win_ctrl_fg)
                                        })
                                        .on_click(|_, _, cx| {
                                            open_settings_window(cx);
                                        })
                                        .child(Icon::new(IconName::Settings).size(px(14.)))
                                        .child(self.t("设置", "Settings")),
                                )
                                .child(
                                    div()
                                        .mr_1()
                                        .h(px(16.))
                                        .w(px(1.))
                                        .bg(theme::border_color()),
                                ),
                        ),
                ),
            )
            // 主内容区（左侧设备栏 + 右侧白色卡片）
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .pt_1()
                    .pr_2p5()
                    .pb_2p5()
                    .child(self.render_device_rail(cx))
                    // 可拖拽分栏手柄（调整左侧设备栏与右侧文件区宽度，双击恢复默认）
                    .child(
                        div()
                            .id("sidebar-resizer")
                            .w(px(8.))
                            .h_full()
                            .flex_shrink_0()
                            .cursor_col_resize()
                            .flex()
                            .items_center()
                            .justify_center()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, ev: &MouseDownEvent, _, cx| {
                                    if ev.click_count >= 2 {
                                        this.sidebar_width = hash_core::settings::DEFAULT_SIDEBAR_WIDTH;
                                        this.resizing_sidebar = false;
                                        if let Ok(mut store) = this.core.settings.lock() {
                                            store.set_sidebar_width(this.sidebar_width);
                                        }
                                    } else {
                                        this.resizing_sidebar = true;
                                    }
                                    cx.notify();
                                }),
                            )
                            .child(
                                div()
                                    .w(px(2.))
                                    .h(px(48.))
                                    .rounded_full()
                                    .when(self.resizing_sidebar, |l| l.bg(theme::accent_orange()))
                                    .when(!self.resizing_sidebar, |l| {
                                        l.bg(gpui_kit::transparent_black())
                                            .hover(|s| s.bg(theme::accent_orange()))
                                    }),
                            ),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .h_full()
                            .flex()
                            .flex_col()
                            .rounded_xl()
                            .bg(theme::bg_card())
                            .border_1()
                            .border_color(theme::border_color())
                            .overflow_hidden()
                            .when_some(self.banner.clone(), |card, (is_err, msg)| {
                                card.child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .px_4()
                                        .py_1p5()
                                        .bg(if is_err {
                                            theme::danger_bg()
                                        } else {
                                            theme::bg_selected()
                                        })
                                        .border_b_1()
                                        .border_color(theme::border_color())
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(if is_err {
                                                    theme::danger()
                                                } else {
                                                    theme::text_primary()
                                                })
                                                .child(msg),
                                        )
                                        .child(
                                            Button::new("dismiss-banner")
                                                .ghost()
                                                .xsmall()
                                                .icon(IconName::X)
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.banner = None;
                                                    cx.notify();
                                                })),
                                        ),
                                )
                            })
                            .child(match self.page {
                                ActivePage::Overview => {
                                    self.render_overview_body(cx).into_any_element()
                                }
                                ActivePage::Files | ActivePage::Apps => match active_dev {
                                    Some(dev) => div()
                                        .flex()
                                        .flex_col()
                                        .flex_1()
                                        .min_h_0()
                                        .child(self.render_device_header(&dev, cx))
                                        .child(if self.page == ActivePage::Files {
                                            self.render_files_body(cx).into_any_element()
                                        } else {
                                            self.render_apps_body(cx).into_any_element()
                                        })
                                        .into_any_element(),
                                    None => div()
                                        .flex_1()
                                        .flex()
                                        .flex_col()
                                        .items_center()
                                        .justify_center()
                                        .gap_2()
                                        .text_color(theme::text_muted())
                                        .child(IconName::Smartphone)
                                        .child(
                                            div()
                                                .text_xs()
                                                .child(self.t("请选择左侧设备", "Select a device on the left")),
                                        )
                                        .into_any_element(),
                                },
                            }),
                    ),
            )
            // 底部传输队列抽屉
            .child(self.render_transfer_dock(cx))
    }
}
