import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  clampToWorkArea,
  clampWindowPosition,
  easeOutCubic,
  isPortraitScreen,
  lerpRect,
  rotationDegrees,
  sameOrientation,
  sameRect,
  spinPose,
  type ScreenSize,
} from '../src/shared/mirror'

/**
 * 转屏适配的门禁。
 *
 * 分两层：
 *   ① 纯函数层（sameOrientation / isPortraitScreen）—— 直接跑，断言触发条件；
 *   ② 源码静态层 —— 本工程没有 jsdom、也起不了真 BrowserWindow，
 *      「转屏后重排窗口」这条链路只能靠静态断言把关键调用钉住。
 */
describe('转屏判定的纯函数', () => {
  const portrait: ScreenSize = { width: 1228, height: 2700 }
  const landscape: ScreenSize = { width: 2700, height: 1228 }

  it('isPortraitScreen：高 ≥ 宽才算竖（正方形按竖处理）', () => {
    expect(isPortraitScreen(portrait)).toBe(true)
    expect(isPortraitScreen(landscape)).toBe(false)
    expect(isPortraitScreen({ width: 1000, height: 1000 })).toBe(true)
  })

  it('sameOrientation：横竖翻转才算「变了」', () => {
    expect(sameOrientation(portrait, portrait)).toBe(true)
    expect(sameOrientation(portrait, landscape)).toBe(false)
    expect(sameOrientation(landscape, portrait)).toBe(false)
    expect(sameOrientation(landscape, landscape)).toBe(true)
  })

  it('sameOrientation：同朝向内的尺寸变化不算翻转（分屏/导航栏收起/非标准分辨率）', () => {
    /*
     * 这条是「不要过度反应」的门禁：用户把手机分屏、导航栏收起、
     * 甚至分辨率被改成非标准值，画面方向没变，窗口就不该被重排。
     */
    expect(sameOrientation(portrait, { width: 1228, height: 2400 })).toBe(true)
    expect(sameOrientation(landscape, { width: 2400, height: 1228 })).toBe(true)
  })

  it('sameOrientation：任一份退化（0/负）时当作没变（宁可不动作）', () => {
    expect(sameOrientation({ width: 0, height: 0 }, landscape)).toBe(true)
    expect(sameOrientation(portrait, { width: 0, height: 0 })).toBe(true)
  })
})

describe('isPlausibleRotation：半截 resize 不当成转屏', () => {
  it('面积接近的横竖对调才算转完', async () => {
    const { isPlausibleRotation } = await import('../src/shared/mirror')
    expect(isPlausibleRotation({ width: 1080, height: 2400 }, { width: 2400, height: 1080 })).toBe(true)
    expect(isPlausibleRotation({ width: 1080, height: 2400 }, { width: 400, height: 500 })).toBe(false)
    expect(isPlausibleRotation({ width: 1080, height: 2400 }, { width: 1080, height: 2400 })).toBe(false)
  })
})

describe('clampToWorkArea（转屏后窗口不能超出屏幕）', () => {
  it('横屏按设备分辨率算出的窗口比屏幕宽时，按比例缩进可用区域', () => {
    /*
     * 真机实测：竖屏窗口 427x900 → 转横屏后 windowFitSize 给出 1956x900，
     * 而屏幕只有 1920x1032，右边界 1990 直接跑到屏幕外（按钮点不到）。
     */
    const fitted = clampToWorkArea({ width: 1956, height: 900 }, { width: 1920, height: 1032 })
    expect(fitted.width).toBeLessThanOrEqual(1920)
    expect(fitted.height).toBeLessThanOrEqual(1032)
    expect(fitted.width / fitted.height).toBeCloseTo(1956 / 900, 2)
  })

  it('装得下时原样返回（不做任何缩放）', () => {
    const size = { width: 443, height: 908 }
    expect(clampToWorkArea(size, { width: 1920, height: 1032 })).toEqual(size)
  })

  it('用 DIP 口径比较（Electron 的 workAreaSize 就是 DIP，不做二次换算）', () => {
    /*
     * 曾经在这里按 scaleFactor 除过一次，结果 2 倍屏上可用区域被算成 960x516，
     * 1956 宽的窗口被缩到 1920x883 —— 明明装得下却被缩了。
     * Electron 的 screen 模块一律给 DIP，和 windowFitSize/setContentSize 同口径。
     */
    expect(clampToWorkArea({ width: 1956, height: 900 }, { width: 1920, height: 1032 }))
      .toEqual({ width: 1920, height: 883 })
  })

  it('把窗口边框算进可用区域（内容区 1920 时外框 1928 会被切掉 8px）', () => {
    /*
     * 真机实测：clampToWorkArea 给出内容区 1920，setContentSize 后外框 1928，
     * 右边界 1928 > 1920 —— 窗口右边仍被切掉一点。
     * 传入边框宽度后，内容区要让出这部分。
     */
    const fitted = clampToWorkArea({ width: 1956, height: 900 }, { width: 1920, height: 1032 }, { width: 16, height: 8 })
    expect(fitted.width + 16).toBeLessThanOrEqual(1920)
    expect(fitted.height + 8).toBeLessThanOrEqual(1032)
  })

  it('可用区域测不到（0）时原样返回，不把窗口缩成 0', () => {
    const size = { width: 1956, height: 900 }
    expect(clampToWorkArea(size, { width: 0, height: 0 })).toEqual(size)
  })
})

describe('clampWindowPosition（转屏后窗口不能跑到屏幕外）', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1032 }

  it('窗口在屏幕右侧、变宽后右边界超出 → 往左推回屏幕内', () => {
    /*
     * 真机实测：竖屏窗口 x=738、宽 443；转横屏后宽 1920，
     * 右边界 2674 远超 1920 —— 用户看到画面一半在屏幕外、关闭按钮点不到。
     */
    const placed = clampWindowPosition({ x: 738, y: 66, width: 1920, height: 883 }, workArea)
    expect(placed.x).toBe(0)
    expect(placed.y).toBe(66)
  })

  it('装得下且本来就在屏幕内 → 位置不动', () => {
    expect(clampWindowPosition({ x: 300, y: 60, width: 800, height: 600 }, workArea))
      .toEqual({ x: 300, y: 60 })
  })

  it('窗口比屏幕还宽时以左边为准（侧边栏按钮在左侧，必须能点到）', () => {
    const placed = clampWindowPosition({ x: 500, y: 0, width: 2400, height: 800 }, workArea)
    expect(placed.x).toBe(0)
  })

  it('窗口跑到屏幕上方时往下压回可用区域（预留任务栏）', () => {
    expect(clampWindowPosition({ x: 0, y: -50, width: 800, height: 600 }, workArea))
      .toEqual({ x: 0, y: 0 })
  })
})

describe('sameRect（几何自愈的比对判据）', () => {
  it('四个边都一样就算相同', () => {
    const a = { x: 10, y: 20, width: 300, height: 400 }
    expect(sameRect(a, { ...a })).toBe(true)
  })

  it('差 1 像素以内算相同（DIP→物理像素换算的取整抖动，不值得反复 MoveWindow）', () => {
    const a = { x: 10, y: 20, width: 300, height: 400 }
    expect(sameRect(a, { x: 11, y: 19, width: 301, height: 399 })).toBe(true)
  })

  it('差 2 像素以上算不同（真被外部改过，必须纠正）', () => {
    const a = { x: 10, y: 20, width: 300, height: 400 }
    expect(sameRect(a, { ...a, width: 302 })).toBe(false)
    expect(sameRect(a, { ...a, height: 398 })).toBe(false)
    expect(sameRect(a, { ...a, x: 12 })).toBe(false)
    expect(sameRect(a, { ...a, y: 18 })).toBe(false)
  })

  it('真机那个坏态的规模差得远（168x369 vs 应有 371x816）', () => {
    expect(sameRect({ x: 0, y: 0, width: 168, height: 369 }, { x: 0, y: 0, width: 371, height: 816 })).toBe(false)
  })
})

describe('窗口管理器的转屏跟随（源码门禁）', () => {
  const source = readFileSync(join(process.cwd(), 'electron', 'mirror', 'window.ts'), 'utf8')

  it('视频尺寸是可变的 liveVideo，而不是闭包常量', () => {
    /*
     * 旧实现的根因就在这一条：videoWidth/videoHeight 是 const，转屏后 onResize
     * 仍按旧宽高比摆画面。改回常量会让下面所有跟随逻辑失效。
     */
    expect(source).toContain('const liveVideo = {')
    expect(source).not.toContain('const videoWidth =')
    expect(source).not.toContain('const videoHeight =')
  })

  it('有按 ORIENTATION_WATCHDOG_MS 的轮询，且轮询里会比较朝向', () => {
    expect(source).toContain('ORIENTATION_WATCHDOG_MS')
    expect(source).toContain('sameOrientation(screenSize, entry.session.screen)')
    const timer = source.indexOf('const orientationTimer = setInterval(')
    expect(timer).toBeGreaterThan(0)
    // 轮询必须在嵌入 IIFE 内（否则拿不到 childHwnd）
    expect(timer).toBeGreaterThan(source.indexOf('const childHwnd = result.window.childHwnd'))
  })

  it('转屏后三样东西一起更新：session.screen、liveVideo、窗口尺寸', () => {
    const block = source.slice(source.indexOf('if (sameOrientation(screenSize, entry.session.screen)) return'))
    const segment = block.slice(0, block.indexOf('}, ORIENTATION_WATCHDOG_MS)'))
    expect(segment).toContain('entry.session.screen = screenSize')
    expect(segment).toContain('liveVideo.width = nextVideo.width')
    expect(segment).toContain('liveVideo.height = nextVideo.height')
    /*
     * 尺寸先按补间走（clampToWorkArea + animateWindowRect），动画终点再由
     * fitContentIntoWorkArea 做两趟量边框的精确修正 —— 两者都必须在场。
     */
    expect(segment).toContain('clampToWorkArea(')
    expect(segment).toContain('coverThenHide(')
    // 落点不再二次 setContentSize：那一下就是用户还能看到的抖。
    expect(segment).not.toContain('fitContentIntoWorkArea(')
    // 新形状要记进 defaultSize，否则「重置窗口大小」会回到旧朝向。
    // 记的是**自动算式**尺寸（autoSize）而不是 fitted：有记忆时 fitted 就是记忆值，
    // 拿它当重置目标会让「重置」把窗口设回记忆尺寸（0.11.18 的缺陷）。
    expect(segment).toContain('entry.defaultSize = { width: autoSize.width, height: autoSize.height }')
    expect(segment).not.toContain(
      'entry.defaultSize = { width: fitted.width, height: fitted.height }',
    )
  })

  it('轮询定时器在 disable/重开时被清掉（unref + cleanup）', () => {
    expect(source).toContain('orientationTimer.unref?.()')
    expect(source).toContain('clearInterval(orientationTimer)')
  })

  it('500ms 看门狗不只修 z 序，还要按实测矩形纠正子窗口尺寸', () => {
    /*
     * 真机缺陷：scrcpy 在转屏那一瞬间自己 Resize 子窗口，与我们撞车时它赢，
     * 子窗口停死在 168x369（宿主 443x908 完全正常）；此后既没有 resize 事件、
     * 朝向也没再翻转，于是永远没人纠正 —— 用户看到「画面只占左上角一小块」。
     * 所以看门狗必须每轮拿实测矩形和应有矩形比，不同才动手。
     */
    const block = source.slice(source.indexOf('const watchdog = setInterval('))
    const body = block.slice(0, block.indexOf('}, ZORDER_WATCHDOG_MS)'))
    expect(body).toContain('windowRectOf(childHwnd)')
    expect(body).toContain('fitRect(hostArea(win)')
    expect(body).toContain('sameRect(')
    expect(body).toContain('resizeEmbedded(childHwnd, wanted)')
  })

  it('看门狗的几何自愈在视频尺寸未知时不动手（否则会把画面拉伸变形）', () => {
    const block = source.slice(source.indexOf('const watchdog = setInterval('))
    const body = block.slice(0, block.indexOf('}, ZORDER_WATCHDOG_MS)'))
    expect(body).toContain('if (liveVideo.width <= 0 || liveVideo.height <= 0) return')
    // windowRectOf 读不到（窗口已销毁/句柄变化）时也必须放弃，不能拿 null 当 0 用
    expect(body).toContain('if (measured === null) return')
  })
})

describe('全屏转屏的 CSS 落点（纯函数）', () => {
  it('竖变横是顺时针 90°，横变竖是逆时针 90°，同朝向不转', () => {
    expect(rotationDegrees({ width: 450, height: 1000 }, { width: 1920, height: 864 })).toBe(90)
    expect(rotationDegrees({ width: 1920, height: 864 }, { width: 450, height: 1000 })).toBe(-90)
    expect(rotationDegrees({ width: 1920, height: 864 }, { width: 1800, height: 800 })).toBe(0)
  })

  it('旋转加缩放后，画面中心与外接矩形落在新 fitRect 上', () => {
    /*
     * 全屏画面区 1920×1000。竖屏 fit 成 450×1000 居中，横屏 fit 成 1920×864 居中。
     * 绕中心转 90° 再放大，视觉外框必须正好是新矩形，SW_SHOW 才能无缝接上。
     */
    const from = { x: 735, y: 0, width: 450, height: 1000 }
    const to = { x: 0, y: 68, width: 1920, height: 864 }
    const pose = spinPose(from, to)
    expect(pose.degrees).toBe(90)
    expect(pose.dx).toBeCloseTo(0, 5)
    expect(pose.dy).toBeCloseTo(0, 5)
    expect(pose.scale).toBeCloseTo(1.92, 5)
    const visualW = from.height * pose.scale
    const visualH = from.width * pose.scale
    const cx = from.x + from.width / 2 + pose.dx
    const cy = from.y + from.height / 2 + pose.dy
    expect(cx - visualW / 2).toBeCloseTo(to.x, 5)
    expect(cy - visualH / 2).toBeCloseTo(to.y, 5)
    expect(visualW).toBeCloseTo(to.width, 5)
    expect(visualH).toBeCloseTo(to.height, 5)
  })

  it('中心不重合时平移补上（窗口模式用不到，但落点公式不能只假设居中）', () => {
    const pose = spinPose(
      { x: 0, y: 0, width: 100, height: 200 },
      { x: 50, y: 10, width: 200, height: 100 },
    )
    expect(pose.degrees).toBe(90)
    expect(pose.dx).toBeCloseTo(100, 5)
    expect(pose.dy).toBeCloseTo(-40, 5)
    expect(pose.scale).toBeCloseTo(1, 5)
  })
})

describe('转屏补间的插值（纯函数）', () => {
  it('easeOutCubic 单调递增且端点精确', () => {
    expect(easeOutCubic(0)).toBe(0)
    expect(easeOutCubic(1)).toBe(1)
    let prev = -1
    for (let i = 0; i <= 20; i += 1) {
      const value = easeOutCubic(i / 20)
      expect(value).toBeGreaterThanOrEqual(prev)
      prev = value
    }
  })

  it('easeOutCubic 起步比线性快（这正是「甩过去」的观感来源）', () => {
    expect(easeOutCubic(0.5)).toBeGreaterThan(0.5)
  })

  it('easeOutCubic 夹住越界进度，不会因为定时器抖动算出负值或超过 1', () => {
    expect(easeOutCubic(-3)).toBe(0)
    expect(easeOutCubic(9)).toBe(1)
  })

  it('lerpRect 两端给出原值、中点落在中间', () => {
    const from = { x: 738, y: 66, width: 443, height: 908 }
    const to = { x: 8, y: 78, width: 1920, height: 884 }
    expect(lerpRect(from, to, 0)).toEqual(from)
    expect(lerpRect(from, to, 1)).toEqual(to)
    const mid = lerpRect(from, to, 0.5)
    expect(mid.width).toBe(1182)
    expect(mid.height).toBe(896)
    expect(mid.x).toBe(373)
    // 结果必须是整数：setBounds 收到小数会被 Electron 取整，逐帧取整才能保证终点精确
    expect(Number.isInteger(mid.x)).toBe(true)
    expect(Number.isInteger(mid.y)).toBe(true)
  })

  it('lerpRect 位置和尺寸一起插值（只补尺寸会让窗口在最后一帧平移一下）', () => {
    const from = { x: 738, y: 66, width: 443, height: 908 }
    const to = { x: 8, y: 78, width: 1920, height: 884 }
    const early = lerpRect(from, to, easeOutCubic(0.25))
    expect(early.x).toBeLessThan(from.x)
    expect(early.width).toBeGreaterThan(from.width)
  })
})

describe('转屏补间与提速（源码门禁）', () => {
  const source = readFileSync(join(process.cwd(), 'electron', 'mirror', 'window.ts'), 'utf8')
  const followAt = source.indexOf('followOrientation = (screenSize)')
  const block = source.slice(followAt, source.indexOf('let probing = false', followAt))

  it('转屏一步到目标尺寸，不再逐帧 setBounds（逐帧在真机上只落三四下，看着像连抖）', () => {
    expect(block).toContain('win.setBounds({ x: target.x, y: target.y, width: target.width, height: target.height })')
    expect(block).not.toContain('animateWindowRect(')
    expect(block).toContain('entry.defaultSize = { width: autoSize.width, height: autoSize.height }')
  })

  it('补间期间不让看门狗抢几何（否则动画会被拽到终点变回瞬跳）', () => {
    expect(source).toContain('let animating = false')
    const watchdog = source.slice(source.indexOf('const watchdog = setInterval('))
    const body = watchdog.slice(0, watchdog.indexOf('}, ZORDER_WATCHDOG_MS)'))
    expect(body).toContain('if (animating) return')
    // 门禁必须在读矩形之前：放在后面等于先白白量了一次
    expect(body.indexOf('if (animating) return')).toBeLessThan(body.indexOf('windowRectOf(childHwnd)'))
  })

  it('画面在落点铺一次，不在动画帧里反复 MoveWindow', () => {
    expect(block).toContain('resizeEmbedded(childHwnd, fitRect(hostArea(win)')
    expect(block).not.toContain('animateWindowRect(')
  })

  it('dumpsys 轮询 800ms（按钮路径不靠它，200ms 会把 adb 打满）', () => {
    expect(source).toContain('const ORIENTATION_WATCHDOG_MS = 800')
    expect(source).not.toContain('const ORIENTATION_WATCHDOG_MS = 200')
    expect(source).not.toContain('const ORIENTATION_WATCHDOG_MS = 1_500')
    expect(source).toContain('coverThenHide(')
  })

  it('全屏走 CSS 旋转，窗口走 setOpacity，新尺寸就绪就显示', () => {
    expect(block).toContain('hostFillsWorkArea()')
    expect(block).toContain("coverThenHide('spin'")
    expect(block).toContain('resizeThenReveal(ORIENTATION_SPIN_MS)')
    expect(block).toContain('win.setOpacity(1)')
    expect(block).toContain('fadeWindowOpacity(')
    expect(block).not.toContain('placeOverlay(')
    expect(block).not.toContain('win.hide()')
    expect(source).not.toContain('transparent: true')
    expect(block).toContain('win.setBounds({ x: target.x, y: target.y, width: target.width, height: target.height })')
    expect(block).not.toContain('filledMs')
    expect(block).not.toContain('animateWindowRect(')
    expect(source).toContain('const ORIENTATION_SPIN_MS = 220')
    expect(source).toContain('const ORIENTATION_FADE_OUT_MS = 70')
    expect(source).toContain('const ORIENTATION_FADE_IN_MS = 120')
    expect(source).toContain('requestAnimationFrame(() => requestAnimationFrame(')
    expect(source).not.toContain('goodFrameWatch')
    expect(source).not.toContain('}, 300)')
    expect(source).toContain('entry.armRotation')
    expect(source).toContain('entry.disarmRotation')
  })

  it('侧边栏旋转先 prepareRotation，失败再 cancelRotation', () => {
    const view = readFileSync(join(process.cwd(), 'src', 'components', 'MirrorWindow.tsx'), 'utf8')
    const rotateFn = view.slice(view.indexOf('const rotate ='), view.indexOf('const press ='))
    expect(rotateFn.indexOf('prepareRotation')).toBeGreaterThan(-1)
    expect(rotateFn.indexOf('prepareRotation')).toBeLessThan(rotateFn.indexOf('device.rotate'))
    expect(rotateFn).toContain('cancelRotation')
    const css = readFileSync(join(process.cwd(), 'src', 'index.css'), 'utf8')
    expect(css).toContain('@keyframes mirror-spin')
    expect(view).toContain('mirror-spin')
    expect(view).toContain('mirror-frame-blur')
    expect(view).toContain('object-contain')
  })

  it('补间帧间隔有明确常量（16ms）', () => {
    expect(source).toContain('const ORIENTATION_ANIMATION_FRAME_MS = 16')
    expect(source).not.toContain('const ORIENTATION_ANIMATION_MS = 180')
  })
})

/*
 * 「投屏窗口大小」档位真的接到了窗口尺寸上（源码门禁）。
 *
 * 为什么要门禁：windowFitSize 的 ratio 是第 5 个位置参数，
 * 漏传一处不会编译失败、也不会让现有用例红 —— 只会让那一处悄悄按 100% 算。
 * 实测过的坑：转屏块里漏传，用户把档位调到「小」，转屏又变回顶满屏幕。
 */
describe('投屏窗口大小的档位接到了尺寸上（源码门禁）', () => {
  it('窗口管理器从注入的 getWindowScale 现取比例，而不是建管理器时缓存', () => {
    const source = readFileSync(join(process.cwd(), 'electron', 'mirror', 'window.ts'), 'utf8')
    expect(source).toContain('getWindowScale?: () => MirrorWindowScale')
    expect(source).toContain('const windowRatio = (): number => {')
    // 现取：函数体内调用 deps.getWindowScale()，而不是把结果存进一个常量
    const body = source.slice(
      source.indexOf('const windowRatio = (): number => {'),
      source.indexOf('const disposeEntry = (serial: string)'),
    )
    expect(body).toContain('deps.getWindowScale?.()')
    expect(body).toContain('MIRROR_WINDOW_SCALE_RATIO[scale]')
  })

  it('四处算窗口尺寸的地方都传了档位比例（漏一处就会有一处按 100% 算）', () => {
    const source = readFileSync(join(process.cwd(), 'electron', 'mirror', 'window.ts'), 'utf8')
    /*
     * 重置那一步（resetContentSize）已经不吃档位了：它只把「多出来的黑边」收掉，
     * 保持另一维的用户尺寸，压根不按视频原始大小重算，也就没有比例可传。
     * 所以这里只数 windowFitSize 的调用点。
     */
    const calls = source.split('windowFitSize(').length - 1
    const withRatio = source.split('windowRatio()').length - 1
    // 转屏落点不再二次重算，所以是 3 处而不是 4 处
    expect(calls).toBe(3)
    expect(withRatio).toBe(3)
  })

  it('默认高度上限走常量，不再各处手写 900', () => {
    const source = readFileSync(join(process.cwd(), 'electron', 'mirror', 'window.ts'), 'utf8')
    expect(source).toContain('DEFAULT_WINDOW_MAX_HEIGHT')
    expect(source).not.toContain('900,')
  })
})

describe('投屏窗口的 ready 补偿（源码门禁）', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'components', 'MirrorWindow.tsx'), 'utf8')

  it('挂载时补问一次 mirror.list()，避免 started 广播早于订阅导致提示文字残留', () => {
    /*
     * 主进程先 open(会话) 建窗、紧接着才广播 started，而本窗口那一刻才刚创建、
     * useEffect 订阅晚于广播 —— ready 恒 false，子窗口一没铺满就露出
     * 「正在启动投屏…」。这条门禁钉住补偿逻辑本身。
     */
    expect(source).toContain('window.api.mirror.list()')
    expect(source).toContain('listed.data.some((item) => item.serial === serial)')
  })
})

describe('clampWindowPosition 的边框修正（横屏窗口超出屏幕）', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1032 }

  it('边框算进去后，外框右边界不再超出屏幕', () => {
    /*
     * 真机缺陷（0.11.13）：内容区 1904、隐形边框 16，外框 1920；
     * 位置钳制只认内容宽，放行 x=17 → 真实右边界 1937 > 1920。
     * 传 frame 之后，内容区右边界最多到 1920 - 16 = 1904，外框正好齐边。
     */
    const placed = clampWindowPosition({ x: 17, y: 81, width: 1904, height: 876 }, workArea, { width: 16, height: 8 })
    // 外框 = 内容区左右各多出 8px（frame.width / 2），上边各多出 4px
    expect(placed.x - 8 + 1904 + 16).toBeLessThanOrEqual(1920)
    expect(placed.y - 4 + 876 + 8).toBeLessThanOrEqual(1032)
    expect(placed.x).toBe(8)
  })

  it('左上也让出半个边框（外框比内容区左右各多 8px）', () => {
    const placed = clampWindowPosition({ x: -40, y: -40, width: 800, height: 600 }, workArea, { width: 16, height: 8 })
    expect(placed.x).toBe(8)
    expect(placed.y).toBe(4)
  })

  it('不传 frame 时与旧行为完全一致（无边框场景不受影响）', () => {
    expect(clampWindowPosition({ x: 300, y: 60, width: 800, height: 600 }, workArea))
      .toEqual({ x: 300, y: 60 })
    expect(clampWindowPosition({ x: 0, y: -50, width: 800, height: 600 }, workArea))
      .toEqual({ x: 0, y: 0 })
  })
})

describe('窗口位置钳制传边框（源码门禁）', () => {
  const source = readFileSync(join(process.cwd(), 'electron', 'mirror', 'window.ts'), 'utf8')

  it('转屏目标的位置钳制带 measuredFrame', () => {
    expect(source).toContain('const placed = clampWindowPosition(target, display.workArea, frame)')
  })

  it('开窗定尺寸后也按实测边框夹一次位置', () => {
    expect(source).toContain('const pushed = clampWindowPosition(')
    expect(source).toContain('screen.getDisplayMatching(here).workArea,')
  })

  it('转屏目标在 setBounds 之前按实测边框夹过位置', () => {
    expect(source).toContain('const placed = clampWindowPosition(target, display.workArea, frame)')
  })
})
