import { describe, it, expect } from 'vitest'
import { createRotationService } from '../electron/device/rotate'
import type { DeviceSession } from '../src/shared/types'
import { E_ADB_NOT_FOUND, E_DEVICE_OFFLINE, E_NO_SERIAL } from '../src/shared/errors'
import type { ScreenSize } from '../src/shared/mirror'

/** 假 client：记录调用参数，返回预设结果。 */
function fakeClient(result: { code: number | null; stdout: string; stderr: string }) {
  const calls: string[][] = []
  return {
    calls,
    run: async (args: string[]) => {
      calls.push(args)
      return result
    },
  }
}

const online = (serial: string): DeviceSession => ({
  serial,
  status: 'device',
  transport: 'usb',
  lastSeenAt: 0,
})

const makeDevices = (map: Record<string, DeviceSession | undefined>) => ({
  get: (serial: string) => map[serial],
})

/**
 * 屏幕尺寸按顺序回放：最后一次之后一直重复最后一个。
 *
 * 真实现（orientationProbe）是「去问设备」，这里用序列模拟「命令生效前是旧方向、
 * 生效后是新方向」——轮询逻辑才有东西可测。
 */
function screenSeq(sizes: ScreenSize[]) {
  let index = 0
  const asked: number[] = []
  return {
    asked,
    screenOf: async (): Promise<ScreenSize> => {
      asked.push(index)
      const size = sizes[Math.min(index, sizes.length - 1)]
      index += 1
      return size
    },
  }
}

const PORTRAIT: ScreenSize = { width: 1228, height: 2700 }
const LANDSCAPE: ScreenSize = { width: 2700, height: 1228 }

/** 转屏不真等：sleep 注入成空实现，轮询立刻走完。 */
const noSleep = async (): Promise<void> => undefined

describe('createRotationService', () => {
  it('竖屏时切到横屏：锁 1，并返回转过来的尺寸', async () => {
    const client = fakeClient({ code: 0, stdout: '', stderr: '' })
    const seq = screenSeq([PORTRAIT, LANDSCAPE])
    const svc = createRotationService({
      devices: makeDevices({ S1: online('S1') }),
      clientFor: () => client,
      adbPath: () => 'C:\\pt\\adb.exe',
      screenOf: seq.screenOf,
      sleep: noSleep,
    })

    const after = await svc.rotate('S1')

    expect(client.calls[0]).toEqual(['shell', 'wm', 'user-rotation', 'lock', '1'])
    expect(after).toEqual(LANDSCAPE)
  })

  it('横屏时切回竖屏：锁 0', async () => {
    const client = fakeClient({ code: 0, stdout: '', stderr: '' })
    const seq = screenSeq([LANDSCAPE, PORTRAIT])
    const svc = createRotationService({
      devices: makeDevices({ S1: online('S1') }),
      clientFor: () => client,
      adbPath: () => 'adb.exe',
      screenOf: seq.screenOf,
      sleep: noSleep,
    })

    const after = await svc.rotate('S1')

    expect(client.calls[0]).toEqual(['shell', 'wm', 'user-rotation', 'lock', '0'])
    expect(after).toEqual(PORTRAIT)
  })

  it('wm 子命令被 ROM 裁掉时回退 settings（先关自动旋转，再写角度）', async () => {
    /*
     * 第一次调用（wm）返回非 0，之后全部成功。
     * 断言**顺序**：accelerometer_rotation 必须在 user_rotation 之前 ——
     * 顺序反了会被系统立刻改回去，这条是回退路径的正确性本体。
     */
    const calls: string[][] = []
    const client = {
      calls,
      run: async (args: string[]) => {
        calls.push(args)
        return { code: calls.length === 1 ? 1 : 0, stdout: '', stderr: '' }
      },
    }
    const seq = screenSeq([PORTRAIT, LANDSCAPE])
    const svc = createRotationService({
      devices: makeDevices({ S1: online('S1') }),
      clientFor: () => client,
      adbPath: () => 'adb.exe',
      screenOf: seq.screenOf,
      sleep: noSleep,
    })

    const after = await svc.rotate('S1')

    expect(calls[0]).toEqual(['shell', 'wm', 'user-rotation', 'lock', '1'])
    expect(calls[1]).toEqual(['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0'])
    expect(calls[2]).toEqual(['shell', 'settings', 'put', 'system', 'user_rotation', '1'])
    expect(after).toEqual(LANDSCAPE)
  })

  it('两条路都失败 → E_DEVICE_OFFLINE', async () => {
    const client = { run: async () => ({ code: 1, stdout: '', stderr: '' }) }
    const seq = screenSeq([PORTRAIT])
    const svc = createRotationService({
      devices: makeDevices({ S1: online('S1') }),
      clientFor: () => client,
      adbPath: () => 'adb.exe',
      screenOf: seq.screenOf,
      sleep: noSleep,
    })

    await expect(svc.rotate('S1')).rejects.toThrow(E_DEVICE_OFFLINE)
  })

  it('adb 没定位 / 会话不存在 / 设备离线：三种前置各自报对应的码，且一条命令都不发', async () => {
    const noAdb = fakeClient({ code: 0, stdout: '', stderr: '' })
    const svc1 = createRotationService({
      devices: makeDevices({ S1: online('S1') }),
      clientFor: () => noAdb,
      adbPath: () => '',
      screenOf: screenSeq([PORTRAIT]).screenOf,
      sleep: noSleep,
    })
    await expect(svc1.rotate('S1')).rejects.toThrow(E_ADB_NOT_FOUND)
    expect(noAdb.calls).toHaveLength(0)

    const noSession = fakeClient({ code: 0, stdout: '', stderr: '' })
    const svc2 = createRotationService({
      devices: makeDevices({}),
      clientFor: () => noSession,
      adbPath: () => 'adb.exe',
      screenOf: screenSeq([PORTRAIT]).screenOf,
      sleep: noSleep,
    })
    await expect(svc2.rotate('NOPE')).rejects.toThrow(E_NO_SERIAL)
    expect(noSession.calls).toHaveLength(0)

    const offline = fakeClient({ code: 0, stdout: '', stderr: '' })
    const svc3 = createRotationService({
      devices: makeDevices({ S1: { ...online('S1'), status: 'offline' } }),
      clientFor: () => offline,
      adbPath: () => 'adb.exe',
      screenOf: screenSeq([PORTRAIT]).screenOf,
      sleep: noSleep,
    })
    await expect(svc3.rotate('S1')).rejects.toThrow(E_DEVICE_OFFLINE)
    expect(offline.calls).toHaveLength(0)
  })

  it('回读一直读不到翻转时，返回长宽对调的结果（而不是把旧尺寸原样交回）', async () => {
    /*
     * 某些 ROM 的 cur= 不随 user-rotation 更新。此时若把 before 原样返回，
     * 投屏窗口会按旧形状重排 —— 用户看到的是「点了按钮，什么都没变」。
     */
    const client = fakeClient({ code: 0, stdout: '', stderr: '' })
    const stuck = screenSeq([PORTRAIT])
    const svc = createRotationService({
      devices: makeDevices({ S1: online('S1') }),
      clientFor: () => client,
      adbPath: () => 'adb.exe',
      screenOf: stuck.screenOf,
      sleep: noSleep,
    })

    const after = await svc.rotate('S1')

    expect(after).toEqual({ width: PORTRAIT.height, height: PORTRAIT.width })
  })
})
