//! 独立原生设置窗口（零 WebView）：默认下载目录、语言、投屏分辨率/帧率/缩放、剪贴板开关、自定义参数与 ADB 状态。

use std::sync::Arc;

use gpui_kit::assets::IconName;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Sizable as _, TitleBar};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use hash_core::events::CoreEvent;
use hash_core::i18n::{error_text, Lang};
use hash_core::settings::store::{
    ALLOWED_MIRROR_MAX_FPS, ALLOWED_MIRROR_MAX_SIZES, DEFAULT_SCRCPY_ARGS,
};
use hash_core::settings::{MirrorWindowScale, SettingsAdb, SettingsData};
use hash_core::CoreContext;

use crate::app_state::HashGlobal;
use crate::theme;

pub struct SettingsView {
    core: Arc<CoreContext>,
    data: SettingsData,
    scrcpy_input: Entity<InputState>,
    notice: Option<String>,
    _event_task: Task<()>,
}

impl SettingsView {
    pub fn new(core: Arc<CoreContext>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let data = core
            .settings_snapshot()
            .unwrap_or_else(|_| SettingsData {
                download_dir: String::new(),
                default_download_dir: String::new(),
                app_version: core.app_version.clone(),
                adb: SettingsAdb::Checking,
                scrcpy_args: DEFAULT_SCRCPY_ARGS.to_string(),
                default_scrcpy_args: DEFAULT_SCRCPY_ARGS.to_string(),
                clipboard_ctrl_shortcuts: true,
                window_scale: MirrorWindowScale::Medium,
                mirror_max_size: 1920,
                mirror_max_fps: 60,
                language: "zh".to_string(),
            });

        let initial_args = data.scrcpy_args.clone();
        let scrcpy_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("--no-mouse-hover");
            s.set_value(initial_args, window, cx);
            s
        });

        window.on_window_should_close(cx, |_win, cx| {
            cx.global_mut::<HashGlobal>().settings_window = None;
            true
        });

        let mut rx = core.bus.subscribe();
        let event_task = cx.spawn(async move |this, cx| {
            loop {
                match rx.recv().await {
                    Ok(CoreEvent::SettingsChanged(snap)) => {
                        let _ = this.update(cx, |view, cx| {
                            view.data = snap;
                            cx.notify();
                        });
                    }
                    Ok(CoreEvent::DevicesChanged(batch)) => {
                        let adb = batch.adb.to_settings_adb();
                        let _ = this.update(cx, |view, cx| {
                            view.data.adb = adb;
                            cx.notify();
                        });
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                    _ => {}
                }
            }
        });

        Self {
            core,
            data,
            scrcpy_input,
            notice: None,
            _event_task: event_task,
        }
    }

    fn lang(&self) -> Lang {
        Lang::from_code(&self.data.language)
    }

    fn apply_and_emit<F>(&mut self, cx: &mut Context<Self>, mutate: F)
    where
        F: FnOnce(&mut hash_core::settings::SettingsStore) -> Result<(), &'static str>,
    {
        let res = {
            let Ok(mut store) = self.core.settings.lock() else {
                return;
            };
            mutate(&mut store)
        };
        match res {
            Ok(()) => {
                if let Ok(snap) = self.core.settings_snapshot() {
                    self.data = snap.clone();
                    self.core.emit_settings(snap);
                    self.notice = None;
                }
            }
            Err(code) => {
                self.notice = Some(error_text(self.lang(), code).to_string());
            }
        }
        cx.notify();
    }

    fn pick_download_dir(&mut self, cx: &mut Context<Self>) {
        let initial = self.data.download_dir.clone();
        let rt = self.core.rt.clone();
        cx.spawn(async move |this, cx| {
            let picked = rt
                .spawn(async move {
                    let mut dialog = rfd::AsyncFileDialog::new();
                    if !initial.is_empty() {
                        dialog = dialog.set_directory(initial);
                    }
                    dialog.pick_folder().await.map(|h| h.path().to_path_buf())
                })
                .await
                .ok()
                .flatten();
            if let Some(dir) = picked {
                let dir_str = dir.to_string_lossy().to_string();
                let _ = this.update(cx, |view, cx| {
                    view.apply_and_emit(cx, |s| s.set_download_dir(&dir_str).map(|_| ()));
                });
            }
        })
        .detach();
    }

    fn render_section_card(title: &str, body: impl IntoElement) -> Div {
        div()
            .flex()
            .flex_col()
            .gap_3()
            .p_4()
            .rounded_xl()
            .bg(theme::bg_card())
            .border_1()
            .border_color(theme::border_color())
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(theme::text_primary())
                    .child(title.to_string()),
            )
            .child(body)
    }
}

impl Render for SettingsView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let is_en = self.lang() == Lang::En;
        let t = |zh: &'static str, en: &'static str| if is_en { en } else { zh };

        let adb_label = match &self.data.adb {
            SettingsAdb::Ok {
                source,
                path,
                version,
            } => format!("{} ({}) · {}", version, source, path),
            SettingsAdb::Checking => t("正在检测 adb...", "Checking adb...").to_string(),
            SettingsAdb::Error { code } => error_text(self.lang(), code).to_string(),
        };

        let cur_scale = self.data.window_scale;
        let cur_max_size = self.data.mirror_max_size;
        let cur_max_fps = self.data.mirror_max_fps;
        let cur_ctrl = self.data.clipboard_ctrl_shortcuts;

        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(theme::bg_shell())
            .text_color(theme::text_primary())
            .child(
                TitleBar::new().child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(IconName::Settings)
                        .child(t("HASH · 设置", "HASH · Settings")),
                ),
            )
            .child(
                div()
                    .id("settings-scroll")
                    .flex_1()
                    .overflow_y_scroll()
                    .p_4()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .when_some(self.notice.clone(), |this, msg| {
                        this.child(
                            div()
                                .px_3()
                                .py_2()
                                .rounded_lg()
                                .bg(theme::danger_bg())
                                .border_1()
                                .border_color(theme::danger())
                                .text_xs()
                                .text_color(theme::danger())
                                .child(msg),
                        )
                    })
                    // 1) 下载目录
                    .child(Self::render_section_card(
                        t("默认下载路径", "Default Download Directory"),
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(
                                div()
                                    .px_3()
                                    .py_2()
                                    .rounded_lg()
                                    .bg(theme::bg_subtle())
                                    .border_1()
                                    .border_color(theme::border_color())
                                    .text_xs()
                                    .text_color(theme::text_secondary())
                                    .child(self.data.download_dir.clone()),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        Button::new("pick-dl-dir")
                                            .small()
                                            .primary()
                                            .label(t("更改目录", "Choose Folder"))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.pick_download_dir(cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("reset-dl-dir")
                                            .small()
                                            .label(t("恢复默认", "Reset Default"))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.apply_and_emit(cx, |s| {
                                                    s.reset_download_dir().map(|_| ())
                                                });
                                            })),
                                    ),
                            ),
                    ))
                    // 2) 语言
                    .child(Self::render_section_card(
                        t("界面语言", "Language"),
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                Button::new("lang-zh")
                                    .small()
                                    .when(!is_en, |b| b.primary())
                                    .label("简体中文")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.apply_and_emit(cx, |s| {
                                            s.set_language("zh").map(|_| ())
                                        });
                                    })),
                            )
                            .child(
                                Button::new("lang-en")
                                    .small()
                                    .when(is_en, |b| b.primary())
                                    .label("English")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.apply_and_emit(cx, |s| {
                                            s.set_language("en").map(|_| ())
                                        });
                                    })),
                            ),
                    ))
                    // 3) 投屏设置
                    .child(Self::render_section_card(
                        t("投屏设置", "Screen Mirroring"),
                        div()
                            .flex()
                            .flex_col()
                            .gap_3()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(theme::text_secondary())
                                            .child(t("默认窗口大小", "Window Scale")),
                                    )
                                    .child(div().flex().gap_1().children(
                                        [
                                            (MirrorWindowScale::Small, t("小 50%", "Small 50%")),
                                            (MirrorWindowScale::Medium, t("中 70%", "Medium 70%")),
                                            (MirrorWindowScale::Large, t("大 100%", "Large 100%")),
                                        ]
                                        .into_iter()
                                        .map(|(val, label)| {
                                            Button::new(format!("scale-{:?}", val))
                                                .xsmall()
                                                .when(cur_scale == val, |b| b.primary())
                                                .label(label)
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.apply_and_emit(cx, |s| {
                                                        s.set_window_scale(val).map(|_| ())
                                                    });
                                                }))
                                        }),
                                    )),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(theme::text_secondary())
                                            .child(t("最大分辨率", "Max Resolution")),
                                    )
                                    .child(div().flex().gap_1().children(
                                        ALLOWED_MIRROR_MAX_SIZES.iter().copied().map(|sz| {
                                            let lbl = if sz == 0 {
                                                t("原生", "Native").to_string()
                                            } else {
                                                format!("{}p", sz)
                                            };
                                            Button::new(format!("res-{}", sz))
                                                .xsmall()
                                                .when(cur_max_size == sz, |b| b.primary())
                                                .label(lbl)
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.apply_and_emit(cx, |s| {
                                                        s.set_mirror_max_size(sz).map(|_| ())
                                                    });
                                                }))
                                        }),
                                    )),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(theme::text_secondary())
                                            .child(t("最高帧率", "Max FPS")),
                                    )
                                    .child(div().flex().gap_1().children(
                                        ALLOWED_MIRROR_MAX_FPS.iter().copied().map(|fps| {
                                            let lbl = if fps == 0 {
                                                t("不限", "Auto").to_string()
                                            } else {
                                                format!("{} fps", fps)
                                            };
                                            Button::new(format!("fps-{}", fps))
                                                .xsmall()
                                                .when(cur_max_fps == fps, |b| b.primary())
                                                .label(lbl)
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.apply_and_emit(cx, |s| {
                                                        s.set_mirror_max_fps(fps).map(|_| ())
                                                    });
                                                }))
                                        }),
                                    )),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(theme::text_secondary())
                                            .child(t(
                                                "将 Ctrl+C / Ctrl+V 交给手机应用响应",
                                                "Forward Ctrl+C / Ctrl+V to Android apps",
                                            )),
                                    )
                                    .child(Switch::new("ctrl-clip-sw").checked(cur_ctrl).on_click(
                                        cx.listener(move |this, checked: &bool, _, cx| {
                                            let next = *checked;
                                            this.apply_and_emit(cx, |s| {
                                                s.set_clipboard_ctrl_shortcuts(next).map(|_| ())
                                            });
                                        }),
                                    )),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_2()
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(theme::text_secondary())
                                            .child(t("自定义 scrcpy 参数", "Custom scrcpy Args")),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .child(Input::new(&self.scrcpy_input).small()),
                                            )
                                            .child(
                                                Button::new("save-scrcpy")
                                                    .small()
                                                    .primary()
                                                    .label(t("保存", "Save"))
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        let raw = this
                                                            .scrcpy_input
                                                            .read(cx)
                                                            .value()
                                                            .to_string();
                                                        this.apply_and_emit(cx, |s| {
                                                            s.set_scrcpy_args(&raw).map(|_| ())
                                                        });
                                                    })),
                                            ),
                                    ),
                            ),
                    ))
                    // 4) 运行环境与版本
                    .child(Self::render_section_card(
                        t("运行环境", "Environment"),
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .text_xs()
                            .text_color(theme::text_secondary())
                            .child(format!("ADB: {}", adb_label))
                            .child(format!(
                                "HASH · v{} · Pure Rust GPUI (Zero WebView)",
                                self.data.app_version
                            )),
                    )),
            )
    }
}
