import type { SettingsController } from '../electron/ipc/handlers'
import type { SettingsData } from '../src/shared/settings'
import {
  DEFAULT_CLIPBOARD_CTRL_SHORTCUTS,
  DEFAULT_MIRROR_WINDOW_SCALE,
  DEFAULT_SCRCPY_ARGS,
  type MirrorWindowScale,
} from '../src/shared/mirror'

/**
 * 假设置控制器：只为满足 HandlerDeps。
 *
 * 与 tests/fake-batch.ts / fake-drag.ts 同一手法 —— 它**不实现任何业务规则**：
 * 「坏值降级」「绝对路径 + 目录存在性校验」那部分是被测对象
 * （electron/settings/store.ts，由 tests/settings-store.test.ts 用临时目录真读写断言）。
 * 这里只让 IPC 层的用例能跑起来：四个方法返回可预测的值，且记录调用。
 *
 * 单独一个文件而不是每个测试各写一份空壳：五处手写的空壳会在 SettingsController
 * 加方法时同时编译失败，而它们各自只需要「补一个返回值」这种机械修改。
 */
export function fakeSettings(over: {
  downloadDir?: string
  defaultDownloadDir?: string
  /** R9：预置的设备目录记录（serial → cwd）。 */
  deviceCwds?: Record<string, string>
  /** 写入时抛出的错误码（模拟非法路径 / 目录不存在）。 */
  setError?: string
  resetError?: string
  /**
   * 应用版本号（R7）。
   *
   * 缺省值刻意**不是** package.json 的真实版本（0.1.0）：用例要能证明
   * 「版本是控制器透传的」，若默认值恰好等于真实版本，实现里写死成真实版本也能过。
   */
  appVersion?: string
  /** 自定义投屏参数（缺省是空串：只用内置参数）。 */
  scrcpyArgs?: string
  /** 默认参数（缺省与生产一致，用真实的 DEFAULT_SCRCPY_ARGS）。 */
  defaultScrcpyArgs?: string
  /** 剪贴板快捷键开关（缺省 = 生产默认值，开着）。 */
  clipboardCtrlShortcuts?: boolean
  /** 投屏窗口大小档位（缺省 = 生产默认值，中档）。 */
  windowScale?: MirrorWindowScale
} = {}): SettingsController & { calls: Array<{ method: string; args: unknown[] }> } {
  const calls: Array<{ method: string; args: unknown[] }> = []
  // R9：设备目录表（fake 只做「存进去读出来」，不做校验 —— 校验是存储层的被测对象）
  const deviceCwds: Record<string, string> = { ...(over.deviceCwds ?? {}) }
  let current = over.downloadDir ?? 'C:/Users/me/Downloads'
  const defaultDir = over.defaultDownloadDir ?? 'C:/Users/me/Downloads'
  const appVersion = over.appVersion ?? '9.9.9-fixture'
  const defaultScrcpyArgs = over.defaultScrcpyArgs ?? DEFAULT_SCRCPY_ARGS
  let scrcpyArgs = over.scrcpyArgs ?? defaultScrcpyArgs
  let clipboardCtrlShortcuts = over.clipboardCtrlShortcuts ?? DEFAULT_CLIPBOARD_CTRL_SHORTCUTS
  let windowScale = over.windowScale ?? DEFAULT_MIRROR_WINDOW_SCALE
  return {
    calls,
    getAppVersion: () => { calls.push({ method: 'getAppVersion', args: [] }); return appVersion },
    getDownloadDir: () => { calls.push({ method: 'getDownloadDir', args: [] }); return current },
    getDefaultDownloadDir: () => defaultDir,
    setDownloadDir: (dir) => {
      calls.push({ method: 'setDownloadDir', args: [dir] })
      if (over.setError !== undefined) throw new Error(over.setError)
      current = dir
      return dir
    },
    resetDownloadDir: () => {
      calls.push({ method: 'resetDownloadDir', args: [] })
      if (over.resetError !== undefined) throw new Error(over.resetError)
      current = defaultDir
      return defaultDir
    },
    getDeviceCwd: (serial) => {
      calls.push({ method: 'getDeviceCwd', args: [serial] })
      return deviceCwds[serial]
    },
    setDeviceCwd: (serial, cwd) => {
      calls.push({ method: 'setDeviceCwd', args: [serial, cwd] })
      deviceCwds[serial] = cwd
    },
    getScrcpyArgs: () => {
      calls.push({ method: 'getScrcpyArgs', args: [] })
      return scrcpyArgs
    },
    getDefaultScrcpyArgs: () => defaultScrcpyArgs,
    setScrcpyArgs: (raw) => {
      calls.push({ method: 'setScrcpyArgs', args: [raw] })
      scrcpyArgs = raw.trim()
      return scrcpyArgs
    },
    resetScrcpyArgs: () => {
      calls.push({ method: 'resetScrcpyArgs', args: [] })
      scrcpyArgs = defaultScrcpyArgs
      return scrcpyArgs
    },
    getClipboardCtrlShortcuts: () => {
      calls.push({ method: 'getClipboardCtrlShortcuts', args: [] })
      return clipboardCtrlShortcuts
    },
    setClipboardCtrlShortcuts: (enabled) => {
      calls.push({ method: 'setClipboardCtrlShortcuts', args: [enabled] })
      clipboardCtrlShortcuts = enabled
      return enabled
    },
    getWindowScale: () => {
      calls.push({ method: 'getWindowScale', args: [] })
      return windowScale
    },
    setWindowScale: (scale) => {
      calls.push({ method: 'setWindowScale', args: [scale] })
      windowScale = scale
      return scale
    },
  }
}

/** 一份可预期的设置快照（默认实现下 get / set / reset 都会返回它）。 */
export function fakeSettingsData(over: Partial<SettingsData> = {}): SettingsData {
  return {
    downloadDir: 'C:/Users/me/Downloads',
    defaultDownloadDir: 'C:/Users/me/Downloads',
    appVersion: '9.9.9-fixture',
    adb: { state: 'ok', source: 'path', path: 'C:/platform-tools/adb.exe', version: '1.0.41' },
    scrcpyArgs: DEFAULT_SCRCPY_ARGS,
    defaultScrcpyArgs: DEFAULT_SCRCPY_ARGS,
    clipboardCtrlShortcuts: DEFAULT_CLIPBOARD_CTRL_SHORTCUTS,
    windowScale: DEFAULT_MIRROR_WINDOW_SCALE,
    ...over,
  }
}
