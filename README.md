# HASH

English | [中文](README.zh-CN.md)

Cross-platform Android File Manager & Scrcpy Mirror built with **Tauri v2 + Rust + React**, supporting **macOS** and **Windows**.

## Features

- **Multi-Device Management**: Real-time device switching from the sidebar with an overview dashboard.
- **File Manager & Transfers**: Browse, search, rename, copy, move, delete, drag-and-drop upload/download, and queued batch transfers.
- **Embedded Screen Mirroring**: Independent scrcpy mirror windows per device with sidebar hardware keys, resolution cap, and FPS limit settings.
- **App Manager & Capture**: Extract/install APKs, launch/force-stop/clear-data/uninstall apps, and one-click screenshot or screen recording.
- **Out of the Box**: Bundles `adb` and `scrcpy` directly—no separate Android SDK installation required.

## Quick Start

```bash
npm ci
npm run fetch-platform-tools
npm run fetch-scrcpy
npm run tauri:dev
```

## Build & Test

```bash
npm run tauri:build   # Build the application bundle
npm test              # Run unit tests
npx tsc -b --force    # TypeScript type check
```

## License & Acknowledgements

- Licensed under the [GNU General Public License v3.0 (GPL-3.0)](LICENSE).
- Bundles [scrcpy](https://github.com/Genymobile/scrcpy) (Apache-2.0) and Android SDK Platform-Tools (`adb`, Apache-2.0).
