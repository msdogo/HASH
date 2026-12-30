//! 独立原生投屏窗口（零 WebView）：
//! - Windows：通过 `HasWindowHandle` 拿到 GPUI 窗口原生 `HWND`，安装 `WM_SIZING` 无级等比例锁 +
//!   `SetParent` 嵌入 `scrcpy` + 跨进程键盘焦点交接 + SDL3 修饰键防卡死；
//! - macOS：原生 `scrcpy` 独立窗口配合精巧 GPUI 侧边控制栏。

use std::sync::Arc;

use gpui_kit::assets::IconName;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Disableable as _, Sizable as _, TitleBar};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use hash_core::device::{DeviceKey, DevicePowerAction};
use hash_core::events::CoreEvent;
use hash_core::i18n::{error_text, Lang};
use hash_core::mirror::args::{HEADER_HEIGHT, SIDEBAR_WIDTH};
use hash_core::mirror::{MirrorEvent, MirrorSession};
use hash_core::CoreContext;

#[cfg(target_os = "windows")]
use raw_window_handle::{HasWindowHandle as _, RawWindowHandle};

use crate::app_state::HashGlobal;
use crate::theme;

pub struct MirrorView {
    core: Arc<CoreContext>,
    session: MirrorSession,
    busy: bool,
    pending_power: Option<DevicePowerAction>,
    notice: Option<String>,
    lang: Lang,
    _event_task: Task<()>,
}

impl MirrorView {
    pub fn new(
        core: Arc<CoreContext>,
        session: MirrorSession,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let lang = core
            .settings
            .lock()
            .map(|s| Lang::from_code(&s.get_language()))
            .unwrap_or(Lang::Zh);

        let serial = session.serial.clone();

        // Windows：先拿到嵌入子窗原子句柄，以便关闭窗口前同步解绑，防止跨进程 WM_DESTROY 阻塞 SDL3
        #[cfg(target_os = "windows")]
        let child_hwnd_for_close: Option<Arc<std::sync::atomic::AtomicIsize>> = {
            if let Ok(handle) = window.window_handle() {
                if let RawWindowHandle::Win32(win32) = handle.as_raw() {
                    let host_hwnd = win32.hwnd.get();
                    crate::tray_win::apply_window_icon(host_hwnd);
                    let scale = window.scale_factor() as f64;
                    let core_embed = Arc::clone(&core);
                    let serial_embed = serial.clone();
                    let handles = core_embed
                        .rt
                        .block_on(core_embed.mirror.session_handles(&serial_embed));
                    let child_for_close = if let Some((vs_arc, child_arc)) = handles {
                        hash_core::mirror::embed_win::install_aspect_lock(
                            host_hwnd,
                            vs_arc,
                            Arc::clone(&child_arc),
                        );
                        Some(child_arc)
                    } else {
                        None
                    };
                    let rt_embed = core_embed.rt.clone();
                    rt_embed.spawn(async move {
                        core_embed
                            .mirror
                            .attach_windows_host(&serial_embed, host_hwnd, scale)
                            .await;
                    });
                    child_for_close
                } else {
                    None
                }
            } else {
                None
            }
        };

        // 关闭投屏窗口即自动结束对应设备的 scrcpy 进程
        let core_close = Arc::clone(&core);
        let serial_close = serial.clone();
        window.on_window_should_close(cx, move |_win, cx| {
            #[cfg(target_os = "windows")]
            if let Some(ref child_arc) = child_hwnd_for_close {
                let h = child_arc.swap(0, std::sync::atomic::Ordering::SeqCst);
                if h != 0 {
                    hash_core::mirror::embed_win::detach_child(h);
                }
            }
            cx.global_mut::<HashGlobal>()
                .mirror_windows
                .remove(&serial_close);
            let core_stop = Arc::clone(&core_close);
            let s = serial_close.clone();
            core_close.rt.spawn(async move {
                core_stop.mirror.stop(&s).await;
            });
            true
        });

        let mut rx = core.bus.subscribe();
        let serial_ev = serial.clone();
        let event_task = cx.spawn(async move |this, cx| {
            loop {
                match rx.recv().await {
                    Ok(CoreEvent::MirrorChanged(MirrorEvent::Failed { serial, code }))
                        if serial == serial_ev =>
                    {
                        let _ = this.update(cx, |view, cx| {
                            view.notice = Some(error_text(view.lang, &code).to_string());
                            cx.notify();
                        });
                    }
                    Ok(CoreEvent::SettingsChanged(snap)) => {
                        let _ = this.update(cx, |view, cx| {
                            view.lang = Lang::from_code(&snap.language);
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
            session,
            busy: false,
            pending_power: None,
            notice: None,
            lang,
            _event_task: event_task,
        }
    }

    fn press_key(&mut self, key: DeviceKey, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.pending_power = None;
        cx.notify();
        let core = Arc::clone(&self.core);
        let serial = self.session.serial.clone();
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.keys.press(&serial, key).await })
                .await
                .unwrap_or(Err(hash_core::error::E_OP_FAILED));
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                if let Err(code) = res {
                    view.notice = Some(error_text(view.lang, code).to_string());
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn trigger_power(&mut self, action: DevicePowerAction, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        // 二次点击安全确认（避免误触关机/重启）
        if self.pending_power != Some(action) {
            self.pending_power = Some(action);
            self.notice = Some(match (self.lang, action) {
                (Lang::Zh, DevicePowerAction::Shutdown) => "再次点击关机按钮以确认关机".into(),
                (Lang::Zh, DevicePowerAction::Reboot) => "再次点击重启按钮以确认重启".into(),
                (Lang::En, DevicePowerAction::Shutdown) => "Click Shutdown again to confirm".into(),
                (Lang::En, DevicePowerAction::Reboot) => "Click Reboot again to confirm".into(),
            });
            cx.notify();
            return;
        }
        self.pending_power = None;
        self.busy = true;
        cx.notify();
        let core = Arc::clone(&self.core);
        let serial = self.session.serial.clone();
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move { core.keys.power_action(&serial, action).await })
                .await
                .unwrap_or(Err(hash_core::error::E_OP_FAILED));
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                view.notice = res.err().map(|c| error_text(view.lang, c).to_string());
                cx.notify();
            });
        })
        .detach();
    }

    fn rotate_device(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.pending_power = None;
        cx.notify();
        let core = Arc::clone(&self.core);
        let serial = self.session.serial.clone();
        let scale = window.scale_factor() as f64;
        let rt = core.rt.clone();
        cx.spawn(async move |this, cx| {
            let res = rt
                .spawn(async move {
                    core.mirror.prepare_rotation(&serial).await;
                    match core.rotation.rotate(&serial).await {
                        Ok(screen) => {
                            core.mirror
                                .apply_rotated_screen(&serial, screen, scale)
                                .await;
                            Ok(screen)
                        }
                        Err(code) => {
                            core.mirror.cancel_rotation(&serial).await;
                            Err(code)
                        }
                    }
                })
                .await
                .unwrap_or(Err(hash_core::error::E_OP_FAILED));
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                if let Err(code) = res {
                    view.notice = Some(error_text(view.lang, code).to_string());
                } else {
                    view.notice = None;
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn reset_window_size(&mut self, window: &mut Window, _cx: &mut Context<Self>) {
        let core = Arc::clone(&self.core);
        let serial = self.session.serial.clone();
        let scale = window.scale_factor() as f64;
        let rt = core.rt.clone();
        rt.spawn(async move {
            core.mirror.reset_window_size(&serial, scale).await;
        });
    }

    fn sidebar_btn(
        id: &'static str,
        icon: IconName,
        danger: bool,
        disabled: bool,
        on_click: impl Fn(&mut Self, &ClickEvent, &mut Window, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) -> Button {
        Button::new(id)
            .ghost()
            .small()
            .icon(icon)
            .when(danger, |b| b.danger())
            .disabled(disabled)
            .on_click(cx.listener(on_click))
    }
}

impl Render for MirrorView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let is_en = self.lang == Lang::En;
        let running_text = if is_en { "Mirroring" } else { "投屏中" };
        let waiting_text = if cfg!(target_os = "windows") {
            if is_en {
                "Waiting for device video..."
            } else {
                "正在等待设备画面出现..."
            }
        } else if is_en {
            "Video is shown in the scrcpy window"
        } else {
            "画面在独立 scrcpy 窗口中显示"
        };

        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(theme::bg_shell())
            .child(
                TitleBar::new().h(px(HEADER_HEIGHT as f32)).child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .w_full()
                        .pr_1()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .text_xs()
                                .child(div().size(px(8.)).rounded_full().bg(theme::emerald()))
                                .child(
                                    div()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(theme::text_primary())
                                        .child(self.session.title.clone()),
                                )
                                .child(div().text_color(theme::text_muted()).child(running_text)),
                        )
                        .when(cfg!(target_os = "windows"), |hdr| {
                            hdr.child(
                                div()
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                        cx.stop_propagation();
                                    })
                                    .child(
                                        Button::new("m-reset-size")
                                            .ghost()
                                            .xsmall()
                                            .icon(IconName::RotateCcw)
                                            .on_click(cx.listener(|this, _, win, cx| {
                                                this.reset_window_size(win, cx);
                                            })),
                                    ),
                            )
                        }),
                ),
            )
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    // 左侧深色画面舞台（Windows 下原生 scrcpy HWND 严丝合缝嵌于此区域）
                    .child(
                        div()
                            .flex_1()
                            .flex()
                            .items_center()
                            .justify_center()
                            .bg(theme::mirror_stage())
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(theme::text_muted())
                                    .px_4()
                                    .child(self.notice.clone().unwrap_or_else(|| waiting_text.into())),
                            ),
                    )
                    // 右侧 56px 固定控制条（与 SIDEBAR_WIDTH 严格一致）
                    .child(
                        div()
                            .w(px(SIDEBAR_WIDTH as f32))
                            .flex_shrink_0()
                            .flex()
                            .flex_col()
                            .items_center()
                            .gap_1()
                            .py_2()
                            .bg(theme::bg_shell())
                            .border_l_1()
                            .border_color(theme::border_color())
                            .child(Self::sidebar_btn(
                                "m-rotate",
                                IconName::RotateCw,
                                false,
                                self.busy,
                                |this, _, win, cx| this.rotate_device(win, cx),
                                cx,
                            ))
                            .child(div().my_1().h(px(1.)).w(px(24.)).bg(theme::border_color()))
                            .child(Self::sidebar_btn(
                                "m-back",
                                IconName::ArrowLeft,
                                false,
                                self.busy,
                                |this, _, _, cx| this.press_key(DeviceKey::Back, cx),
                                cx,
                            ))
                            .child(Self::sidebar_btn(
                                "m-home",
                                IconName::House,
                                false,
                                self.busy,
                                |this, _, _, cx| this.press_key(DeviceKey::Home, cx),
                                cx,
                            ))
                            .child(Self::sidebar_btn(
                                "m-recents",
                                IconName::Layers,
                                false,
                                self.busy,
                                |this, _, _, cx| this.press_key(DeviceKey::Recents, cx),
                                cx,
                            ))
                            .child(Self::sidebar_btn(
                                "m-voldown",
                                IconName::Volume1,
                                false,
                                self.busy,
                                |this, _, _, cx| this.press_key(DeviceKey::VolumeDown, cx),
                                cx,
                            ))
                            .child(Self::sidebar_btn(
                                "m-volup",
                                IconName::Volume2,
                                false,
                                self.busy,
                                |this, _, _, cx| this.press_key(DeviceKey::VolumeUp, cx),
                                cx,
                            ))
                            .child(div().my_1().h(px(1.)).w(px(24.)).bg(theme::border_color()))
                            .child(Self::sidebar_btn(
                                "m-power",
                                IconName::Power,
                                false,
                                self.busy,
                                |this, _, _, cx| this.press_key(DeviceKey::Power, cx),
                                cx,
                            ))
                            .child(Self::sidebar_btn(
                                "m-shutdown",
                                IconName::PowerOff,
                                true,
                                self.busy,
                                |this, _, _, cx| this.trigger_power(DevicePowerAction::Shutdown, cx),
                                cx,
                            ))
                            .child(Self::sidebar_btn(
                                "m-reboot",
                                IconName::RefreshCw,
                                true,
                                self.busy,
                                |this, _, _, cx| this.trigger_power(DevicePowerAction::Reboot, cx),
                                cx,
                            )),
                    ),
            )
    }
}
