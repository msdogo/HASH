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
 * 重置改成「按当前画面现场重算」之后的算式门禁。
 *
 * 与上面几例的区别：这里直接调 resetContentSize（resetSize 真正用的那个函数），
 * 而不是照抄一遍 videoSizeFor + windowFitSize —— 抄一遍的话，函数改了用例不会红，
 * 门禁就名存实亡。
 */
describe('resetContentSize：重置时按当前画面重算', () => {
  const workArea = { width: 1920, height: 1040 }

  it('刚好装下画面：可用区等于视频尺寸，fitRect 无黑边', () => {
    const size = resetContentSize(400, 400, 1, workArea)
    expect(size.width).toBe(400 + SIDEBAR_WIDTH)
    expect(size.height).toBe(400 + HEADER_HEIGHT)
    const available = availableRect(size, 1)
    const rect = fitRect(available, 400, 400)
    expect(rect.width).toBe(400)
    expect(rect.height).toBe(400)
    expect(rect.x).toBe(0)
    expect(rect.y).toBe(HEADER_HEIGHT)
  })

  it('横向画面得到横向窗口，纵向画面得到纵向窗口（转屏后不沿用旧形状）', () => {
    const landscape = resetContentSize(2400, 1080, 1, workArea)
    const portrait = resetContentSize(1080, 2400, 1, workArea)
    expect(landscape.width).toBeGreaterThan(landscape.height)
    expect(portrait.height).toBeGreaterThan(portrait.width)
  })

  it('屏幕装不下时等比缩小：比例不变，所以缩完仍然没有黑边', () => {
    const small = { width: 1200, height: 700 }
    const size = resetContentSize(2400, 1200, 1, small)
    expect(size.width).toBeLessThanOrEqual(small.width)
    expect(size.height).toBeLessThanOrEqual(small.height)
    const rect = fitRect(availableRect(size, 1), 2400, 1200)
    /*
     * 缩完之后比例不变，所以只剩取整抖动：clampToWorkArea 用 Math.round 收窄，
     * 宽或高会多出几个 DIP。这里按 2% 判，不用固定像素 —— 2400 宽的画面缩到
     * 1200 窗口时会抖出 8px，而用户报的黑块是几百 px，两者不是一回事。
     */
    const slackW = Math.max(2, Math.round((size.width - SIDEBAR_WIDTH) * 0.02))
    const slackH = Math.max(2, Math.round((size.height - HEADER_HEIGHT) * 0.02))
    expect(Math.abs(rect.width - (size.width - SIDEBAR_WIDTH))).toBeLessThanOrEqual(slackW)
    expect(Math.abs(rect.height - (size.height - HEADER_HEIGHT))).toBeLessThanOrEqual(slackH)
  })

  it('算上窗口隐形边框：外框不超出可用区域', () => {
    const frame = { width: 16, height: 16 }
    const size = resetContentSize(1920, 1080, 1, workArea, frame)
    expect(size.width + frame.width).toBeLessThanOrEqual(workArea.width)
    expect(size.height + frame.height).toBeLessThanOrEqual(workArea.height)
  })

  it('高 DPI 按 scaleFactor 折算（2x 屏幕上物理像素只需要一半的 DIP）', () => {
    const at1x = resetContentSize(400, 400, 1, workArea)
    const at2x = resetContentSize(400, 400, 2, workArea)
    expect(at2x.width).toBe(200 + SIDEBAR_WIDTH)
    expect(at2x.height).toBe(200 + HEADER_HEIGHT)
    expect(at1x.width).toBeGreaterThan(at2x.width)
  })

  it('档位比例沿用 windowFitSize 的口径（只缩画面，顶栏侧边栏不缩）', () => {
    const full = resetContentSize(400, 400, 1, workArea, { width: 0, height: 0 }, 900, 1)
    const half = resetContentSize(400, 400, 1, workArea, { width: 0, height: 0 }, 900, 0.5)
    expect(half.width).toBe(200 + SIDEBAR_WIDTH)
    expect(half.height).toBe(200 + HEADER_HEIGHT)
    expect(full.width).toBeGreaterThan(half.width)
  })
})

