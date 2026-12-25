import { describe, it, expect, vi, afterEach } from 'vitest'
import type { DshApi } from '../src/shared/api-contract'
import {
  buildTauriApi,
  installTauriApiIfNeeded,
  isTauriRuntime,
  TAURI_CMD,
  TAURI_EVENT,
  type TauriBridgeDeps,
} from '../src/bridge/tauri-api'
import { E_BAD_ARGS, E_NOT_FOUND, E_UNKNOWN } from '../src/shared/errors'
import { DEFAULT_MIRROR_WINDOW_SCALE } from '../src/shared/mirror'
import type { SettingsData } from '../src/shared/settings'

/**
 * Tauri v2 前端桥接层（src/bridge/tauri-api.ts）的类型守卫与行为测试。
 *
 * 与 tests/api-contract-binding.test.ts 同构：
 * 1. 编译期双向断言 buildTauriApi 返回类型严格等于 DshApi；
 * 2. 验证 invoke 命令名、载荷封装（{ payload }）与异常错误码收敛；
 * 3. 验证事件订阅的同步退订语义（含 listen() 尚未 resolve 就退订的竞态防泄漏）；
 * 4. 验证 Electron 模式下 installTauriApiIfNeeded 不会覆盖或误装 window.api。
 */

function fakeSettingsSnapshot(downloadDir: string): SettingsData {
  return {
    downloadDir,
    defaultDownloadDir: 'C:/Users/me/Downloads',
    appVersion: '1.0.0',
    adb: { state: 'checking' },
    scrcpyArgs: '--no-mouse-hover',
    defaultScrcpyArgs: '--no-mouse-hover',
    clipboardCtrlShortcuts: true,
    windowScale: DEFAULT_MIRROR_WINDOW_SCALE,
  }
}

describe('Tauri 桥接契约与编译期守卫', () => {
  it('buildTauriApi 返回类型严格等于 DshApi（双向可赋值）', () => {
    type TauriApi = ReturnType<typeof buildTauriApi>
    type TauriToContract = TauriApi extends DshApi ? true : never
    type ContractToTauri = DshApi extends TauriApi ? true : never
    const toContract: TauriToContract = true
    const fromContract: ContractToTauri = true
    expect(toContract).toBe(true)
    expect(fromContract).toBe(true)
  })

  it('app.ping 同步返回 pong', () => {
    const api = buildTauriApi({
      invoke: vi.fn(),
      listen: vi.fn(async () => () => undefined),
    })
    expect(api.app.ping()).toBe('pong')
  })
})

describe('Tauri invoke 载荷封装与错误收敛', () => {
  it('无参命令不传 args，有参命令统一以 { payload } 传递', async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = []
    const deps: TauriBridgeDeps = {
      invoke: async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
        calls.push({ cmd, args })
        if (cmd === TAURI_CMD.SETTINGS_GET) {
          return { ok: true, data: fakeSettingsSnapshot('C:/Old') } as T
        }
        if (cmd === TAURI_CMD.SETTINGS_SET_DOWNLOAD_DIR) {
          return { ok: true, data: fakeSettingsSnapshot('D:/New') } as T
        }
        return { ok: true, data: undefined } as T
      },
      listen: async () => () => undefined,
    }

    const api = buildTauriApi(deps)
    const got = await api.settings.get()
    expect(got.ok).toBe(true)
    const set = await api.settings.setDownloadDir({ downloadDir: 'D:/New' })
    expect(set.ok).toBe(true)
    await api.window.openSettings()

    expect(calls).toEqual([
      { cmd: TAURI_CMD.SETTINGS_GET, args: undefined },
      { cmd: TAURI_CMD.SETTINGS_SET_DOWNLOAD_DIR, args: { payload: { downloadDir: 'D:/New' } } },
      { cmd: TAURI_CMD.WINDOW_OPEN_SETTINGS, args: undefined },
    ])
  })

  it('底层 invoke 抛异常时收敛成标准 IpcResult 错误码，不穿透未捕获异常', async () => {
    const api = buildTauriApi({
      invoke: async (cmd: string) => {
        if (cmd === TAURI_CMD.SETTINGS_SET_DOWNLOAD_DIR) throw new Error('boom: ' + E_NOT_FOUND)
        if (cmd === TAURI_CMD.SETTINGS_GET) throw new Error('transport error')
        throw new Error(E_BAD_ARGS)
      },
      listen: async () => () => undefined,
    })

    expect(await api.settings.setDownloadDir({ downloadDir: 'D:/gone' })).toEqual({
      ok: false,
      error: E_NOT_FOUND,
    })
    expect(await api.settings.get()).toEqual({ ok: false, error: E_UNKNOWN })
    expect(await api.window.close()).toEqual({ ok: false, error: E_BAD_ARGS })
  })
})

describe('Tauri 事件订阅与退订竞态防护', () => {
  it('settings.onChanged 收到推送后透传快照，退订后停止接收并调用底层 unlisten', async () => {
    const handlers = new Map<string, (payload: unknown) => void>()
    const unlistenSpy = vi.fn()
    const api = buildTauriApi({
      invoke: async <T,>() => ({ ok: true, data: undefined } as T),
      listen: async <T,>(event: string, handler: (payload: T) => void) => {
        handlers.set(event, handler as (payload: unknown) => void)
        return () => { unlistenSpy() }
      },
    })

    const received: SettingsData[] = []
    const off = api.settings.onChanged((data) => { received.push(data) })
    await Promise.resolve()

    const snap = fakeSettingsSnapshot('E:/Downloads')
    handlers.get(TAURI_EVENT.SETTINGS_CHANGED)?.(snap)
    expect(received).toEqual([snap])

    off()
    expect(unlistenSpy).toHaveBeenCalledTimes(1)
    handlers.get(TAURI_EVENT.SETTINGS_CHANGED)?.(fakeSettingsSnapshot('F:/AfterOff'))
    expect(received).toHaveLength(1)
  })

  it('listen() 尚未 resolve 就退订（React StrictMode 卸载场景）：resolve 后自动补调 unlisten 且屏蔽回调', async () => {
    const box: {
      resolveListen: ((fn: () => void) => void) | null
      registeredHandler: ((payload: unknown) => void) | null
    } = { resolveListen: null, registeredHandler: null }
    const unlistenSpy = vi.fn()

    const api = buildTauriApi({
      invoke: async <T,>() => ({ ok: true, data: undefined } as T),
      listen: <T,>(_event: string, handler: (payload: T) => void) =>
        new Promise<() => void>((resolve) => {
          box.registeredHandler = handler as (payload: unknown) => void
          box.resolveListen = resolve
        }),
    })

    const received: boolean[] = []
    const off = api.window.onMaximizedChanged((max) => { received.push(max) })
    // 在 listen() resolve 之前就退订
    off()

    // 即使期间有事件进来也不得回调
    box.registeredHandler?.(true)
    expect(received).toEqual([])

    // listen() 晚到 resolve 后必须立刻调用底层 unlisten
    box.resolveListen?.(() => { unlistenSpy() })
    await Promise.resolve()
    expect(unlistenSpy).toHaveBeenCalledTimes(1)
  })
})

describe('运行时环境检测（Electron 与 Tauri 共存）', () => {
  const holder = globalThis as unknown as { window?: Record<string, unknown> }
  const previousWindow = holder.window

  afterEach(() => {
    holder.window = previousWindow
  })

  it('非 Tauri 环境（含 Electron）下 isTauriRuntime 为 false，installTauriApiIfNeeded 什么都不做', () => {
    const existingApi = { app: { ping: () => 'electron' } }
    holder.window = { api: existingApi }
    expect(isTauriRuntime()).toBe(false)
    expect(installTauriApiIfNeeded()).toBe(false)
    expect(holder.window.api).toBe(existingApi)
  })

  it('Tauri 环境下自动挂载 window.api 且满足 DshApi', () => {
    holder.window = { __TAURI_INTERNALS__: {} }
    expect(isTauriRuntime()).toBe(true)
    expect(installTauriApiIfNeeded()).toBe(true)
    const installed = holder.window.api as DshApi
    expect(installed.app.ping()).toBe('pong')
    // 再次调用幂等
    expect(installTauriApiIfNeeded()).toBe(false)
  })
})
