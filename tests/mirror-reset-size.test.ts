import { describe, it, expect } from 'vitest'
import {
  DEFAULT_MAX_SIZE,
  SIDEBAR_WIDTH,
  HEADER_HEIGHT,
  availableRect,
  fitRect,
  resetContentSize,
  videoSizeFor,
  windowFitSize,
} from '../src/shared/mirror'

/**
 * 「重置窗口大小」**回退路径**的算式门禁。
 *
 * ===== 这条用例在锁什么（以及它锁不住什么）=====
 * 这里只验证 videoSizeFor + windowFitSize 这套算法本身是自洽的。
 *
 * 它**曾经**被当作「重置结果 === 初始尺寸」的不变式，但那个不变式是错的：
 * open() 的最终尺寸来自 measureStableVideoRect 量到的实测视频尺寸，
 * 而这里比的是同一套推算算式，压根覆盖不到两者的差异 ——
 * 竖屏 MI 6 上实测 539×900 vs 推算 523×900，16px 的缺口被 fitRect
 * 摊成上下各 17px 黑边（用户报的缺陷四），本文件全程绿灯。
 *
 * 现在 resetSize 恢复的是 open() 成功时记下的实测尺寸，回退算式只在
 * 「嵌入还没走完就点了重置」时用到。"重置恢复实测尺寸"由
 * tests/mirror-reset-restore.test.ts 的源码门禁负责。
 */
describe('重置窗口大小的算式', () => {
  /** 与 window.ts 的 open()/resetSize() 逐字一致的算法。 */
  const defaultSizeOf = (screen: { width: number; height: number }, scale = 1) => {
    const video = videoSizeFor(screen, DEFAULT_MAX_SIZE)
    return windowFitSize(video.width, video.height, scale)
  }

  it('横屏设备重置回横向默认尺寸', () => {
    const size = defaultSizeOf({ width: 1920, height: 1200 })
    expect(size.width).toBeGreaterThan(size.height)
  })

  it('竖屏设备重置回竖向默认尺寸', () => {
    const size = defaultSizeOf({ width: 1080, height: 1920 })
    expect(size.height).toBeGreaterThan(size.width)
  })

  it('重置后的客户区刚好装下画面（宽 = 视频宽 + 侧边栏，高 = 视频高 + 顶栏）', () => {
    /*
     * 1920 档下视频就是原生的 1920x1200，而 windowFitSize 有 maxHeight=900 的钳制，
     * 所以这里用一个不会被钳制的尺寸（正方形 400x400）精确验证加项。
     */
    const size = defaultSizeOf({ width: 400, height: 400 })
    expect(size.width).toBe(400 + SIDEBAR_WIDTH)
    expect(size.height).toBe(400 + HEADER_HEIGHT)
  })

  it('设备中途转屏：重置用的是新方向，不是缓存值', () => {
    /*
     * 这是 resetSize 相对于"记住初始尺寸"的关键差别。
     * 同一条会话里 screen 变成横的之后，重置必须给出横窗口。
     */
    const portrait = defaultSizeOf({ width: 1080, height: 1920 })
    const landscape = defaultSizeOf({ width: 1920, height: 1080 })
    expect(portrait.height > portrait.width).toBe(true)
    expect(landscape.width > landscape.height).toBe(true)
  })

  it('重置后按同一宽高比居中（与 resize 走的 fitRect 一致）', () => {
    // 用户拉大之后画面居中留黑边是 fitRect 的责任；重置只是把可用区域变回默认，
    // 两者共用同一个函数，所以这里验证 fitRect 在默认区域里不产生偏移。
    const size = defaultSizeOf({ width: 400, height: 400 })
    const available = {
      x: 0,
      y: HEADER_HEIGHT,
      width: (size.width - SIDEBAR_WIDTH),
      height: (size.height - HEADER_HEIGHT),
    }
    const rect = fitRect(available, 400, 400)
    // 可用区宽高刚好等于视频尺寸 -> 铺满，无黑边
    expect(rect.width).toBe(400)
    expect(rect.height).toBe(400)
    expect(rect.x).toBe(0)
    expect(rect.y).toBe(HEADER_HEIGHT)
  })

  it('高 DPI 下重置尺寸按 scaleFactor 折算（不出现窗口比画面大一倍）', () => {
    const at1x = defaultSizeOf({ width: 400, height: 400 }, 1)
    const at2x = defaultSizeOf({ width: 400, height: 400 }, 2)
    // 2x 屏幕上同样的物理像素只需要一半的 DIP
    expect(at2x.width).toBeLessThan(at1x.width)
    expect(at2x.width).toBe(200 + SIDEBAR_WIDTH)
  })
})


/*
 * 「重置」只修**带黑边的那一对方向**之后的算式门禁。
 *
 * 与上面几例的区别：这里直接调 resetContentSize（resetSize 真正用的那个函数），
 * 而不是照抄一遍算式 —— 抄一遍的话，函数改了用例不会红，门禁就名存实亡。
 *
 * 用户的要求原话：「记得还有上下黑边的，你要自主判断 是哪两个方向有黑边，
 * 只去吃带黑边的，另外两个贴合的高度固定不动」。所以每个用例都同时断言
 * 「改了的那一维确实是贴合后的值」和「另一维逐像素原样」。
 */
describe('resetContentSize：只收带黑边的那一维', () => {
  it('竖屏画面装在偏宽的窗口里 → 左右有黑块，只改宽度，高度原样', () => {
    const current = { width: 1200, height: 700 }
    const size = resetContentSize(1080, 2400, current)
    expect(size.axis).toBe('width')
    expect(size.height).toBe(current.height) // 高度一个像素都不动
    const usableHeight = current.height - HEADER_HEIGHT
    expect(size.width).toBe(Math.round((usableHeight * 1080) / 2400) + SIDEBAR_WIDTH)
    expect(size.width).toBeLessThan(current.width)
  })

  it('横屏画面装在偏高的窗口里 → 上下有黑块，只改高度，宽度原样', () => {
    const current = { width: 1000, height: 900 }
    const size = resetContentSize(2400, 1080, current)
    expect(size.axis).toBe('height')
    expect(size.width).toBe(current.width) // 宽度一个像素都不动
    const usableWidth = current.width - SIDEBAR_WIDTH
    expect(size.height).toBe(Math.round(usableWidth / (2400 / 1080)) + HEADER_HEIGHT)
    expect(size.height).toBeLessThan(current.height)
  })

  it('已经贴合的画面：什么都不改（axis 为 none）', () => {
    // 可用区正好等于 16:9 画面：800×450
    const current = { width: 800 + SIDEBAR_WIDTH, height: 450 + HEADER_HEIGHT }
    const size = resetContentSize(1600, 900, current)
    expect(size.axis).toBe('none')
    expect(size.width).toBe(current.width)
    expect(size.height).toBe(current.height)
  })

  it('一两个像素的取整抖动不算黑块（否则每点一次窗口都会微抖）', () => {
    const current = { width: 801 + SIDEBAR_WIDTH, height: 450 + HEADER_HEIGHT }
    const size = resetContentSize(1600, 900, current)
    expect(size.axis).toBe('none')
    expect(size.width).toBe(current.width)
  })

  it('收完之后 fitRect 真的没有黑边（收窄的那一维刚好被画面撑满）', () => {
    const current = { width: 1200, height: 700 }
    const size = resetContentSize(1080, 2400, current)
    const rect = fitRect(availableRect({ width: size.width, height: size.height }, 1), 1080, 2400)
    expect(Math.abs(rect.width - (size.width - SIDEBAR_WIDTH))).toBeLessThanOrEqual(2)
    expect(Math.abs(rect.height - (size.height - HEADER_HEIGHT))).toBeLessThanOrEqual(2)
  })

  it('退化输入原样返回：画面未知、或窗口小到没有画面区', () => {
    const current = { width: 800, height: 600 }
    const unknown = resetContentSize(0, 0, current)
    expect(unknown.axis).toBe('none')
    expect(unknown.width).toBe(current.width)
    const tiny = resetContentSize(800, 600, { width: 40, height: 20 })
    expect(tiny.axis).toBe('none')
    expect(tiny.height).toBe(20)
  })
})
