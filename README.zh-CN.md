# HASH

[English](README.md) | 中文

**100% 纯 Rust（GPUI GPU 原生渲染，零 WebView / 零 Electron / 零 Tauri）** 的跨平台 Android 文件管理与实时投屏桌面工具，原生支持 **Windows (DirectX 11)** 与 **macOS (Metal)**。

## 主要功能

- **多设备管理**：设备栏实时切换，支持总览批量操作视图。
- **文件管理与传输**：目录浏览、搜索、隐藏文件切换、增删改查、原生系统文件拖入上传、防重复下载、多任务传输队列。
- **原生内嵌投屏**：基于 `scrcpy` 的多设备独立投屏窗口，Windows 下原生 `HWND` 嵌入、`WM_SIZING` 无级零黑边等比例缩放、跨进程键盘焦点守护与侧边栏按键；macOS 下原生独立投屏窗口联动侧边控制条。
- **应用管理 & 截图录屏**：APK 提取与实时进度安装、应用启停/清数据/卸载、一键截图与录屏。
- **开箱即用**：随包内置 `adb` 与 `scrcpy`，无需额外安装 Android SDK 或 WebView 运行时。

## 快速开始

```bash
# 下载内置 adb 与 scrcpy（仅首次需要）
node scripts/fetch-platform-tools.mjs
node scripts/fetch-scrcpy.mjs

# 运行桌面应用
cargo run -p hash-app
```

## 构建与测试

```bash
cargo build --release -p hash-app   # 编译 Release 原生可执行文件
cargo test --workspace              # 运行全部 Rust 单元测试
```

## 架构说明

- `crates/hash-core`：零 UI / 零 WebView 的纯 Rust 核心引擎（ADB、设备会话、远程文件系统、传输队列、设置持久化、应用管理、批量任务、截图录屏、scrcpy 投屏与 Windows/macOS 原生窗口嵌入）。
- `crates/hash-app`：基于 `gpui` / `gpui-component` (`gpui-kit`) 的纯 Rust GPU 硬件加速原生界面。

## 许可证与致谢

- 本项目基于 [GNU General Public License v3.0 (GPL-3.0)](LICENSE) 协议开源。
- 随包集成 [scrcpy](https://github.com/Genymobile/scrcpy)（Apache-2.0）与 Android SDK Platform-Tools（`adb`，Apache-2.0）。
