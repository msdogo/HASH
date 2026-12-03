import { describe, it, expect } from 'vitest'
import { createMirrorService, type SpawnScrcpy } from '../electron/mirror/service'
import type { ScrcpyHandle } from '../electron/mirror/runner'
import {
  E_ADB_NOT_FOUND,
  E_MIRROR_START_FAILED,
  E_NO_SERIAL,
  E_SCRCPY_NOT_FOUND,
} from '../src/shared/errors'
import {
  DEFAULT_SCREEN,
  SCRCPY_SHORTCUT_MOD,
  SCRCPY_WINDOW_PREFIX,
  type ScreenSize,
} from '../src/shared/mirror'

/** 假 spawn：记录入参，能手动触发退出。 */
function fakeSpawn() {
  const calls: { scrcpyPath: string; adbPath: string; args: readonly string[] }[] = []
  const exits: Array<(code: number | null) => void> = []
  const killed: number[] = []
  let stderr = ''
  const spawn: SpawnScrcpy = (input) => {
    calls.push(input)
    const index = calls.length
    const handle: ScrcpyHandle = {
      pid: 1000 + index,
      onExit(cb) { exits.push(cb) },
      kill: async () => { killed.push(index) },
      stderrSoFar: () => stderr,
    }
    return handle
  }
  return {
    calls,
    killed,
    spawn,
    setStderr: (s: string) => { stderr = s },
    fireExit: (code: number | null) => { for (const cb of exits) cb(code) },
  }
}

const device = (serial: string, model?: string) => ({
  serial,
  status: 'device' as const,
  transport: 'usb' as const,
  lastSeenAt: 0,
  model,
})

function makeService(opts: {
  devices?: Record<string, ReturnType<typeof device> | undefined>
  adb?: string
  located?: { ok: true; path: string; version: string; source: 'bundled' | 'path' } | { ok: false; code: string }
  spawn?: SpawnScrcpy
  events?: unknown[]
  now?: number
  probeScreen?: (serial: string, adbPath: string) => Promise<ScreenSize>
  getExtraArgs?: () => string
  getClipboardCtrlShortcuts?: () => boolean
}) {
  const sp = fakeSpawn()
  const events: unknown[] = opts.events ?? []
  const svc = createMirrorService({
    devices: { get: (s) => (opts.devices ?? { S1: device('S1') })[s] },
    adbPath: () => opts.adb ?? 'C:\\pt\\adb.exe',
    locate: async () => opts.located ?? { ok: true, path: 'C:\\scrcpy\\scrcpy.exe', version: '5.0.1', source: 'bundled' },
    spawn: opts.spawn ?? sp.spawn,
    emit: (e) => { events.push(e) },
    now: () => opts.now ?? 1_700_000_000_000,
    ...(opts.probeScreen === undefined ? {} : { probeScreen: opts.probeScreen }),
    ...(opts.getExtraArgs === undefined ? {} : { getExtraArgs: opts.getExtraArgs }),
    ...(opts.getClipboardCtrlShortcuts === undefined
      ? {}
      : { getClipboardCtrlShortcuts: opts.getClipboardCtrlShortcuts }),
  })
  return { svc, sp, events }
}

describe('mirror service', () => {
  it('启动时 env.ADB 用的就是传进去的 adb 绝对路径', async () => {
    const { svc, sp } = makeService({})
    await svc.start('S1')
    expect(sp.calls).toHaveLength(1)
    expect(sp.calls[0].adbPath).toBe('C:\\pt\\adb.exe')
  })

  it('探测屏幕方向**早于** spawn（否则窗口已经按错的尺寸建出来了）', async () => {
    /*
     * 顺序门禁：这条用例的价值全在「先探后 spawn」这个次序上。
     * 若把探测挪到 spawn 之后，窗口会在探测完成前就被 open() 建出来，
     * 「先竖后横」的跳变立刻回来 —— 而下面 events 里那份 screen 也会是默认值。
     */
    const order: string[] = []
    const sp = fakeSpawn()
    const svc = createMirrorService({
      devices: { get: (s) => device(s) },
      adbPath: () => 'C:\\pt\\adb.exe',
      locate: async () => ({ ok: true, path: 'C:\\s\\scrcpy.exe', version: '5.0.1', source: 'bundled' }),
      spawn: (input) => { order.push('spawn'); return sp.spawn(input) },
      emit: () => undefined,
      now: () => 1,
      probeScreen: async () => { order.push('probe'); return { width: 1920, height: 1200 } },
    })
    await svc.start('S1')
    expect(order).toEqual(['probe', 'spawn'])
  })

  it('探测到的尺寸进会话（窗口据此一次建对比例）', async () => {
    const { svc } = makeService({ probeScreen: async () => ({ width: 1920, height: 1200 }) })
    const session = await svc.start('S1')
    expect(session.screen).toEqual({ width: 1920, height: 1200 })
  })

  it('自定义参数追加进 scrcpy 命令行（设置在启动时生效）', async () => {
    const { svc, sp } = makeService({ getExtraArgs: () => '--turn-screen-off --show-touches' })
    await svc.start('S1')
    expect(sp.calls[0].args).toEqual(
      expect.arrayContaining(['--turn-screen-off', '--show-touches']),
    )
    // 固定参数一个都不能少
    expect(sp.calls[0].args.slice(0, 2)).toEqual(['-s', 'S1'])
    expect(sp.calls[0].args).toEqual(expect.arrayContaining(['--no-audio', '--max-size=1920']))
  })

  it('红线参数在启动时被剔除，但**不影响**启动（不是拒绝启动）', async () => {
    const { svc, sp } = makeService({ getExtraArgs: () => '--max-size=720 -s OTHERDEV --show-touches' })
    await svc.start('S1')
    const args = sp.calls[0].args
    expect(args).not.toContain('--max-size=720')
    expect(args).not.toContain('OTHERDEV')
    expect(args).toContain('--max-size=1920')
    expect(args).toContain('--show-touches')
    // -s 仍然是自己的设备
    expect(args.slice(0, 2)).toEqual(['-s', 'S1'])
  })

  it('未注入 getExtraArgs（旧调用方）→ 只用内置参数，不抛错', async () => {
    const { svc, sp } = makeService({})
    await svc.start('S1')
    expect(sp.calls[0].args).toEqual([
      '-s', 'S1', '--window-borderless', '--window-title=' + SCRCPY_WINDOW_PREFIX + 'S1-1700000000000',
      // 窗口先建在屏幕外，嵌入时才 MoveWindow 拽进客户区（避免先看到一张浮窗）
      '--window-x=-32000', '--window-y=-32000', '--no-audio', '--max-size=1920',
      // 剪贴板：未注入开关时默认**开**（否则 Ctrl+V 在投屏窗口里什么都不做）
      '--shortcut-mod=' + SCRCPY_SHORTCUT_MOD,
      // 键盘：默认 UHID（物理键盘模拟，设备固件忽略注入 COPY 键码时的解法）
      '--keyboard=uhid',
    ])
  })

  it('剪贴板开关开着（默认）→ 修饰键不含 Ctrl（交给手机）', async () => {
    const { svc, sp } = makeService({})
    await svc.start('S1')
    const args = sp.calls[0].args
    expect(args).toContain('--shortcut-mod=lalt,lsuper')
    expect(args).not.toContain('--shortcut-mod=lalt,lsuper,lctrl')
  })

  it('剪贴板开关关掉 → 退回含 lctrl 的旧档（让 scrcpy 拦下 Ctrl）', async () => {
    const { svc, sp } = makeService({ getClipboardCtrlShortcuts: () => false })
    await svc.start('S1')
    const args = sp.calls[0].args
    expect(args).toContain('--shortcut-mod=lalt,lsuper,lctrl')
    // 其它固定参数一个都不能少
    expect(args).toEqual(expect.arrayContaining(['--no-audio', '--max-size=1920']))
  })

  it('剪贴板开关每次 start 现取（用户改完设置立刻点投屏能生效）', async () => {
    let enabled = true
    const { svc, sp } = makeService({ getClipboardCtrlShortcuts: () => enabled })
    await svc.start('S1')
    expect(sp.calls[0].args).toContain('--shortcut-mod=lalt,lsuper')
    await svc.stop('S1')
    enabled = false
    await svc.start('S1')
    expect(sp.calls[1].args).toContain('--shortcut-mod=lalt,lsuper,lctrl')
  })

  it('自定义参数每次 start 现取（用户改完设置立刻点投屏能生效）', async () => {
    let current = '--show-touches'
    const { svc, sp } = makeService({
      devices: { S1: device('S1'), S2: device('S2') },
      getExtraArgs: () => current,
    })
    await svc.start('S1')
    current = '--stay-awake'
    await svc.start('S2')
    expect(sp.calls[0].args).toContain('--show-touches')
    expect(sp.calls[1].args).toContain('--stay-awake')
    expect(sp.calls[1].args).not.toContain('--show-touches')
  })

  it('未注入探测（旧调用方）→ 会话里是默认尺寸，不抛错', async () => {
    const { svc } = makeService({})
    const session = await svc.start('S1')
    expect(session.screen).toEqual(DEFAULT_SCREEN)
  })

  it('探测失败（回退默认值）不影响投屏照常启动', async () => {
    // probe 自己保证不 reject；这里模拟它给出默认值这条路径
    const { svc, sp } = makeService({ probeScreen: async () => DEFAULT_SCREEN })
    const session = await svc.start('S1')
    expect(sp.calls).toHaveLength(1)
    expect(session.screen).toEqual(DEFAULT_SCREEN)
  })

  it('scrcpy 参数里必须带 -s serial（红线）', async () => {
    const { svc, sp } = makeService({})
    await svc.start('S1')
    expect(sp.calls[0].args.slice(0, 2)).toEqual(['-s', 'S1'])
  })

  it('窗口标题带唯一 token 前缀（EnumWindows 靠它定位）', async () => {
    const { svc, sp } = makeService({})
    const session = await svc.start('S1')
    const titleArg = sp.calls[0].args.find((a) => a.startsWith('--window-title='))
    expect(titleArg).toBe('--window-title=' + SCRCPY_WINDOW_PREFIX + session.token)
  })

  it('同一台设备重复 start 不 spawn 第二个，返回同一会话', async () => {
    const { svc, sp } = makeService({})
    const a = await svc.start('S1')
    const b = await svc.start('S1')
    expect(sp.calls).toHaveLength(1)
    expect(a.token).toBe(b.token)
  })

  it('两台设备各自一个会话（多设备并行投屏）', async () => {
    const { svc, sp } = makeService({
      devices: { S1: device('S1'), S2: device('S2', 'Pixel') },
    })
    await svc.start('S1')
    await svc.start('S2')
    expect(sp.calls).toHaveLength(2)
    expect(svc.list()).toHaveLength(2)
    // 两个 token 必须不同，否则窗口互认
    const s = svc.list()
    expect(s[0].token).not.toBe(s[1].token)
  })

  it('stop 后会话消失且进程被 kill', async () => {
    const { svc, sp } = makeService({})
    await svc.start('S1')
    await svc.stop('S1')
    expect(svc.list()).toHaveLength(0)
    expect(sp.killed).toHaveLength(1)
  })

  it('stop 不存在的会话是安全空操作（也不推事件）', async () => {
    const { svc, events } = makeService({})
    await expect(svc.stop('NOPE')).resolves.toBeUndefined()
    expect(events).toHaveLength(0)
  })

  it('主动 stop → 推 exited 事件（窗口管理器靠它关窗）', async () => {
    const { svc, events } = makeService({})
    await svc.start('S1')
    await svc.stop('S1')
    /*
     * 不推这一条，宿主窗口就没人关：进程没了、黑框还在，再点投屏时窗口管理器
     * 因为 entries 里旧 entry 还在而直接 focus 早退，新 scrcpy 窗口永远嵌不进画面。
     */
    const last = events[events.length - 1] as { kind: string; serial: string; code: number | null }
    expect(last.kind).toBe('exited')
    expect(last.serial).toBe('S1')
    expect(last.code).toBeNull()
  })

  it('adb 未定位 → E_ADB_NOT_FOUND，且不 spawn', async () => {
    const { svc, sp } = makeService({ adb: '' })
    await expect(svc.start('S1')).rejects.toThrow(E_ADB_NOT_FOUND)
    expect(sp.calls).toHaveLength(0)
  })

  it('设备不在会话表 → E_NO_SERIAL，且不 spawn', async () => {
    const { svc, sp } = makeService({ devices: {} })
    await expect(svc.start('S1')).rejects.toThrow(E_NO_SERIAL)
    expect(sp.calls).toHaveLength(0)
  })

  it('scrcpy 定位失败 → 抛该错误码，且不 spawn', async () => {
    const { svc, sp } = makeService({ located: { ok: false, code: E_SCRCPY_NOT_FOUND } })
    await expect(svc.start('S1')).rejects.toThrow(E_SCRCPY_NOT_FOUND)
    expect(sp.calls).toHaveLength(0)
  })

  it('started 事件带会话（界面据此开窗口）', async () => {
    const { svc, events } = makeService({})
    await svc.start('S1')
    expect(events).toHaveLength(1)
    expect((events[0] as { kind: string }).kind).toBe('started')
  })

  it('子进程正常退出（code 0）→ 清理会话 + exited 事件', async () => {
    const { svc, sp, events } = makeService({})
    await svc.start('S1')
    sp.fireExit(0)
    expect(svc.list()).toHaveLength(0)
    const kinds = events.map((e) => (e as { kind: string }).kind)
    expect(kinds).toContain('exited')
  })

  it('子进程异常退出（非 0）→ failed 事件并带分类后的错误码', async () => {
    const { svc, sp, events } = makeService({})
    await svc.start('S1')
    sp.setStderr('ERROR: Could not find any ADB device')
    sp.fireExit(1)
    expect(svc.list()).toHaveLength(0)
    const failed = events.find((e) => (e as { kind: string }).kind === 'failed') as { code: string } | undefined
    expect(failed?.code).toBe('E_DEVICE_OFFLINE')
  })

  it('主动 stop 之后子进程退出不再推事件（避免关窗口时闪一下错误）', async () => {
    const { svc, sp, events } = makeService({})
    await svc.start('S1')
    await svc.stop('S1')
    const before = events.length
    sp.fireExit(0)
    expect(events).toHaveLength(before)
  })

  it('设备被移除 → 自动结束会话', async () => {
    const { svc, sp } = makeService({})
    await svc.start('S1')
    await svc.onDeviceChanged({ removed: ['S1'] })
    expect(svc.list()).toHaveLength(0)
    expect(sp.killed).toHaveLength(1)
  })

  it('设备变离线（status 非 device）→ 自动结束会话', async () => {
    const { svc } = makeService({})
    await svc.start('S1')
    await svc.onDeviceChanged({ changed: [{ ...device('S1'), status: 'offline' as never }] })
    expect(svc.list()).toHaveLength(0)
  })

  it('设备仍在线 → 不动会话', async () => {
    const { svc } = makeService({})
    await svc.start('S1')
    await svc.onDeviceChanged({ changed: [device('S1')] })
    expect(svc.list()).toHaveLength(1)
  })

  it('没在投屏的设备掉线不推事件（避免噪声）', async () => {
    const { svc, events } = makeService({})
    await svc.onDeviceChanged({ removed: ['NOT_MIRRORING'] })
    expect(events).toHaveLength(0)
  })

  it('dispose 结束全部会话（before-quit 兜底）', async () => {
    const { svc, sp } = makeService({ devices: { S1: device('S1'), S2: device('S2') } })
    await svc.start('S1')
    await svc.start('S2')
    await svc.dispose()
    expect(svc.list()).toHaveLength(0)
    expect(sp.killed).toHaveLength(2)
  })

  it('list 按开始时间排序', async () => {
    let t = 1000
    const { svc } = makeService({ devices: { S2: device('S2'), S1: device('S1') } })
    const svc2 = createMirrorService({
      devices: { get: (s) => device(s) },
      adbPath: () => 'adb.exe',
      locate: async () => ({ ok: true, path: 's.exe', version: '5.0.1', source: 'bundled' }),
      spawn: fakeSpawn().spawn,
      emit: () => undefined,
      now: () => (t += 100),
    })
    await svc2.start('S2')
    await svc2.start('S1')
    expect(svc2.list().map((s) => s.serial)).toEqual(['S2', 'S1'])
  })

  it('子进程闸门已关（应用退出中）→ E_MIRROR_START_FAILED，**不是** E_MIRROR_ACTIVE', async () => {
    /*
     * 这条覆盖一个容易写错的语义：spawn 返回 null 表示「闸门关了、没起进程」，
     * 那和「这台设备已经在投屏」是两件事。给错码会把用户引向
     * 「去关掉已有窗口」——而根本没有窗口可关。
     */
    const { svc } = makeService({ spawn: () => null })
    await expect(svc.start('S1')).rejects.toThrow(E_MIRROR_START_FAILED)
    expect(svc.list()).toHaveLength(0)
  })

  it('会话里带型号标题（界面/窗口标题用）', async () => {
    const { svc } = makeService({ devices: { '9N9CN2G0012A3P': device('9N9CN2G0012A3P', 'DJI RC Plus 2') } })
    const s = await svc.start('9N9CN2G0012A3P')
    expect(s.title).toBe('DJI RC Plus 2 (2A3P)')
  })
})
