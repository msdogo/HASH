import { describe, it, expect } from 'vitest'
import {
  DEVICE_KEYS,
  DEVICE_POWER_ACTIONS,
  SIDEBAR_KEYS,
  isDeviceKey,
  isDevicePowerAction,
  keyCodeOf,
  powerArgvOf,
  powerLinkDropped,
} from '../src/shared/device-key'

describe('device-key 映射', () => {
  it('三个导航键的 KEYCODE 正确', () => {
    expect(keyCodeOf('back')).toBe(4)
    expect(keyCodeOf('home')).toBe(3)
    expect(keyCodeOf('recents')).toBe(187)
  })

  it('音量与电源的 KEYCODE 正确', () => {
    expect(keyCodeOf('volumeUp')).toBe(24)
    expect(keyCodeOf('volumeDown')).toBe(25)
    expect(keyCodeOf('power')).toBe(26)
  })

  it('每个枚举值都能映射到正整数', () => {
    for (const key of DEVICE_KEYS) {
      const code = keyCodeOf(key)
      expect(Number.isInteger(code)).toBe(true)
      expect(code).toBeGreaterThan(0)
    }
  })

  it('侧边栏顺序覆盖全部六个键且不重复', () => {
    expect([...SIDEBAR_KEYS].sort()).toEqual([...DEVICE_KEYS].sort())
    expect(new Set(SIDEBAR_KEYS).size).toBe(SIDEBAR_KEYS.length)
  })
})

describe('isDeviceKey', () => {
  it('认枚举内的小写字面量', () => {
    expect(isDeviceKey('back')).toBe(true)
    expect(isDeviceKey('recents')).toBe(true)
  })

  it('大小写敏感：Back 不是合法键', () => {
    expect(isDeviceKey('Back')).toBe(false)
  })

  it('数字与命令片段都不是合法键（注入面必须堵死）', () => {
    expect(isDeviceKey('4')).toBe(false)
    expect(isDeviceKey('input keyevent 4')).toBe(false)
    expect(isDeviceKey('4; rm -rf /sdcard')).toBe(false)
  })

  it('非字符串一律拒绝', () => {
    expect(isDeviceKey(undefined)).toBe(false)
    expect(isDeviceKey(null)).toBe(false)
    expect(isDeviceKey(4)).toBe(false)
    expect(isDeviceKey({ key: 'back' })).toBe(false)
  })
})

describe('关机 / 重启', () => {
  it('reboot 走宿主侧 adb reboot，shutdown 走 reboot -p', () => {
    expect(powerArgvOf('reboot')).toEqual(['reboot'])
    expect(powerArgvOf('shutdown')).toEqual(['shell', 'reboot', '-p'])
  })

  it('返回的是副本，改返回值不会污染下一次', () => {
    const argv = powerArgvOf('reboot')
    argv.push('injected')
    expect(powerArgvOf('reboot')).toEqual(['reboot'])
  })

  it('两个动作都有非空参数', () => {
    for (const action of DEVICE_POWER_ACTIONS) {
      expect(powerArgvOf(action).length).toBeGreaterThan(0)
    }
  })

  it('认枚举，拒绝命令片段', () => {
    expect(isDevicePowerAction('shutdown')).toBe(true)
    expect(isDevicePowerAction('reboot')).toBe(true)
    expect(isDevicePowerAction('reboot -p')).toBe(false)
    expect(isDevicePowerAction('shell reboot -p; rm -rf /')).toBe(false)
    expect(isDevicePowerAction(undefined)).toBe(false)
  })

  it('只有断链文案算设备已经离开', () => {
    expect(powerLinkDropped('error: closed')).toBe(true)
    expect(powerLinkDropped('error: device offline')).toBe(true)
    expect(powerLinkDropped('adb: no devices/emulators found')).toBe(true)
    expect(powerLinkDropped("error: device 'ABC' not found")).toBe(true)
    expect(powerLinkDropped('')).toBe(false)
    expect(powerLinkDropped('reboot: Permission denied')).toBe(false)
    expect(powerLinkDropped('error: device unauthorized')).toBe(false)
  })
})

describe('keyCodeOf 对非法输入', () => {
  it('枚举外的键返回 0（不是 undefined、不是抛）', () => {
    expect(keyCodeOf('nope' as never)).toBe(0)
  })
})
