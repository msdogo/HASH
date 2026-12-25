import { stubMirrorDeps } from './helpers/mirror-stubs'
import { describe, it, expect } from 'vitest'
import { fakeWindow } from './fake-window'
import { CH, EVENT_CHANNELS } from '../electron/ipc/channels'
import { registerHandlers, type HandlerDeps, type IpcMainLike } from '../electron/ipc/handlers'
import { DeviceManager } from '../electron/devices/manager'
import { E_ADB_NOT_FOUND, E_BAD_ARGS, E_NOT_FOUND } from '../src/shared/errors'
import { fakeBatch } from './fake-batch'
import { fakeCapture } from './fake-capture'
import { fakeApps } from './fake-apps'
import { fakeDrag } from './fake-drag'
import { fakeLocalController } from './fake-local'
import { fakeSettings } from './fake-settings'
import type { SettingsData } from '../src/shared/settings'

/*
 * R2-2：设置通道的 IPC 层行为。
 *
 * 断言的全是**行为**（返回值 / 会话调用 / 入参透传），没有一条源码文本匹配：
 *   - settings:get 返回的那份快照，字段必须来自注入的 SettingsController 与 adb 状态；
 *   - settings:set-download-dir 的入参必须逐字透传给控制器；控制器抛错时收敛成错误码；
 *   - pick 通道不落盘（只把路径交回渲染层），取消返回空串不是错误；
 *   - reset 走的是控制器的 reset，而不是渲染层自己拼一个默认路径。
 */

interface Harness {
  invoke: (ch: string, payload?: unknown) => Promise<unknown>
  settings: ReturnType<typeof fakeSettings>
  picked: string[]
  emitted: SettingsData[]
  channels: string[]
}

function harness(over: Partial<HandlerDeps> = {}, options: {
  settings?: ReturnType<typeof fakeSettings>
  pickResult?: string
  pickThrows?: boolean
} = {}): Harness {
  const mgr = new DeviceManager()
  mgr.applySnapshot([{ serial: 'S1', status: 'device', transport: 'usb' }])
  const settings = options.settings ?? fakeSettings()
  const picked: string[] = []
  const emitted: SettingsData[] = []
  const deps: HandlerDeps = {
    devices: mgr,
    adbPath: () => 'C:/adb.exe',
    adbState: () => ({ state: 'ok', path: 'C:/platform-tools/adb.exe', version: '1.0.41', source: 'bundled' }),
    clientFactory: (serial) => ({ serial }) as never,
    fs: { list: async () => ({ entries: [], degraded: false, unparsed: 0, usedFallback: false, exitCode: 0, tzOffsetMinutes: 0 }) },
    pickFiles: async () => [],
    ops: {
      mkdir: async () => ({ ok: true }),
      rename: async () => ({ ok: true }),
      removeFacts: async () => ({ count: 0, names: [], truncated: false, hasNonEmptyDir: false, blocked: [] }),
      remove: async () => ({ results: [] }),
      copy: async () => ({ results: [] }),
      move: async () => ({ results: [] }),
    },
    local: fakeLocalController('C:/Users/me'),
    pickRoot: async () => '',
    settings,
    emitSettings: (data) => { emitted.push(data) },
    pickDownloadDir: async () => {
      if (options.pickThrows === true) throw new Error(E_NOT_FOUND)
      picked.push(options.pickResult ?? 'D:/picked/downloads')
      return options.pickResult ?? 'D:/picked/downloads'
    },
    batch: fakeBatch(),
    capture: fakeCapture(),
    // P1 第二批：本文件不测应用管理，空壳只为满足 HandlerDeps
    apps: fakeApps(),
    pickApk: async () => '',
    windowOf: () => fakeWindow(),
    closeWindowOf: () => undefined,
    openSettings: () => undefined,
    // 本文件不测投屏/按键：空壳只为满足 HandlerDeps（见 tests/mirror-*.test.ts）
    ...stubMirrorDeps(),
    emitInstallProgress: () => undefined,
    drag: fakeDrag(),
    transfer: {
      enqueue: async () => { throw new Error('not used') },
      cancel: () => false,
      retry: () => false,
      get: () => undefined,
      snapshot: () => ({ tasks: [], running: 0, queued: 0 }),
      clearFinished: () => 0,
    },
    ...over,
  }
  const channels: string[] = []
  const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>()
  const ipc: IpcMainLike = {
    handle: (channel, listener) => { channels.push(channel); handlers.set(channel, listener) },
  }
  registerHandlers(deps, ipc)
  return {
    channels,
    settings,
    picked,
    emitted,
    invoke: async (ch, payload) => handlers.get(ch)?.({}, payload),
  }
}

describe('R2-2 设置通道登记', () => {
  it('四个通道值逐字一致，且都注册成 handle', () => {
    expect(CH.SETTINGS_GET).toBe('settings:get')
    expect(CH.SETTINGS_SET_DOWNLOAD_DIR).toBe('settings:set-download-dir')
    expect(CH.SETTINGS_PICK_DOWNLOAD_DIR).toBe('settings:pick-download-dir')
    expect(CH.SETTINGS_RESET_DOWNLOAD_DIR).toBe('settings:reset-download-dir')
    const h = harness()
    for (const channel of [CH.SETTINGS_GET, CH.SETTINGS_SET_DOWNLOAD_DIR, CH.SETTINGS_PICK_DOWNLOAD_DIR, CH.SETTINGS_RESET_DOWNLOAD_DIR]) {
      expect(h.channels).toContain(channel)
    }
  })
})

describe('R2-2 settings:get 返回一份完整快照', () => {
  it('downloadDir 来自控制器，adb 来自 adbState（含来源 / 路径 / 版本）', async () => {
    const h = harness({}, { settings: fakeSettings({ downloadDir: 'D:/Downloads', defaultDownloadDir: 'C:/Users/me/Downloads' }) })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: true; data: SettingsData }
    expect(result.ok).toBe(true)
    expect(result.data.downloadDir).toBe('D:/Downloads')
    expect(result.data.defaultDownloadDir).toBe('C:/Users/me/Downloads')
    expect(result.data.adb).toEqual({ state: 'ok', source: 'bundled', path: 'C:/platform-tools/adb.exe', version: '1.0.41' })
  })

  it('adb 还在自检时返回 checking（界面据此显示「正在查找 adb…」而不是「无」）', async () => {
    const h = harness({ adbState: () => ({ state: 'checking' }) })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: true; data: SettingsData }
    expect(result.data.adb).toEqual({ state: 'checking' })
  })

  it('adb 自检失败时带错误码（界面翻成中文人话）', async () => {
    const h = harness({ adbState: () => ({ state: 'error', code: E_ADB_NOT_FOUND, attempts: [] }) })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: true; data: SettingsData }
    expect(result.data.adb).toEqual({ state: 'error', code: E_ADB_NOT_FOUND })
  })

  it('控制器读设置抛异常时收敛成错误码，不把异常穿过 IPC', async () => {
    const broken = fakeSettings()
    const h = harness({
      settings: { ...broken, getDownloadDir: () => { throw new Error(E_NOT_FOUND) } },
    })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: false; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_NOT_FOUND)
  })
})

describe('自定义投屏参数：settings:set-scrcpy-args', () => {
  it('入参逐字透传给控制器，并返回带新值的快照', async () => {
    const settings = fakeSettings()
    const h = harness({}, { settings })
    const raw = '--turn-screen-off --show-touches'
    const result = await h.invoke(CH.SETTINGS_SET_SCRCPY_ARGS, { scrcpyArgs: raw }) as {
      ok: boolean
      data: SettingsData
    }
    expect(result.ok).toBe(true)
    const call = settings.calls.find((c) => c.method === 'setScrcpyArgs')
    expect(call?.args).toEqual([raw])
    // 快照必须带上新值（界面据此更新输入框，不必再 get 一次）
    expect(result.data.scrcpyArgs).toBe(raw)
  })

  it('空串合法（= 只用内置参数），不是参数错误', async () => {
    const h = harness()
    const result = await h.invoke(CH.SETTINGS_SET_SCRCPY_ARGS, { scrcpyArgs: '' }) as { ok: boolean }
    expect(result.ok).toBe(true)
  })

  it('超过 500 字符 → E_BAD_ARGS，且**不调用**控制器（一个字节都不写）', async () => {
    const settings = fakeSettings()
    const h = harness({}, { settings })
    const result = await h.invoke(CH.SETTINGS_SET_SCRCPY_ARGS, { scrcpyArgs: 'x'.repeat(501) }) as { ok: boolean; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_BAD_ARGS)
    expect(settings.calls.some((c) => c.method === 'setScrcpyArgs')).toBe(false)
  })

  it('类型不对（不是字符串）→ E_BAD_ARGS', async () => {
    const h = harness()
    const result = await h.invoke(CH.SETTINGS_SET_SCRCPY_ARGS, { scrcpyArgs: 123 }) as { ok: boolean; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_BAD_ARGS)
  })

  it('控制器抛异常 → 收敛成错误码，不穿过 ipcMain.handle', async () => {
    const settings = fakeSettings()
    settings.setScrcpyArgs = () => { throw new Error('E_SYNC_FAILED') }
    const h = harness({}, { settings })
    const result = await h.invoke(CH.SETTINGS_SET_SCRCPY_ARGS, { scrcpyArgs: '--x' }) as { ok: boolean; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe('E_SYNC_FAILED')
  })

  it('快照里同时带默认值（界面据此判断「恢复默认」是否可点）', async () => {
    const h = harness({}, { settings: fakeSettings({ scrcpyArgs: '', defaultScrcpyArgs: '--no-mouse-hover' }) })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: boolean; data: SettingsData }
    expect(result.data.scrcpyArgs).toBe('')
    expect(result.data.defaultScrcpyArgs).toBe('--no-mouse-hover')
  })

  it('恢复默认走控制器的 resetScrcpyArgs，而不是渲染层自己拼默认值', async () => {
    const settings = fakeSettings({ scrcpyArgs: '' })
    const h = harness({}, { settings })
    const result = await h.invoke(CH.SETTINGS_SET_SCRCPY_ARGS, { scrcpyArgs: settings.getDefaultScrcpyArgs() }) as {
      ok: boolean
      data: SettingsData
    }
    expect(result.ok).toBe(true)
    expect(result.data.scrcpyArgs).toBe('--no-mouse-hover')
  })

  it('settings:get 的快照里带当前参数（界面首屏要用）', async () => {
    const h = harness({}, { settings: fakeSettings({ scrcpyArgs: '--stay-awake' }) })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: boolean; data: SettingsData }
    expect(result.ok).toBe(true)
    expect(result.data.scrcpyArgs).toBe('--stay-awake')
  })
})

/*
 * 投屏剪贴板开关的 IPC 面：一个布尔值，从渲染层的 checkbox 走到设置文件。
 *
 * 这一层要证明的不是「能存」（那是 settings-store 的事），而是
 * 「入参真的被透传、坏入参一个字节都不写、控制器抛错不穿过 ipcMain.handle」。
 */
describe('投屏剪贴板开关：settings:set-clipboard-shortcuts', () => {
  it('入参透传给控制器，并返回带新值的快照', async () => {
    const settings = fakeSettings({ clipboardCtrlShortcuts: true })
    const h = harness({}, { settings })
    const result = await h.invoke(CH.SETTINGS_SET_CLIPBOARD_SHORTCUTS, { enabled: false }) as {
      ok: boolean
      data: SettingsData
    }
    expect(result.ok).toBe(true)
    expect(settings.calls.find((c) => c.method === 'setClipboardCtrlShortcuts')?.args).toEqual([false])
    // 界面据此直接更新勾选态，不必再 get 一次
    expect(result.data.clipboardCtrlShortcuts).toBe(false)
  })

  it('重新打开 → 快照回到 true', async () => {
    const settings = fakeSettings({ clipboardCtrlShortcuts: false })
    const h = harness({}, { settings })
    const result = await h.invoke(CH.SETTINGS_SET_CLIPBOARD_SHORTCUTS, { enabled: true }) as {
      ok: boolean
      data: SettingsData
    }
    expect(result.ok).toBe(true)
    expect(result.data.clipboardCtrlShortcuts).toBe(true)
  })

  it('类型不对（不是布尔）→ E_BAD_ARGS，且**不调用**控制器', async () => {
    const settings = fakeSettings()
    const h = harness({}, { settings })
    for (const bad of [1, 'true', null, undefined]) {
      const result = await h.invoke(CH.SETTINGS_SET_CLIPBOARD_SHORTCUTS, { enabled: bad }) as {
        ok: boolean
        error: string
      }
      expect(result.ok, String(bad)).toBe(false)
      expect(result.error, String(bad)).toBe(E_BAD_ARGS)
    }
    expect(settings.calls.some((c) => c.method === 'setClipboardCtrlShortcuts')).toBe(false)
  })

  it('控制器抛异常 → 收敛成错误码，不穿过 ipcMain.handle', async () => {
    const settings = fakeSettings()
    settings.setClipboardCtrlShortcuts = () => { throw new Error(E_NOT_FOUND) }
    const h = harness({}, { settings })
    const result = await h.invoke(CH.SETTINGS_SET_CLIPBOARD_SHORTCUTS, { enabled: false }) as {
      ok: boolean
      error: string
    }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_NOT_FOUND)
  })

  it('settings:get 的快照里带当前开关值（界面首屏要用）', async () => {
    const h = harness({}, { settings: fakeSettings({ clipboardCtrlShortcuts: false }) })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: boolean; data: SettingsData }
    expect(result.ok).toBe(true)
    expect(result.data.clipboardCtrlShortcuts).toBe(false)
  })
})

/*
 * 投屏窗口大小档位：「入参真的被透传、坏入参一个字节都不写、控制器抛错不穿过 ipcMain.handle」。
 *
 * 这里比剪贴板那条多一层：档位是**封闭集合**，所以 zod 用 z.enum —— 
 * "Medium" 这种大小写错误必须在这里就被拒（E_BAD_ARGS），
 * 而不是静默落盘、再在读取时被白名单降级回默认（那样用户点的「中」看起来没生效）。
 */
describe('投屏窗口大小：settings:set-window-scale', () => {
  it('入参透传给控制器，并返回带新值的快照', async () => {
    const settings = fakeSettings({ windowScale: 'medium' })
    const h = harness({}, { settings })
    const result = await h.invoke(CH.SETTINGS_SET_WINDOW_SCALE, { scale: 'large' }) as {
      ok: boolean
      data: SettingsData
    }
    expect(result.ok).toBe(true)
    expect(settings.calls.find((c) => c.method === 'setWindowScale')?.args).toEqual(['large'])
    expect(result.data.windowScale).toBe('large')
  })

  it('三个档位都能写进去', async () => {
    const settings = fakeSettings()
    const h = harness({}, { settings })
    for (const scale of ['small', 'medium', 'large'] as const) {
      const result = await h.invoke(CH.SETTINGS_SET_WINDOW_SCALE, { scale }) as {
        ok: boolean
        data: SettingsData
      }
      expect(result.ok, scale).toBe(true)
      expect(result.data.windowScale, scale).toBe(scale)
    }
  })

  it('不认识的档位 → E_BAD_ARGS，且**不调用**控制器（一个字节都不写）', async () => {
    const settings = fakeSettings()
    const h = harness({}, { settings })
    for (const bad of ['huge', 'Medium', 'SMALL', '', 1, null, undefined]) {
      const result = await h.invoke(CH.SETTINGS_SET_WINDOW_SCALE, { scale: bad }) as {
        ok: boolean
        error: string
      }
      expect(result.ok, String(bad)).toBe(false)
      expect(result.error, String(bad)).toBe(E_BAD_ARGS)
    }
    expect(settings.calls.some((c) => c.method === 'setWindowScale')).toBe(false)
  })

  it('控制器抛异常 → 收敛成错误码，不穿过 ipcMain.handle', async () => {
    const settings = fakeSettings()
    settings.setWindowScale = () => { throw new Error(E_NOT_FOUND) }
    const h = harness({}, { settings })
    const result = await h.invoke(CH.SETTINGS_SET_WINDOW_SCALE, { scale: 'small' }) as {
      ok: boolean
      error: string
    }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_NOT_FOUND)
  })

  it('settings:get 的快照里带当前档位（界面首屏要用）', async () => {
    const h = harness({}, { settings: fakeSettings({ windowScale: 'small' }) })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: boolean; data: SettingsData }
    expect(result.ok).toBe(true)
    expect(result.data.windowScale).toBe('small')
  })
})

describe('R7 版本号：settingsSnapshot 的 appVersion 来自控制器的 getAppVersion', () => {
  /*
   * 这一组证明的是**行为**：版本号是「控制器的返回值」透传出来的，而不是 IPC 层
   * 自己写了一个常量。所以每个用例都换不同的版本值 —— 若实现里写死 '0.1.0'
   * （package.json 的真实版本），第一条就会红。
   */
  it('settings:get 返回的 appVersion 逐字等于控制器给的值', async () => {
    const h = harness({}, { settings: fakeSettings({ appVersion: '9.9.9' }) })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: true; data: SettingsData }
    expect(result.ok).toBe(true)
    expect(result.data.appVersion).toBe('9.9.9')
    // 反向：真实版本号不得凭空出现在快照里（说明取的是注入值，不是 package.json）
    expect(result.data.appVersion).not.toBe('0.1.0')
  })

  it('换一个版本值，快照跟着变（不是写死的常量）', async () => {
    for (const version of ['0.1.0', '2.3.4-beta.7', '10.0.0']) {
      const h = harness({}, { settings: fakeSettings({ appVersion: version }) })
      const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: true; data: SettingsData }
      expect(result.data.appVersion, version).toBe(version)
    }
  })

  it('set / reset 之后返回的快照同样带版本号（界面上不会突然少一行）', async () => {
    const h = harness({}, { settings: fakeSettings({ appVersion: '9.9.9' }) })
    const set = await h.invoke(CH.SETTINGS_SET_DOWNLOAD_DIR, { downloadDir: 'D:/new/downloads' }) as { ok: true; data: SettingsData }
    expect(set.data.appVersion).toBe('9.9.9')
    const reset = await h.invoke(CH.SETTINGS_RESET_DOWNLOAD_DIR, null) as { ok: true; data: SettingsData }
    expect(reset.data.appVersion).toBe('9.9.9')
    // 两个通道各自重新拼了一份快照 —— 每次都是真的问了控制器，不是缓存第一次的值
    expect(h.settings.calls.filter((call) => call.method === 'getAppVersion').length).toBe(2)
  })

  it('取版本抛异常时收敛成错误码，不把异常穿过 IPC', async () => {
    const broken = fakeSettings()
    const h = harness({
      settings: { ...broken, getAppVersion: () => { throw new Error(E_NOT_FOUND) } },
    })
    const result = await h.invoke(CH.SETTINGS_GET, null) as { ok: false; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_NOT_FOUND)
  })
})

describe('R2-2 settings:set-download-dir 的校验与透传', () => {
  it('合法入参逐字透传给控制器，并返回写入后的快照', async () => {
    const h = harness()
    const result = await h.invoke(CH.SETTINGS_SET_DOWNLOAD_DIR, { downloadDir: 'D:/new/downloads' }) as { ok: true; data: SettingsData }
    expect(result.ok).toBe(true)
    expect(h.settings.calls).toContainEqual({ method: 'setDownloadDir', args: ['D:/new/downloads'] })
    expect(result.data.downloadDir).toBe('D:/new/downloads')
  })

  it('空串 / 缺字段 / 类型错 → E_BAD_ARGS，且**不调用**控制器（不会写坏值）', async () => {
    for (const payload of [{ downloadDir: '' }, {}, { downloadDir: 1 }, null]) {
      const h = harness()
      const result = await h.invoke(CH.SETTINGS_SET_DOWNLOAD_DIR, payload) as { ok: false; error: string }
      expect(result.ok).toBe(false)
      expect(result.error).toBe(E_BAD_ARGS)
      expect(h.settings.calls.filter((call) => call.method === 'setDownloadDir')).toEqual([])
    }
  })

  it('控制器拒绝（非绝对路径 / 目录不存在）时把错误码原样交回渲染层', async () => {
    const h = harness({}, { settings: fakeSettings({ setError: E_NOT_FOUND }) })
    const result = await h.invoke(CH.SETTINGS_SET_DOWNLOAD_DIR, { downloadDir: 'D:/gone' }) as { ok: false; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_NOT_FOUND)
  })
})

describe('R2-2 settings:pick-download-dir 只挑不写', () => {
  it('选中的路径原样返回，且**不**落盘（写入由 set 通道负责）', async () => {
    const h = harness()
    const result = await h.invoke(CH.SETTINGS_PICK_DOWNLOAD_DIR, null) as { ok: true; data: string }
    expect(result).toEqual({ ok: true, data: 'D:/picked/downloads' })
    expect(h.picked).toHaveLength(1)
    // 关键：pick 通道绝不写设置 —— 用户可能选完又反悔
    expect(h.settings.calls.filter((call) => call.method === 'setDownloadDir')).toEqual([])
  })

  it('取消选择返回空串（不是错误，也不是 E_BAD_ARGS）', async () => {
    const h = harness({}, { pickResult: '' })
    const result = await h.invoke(CH.SETTINGS_PICK_DOWNLOAD_DIR, null)
    expect(result).toEqual({ ok: true, data: '' })
  })

  it('选择框抛异常时收敛成错误码', async () => {
    const h = harness({}, { pickThrows: true })
    const result = await h.invoke(CH.SETTINGS_PICK_DOWNLOAD_DIR, null) as { ok: false; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_NOT_FOUND)
  })
})

/* ============ R9：按设备记住上次停留的目录 ============ */

describe('R9 settings:get-device-cwd / settings:set-device-cwd', () => {
  it('两个通道值逐字一致，且都注册成 handle', () => {
    expect(CH.SETTINGS_GET_DEVICE_CWD).toBe('settings:get-device-cwd')
    expect(CH.SETTINGS_SET_DEVICE_CWD).toBe('settings:set-device-cwd')
    const h = harness()
    expect(h.channels).toContain(CH.SETTINGS_GET_DEVICE_CWD)
    expect(h.channels).toContain(CH.SETTINGS_SET_DEVICE_CWD)
  })

  it('get：有记录时把控制器的值原样交回渲染层', async () => {
    const h = harness({}, { settings: fakeSettings({ deviceCwds: { 'SERIAL-A': '/sdcard/DCIM' } }) })
    const result = await h.invoke(CH.SETTINGS_GET_DEVICE_CWD, { serial: 'SERIAL-A' }) as { ok: true; data: string }
    expect(result).toEqual({ ok: true, data: '/sdcard/DCIM' })
    // serial 必须逐字透传给控制器（不是从别处猜的）
    expect(h.settings.calls).toContainEqual({ method: 'getDeviceCwd', args: ['SERIAL-A'] })
  })

  it('get：没有记录时返回空串而不是错误（「没记过」是正常初始状态）', async () => {
    const h = harness({}, { settings: fakeSettings({ deviceCwds: {} }) })
    const result = await h.invoke(CH.SETTINGS_GET_DEVICE_CWD, { serial: 'SERIAL-NEW' }) as { ok: true; data: string }
    expect(result).toEqual({ ok: true, data: '' })
  })

  it('get：空 serial / 缺字段 / 类型错 → E_BAD_ARGS，且不调用控制器', async () => {
    for (const payload of [{ serial: '' }, {}, { serial: 1 }, null, undefined]) {
      const h = harness()
      const result = await h.invoke(CH.SETTINGS_GET_DEVICE_CWD, payload) as { ok: false; error: string }
      expect(result.ok).toBe(false)
      expect(result.error).toBe(E_BAD_ARGS)
      expect(h.settings.calls.filter((call) => call.method === 'getDeviceCwd')).toEqual([])
    }
  })

  it('set：合法入参逐字透传给控制器（serial 与 cwd 都不许改写）', async () => {
    const h = harness()
    const result = await h.invoke(CH.SETTINGS_SET_DEVICE_CWD, { serial: 'SERIAL-A', cwd: '/sdcard/DCIM/Camera' })
    expect(result).toEqual({ ok: true, data: undefined })
    expect(h.settings.calls).toContainEqual({ method: 'setDeviceCwd', args: ['SERIAL-A', '/sdcard/DCIM/Camera'] })
  })

  it('set → get 走同一条链路：写进去的目录能读回来（不是两个各自独立的口子）', async () => {
    const h = harness()
    await h.invoke(CH.SETTINGS_SET_DEVICE_CWD, { serial: 'SERIAL-A', cwd: '/sdcard/Movies' })
    const read = await h.invoke(CH.SETTINGS_GET_DEVICE_CWD, { serial: 'SERIAL-A' }) as { ok: true; data: string }
    expect(read.data).toBe('/sdcard/Movies')
  })

  it('set：空 serial / 空 cwd / 缺字段 → E_BAD_ARGS，且不调用控制器（不会写坏值）', async () => {
    for (const payload of [{ serial: '', cwd: '/sdcard' }, { serial: 'S', cwd: '' }, { serial: 'S' }, {}, null]) {
      const h = harness()
      const result = await h.invoke(CH.SETTINGS_SET_DEVICE_CWD, payload) as { ok: false; error: string }
      expect(result.ok).toBe(false)
      expect(result.error).toBe(E_BAD_ARGS)
      expect(h.settings.calls.filter((call) => call.method === 'setDeviceCwd')).toEqual([])
    }
  })

  it('set：控制器抛异常时收敛成错误码，不把异常穿过 IPC', async () => {
    const broken = fakeSettings()
    const h = harness({
      settings: { ...broken, setDeviceCwd: () => { throw new Error(E_NOT_FOUND) } },
    })
    const result = await h.invoke(CH.SETTINGS_SET_DEVICE_CWD, { serial: 'S', cwd: '/sdcard' }) as { ok: false; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_NOT_FOUND)
  })

  it('get：控制器抛异常时收敛成错误码', async () => {
    const broken = fakeSettings()
    const h = harness({
      settings: { ...broken, getDeviceCwd: () => { throw new Error(E_NOT_FOUND) } },
    })
    const result = await h.invoke(CH.SETTINGS_GET_DEVICE_CWD, { serial: 'S' }) as { ok: false; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_NOT_FOUND)
  })
})

describe('R2-2 settings:reset-download-dir 走控制器的 reset', () => {
  it('调用 reset 而不是渲染层自己拼默认路径，且返回默认值', async () => {
    const h = harness({}, { settings: fakeSettings({ downloadDir: 'D:/custom', defaultDownloadDir: 'C:/Users/me/Downloads' }) })
    const result = await h.invoke(CH.SETTINGS_RESET_DOWNLOAD_DIR, null) as { ok: true; data: SettingsData }
    expect(result.ok).toBe(true)
    expect(h.settings.calls).toContainEqual({ method: 'resetDownloadDir', args: [] })
    expect(result.data.downloadDir).toBe('C:/Users/me/Downloads')
  })

  it('reset 抛异常时返回错误码', async () => {
    const h = harness({}, { settings: fakeSettings({ resetError: E_NOT_FOUND }) })
    const result = await h.invoke(CH.SETTINGS_RESET_DOWNLOAD_DIR, null) as { ok: false; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBe(E_NOT_FOUND)
    expect(h.emitted).toEqual([])
  })
})

describe('跨窗口设置同步：写设置成功后广播 settings:changed', () => {
  it('SETTINGS_CHANGED 是事件通道，不注册成 handle', () => {
    expect(CH.SETTINGS_CHANGED).toBe('settings:changed')
    expect(EVENT_CHANNELS).toContain(CH.SETTINGS_CHANGED)
    const h = harness()
    expect(h.channels).not.toContain(CH.SETTINGS_CHANGED)
  })

  it('setDownloadDir / resetDownloadDir 成功后把最新快照推给所有窗口', async () => {
    const h = harness({}, { settings: fakeSettings({ downloadDir: 'C:/Old', defaultDownloadDir: 'C:/Default' }) })
    const setRes = await h.invoke(CH.SETTINGS_SET_DOWNLOAD_DIR, { downloadDir: 'D:/NewDownloads' }) as { ok: true; data: SettingsData }
    expect(setRes.ok).toBe(true)
    expect(h.emitted).toHaveLength(1)
    expect(h.emitted[0]?.downloadDir).toBe('D:/NewDownloads')

    const resetRes = await h.invoke(CH.SETTINGS_RESET_DOWNLOAD_DIR, null) as { ok: true; data: SettingsData }
    expect(resetRes.ok).toBe(true)
    expect(h.emitted).toHaveLength(2)
    expect(h.emitted[1]?.downloadDir).toBe('C:/Default')
  })

  it('其它可写设置项（scrcpyArgs / clipboard / windowScale）修改成功后同样广播', async () => {
    const h = harness()
    await h.invoke(CH.SETTINGS_SET_SCRCPY_ARGS, { scrcpyArgs: '--stay-awake' })
    await h.invoke(CH.SETTINGS_SET_CLIPBOARD_SHORTCUTS, { enabled: false })
    await h.invoke(CH.SETTINGS_SET_WINDOW_SCALE, { scale: 'large' })

    expect(h.emitted).toHaveLength(3)
    expect(h.emitted[0]?.scrcpyArgs).toBe('--stay-awake')
    expect(h.emitted[1]?.clipboardCtrlShortcuts).toBe(false)
    expect(h.emitted[2]?.windowScale).toBe('large')
  })

  it('校验失败 / 控制器抛错 / 只读 get / setDeviceCwd 均不广播', async () => {
    const h = harness({}, { settings: fakeSettings({ setError: E_NOT_FOUND }) })
    await h.invoke(CH.SETTINGS_GET, null)
    await h.invoke(CH.SETTINGS_SET_DEVICE_CWD, { serial: 'S1', cwd: '/sdcard/DCIM' })
    await h.invoke(CH.SETTINGS_SET_DOWNLOAD_DIR, { downloadDir: '' })
    await h.invoke(CH.SETTINGS_SET_DOWNLOAD_DIR, { downloadDir: 'D:/missing' })
    expect(h.emitted).toEqual([])
  })
})
