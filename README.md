# HASH

English | [中文](README.zh-CN.md)

A **100% Pure-Rust (GPUI GPU-accelerated, Zero WebView / Zero Electron / Zero Tauri)** cross-platform Android File Manager & Scrcpy Mirror desktop application, supporting **Windows (DirectX 11)** and **macOS (Metal)**.

## Features

- **Multi-Device Management**: Real-time device switching from the sidebar with a multi-device batch overview dashboard.
- **File Manager & Transfers**: Browse, search, toggle hidden files, rename, copy, move, delete, native OS drag-and-drop upload, duplicate-checked downloads, and queued batch transfers.
- **Native Embedded Screen Mirroring**: Independent `scrcpy` mirror windows per device with sidebar hardware keys, stepless zero-black-bar aspect-locked resizing on Windows (`WM_SIZING` + `SetParent`), cross-process keyboard focus handoff, resolution cap, and FPS limit settings.
- **App Manager & Capture**: Extract/install APKs with live progress, launch/force-stop/clear-data/uninstall apps, and one-click screenshot or screen recording.
- **Out of the Box**: Bundles `adb` and `scrcpy` directly—no Android SDK, Node.js runtime, or WebView runtime required.

## Quick Start

```bash
# Download bundled adb and scrcpy (first time only)
node scripts/fetch-platform-tools.mjs
node scripts/fetch-scrcpy.mjs

# Run the native desktop app
cargo run -p hash-app
```

## Build & Test

```bash
cargo build --release -p hash-app   # Build release native binary
cargo test --workspace              # Run all Rust unit tests
```

## Architecture

- `crates/hash-core`: Headless, WebView-free pure-Rust core engine (ADB, device sessions, remote FS, transfers, settings, apps, batch runner, capture, and scrcpy mirror embedding).
- `crates/hash-app`: Pure-Rust GPU-accelerated native desktop UI powered by `gpui` / `gpui-component` (`gpui-kit`).

## License & Acknowledgements

- Licensed under the [GNU General Public License v3.0 (GPL-3.0)](LICENSE).
- Bundles [scrcpy](https://github.com/Genymobile/scrcpy) (Apache-2.0) and Android SDK Platform-Tools (`adb`, Apache-2.0).
