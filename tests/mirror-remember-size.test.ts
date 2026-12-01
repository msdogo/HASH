import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  MIRROR_SIZE_MEMORY_DEBOUNCE_MS,
  isMirrorWindowSize,
  orientationOf,
} from '../src/shared/mirror'

/*
 * 「记住用户手拉的窗口宽高」—— 用户需求原话：
 * 「我需要程序记住上一次横竖屏当时我手动调整的窗口宽高，下次投屏的时候，
 *   默认使用用户手动设置的宽高去投屏」。
 *
 * ===== 为什么分成两半 =====
 * 1. **真单元测试**：朝向键的判据（orientationOf）与尺寸校验（isMirrorWindowSize）
 *    是纯函数，直接断言。这两条错了，记忆会落错键或落一个坏值 —— 都是静默的。
 * 2. **源码门禁**：真正的接线全在主进程的 BrowserWindow 上（resize 事件、setContentSize、
 *    animateWindowRect），而本工程 environment: node、没有给 electron 做 mock
 *    （见 tests/mirror-window-title.test.ts 的同类说明）。所以沿用 readFileSync 断言，
 *    锁住「后续重构最容易改回去」的几行。
 *
 * 存盘读写本身由 tests/settings-store.test.ts 的「投屏窗口尺寸记忆」一组真读写负责。
 */

describe('朝向键：横竖必须落到不同的键上', () => {
  it('竖屏（高 > 宽）→ portrait', () => {
    expect(orientationOf({ width: 1080, height: 1920 })).toBe('portrait')
  })

  it('横屏（宽 > 高）→ landscape', () => {
    expect(orientationOf({ width: 1920, height: 1080 })).toBe('landscape')
  })

  it('正方形按竖屏处理（与 isPortraitScreen 同一判据，两处不一致会让记忆静默失效）', () => {
    expect(orientationOf({ width: 1000, height: 1000 })).toBe('portrait')
  })

  it('退化尺寸（0）不崩，落到 portrait（高 ≥ 宽）', () => {
    expect(orientationOf({ width: 0, height: 0 })).toBe('portrait')
  })
})

describe('尺寸校验：坏值一律判无效（否则 setContentSize 会算出 0×0 窗口）', () => {
  it('正常尺寸有效', () => {
    expect(isMirrorWindowSize({ width: 1200, height: 800 })).toBe(true)
  })

  it('0 / 负数 / NaN / Infinity 无效', () => {
    expect(isMirrorWindowSize({ width: 0, height: 800 })).toBe(false)
    expect(isMirrorWindowSize({ width: 1200, height: 0 })).toBe(false)
    expect(isMirrorWindowSize({ width: -1, height: 800 })).toBe(false)
    expect(isMirrorWindowSize({ width: Number.NaN, height: 800 })).toBe(false)
    expect(isMirrorWindowSize({ width: Number.POSITIVE_INFINITY, height: 800 })).toBe(false)
  })

  it('字符串数字也不认（settings.json 是用户可手改的，"1200" 必须降级）', () => {
    expect(isMirrorWindowSize({ width: '1200', height: '800' })).toBe(false)
  })

  it('缺字段 / null / 数组 / 基本类型都无效', () => {
    expect(isMirrorWindowSize({ width: 1200 })).toBe(false)
    expect(isMirrorWindowSize({ height: 800 })).toBe(false)
    expect(isMirrorWindowSize({})).toBe(false)
    expect(isMirrorWindowSize(null)).toBe(false)
    expect(isMirrorWindowSize(undefined)).toBe(false)
    expect(isMirrorWindowSize([])).toBe(false)
    expect(isMirrorWindowSize(1200)).toBe(false)
    expect(isMirrorWindowSize('1200x800')).toBe(false)
  })
})

describe('去抖时长是一个明确的常量（不是散落在各处的魔法数字）', () => {
  it('400ms：拖一次实测触发 30+ 次 resize，必须攒到停手再写盘', () => {
    expect(MIRROR_SIZE_MEMORY_DEBOUNCE_MS).toBe(400)
  })
})

/* ============ 源码门禁：接线本身 ============ */

const root = path.resolve(import.meta.dirname, '..')
const source = readFileSync(path.join(root, 'electron/mirror/window.ts'), 'utf8')

/** resize 监听器的源码块（到 cleanup 注册处）。 */
const onResizeStart = source.indexOf('const onResize = (): void => {')
const onResizeBlock =
  onResizeStart < 0 ? '' : source.slice(onResizeStart, source.indexOf('win.on(\'resize\', onResize)', onResizeStart))

/** resetSize 的源码块。 */
const resetStart = source.indexOf('resetSize(serial: string): void {')
const resetBlock = resetStart < 0 ? '' : source.slice(resetStart, source.indexOf('\n  },\n}', resetStart))

describe('记忆写入挂在宿主窗口的 resize 上（用户手拉才有 resize）', () => {
  it('onResize 里调用了 setMirrorSize', () => {
    expect(onResizeStart).toBeGreaterThan(-1)
    expect(onResizeBlock).toContain('deps.setMirrorSize?.(')
  })

  it('写盘前经过去抖常量，而不是每次 resize 都写（拖拽中会触发几十次）', () => {
    expect(onResizeBlock).toContain('MIRROR_SIZE_MEMORY_DEBOUNCE_MS')
    expect(onResizeBlock).toContain('clearTimeout(memoryTimer)')
  })

  it('程序性改尺寸被时间窗挡掉（setContentSize 的 resize 是异步回来的，布尔标志复位太早）', () => {
    expect(onResizeBlock).toContain('Date.now() >= programmaticSizeUntil')
    expect(source).toContain('const markProgrammaticSize = (): void => {')
  })

  it('最大化/全屏时不记（那时 getContentSize 是屏幕尺寸，记下来下次开窗会直接铺满）', () => {
    expect(onResizeBlock).toContain('!win.isMaximized()')
    expect(onResizeBlock).toContain('!win.isFullScreen()')
  })

  it('补间进行中不记（那是转屏动画在爬坡，不是用户意图）', () => {
    expect(onResizeBlock).toContain('!animating')
  })

  it('关窗时把还在去抖中的写盘取消掉', () => {
    expect(source).toContain('if (memoryTimer !== null) {')
    expect(source).toContain('clearTimeout(memoryTimer)')
  })
})

describe('记忆读取优先于自动算式（三条路径都要）', () => {
  it('开窗初始尺寸用记忆（否则窗口先按自动尺寸出现，会看到跳变）', () => {
    expect(source).toContain('deps.getMirrorSize?.(session.serial, orientationOf(session.screen))')
  })

  it('首次量画面用记忆（这一次能按窗口真实所在显示器夹屏）', () => {
    expect(source).toContain('rememberedContentSize(session.serial, win, session.screen)')
  })

  it('转屏到的新朝向若有记忆就直接用（否则转过来又变回自动尺寸，等于没记住）', () => {
    expect(source).toContain('const remembered = rememberedContentSize(session.serial, win, screenSize)')
  })

  it('记忆值必须过 clampToWorkArea（用户可能把窗口拖到别的显示器上，旧尺寸会超屏）', () => {
    expect(source).toContain('const rememberedContentSize = (')
    expect(source).toContain('clampToWorkArea(')
  })
})

describe('重置窗口大小要连记忆一起清', () => {
  it('resetSize 里调用了 clearMirrorSize', () => {
    expect(resetStart).toBeGreaterThan(-1)
    expect(resetBlock).toContain('deps.clearMirrorSize?.(serial)')
  })

  it('清记忆发生在应用新尺寸之前（先清再 setContentSize，才不会被刚清掉的值又写回来）', () => {
    const clearAt = resetBlock.indexOf('deps.clearMirrorSize?.(serial)')
    const applyAt = resetBlock.indexOf('if (entry.defaultSize === null) fallbackSize()')
    expect(clearAt).toBeGreaterThan(-1)
    expect(applyAt).toBeGreaterThan(-1)
    expect(clearAt).toBeLessThan(applyAt)
  })

  it('不传朝向 = 两个朝向一起清（只清当前朝向的话，转一次屏又变回大窗口）', () => {
    expect(resetBlock).toContain('deps.clearMirrorSize?.(serial)')
    expect(resetBlock).not.toContain('deps.clearMirrorSize?.(serial, orientationOf')
  })
})
