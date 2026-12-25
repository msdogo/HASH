import { invoke as tauriInvoke } from '@tauri-apps/api/core'
import { listen as tauriListen } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type {
  AppsDetailInput,
  AppsInstallInput,
  AppsListInput,
  AppsPackageInput,
  AppsPullApkInput,
  BatchInstallInput,
  BatchPushInput,
  BatchScreenshotInput,
  BatchShellInput,
  CaptureRecordStartInput,
  CaptureRecordStopInput,
  CaptureScreenshotInput,
  DeviceKeyeventInput,
  DevicePowerInput,
  DeviceRotateInput,
  DragOutInput,
  DshApi,
  FsBatchInput,
  FsListInput,
  FsMkdirInput,
  FsRemoveFactsInput,
  FsRemoveInput,
  FsRenameInput,
  LocalFileStatInput,
  LocalListInput,
  MirrorStartInput,
  MirrorStopInput,
  SettingsGetDeviceCwdInput,
  SettingsSetClipboardShortcutsInput,
  SettingsSetDeviceCwdInput,
  SettingsSetDownloadDirInput,
  SettingsSetLanguageInput,
  SettingsSetMirrorMaxFpsInput,
  SettingsSetMirrorMaxSizeInput,
  SettingsSetScrcpyArgsInput,
  SettingsSetWindowScaleInput,
  TransferEnqueueInput,
  TransferIdInput,
} from '@shared/api-contract'
import type { AppDetail, AppEntry, InstallProgress } from '@shared/apps'
import type { BatchRunData } from '@shared/batch'
import type { CaptureResult, RecordStarted } from '@shared/capture'
import type { DragOutFailure, DragOutProgress } from '@shared/drag'
import { toErrorCode } from '@shared/errors'
import type { FsOpData, FsRemoveFactsData, LocalFileStat, LocalListData } from '@shared/file-ops'
import type { MirrorDragFrame, MirrorEvent, MirrorSession, ScreenSize } from '@shared/mirror'
import type { SettingsData } from '@shared/settings'
import type { TransferSnapshot, TransferTask } from '@shared/transfer'
import type { DevicesChangedBatch, DevicesListData, FsListData, IpcResult } from '@shared/types'

/**
 * Tauri v2 Command 名称常量（与 src-tauri/src/ipc/mod.rs 的 #[tauri::command] 逐字对齐）。
 */
export const TAURI_CMD = {
  WINDOW_MINIMIZE: 'window_minimize',
  WINDOW_TOGGLE_MAXIMIZE: 'window_toggle_maximize',
  WINDOW_CLOSE: 'window_close',
  WINDOW_IS_MAXIMIZED: 'window_is_maximized',
  WINDOW_OPEN_SETTINGS: 'window_open_settings',

  DEVICES_LIST: 'devices_list',

  FS_LIST: 'fs_list',
  FS_MKDIR: 'fs_mkdir',
  FS_RENAME: 'fs_rename',
  FS_REMOVE_FACTS: 'fs_remove_facts',
  FS_REMOVE: 'fs_remove',
  FS_COPY: 'fs_copy',
  FS_MOVE: 'fs_move',

  LOCAL_LIST: 'local_list',
  LOCAL_PICK_ROOT: 'local_pick_root',
  LOCAL_FILE_STAT: 'local_file_stat',

  SETTINGS_GET: 'settings_get',
  SETTINGS_SET_DOWNLOAD_DIR: 'settings_set_download_dir',
  SETTINGS_PICK_DOWNLOAD_DIR: 'settings_pick_download_dir',
  SETTINGS_RESET_DOWNLOAD_DIR: 'settings_reset_download_dir',
  SETTINGS_SET_SCRCPY_ARGS: 'settings_set_scrcpy_args',
  SETTINGS_SET_CLIPBOARD_SHORTCUTS: 'settings_set_clipboard_shortcuts',
  SETTINGS_SET_WINDOW_SCALE: 'settings_set_window_scale',
  SETTINGS_SET_MIRROR_MAX_SIZE: 'settings_set_mirror_max_size',
  SETTINGS_SET_MIRROR_MAX_FPS: 'settings_set_mirror_max_fps',
  SETTINGS_SET_LANGUAGE: 'settings_set_language',
  SETTINGS_GET_DEVICE_CWD: 'settings_get_device_cwd',
  SETTINGS_SET_DEVICE_CWD: 'settings_set_device_cwd',

  TRANSFER_ENQUEUE: 'transfer_enqueue',
  TRANSFER_CANCEL: 'transfer_cancel',
  TRANSFER_RETRY: 'transfer_retry',
  TRANSFER_LIST: 'transfer_list',
  TRANSFER_CLEAR: 'transfer_clear',
  TRANSFER_PICK_FILES: 'transfer_pick_files',
  TRANSFER_BEGIN_DRAG_OUT: 'transfer_begin_drag_out',

  BATCH_SCREENSHOT: 'batch_screenshot',
  BATCH_INSTALL: 'batch_install',
  BATCH_PUSH: 'batch_push',
  BATCH_SHELL: 'batch_shell',
  BATCH_PICK_DIRECTORY: 'batch_pick_directory',
  BATCH_PICK_APK: 'batch_pick_apk',

  CAPTURE_SCREENSHOT: 'capture_screenshot',
  CAPTURE_RECORD_START: 'capture_record_start',
  CAPTURE_RECORD_STOP: 'capture_record_stop',

  APPS_LIST: 'apps_list',
  APPS_DETAIL: 'apps_detail',
  APPS_PULL_APK: 'apps_pull_apk',
  APPS_INSTALL: 'apps_install',
  APPS_FORCE_STOP: 'apps_force_stop',
  APPS_CLEAR_DATA: 'apps_clear_data',
  APPS_UNINSTALL: 'apps_uninstall',
  APPS_LAUNCH: 'apps_launch',
  APPS_PICK_APK: 'apps_pick_apk',

  DEVICE_KEYEVENT: 'device_keyevent',
  DEVICE_POWER: 'device_power',
  DEVICE_ROTATE: 'device_rotate',

  MIRROR_START: 'mirror_start',
  MIRROR_STOP: 'mirror_stop',
  MIRROR_LIST: 'mirror_list',
  MIRROR_RESET_SIZE: 'mirror_reset_size',
  MIRROR_PREPARE_ROTATION: 'mirror_prepare_rotation',
  MIRROR_CANCEL_ROTATION: 'mirror_cancel_rotation',
} as const

/**
 * Tauri v2 Event 名称常量（与 Electron 的 CH.* 事件通道名保持完全一致）。
 */
export const TAURI_EVENT = {
  WINDOW_MAXIMIZED_CHANGED: 'window:maximized-changed',
  DEVICES_CHANGED: 'devices:changed',
  SETTINGS_CHANGED: 'settings:changed',
  TRANSFER_CHANGED: 'transfer:changed',
  TRANSFER_DRAG_OUT_PROGRESS: 'transfer:drag-out-progress',
  TRANSFER_DRAG_OUT_FAILED: 'transfer:drag-out-failed',
  APPS_INSTALL_PROGRESS: 'apps:install-progress',
  MIRROR_CHANGED: 'mirror:changed',
  MIRROR_DRAG_FRAME: 'mirror:drag-frame',
} as const

/** Tauri 运行时依赖（注入式设计，便于在纯 node 的 Vitest 中做行为单测）。 */
export interface TauriBridgeDeps {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
  listen: <T>(event: string, handler: (payload: T) => void) => Promise<() => void>
}

async function safeInvoke<T>(
  deps: TauriBridgeDeps,
  cmd: string,
  payload?: unknown,
): Promise<IpcResult<T>> {
  try {
    const args = payload === undefined ? undefined : { payload }
    return await deps.invoke<IpcResult<T>>(cmd, args)
  } catch (err) {
    return { ok: false, error: toErrorCode(err) }
  }
}

/**
 * 把 Tauri 的异步 listen 包装成与 DshApi 一致的同步退订函数。
 *
 * 若调用方在 listen() Promise 尚未 resolve 时就退订（React StrictMode 常见），
 * disposed 标志会立刻屏蔽回调并在 resolve 后补调底层 unlisten，避免监听器泄漏。
 */
function subscribe<T>(
  deps: TauriBridgeDeps,
  event: string,
  callback: (payload: T) => void,
): () => void {
  let disposed = false
  let unlisten: (() => void) | null = null
  void deps
    .listen<T>(event, (payload) => {
      if (!disposed) callback(payload)
    })
    .then((fn) => {
      if (disposed) {
        fn()
      } else {
        unlisten = fn
      }
    })
    .catch(() => undefined)
  return () => {
    disposed = true
    if (unlisten !== null) {
      unlisten()
      unlisten = null
    }
  }
}

/**
 * 构造符合 DshApi 契约的 Tauri 桥接对象。
 * 返回类型标注 + 字面量 satisfies 双保险（与 electron/preload.ts 同一编译期守卫）。
 */
export function buildTauriApi(deps: TauriBridgeDeps): DshApi {
  return {
    app: {
      ping: (): string => 'pong',
    },
    window: {
      minimize: (): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.WINDOW_MINIMIZE),
      toggleMaximize: (): Promise<IpcResult<boolean>> =>
        safeInvoke<boolean>(deps, TAURI_CMD.WINDOW_TOGGLE_MAXIMIZE),
      close: (): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.WINDOW_CLOSE),
      isMaximized: (): Promise<IpcResult<boolean>> =>
        safeInvoke<boolean>(deps, TAURI_CMD.WINDOW_IS_MAXIMIZED),
      openSettings: (): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.WINDOW_OPEN_SETTINGS),
      onMaximizedChanged: (callback: (maximized: boolean) => void) =>
        subscribe<boolean>(deps, TAURI_EVENT.WINDOW_MAXIMIZED_CHANGED, callback),
    },
    devices: {
      list: (): Promise<IpcResult<DevicesListData>> =>
        safeInvoke<DevicesListData>(deps, TAURI_CMD.DEVICES_LIST),
      onChanged: (callback: (batch: DevicesChangedBatch) => void) =>
        subscribe<DevicesChangedBatch>(deps, TAURI_EVENT.DEVICES_CHANGED, callback),
    },
    fs: {
      list: (payload: FsListInput): Promise<IpcResult<FsListData>> =>
        safeInvoke<FsListData>(deps, TAURI_CMD.FS_LIST, payload),
      mkdir: (payload: FsMkdirInput): Promise<IpcResult<FsOpData>> =>
        safeInvoke<FsOpData>(deps, TAURI_CMD.FS_MKDIR, payload),
      rename: (payload: FsRenameInput): Promise<IpcResult<FsOpData>> =>
        safeInvoke<FsOpData>(deps, TAURI_CMD.FS_RENAME, payload),
      removeFacts: (payload: FsRemoveFactsInput): Promise<IpcResult<FsRemoveFactsData>> =>
        safeInvoke<FsRemoveFactsData>(deps, TAURI_CMD.FS_REMOVE_FACTS, payload),
      remove: (payload: FsRemoveInput): Promise<IpcResult<FsOpData>> =>
        safeInvoke<FsOpData>(deps, TAURI_CMD.FS_REMOVE, payload),
      copy: (payload: FsBatchInput): Promise<IpcResult<FsOpData>> =>
        safeInvoke<FsOpData>(deps, TAURI_CMD.FS_COPY, payload),
      move: (payload: FsBatchInput): Promise<IpcResult<FsOpData>> =>
        safeInvoke<FsOpData>(deps, TAURI_CMD.FS_MOVE, payload),
    },
    local: {
      list: (payload: LocalListInput): Promise<IpcResult<LocalListData>> =>
        safeInvoke<LocalListData>(deps, TAURI_CMD.LOCAL_LIST, payload),
      pickRoot: (): Promise<IpcResult<string>> =>
        safeInvoke<string>(deps, TAURI_CMD.LOCAL_PICK_ROOT),
      fileStat: (payload: LocalFileStatInput): Promise<IpcResult<LocalFileStat>> =>
        safeInvoke<LocalFileStat>(deps, TAURI_CMD.LOCAL_FILE_STAT, payload),
    },
    settings: {
      get: (): Promise<IpcResult<SettingsData>> =>
        safeInvoke<SettingsData>(deps, TAURI_CMD.SETTINGS_GET),
      setDownloadDir: (payload: SettingsSetDownloadDirInput): Promise<IpcResult<SettingsData>> =>
        safeInvoke<SettingsData>(deps, TAURI_CMD.SETTINGS_SET_DOWNLOAD_DIR, payload),
      pickDownloadDir: (): Promise<IpcResult<string>> =>
        safeInvoke<string>(deps, TAURI_CMD.SETTINGS_PICK_DOWNLOAD_DIR),
      resetDownloadDir: (): Promise<IpcResult<SettingsData>> =>
        safeInvoke<SettingsData>(deps, TAURI_CMD.SETTINGS_RESET_DOWNLOAD_DIR),
      setScrcpyArgs: (payload: SettingsSetScrcpyArgsInput): Promise<IpcResult<SettingsData>> =>
        safeInvoke<SettingsData>(deps, TAURI_CMD.SETTINGS_SET_SCRCPY_ARGS, payload),
      setClipboardCtrlShortcuts: (
        payload: SettingsSetClipboardShortcutsInput,
      ): Promise<IpcResult<SettingsData>> =>
        safeInvoke<SettingsData>(deps, TAURI_CMD.SETTINGS_SET_CLIPBOARD_SHORTCUTS, payload),
      setWindowScale: (payload: SettingsSetWindowScaleInput): Promise<IpcResult<SettingsData>> =>
        safeInvoke<SettingsData>(deps, TAURI_CMD.SETTINGS_SET_WINDOW_SCALE, payload),
      setMirrorMaxSize: (payload: SettingsSetMirrorMaxSizeInput): Promise<IpcResult<SettingsData>> =>
        safeInvoke<SettingsData>(deps, TAURI_CMD.SETTINGS_SET_MIRROR_MAX_SIZE, payload),
      setMirrorMaxFps: (payload: SettingsSetMirrorMaxFpsInput): Promise<IpcResult<SettingsData>> =>
        safeInvoke<SettingsData>(deps, TAURI_CMD.SETTINGS_SET_MIRROR_MAX_FPS, payload),
      setLanguage: (payload: SettingsSetLanguageInput): Promise<IpcResult<SettingsData>> =>
        safeInvoke<SettingsData>(deps, TAURI_CMD.SETTINGS_SET_LANGUAGE, payload),
      getDeviceCwd: (payload: SettingsGetDeviceCwdInput): Promise<IpcResult<string>> =>
        safeInvoke<string>(deps, TAURI_CMD.SETTINGS_GET_DEVICE_CWD, payload),
      setDeviceCwd: (payload: SettingsSetDeviceCwdInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.SETTINGS_SET_DEVICE_CWD, payload),
      onChanged: (callback: (data: SettingsData) => void) =>
        subscribe<SettingsData>(deps, TAURI_EVENT.SETTINGS_CHANGED, callback),
    },
    transfer: {
      enqueue: (payload: TransferEnqueueInput): Promise<IpcResult<TransferTask>> =>
        safeInvoke<TransferTask>(deps, TAURI_CMD.TRANSFER_ENQUEUE, payload),
      cancel: (payload: TransferIdInput): Promise<IpcResult<TransferTask>> =>
        safeInvoke<TransferTask>(deps, TAURI_CMD.TRANSFER_CANCEL, payload),
      retry: (payload: TransferIdInput): Promise<IpcResult<TransferTask>> =>
        safeInvoke<TransferTask>(deps, TAURI_CMD.TRANSFER_RETRY, payload),
      list: (): Promise<IpcResult<TransferSnapshot>> =>
        safeInvoke<TransferSnapshot>(deps, TAURI_CMD.TRANSFER_LIST),
      clear: (): Promise<IpcResult<TransferSnapshot>> =>
        safeInvoke<TransferSnapshot>(deps, TAURI_CMD.TRANSFER_CLEAR),
      pickFiles: (): Promise<IpcResult<string[]>> =>
        safeInvoke<string[]>(deps, TAURI_CMD.TRANSFER_PICK_FILES),
      onChanged: (callback: (snapshot: TransferSnapshot) => void) =>
        subscribe<TransferSnapshot>(deps, TAURI_EVENT.TRANSFER_CHANGED, callback),
      // Tauri v2 外部文件拖入由 webview 原生 onDragDropEvent 直接给路径列表；
      // DOM File 对象本身不携带磁盘路径，此处返回空串表示非 Electron 拖入对象。
      getPathForFile: (_file: unknown): string => '',
      beginDragOut: (payload: DragOutInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.TRANSFER_BEGIN_DRAG_OUT, payload),
      onDragOutProgress: (callback: (payload: DragOutProgress) => void) =>
        subscribe<DragOutProgress>(deps, TAURI_EVENT.TRANSFER_DRAG_OUT_PROGRESS, callback),
      onDragOutFailed: (callback: (payload: DragOutFailure) => void) =>
        subscribe<DragOutFailure>(deps, TAURI_EVENT.TRANSFER_DRAG_OUT_FAILED, callback),
    },
    batch: {
      screenshot: (payload: BatchScreenshotInput): Promise<IpcResult<BatchRunData>> =>
        safeInvoke<BatchRunData>(deps, TAURI_CMD.BATCH_SCREENSHOT, payload),
      install: (payload: BatchInstallInput): Promise<IpcResult<BatchRunData>> =>
        safeInvoke<BatchRunData>(deps, TAURI_CMD.BATCH_INSTALL, payload),
      push: (payload: BatchPushInput): Promise<IpcResult<BatchRunData>> =>
        safeInvoke<BatchRunData>(deps, TAURI_CMD.BATCH_PUSH, payload),
      shell: (payload: BatchShellInput): Promise<IpcResult<BatchRunData>> =>
        safeInvoke<BatchRunData>(deps, TAURI_CMD.BATCH_SHELL, payload),
      pickDirectory: (): Promise<IpcResult<string>> =>
        safeInvoke<string>(deps, TAURI_CMD.BATCH_PICK_DIRECTORY),
      pickApk: (): Promise<IpcResult<string>> =>
        safeInvoke<string>(deps, TAURI_CMD.BATCH_PICK_APK),
    },
    capture: {
      screenshot: (payload: CaptureScreenshotInput): Promise<IpcResult<CaptureResult>> =>
        safeInvoke<CaptureResult>(deps, TAURI_CMD.CAPTURE_SCREENSHOT, payload),
      recordStart: (payload: CaptureRecordStartInput): Promise<IpcResult<RecordStarted>> =>
        safeInvoke<RecordStarted>(deps, TAURI_CMD.CAPTURE_RECORD_START, payload),
      recordStop: (payload: CaptureRecordStopInput): Promise<IpcResult<CaptureResult>> =>
        safeInvoke<CaptureResult>(deps, TAURI_CMD.CAPTURE_RECORD_STOP, payload),
    },
    apps: {
      list: (payload: AppsListInput): Promise<IpcResult<AppEntry[]>> =>
        safeInvoke<AppEntry[]>(deps, TAURI_CMD.APPS_LIST, payload),
      detail: (payload: AppsDetailInput): Promise<IpcResult<AppDetail>> =>
        safeInvoke<AppDetail>(deps, TAURI_CMD.APPS_DETAIL, payload),
      pullApk: (
        payload: AppsPullApkInput,
      ): Promise<IpcResult<{ packageName: string; files: string[]; taskIds: string[] }>> =>
        safeInvoke<{ packageName: string; files: string[]; taskIds: string[] }>(
          deps,
          TAURI_CMD.APPS_PULL_APK,
          payload,
        ),
      install: (payload: AppsInstallInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.APPS_INSTALL, payload),
      forceStop: (payload: AppsPackageInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.APPS_FORCE_STOP, payload),
      clearData: (payload: AppsPackageInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.APPS_CLEAR_DATA, payload),
      uninstall: (payload: AppsPackageInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.APPS_UNINSTALL, payload),
      launch: (payload: AppsPackageInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.APPS_LAUNCH, payload),
      pickApk: (): Promise<IpcResult<string>> =>
        safeInvoke<string>(deps, TAURI_CMD.APPS_PICK_APK),
      onInstallProgress: (callback: (payload: InstallProgress) => void) =>
        subscribe<InstallProgress>(deps, TAURI_EVENT.APPS_INSTALL_PROGRESS, callback),
    },
    device: {
      pressKey: (payload: DeviceKeyeventInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.DEVICE_KEYEVENT, payload),
      power: (payload: DevicePowerInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.DEVICE_POWER, payload),
      rotate: (payload: DeviceRotateInput): Promise<IpcResult<ScreenSize>> =>
        safeInvoke<ScreenSize>(deps, TAURI_CMD.DEVICE_ROTATE, payload),
    },
    mirror: {
      start: (payload: MirrorStartInput): Promise<IpcResult<MirrorSession>> =>
        safeInvoke<MirrorSession>(deps, TAURI_CMD.MIRROR_START, payload),
      stop: (payload: MirrorStopInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.MIRROR_STOP, payload),
      list: (): Promise<IpcResult<MirrorSession[]>> =>
        safeInvoke<MirrorSession[]>(deps, TAURI_CMD.MIRROR_LIST),
      resetSize: (payload: MirrorStopInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.MIRROR_RESET_SIZE, payload),
      prepareRotation: (payload: MirrorStopInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.MIRROR_PREPARE_ROTATION, payload),
      cancelRotation: (payload: MirrorStopInput): Promise<IpcResult<void>> =>
        safeInvoke<void>(deps, TAURI_CMD.MIRROR_CANCEL_ROTATION, payload),
      onChanged: (callback: (event: MirrorEvent) => void) =>
        subscribe<MirrorEvent>(deps, TAURI_EVENT.MIRROR_CHANGED, callback),
      onDragFrame: (callback: (frame: MirrorDragFrame) => void) =>
        subscribe<MirrorDragFrame>(deps, TAURI_EVENT.MIRROR_DRAG_FRAME, callback),
    },
  } satisfies DshApi
}

/** 当前是否运行在 Tauri v2 WebView 中。 */
export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/** 若处于 Tauri 运行时且尚未挂载 window.api，则立即挂载 Tauri 桥接实现。 */
export function installTauriApiIfNeeded(): boolean {
  if (!isTauriRuntime()) return false
  const target = window as unknown as { api?: DshApi }
  if (target.api !== undefined) return false
  target.api = buildTauriApi({
    invoke: (cmd, args) => tauriInvoke(cmd, args),
    listen: (event, handler) =>
      tauriListen(event, (ev) => {
        handler(ev.payload as never)
      }),
  })
  return true
}

/**
 * 订阅 Tauri v2 原生文件拖入事件（Windows 资源管理器 / macOS Finder → 当前窗口）。
 * Electron 环境下为空操作（Electron 继续走 DOM onDrop + webUtils.getPathForFile）。
 */
export function subscribeTauriFileDrop(onDropPaths: (paths: string[]) => void): () => void {
  if (!isTauriRuntime()) return () => undefined
  let disposed = false
  let unlisten: (() => void) | null = null
  void getCurrentWebview()
    .onDragDropEvent((event) => {
      if (disposed) return
      if (event.payload.type === 'drop' && event.payload.paths.length > 0) {
        onDropPaths(event.payload.paths)
      }
    })
    .then((fn) => {
      if (disposed) {
        fn()
      } else {
        unlisten = fn
      }
    })
    .catch(() => undefined)
  return () => {
    disposed = true
    if (unlisten !== null) {
      unlisten()
      unlisten = null
    }
  }
}
