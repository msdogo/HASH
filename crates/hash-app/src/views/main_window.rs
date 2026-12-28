//! HASH 纯 Rust GPUI 主窗口（零 WebView）：
//! - 顶栏：品牌标识 + 设置入口 + 原生窗口控制按钮
//! - 左侧设备栏：全部设备总览 + 实时在线/离线设备列表（支持一键投屏）
//! - 主工作区：文件管理（面包屑/搜索/排序/多选/双击下载/拖入上传/新建/重命名/复制移动/删除）、
//!   应用管理（列表/详情/提取 APK/带真实进度的安装/启动/强停/清数据/卸载）、全设备批量操作
//! - 底栏：可展开实时传输队列抽屉（进度条/取消/重试/清除已完成）

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use gpui_kit::assets::IconName;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{Disableable as _, Sizable as _, TitleBar};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use hash_core::adb::list_parser::FileEntry;
use hash_core::adb::AdbState;
use hash_core::apps::service::{AppDetail, AppEntry, InstallProgress};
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

use crate::app_state::{close_mirror_window, open_mirror_window, open_settings_window};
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
    settings: SettingsData,
    adb: AdbState,
    devices: Vec<DeviceSession>,
    selected_serial: Option<String>,
    page: ActivePage,

    // 文件页状态
    cwd: String,
    entries: Vec<FileEntry>,
    tz_offset_minutes: i32,
    files_loading: bool,
    show_hidden: bool,
    sort_key: SortKey,
    sort_asc: bool,
    selected_names: HashSet<String>,
    file_search_input: Entity<InputState>,
    prompt_input: Entity<InputState>,
    inline_prompt: Option<InlinePrompt>,
    clipboard: Option<FileClipboard>,

    // 应用页状态
    apps: Vec<AppEntry>,
    apps_loading: bool,
    app_search_input: Entity<InputState>,
    expanded_app: Option<String>,
    app_details: HashMap<String, AppDetail>,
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
    transfer_snap: TransferSnapshot,
    transfer_open: bool,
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
        let devices = core.devices_list();
        let adb = core.adb_snapshot();
        let transfer_snap = core.transfer.snapshot();

        let file_search_input = cx.new(|cx| InputState::new(window, cx).placeholder("搜索当前目录文件名..."));
        let prompt_input = cx.new(|cx| InputState::new(window, cx).placeholder("输入名称..."));
        let app_search_input = cx.new(|cx| InputState::new(window, cx).placeholder("搜索包名..."));
        let batch_shell_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("输入 adb shell 命令，例如 getprop ro.product.model")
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
                            view.settings = snap;
                            cx.notify();
                        });
                    }
                    Ok(CoreEvent::TransferChanged(snap)) => {
                        let _ = this.update(cx, |view, cx| {
                            let had_active = view.transfer_snap.running + view.transfer_snap.queued;
                            let now_active = snap.running + snap.queued;
                            if had_active == 0 && now_active > 0 {
                                view.transfer_open = true;
                            }
                            view.transfer_snap = snap;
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

        let mut view = Self {
            core,
            lang,
            settings,
            adb,
            devices,
            selected_serial: None,
            page: ActivePage::Files,
            cwd: "/sdcard".to_string(),
            entries: Vec::new(),
            tz_offset_minutes: 480,
            files_loading: false,
            show_hidden: false,
            sort_key: SortKey::Name,
            sort_asc: true,
            selected_names: HashSet::new(),
            file_search_input,
            prompt_input,
            inline_prompt: None,
            clipboard: None,
            apps: Vec::new(),
            apps_loading: false,
            app_search_input,
            expanded_app: None,
            app_details: HashMap::new(),
            install_progress: None,
            pending_app_danger: None,
            batch_picked: HashSet::new(),
            batch_shell_input,
            batch_running: false,
            batch_result: None,
            recording_serials: HashSet::new(),
            mirroring_serials: HashSet::new(),
            transfer_snap,
            transfer_open: false,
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
        self.files_loading = true;
        self.selected_names.clear();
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
                view.files_loading = false;
                match res {
                    Ok(data) => {
                        view.cwd = data.dir.clone();
                        view.entries = data.entries;
                        view.tz_offset_minutes = data.tz_offset_minutes;
                        view.banner = None;
                        if let Some(ref s) = view.selected_serial {
                            if let Ok(mut store) = view.core.settings.lock() {
                                store.set_device_cwd(s, &data.dir);
                            }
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
                self.load_dir(target.clone(), cx);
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
        self.transfer_open = true;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let mut failed: Option<&'static str> = None;
            let count = remote_paths.len();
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
                } else {
                    view.banner = Some((
                        false,
                        format!(
                            "{} ({})",
                            view.t("已加入下载队列", "Added to download queue"),
                            count
                        ),
                    ));
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn upload_local_files(&mut self, paths: Vec<std::path::PathBuf>, cx: &mut Context<Self>) {
        let Some(serial) = self.selected_serial.clone() else {
            return;
        };
        let files: Vec<String> = paths
            .into_iter()
            .filter(|p| p.is_file())
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        if files.is_empty() {
            return;
        }
        let dst_dir = self.cwd.clone();
        let core = Arc::clone(&self.core);
        self.transfer_open = true;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let count = files.len();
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
                } else {
                    view.banner = Some((
                        false,
                        format!(
                            "{} ({})",
                            view.t("已加入上传队列", "Added to upload queue"),
                            count
                        ),
                    ));
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn pick_and_upload(&mut self, cx: &mut Context<Self>) {
        if let Some(files) = rfd::FileDialog::new().pick_files() {
            self.upload_local_files(files, cx);
        }
    }

    fn start_mkdir(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.prompt_input.update(cx, |inp, cx| {
            inp.set_value("", window, cx);
        });
        self.inline_prompt = Some(InlinePrompt::Mkdir);
        cx.notify();
    }

    fn start_rename(&mut self, entry: &FileEntry, window: &mut Window, cx: &mut Context<Self>) {
        let old = entry.name.clone();
        self.prompt_input.update(cx, |inp, cx| {
            inp.set_value(old.clone(), window, cx);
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
            let err_opt: Option<&'static str> = match prompt {
                InlinePrompt::Mkdir => {
                    if input_val.is_empty() {
                        Some(hash_core::error::E_BAD_ARGS)
                    } else {
                        core.rt
                            .spawn(async move { operations::mkdir(&serial, &adb, &cwd, &input_val).await })
                            .await
                            .unwrap_or(Err(hash_core::error::E_OP_FAILED))
                            .err()
                    }
                }
                InlinePrompt::Rename { from_path, .. } => {
                    if input_val.is_empty() {
                        Some(hash_core::error::E_BAD_ARGS)
                    } else {
                        core.rt
                            .spawn(async move {
                                operations::rename(&serial, &adb, &from_path, &input_val).await
                            })
                            .await
                            .unwrap_or(Err(hash_core::error::E_OP_FAILED))
                            .err()
                    }
                }
                InlinePrompt::ConfirmDelete { paths, dirs } => {
                    let data = core
                        .rt
                        .spawn(async move { operations::remove(&serial, &adb, &paths, &dirs).await })
                        .await;
                    match data {
                        Ok(res) => res
                            .results
                            .into_iter()
                            .find(|r| !r.ok)
                            .map(|_| hash_core::error::E_OP_PARTIAL),
                        Err(_) => Some(hash_core::error::E_OP_FAILED),
                    }
                }
            };

            let _ = this.update(cx, |view, cx| {
                if let Some(code) = err_opt {
                    view.banner = Some((true, error_text(view.lang, code).to_string()));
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
        let Ok(adb) = self.core.require_device_and_adb(&serial) else {
            return;
        };
        let dst = self.cwd.clone();
        let core = Arc::clone(&self.core);
        if clip.is_cut {
            self.clipboard = None;
        }
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = core
                .rt
                .spawn(async move {
                    operations::copy_or_move(&serial, &adb, &clip.sources, Some(&dst), clip.is_cut)
                        .await
                })
                .await;
            let _ = this.update(cx, |view, cx| {
                if let Ok(data) = res {
                    if data.results.iter().any(|r| !r.ok) {
                        view.banner = Some((
                            true,
                            error_text(view.lang, hash_core::error::E_OP_PARTIAL).to_string(),
                        ));
                    }
                }
                let reload = view.cwd.clone();
                view.load_dir(reload, cx);
                cx.notify();
            });
        })
        .detach();
    }

    /* ============ 单机截录屏 & 投屏 ============ */

    fn start_mirror(&mut self, serial: String, cx: &mut Context<Self>) {
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.mirror.start(&serial).await })
                .await
                .unwrap_or(Err(hash_core::error::E_MIRROR_START_FAILED));
            let _ = this.update(cx, |view, cx| {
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
        self.transfer_open = true;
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
                            view.transfer_open = true;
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
        self.apps_loading = true;
        cx.notify();
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.apps.list_apps(&serial).await })
                .await
                .unwrap_or(Err(hash_core::error::E_OP_FAILED));
            let _ = this.update(cx, |view, cx| {
                view.apps_loading = false;
                match res {
                    Ok(list) => view.apps = list,
                    Err(code) => {
                        view.banner = Some((true, error_text(view.lang, code).to_string()));
                    }
                }
                cx.notify();
            });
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
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        let pkg_req = pkg.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.apps.app_detail(&serial, &pkg_req).await })
                .await
                .unwrap_or(Err(hash_core::error::E_OP_FAILED));
            let _ = this.update(cx, |view, cx| {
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
        let Some(apk) = rfd::FileDialog::new()
            .add_filter("Android APK", &["apk"])
            .pick_file()
        else {
            return;
        };
        let apk_str = apk.to_string_lossy().to_string();
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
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
                            view.transfer_open = true;
                        }
                        if action == "uninstall" {
                            view.load_apps(cx);
                        }
                        view.banner = Some((false, format!("{} · {}", action, info)));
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
        let Some(dir) = rfd::FileDialog::new().pick_folder() else {
            return;
        };
        let dst = dir.to_string_lossy().to_string();
        self.batch_running = true;
        self.transfer_open = true;
        cx.notify();
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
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
        let Some(apk) = rfd::FileDialog::new()
            .add_filter("Android APK", &["apk"])
            .pick_file()
        else {
            return;
        };
        let apk_str = apk.to_string_lossy().to_string();
        self.batch_running = true;
        cx.notify();
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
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
        let Some(picked) = rfd::FileDialog::new().pick_files() else {
            return;
        };
        let files: Vec<String> = picked
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        self.batch_running = true;
        self.transfer_open = true;
        cx.notify();
        let core = Arc::clone(&self.core);
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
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
            .w(px(228.))
            .flex_shrink_0()
            .flex()
            .flex_col()
            .h_full()
            .px_2p5()
            .pb_2p5()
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
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .px_2p5()
                            .py_2()
                            .rounded_lg()
                            .cursor_pointer()
                            .border_1()
                            .when(is_selected, |d| {
                                d.bg(theme::bg_card())
                                    .border_color(theme::border_color())
                            })
                            .when(!is_selected, |d| d.border_color(gpui_kit::transparent_black()))
                            .hover(|s| s.bg(theme::bg_hover()))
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
            // 底部设备统计
            .child(
                div()
                    .px_2()
                    .pt_2()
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
                            .gap_1()
                            .p_0p5()
                            .rounded_lg()
                            .bg(theme::bg_subtle())
                            .border_1()
                            .border_color(theme::border_color())
                            .child(
                                Button::new("tab-files")
                                    .xsmall()
                                    .icon(IconName::Folder)
                                    .when(self.page == ActivePage::Files, |b| b.primary())
                                    .when(self.page != ActivePage::Files, |b| b.ghost())
                                    .label(self.t("文件", "Files"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.page = ActivePage::Files;
                                        let dir = this.cwd.clone();
                                        this.load_dir(dir, cx);
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("tab-apps")
                                    .xsmall()
                                    .icon(IconName::Package)
                                    .when(self.page == ActivePage::Apps, |b| b.primary())
                                    .when(self.page != ActivePage::Apps, |b| b.ghost())
                                    .label(self.t("应用", "Apps"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.page = ActivePage::Apps;
                                        this.load_apps(cx);
                                        cx.notify();
                                    })),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("hdr-mirror")
                            .small()
                            .icon(IconName::Monitor)
                            .disabled(!is_online)
                            .label(self.t("投屏", "Mirror"))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.start_mirror(serial.clone(), cx);
                            })),
                    )
                    .child(
                        Button::new("hdr-shot")
                            .small()
                            .icon(IconName::Camera)
                            .disabled(!is_online)
                            .label(self.t("截图", "Screenshot"))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.take_screenshot(cx);
                            })),
                    )
                    .child(
                        Button::new("hdr-rec")
                            .small()
                            .icon(IconName::Video)
                            .disabled(!is_online)
                            .when(is_rec, |b| b.danger())
                            .label(if is_rec {
                                self.t("停止录屏", "Stop Rec")
                            } else {
                                self.t("录屏", "Record")
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_record(cx);
                            })),
                    ),
            )
    }

    fn render_files_body(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let visible = self.visible_entries(cx);
        let dir_count = visible.iter().filter(|e| e.is_dir).count();
        let file_count = visible.len() - dir_count;
        let sel_count = self.selected_names.len();
        let segments = theme::path_segments(&self.cwd);
        let can_up = theme::parent_dir(&self.cwd).is_some();
        let tz = self.tz_offset_minutes;

        div()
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
                    .px_4()
                    .py_2p5()
                    .border_b_1()
                    .border_color(theme::border_color())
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
                            .border_color(theme::border_color())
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
                    .child(div().w(px(190.)).child(Input::new(&self.file_search_input).small()))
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
            // 选中项操作栏
            .when(sel_count > 0, |d| {
                let single_entry = if sel_count == 1 {
                    self.entries
                        .iter()
                        .find(|e| self.selected_names.contains(&e.name))
                        .cloned()
                } else {
                    None
                };
                d.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .px_4()
                        .py_1p5()
                        .bg(theme::bg_subtle())
                        .border_b_1()
                        .border_color(theme::border_color())
                        .child(
                            div()
                                .text_xs()
                                .text_color(theme::text_secondary())
                                .child(format!("{} {}", self.t("已选", "Selected"), sel_count)),
                        )
                        .child(
                            Button::new("act-dl")
                                .xsmall()
                                .icon(IconName::Download)
                                .label(self.t("下载", "Download"))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    let paths: Vec<String> = this
                                        .entries
                                        .iter()
                                        .filter(|e| !e.is_dir && this.selected_names.contains(&e.name))
                                        .map(|e| remote_join(&this.cwd, &e.name))
                                        .collect();
                                    if !paths.is_empty() {
                                        this.enqueue_download_paths(paths, cx);
                                    }
                                })),
                        )
                        .child(
                            Button::new("act-copy")
                                .xsmall()
                                .icon(IconName::Copy)
                                .label(self.t("复制", "Copy"))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.set_clipboard_selected(false, cx);
                                })),
                        )
                        .child(
                            Button::new("act-cut")
                                .xsmall()
                                .icon(IconName::Scissors)
                                .label(self.t("剪切", "Cut"))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.set_clipboard_selected(true, cx);
                                })),
                        )
                        .when_some(single_entry, |bar, entry| {
                            bar.child(
                                Button::new("act-rename")
                                    .xsmall()
                                    .label(self.t("重命名", "Rename"))
                                    .on_click(cx.listener(move |this, _, win, cx| {
                                        this.start_rename(&entry, win, cx);
                                    })),
                            )
                        })
                        .child(
                            Button::new("act-delete")
                                .xsmall()
                                .danger()
                                .icon(IconName::Trash)
                                .label(self.t("删除", "Delete"))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.start_delete_selected(cx);
                                })),
                        ),
                )
            })
            // 剪贴板粘贴提示条
            .when_some(self.clipboard.clone(), |d, clip| {
                d.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .px_4()
                        .py_1p5()
                        .bg(theme::bg_selected())
                        .border_b_1()
                        .border_color(theme::border_color())
                        .child(div().text_xs().text_color(theme::text_primary()).child(
                            format!(
                                "{} {} {}",
                                if clip.is_cut {
                                    self.t("已剪切", "Cut")
                                } else {
                                    self.t("已复制", "Copied")
                                },
                                clip.sources.len(),
                                self.t("项", "item(s)")
                            ),
                        ))
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(
                                    Button::new("clip-paste")
                                        .xsmall()
                                        .primary()
                                        .label(self.t("粘贴到此目录", "Paste Here"))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.paste_clipboard(cx);
                                        })),
                                )
                                .child(
                                    Button::new("clip-cancel")
                                        .xsmall()
                                        .ghost()
                                        .label(self.t("取消", "Cancel"))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.clipboard = None;
                                            cx.notify();
                                        })),
                                ),
                        ),
                )
            })
            // 内联新建/重命名/删除确认条
            .when_some(self.inline_prompt.clone(), |d, prompt| {
                let is_delete = matches!(prompt, InlinePrompt::ConfirmDelete { .. });
                let title = match &prompt {
                    InlinePrompt::Mkdir => self.t("新建文件夹名称：", "New folder name:").to_string(),
                    InlinePrompt::Rename { old_name, .. } => {
                        format!("{} {} ->", self.t("重命名", "Rename"), old_name)
                    }
                    InlinePrompt::ConfirmDelete { paths, .. } => {
                        format!(
                            "{} {} {}",
                            self.t("确认永久删除选中的", "Permanently delete"),
                            paths.len(),
                            self.t("项？此操作不可撤销。", "item(s)? This cannot be undone.")
                        )
                    }
                };
                d.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .px_4()
                        .py_2()
                        .bg(if is_delete {
                            theme::danger_bg()
                        } else {
                            theme::bg_subtle()
                        })
                        .border_b_1()
                        .border_color(theme::border_color())
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(if is_delete {
                                    theme::danger()
                                } else {
                                    theme::text_primary()
                                })
                                .child(title),
                        )
                        .when(!is_delete, |bar| {
                            bar.child(div().w(px(260.)).child(Input::new(&self.prompt_input).small()))
                        })
                        .child(
                            Button::new("prompt-ok")
                                .xsmall()
                                .when(is_delete, |b| b.danger())
                                .when(!is_delete, |b| b.primary())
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
            })
            // 表头
            .child(
                div()
                    .flex()
                    .items_center()
                    .px_4()
                    .py_1p5()
                    .border_b_1()
                    .border_color(theme::border_color())
                    .text_xs()
                    .text_color(theme::text_muted())
                    .child(
                        div()
                            .id("sort-name")
                            .flex_1()
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.sort_key == SortKey::Name {
                                    this.sort_asc = !this.sort_asc;
                                } else {
                                    this.sort_key = SortKey::Name;
                                    this.sort_asc = true;
                                }
                                cx.notify();
                            }))
                            .child(self.t("名称", "Name")),
                    )
                    .child(
                        div()
                            .id("sort-size")
                            .w(px(110.))
                            .text_right()
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.sort_key == SortKey::Size {
                                    this.sort_asc = !this.sort_asc;
                                } else {
                                    this.sort_key = SortKey::Size;
                                    this.sort_asc = false;
                                }
                                cx.notify();
                            }))
                            .child(self.t("大小", "Size")),
                    )
                    .child(
                        div()
                            .id("sort-time")
                            .w(px(150.))
                            .text_right()
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.sort_key == SortKey::Time {
                                    this.sort_asc = !this.sort_asc;
                                } else {
                                    this.sort_key = SortKey::Time;
                                    this.sort_asc = false;
                                }
                                cx.notify();
                            }))
                            .child(self.t("修改时间", "Modified")),
                    ),
            )
            // 文件行列表
            .child(
                div()
                    .id("files-list-scroll")
                    .flex_1()
                    .overflow_y_scroll()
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
                        let icon = if entry.is_dir {
                            IconName::Folder
                        } else {
                            IconName::File
                        };
                        let size_str = if entry.is_dir {
                            "—".to_string()
                        } else {
                            theme::format_size(entry.size)
                        };
                        let time_str = theme::format_mtime(entry.mtime, tz);
                        let entry_click = entry.clone();

                        div()
                            .id(SharedString::from(format!("frow-{}", idx)))
                            .flex()
                            .items_center()
                            .px_4()
                            .h(px(34.))
                            .cursor_pointer()
                            .when(selected, |r| r.bg(theme::bg_selected()))
                            .hover(|s| s.bg(theme::bg_subtle()))
                            .on_click(cx.listener(move |this, ev: &ClickEvent, _win, cx| {
                                if ev.click_count() >= 2 {
                                    this.open_or_download_entry(&entry_click, cx);
                                    return;
                                }
                                let multi = ev.modifiers().control || ev.modifiers().platform;
                                if multi {
                                    if !this.selected_names.remove(&entry_click.name) {
                                        this.selected_names.insert(entry_click.name.clone());
                                    }
                                } else {
                                    this.selected_names.clear();
                                    this.selected_names.insert(entry_click.name.clone());
                                }
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(icon)
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(theme::text_primary())
                                            .truncate()
                                            .child(entry.name),
                                    ),
                            )
                            .child(
                                div()
                                    .w(px(110.))
                                    .text_right()
                                    .text_xs()
                                    .text_color(theme::text_muted())
                                    .child(size_str),
                            )
                            .child(
                                div()
                                    .w(px(150.))
                                    .text_right()
                                    .text_xs()
                                    .text_color(theme::text_muted())
                                    .child(time_str),
                            )
                    })),
            )
            // 底部统计条
            .child(
                div()
                    .px_4()
                    .py_1p5()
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
                    .px_4()
                    .py_2p5()
                    .border_b_1()
                    .border_color(theme::border_color())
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
                d.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .px_4()
                        .py_2()
                        .bg(theme::bg_selected())
                        .border_b_1()
                        .border_color(theme::border_color())
                        .text_xs()
                        .child(format!("{} · {:?}", prog.apk_name, prog.phase))
                        .child(format!("{}%", prog.percent)),
                )
            })
            .child(
                div()
                    .id("apps-scroll")
                    .flex_1()
                    .overflow_y_scroll()
                    .when(self.apps_loading, |d| {
                        d.child(
                            div()
                                .p_6()
                                .text_xs()
                                .text_color(theme::text_muted())
                                .child(self.t("正在加载已安装应用...", "Loading installed apps...")),
                        )
                    })
                    .children(filtered.into_iter().enumerate().map(|(i, app)| {
                        let pkg = app.package_name.clone();
                        let expanded = self.expanded_app.as_deref() == Some(pkg.as_str());
                        let detail = self.app_details.get(&pkg).cloned();
                        let pkg_toggle = pkg.clone();
                        let pkg_launch = pkg.clone();
                        let pkg_stop = pkg.clone();
                        let pkg_pull = pkg.clone();
                        let pkg_clear = pkg.clone();
                        let pkg_uninst = pkg.clone();

                        div()
                            .flex()
                            .flex_col()
                            .border_b_1()
                            .border_color(theme::bg_subtle())
                            .child(
                                div()
                                    .id(SharedString::from(format!("app-row-{}", i)))
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .px_4()
                                    .py_2()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(theme::bg_subtle()))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.toggle_app_detail(pkg_toggle.clone(), cx);
                                    }))
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_2()
                                            .child(IconName::Package)
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(theme::text_primary())
                                                    .child(pkg.clone()),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(theme::text_muted())
                                                    .child(format!("v{}", app.version_code)),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_1()
                                            .child(
                                                Button::new(SharedString::from(format!("a-run-{}", i)))
                                                    .xsmall()
                                                    .ghost()
                                                    .label(self.t("启动", "Launch"))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(pkg_launch.clone(), "launch", cx);
                                                    })),
                                            )
                                            .child(
                                                Button::new(SharedString::from(format!("a-stp-{}", i)))
                                                    .xsmall()
                                                    .ghost()
                                                    .label(self.t("强停", "Stop"))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(pkg_stop.clone(), "stop", cx);
                                                    })),
                                            )
                                            .child(
                                                Button::new(SharedString::from(format!("a-apk-{}", i)))
                                                    .xsmall()
                                                    .ghost()
                                                    .label(self.t("提取 APK", "Pull APK"))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(pkg_pull.clone(), "pull", cx);
                                                    })),
                                            )
                                            .child(
                                                Button::new(SharedString::from(format!("a-clr-{}", i)))
                                                    .xsmall()
                                                    .ghost()
                                                    .label(self.t("清数据", "Clear"))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(pkg_clear.clone(), "clear", cx);
                                                    })),
                                            )
                                            .child(
                                                Button::new(SharedString::from(format!("a-del-{}", i)))
                                                    .xsmall()
                                                    .danger()
                                                    .label(self.t("卸载", "Uninstall"))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.run_app_action(pkg_uninst.clone(), "uninstall", cx);
                                                    })),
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
                                        .px_6()
                                        .py_2()
                                        .bg(theme::bg_subtle())
                                        .text_xs()
                                        .text_color(theme::text_secondary())
                                        .child(info_text),
                                )
                            })
                    })),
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

    fn render_transfer_dock(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let running = self.transfer_snap.running;
        let queued = self.transfer_snap.queued;
        let summary = if running + queued > 0 {
            format!(
                "{} {} · {} {}",
                self.t("进行中", "Running"),
                running,
                self.t("排队", "Queued"),
                queued
            )
        } else {
            self.t("传输空闲", "Idle").to_string()
        };

        div()
            .flex()
            .flex_col()
            .border_t_1()
            .border_color(theme::border_color())
            .bg(theme::bg_shell())
            .when(self.transfer_open, |dock| {
                dock.child(
                    div()
                        .h(px(190.))
                        .bg(theme::bg_card())
                        .border_b_1()
                        .border_color(theme::border_color())
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .px_4()
                                .py_1p5()
                                .border_b_1()
                                .border_color(theme::border_color())
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child(self.t("传输队列", "Transfer Queue")),
                                )
                                .child(
                                    Button::new("t-clear")
                                        .xsmall()
                                        .ghost()
                                        .label(self.t("清除已完成", "Clear Done"))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.transfer_snap = this.core.transfer.clear_finished();
                                            cx.notify();
                                        })),
                                ),
                        )
                        .child(
                            div()
                                .id("transfer-scroll")
                                .flex_1()
                                .overflow_y_scroll()
                                .px_4()
                                .py_1()
                                .children(self.transfer_snap.tasks.iter().rev().map(|task| {
                                    let id_cancel = task.id.clone();
                                    let id_retry = task.id.clone();
                                    let pct = task
                                        .total_bytes
                                        .filter(|&t| t > 0)
                                        .map(|t| {
                                            ((task.done_bytes as f64 / t as f64) * 100.0)
                                                .clamp(0.0, 100.0)
                                                .round() as u32
                                        })
                                        .unwrap_or(if task.status == TransferStatus::Done {
                                            100
                                        } else {
                                            0
                                        });
                                    let dir_lbl = match task.direction {
                                        Direction::Push => self.t("上传", "Push"),
                                        Direction::Pull => self.t("下载", "Pull"),
                                    };
                                    let name = task
                                        .src
                                        .rsplit(['/', '\\'])
                                        .next()
                                        .unwrap_or(&task.src)
                                        .to_string();

                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .gap_3()
                                        .py_1()
                                        .text_xs()
                                        .child(
                                            div()
                                                .flex_1()
                                                .truncate()
                                                .child(format!("[{}] {}", dir_lbl, name)),
                                        )
                                        .child(
                                            div()
                                                .text_color(theme::text_muted())
                                                .child(format!("{}% · {:?}", pct, task.status)),
                                        )
                                        .when(
                                            matches!(
                                                task.status,
                                                TransferStatus::Queued | TransferStatus::Running
                                            ),
                                            |row| {
                                                row.child(
                                                    Button::new(SharedString::from(format!(
                                                        "tc-{}",
                                                        task.id
                                                    )))
                                                    .xsmall()
                                                    .ghost()
                                                    .label(self.t("取消", "Cancel"))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        this.core.transfer.cancel(&id_cancel);
                                                        cx.notify();
                                                    })),
                                                )
                                            },
                                        )
                                        .when(
                                            matches!(
                                                task.status,
                                                TransferStatus::Failed | TransferStatus::Canceled
                                            ),
                                            |row| {
                                                row.child(
                                                    Button::new(SharedString::from(format!(
                                                        "tr-{}",
                                                        task.id
                                                    )))
                                                    .xsmall()
                                                    .ghost()
                                                    .label(self.t("重试", "Retry"))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        this.core.transfer.retry(&id_retry);
                                                        cx.notify();
                                                    })),
                                                )
                                            },
                                        )
                                })),
                        ),
                )
            })
            .child(
                div()
                    .id("transfer-dock-bar")
                    .flex()
                    .items_center()
                    .justify_between()
                    .px_4()
                    .h(px(32.))
                    .cursor_pointer()
                    .hover(|s| s.bg(theme::bg_hover()))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.transfer_open = !this.transfer_open;
                        cx.notify();
                    }))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .text_xs()
                            .text_color(theme::text_secondary())
                            .child(IconName::Download)
                            .child(self.t("传输队列", "Transfers")),
                    )
                    .child(div().text_xs().text_color(theme::text_muted()).child(summary)),
            )
    }
}

impl Render for MainView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let active_dev = self.current_device().cloned();

        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(theme::bg_shell())
            .text_color(theme::text_primary())
            // 顶栏
            .child(
                TitleBar::new().child(
                    div()
                        .flex()
                        .flex_1()
                        .items_center()
                        .justify_between()
                        .pr_2()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(
                                    div()
                                        .size(px(20.))
                                        .rounded_md()
                                        .bg(theme::accent_dark())
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .text_xs()
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(theme::bg_card())
                                        .child("H"),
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
                                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                    cx.stop_propagation();
                                })
                                .child(
                                    Button::new("open-settings-btn")
                                        .ghost()
                                        .xsmall()
                                        .icon(IconName::Settings)
                                        .label(self.t("设置", "Settings"))
                                        .on_click(|_, _, cx| {
                                            open_settings_window(cx);
                                        }),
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
