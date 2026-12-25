# HASH

[English](README.md) | 中文

基于 **Tauri v2 + Rust + React** 的跨平台 Android 文件管理与实时投屏桌面工具，支持 **macOS** 与 **Windows**。

## 主要功能

- **多设备管理**：设备栏实时切换，支持总览视图。
- **文件管理与传输**：目录浏览、搜索、增删改查、拖拽上传/下载、多任务传输队列。
- **内嵌投屏**：基于 scrcpy 的多设备独立投屏窗口，支持侧边栏按键、分辨率与帧率上限配置。
- **应用管理 & 截图录屏**：APK 提取与安装、应用启停/卸载、一键截图与录屏。
- **开箱即用**：随包内置 `adb` 与 `scrcpy`，无需额外安装 Android SDK。

## 快速开始

```bash
npm ci
npm run fetch-platform-tools
npm run fetch-scrcpy
npm run tauri:dev
```

## 构建与测试

```bash
npm run tauri:build   # 打包应用
npm test              # 运行单元测试
npx tsc -b --force    # TypeScript 类型检查
```

## 许可证与致谢

- 本项目基于 [GNU General Public License v3.0 (GPL-3.0)](LICENSE) 协议开源。
- 随包集成 [scrcpy](https://github.com/Genymobile/scrcpy)（Apache-2.0）与 Android SDK Platform-Tools（`adb`，Apache-2.0）。
