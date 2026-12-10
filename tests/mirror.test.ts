import { describe, it, expect } from 'vitest'
import {
  DEFAULT_MAX_SIZE,
  HEADER_HEIGHT,
  MAX_SIZE_OPTIONS,
  SCRCPY_WINDOW_PREFIX,
  SIDEBAR_WIDTH,
  availableRect,
  buildScrcpyArgs,
  classifyScrcpyFailure,
  fitRect,
  EXSTYLE_TOPMOST,
  mirrorTitleOf,
  hasTopmostExStyle,
  needsRaise,
  parseScrcpyExtraArgs,
  SCRCPY_RESERVED_DISPLAY,
  windowFitSize,
  DEFAULT_SCRCPY_ARGS,
  DEFAULT_CLIPBOARD_CTRL_SHORTCUTS,
  DEFAULT_MIRROR_WINDOW_SCALE,
  MIRROR_WINDOW_SCALES,
  MIRROR_WINDOW_SCALE_RATIO,
  isMirrorWindowScale,
  SCRCPY_KEYBOARD_MODE,
  SCRCPY_LEGACY_CTRL_SHORTCUT_MOD,
  SCRCPY_SHORTCUT_MOD,
} from '../src/shared/mirror'

describe('buildScrcpyArgs', () => {
  it('必须带 -s serial（与 adb 同一条红线）', () => {
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    expect(args.slice(0, 2)).toEqual(['-s', 'ABC123'])
  })

  it('无边框 + 唯一标题前缀', () => {
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    expect(args).toContain('--window-borderless')
    expect(args).toContain('--window-title=' + SCRCPY_WINDOW_PREFIX + 't1')
  })

  it('不带 --render-driver（spike 证明默认 d3d11 够用，少一个变量）', () => {
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    expect(args.some((a) => a.startsWith('--render-driver'))).toBe(false)
  })

  it('不关窗口宽高比锁（关掉之后 scrcpy 把横画面画进竖窗口，看起来先变小）', () => {
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    expect(args).not.toContain('--no-window-aspect-ratio-lock')
  })

  it('带 --no-audio', () => {
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    expect(args).toContain('--no-audio')
  })

  it('不硬编码 --no-mouse-hover（它是可删的默认值，不是内置约束）', () => {
    // 默认值走设置（DEFAULT_SCRCPY_ARGS → 输入框），不由 buildScrcpyArgs 强加：
    // 写死在这里的话，用户在设置里删掉它也不会生效 —— 那是最让人困惑的形态。
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    expect(args).not.toContain('--no-mouse-hover')
    // 但默认值本身必须是它（用户第一次打开设置页看到的就是这行）
    expect(DEFAULT_SCRCPY_ARGS).toBe('--no-mouse-hover')
  })

  it('窗口建在屏幕外（嵌入前不露脸，否则用户先看到一张浮窗）', () => {
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    expect(args).toContain('--window-x=-32000')
    expect(args).toContain('--window-y=-32000')
    // 必须在 --window-title 之后、用户自定义参数之前（用户值追加在最后，不许顶掉它）
    expect(args.indexOf('--window-x=-32000')).toBeGreaterThan(args.indexOf('--window-title=' + SCRCPY_WINDOW_PREFIX + 't1'))
  })

  it('maxSize 拼进 --max-size', () => {
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: 720 })
    expect(args).toContain('--max-size=720')
  })

  it('无线设备序列号（含冒号）原样传递', () => {
    const args = buildScrcpyArgs({ serial: '192.168.1.7:5555', token: 't2', maxSize: 1280 })
    expect(args.slice(0, 2)).toEqual(['-s', '192.168.1.7:5555'])
    expect(args).toContain('--max-size=1280')
  })

  it('两个 token 不同则标题不同（多设备互不认错）', () => {
    const a = buildScrcpyArgs({ serial: 'S1', token: 'aaa', maxSize: DEFAULT_MAX_SIZE })
    const b = buildScrcpyArgs({ serial: 'S2', token: 'bbb', maxSize: DEFAULT_MAX_SIZE })
    expect(a).not.toEqual(b)
    expect(a).toContain('--window-title=' + SCRCPY_WINDOW_PREFIX + 'aaa')
    expect(b).toContain('--window-title=' + SCRCPY_WINDOW_PREFIX + 'bbb')
  })
})

/*
 * 投屏双向剪贴板：Ctrl 归谁处理。
 *
 * 这一组守护的是一条「静默坏掉」的线。两个方向都踩过：
 *   - Ctrl 不在修饰键里 → scrcpy 把 Ctrl+V 原样转发，但设备上什么都没粘贴
 *     （因为 scrcpy 的同步只发生在「它自己拦下 Ctrl+V」的那一刻）；
 *   - Ctrl 在修饰键里（0.11.4）→ scrcpy 拦下 Ctrl+C 只发一个 COPY 键码，
 *     而 DJI / 华为等固件忽略程序化注入的键码，Ctrl+A / Ctrl+C 全都没反应。
 * 正确形态是：Ctrl 交给手机（修饰键只留 Alt / Super），scrcpy 仍会在转发 Ctrl+V
 * 之前同步剪贴板，且 Ctrl+A / Ctrl+C 都是真按键。默认值必须被断言。
 */
describe('buildScrcpyArgs：剪贴板与 Ctrl 归属', () => {
  it('默认修饰键里没有 Ctrl（Ctrl+A / Ctrl+C / Ctrl+V 原样发给手机）', () => {
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    expect(args).toContain('--shortcut-mod=' + SCRCPY_SHORTCUT_MOD)
    expect(SCRCPY_SHORTCUT_MOD).toBe('lalt,lsuper')
    expect(SCRCPY_SHORTCUT_MOD).not.toContain('lctrl')
    // Alt / Super 不能顺手丢掉：丢了一堆 scrcpy 自己的窗口快捷键就没了
    expect(SCRCPY_SHORTCUT_MOD).toContain('lalt')
    expect(SCRCPY_SHORTCUT_MOD).toContain('lsuper')
  })

  it('缺省 = 开，与显式传 true 完全等价（默认值只有一处定义）', () => {
    expect(DEFAULT_CLIPBOARD_CTRL_SHORTCUTS).toBe(true)
    const omitted = buildScrcpyArgs({ serial: 'S1', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    const explicit = buildScrcpyArgs({
      serial: 'S1',
      token: 't1',
      maxSize: DEFAULT_MAX_SIZE,
      clipboardCtrlShortcuts: true,
    })
    expect(omitted).toEqual(explicit)
  })

  it('显式关掉 → 退回把 Ctrl 当快捷键的旧档（含 lctrl），而不是不带该参数', () => {
    const args = buildScrcpyArgs({
      serial: 'ABC123',
      token: 't1',
      maxSize: DEFAULT_MAX_SIZE,
      clipboardCtrlShortcuts: false,
    })
    expect(args).toContain('--shortcut-mod=' + SCRCPY_LEGACY_CTRL_SHORTCUT_MOD)
    expect(SCRCPY_LEGACY_CTRL_SHORTCUT_MOD).toBe('lalt,lsuper,lctrl')
    // 两个档位必须真的不同，否则「开关关掉」等于没关
    expect(SCRCPY_LEGACY_CTRL_SHORTCUT_MOD).not.toBe(SCRCPY_SHORTCUT_MOD)
    // 关掉开关不能顺带少掉别的固定参数
    expect(args).toContain('--no-audio')
    expect(args).toContain('--window-borderless')
  })

  it('排在内置参数之后、自定义参数之前（用户仍可用参数框覆盖它）', () => {
    const args = buildScrcpyArgs({
      serial: 'S1',
      token: 't1',
      maxSize: DEFAULT_MAX_SIZE,
      extraArgs: ['--shortcut-mod=lsuper'],
    })
    const builtin = args.indexOf('--shortcut-mod=' + SCRCPY_SHORTCUT_MOD)
    expect(builtin).toBeGreaterThan(args.indexOf('--max-size=' + String(DEFAULT_MAX_SIZE)))
    // scrcpy 取「最后一次出现」，所以用户的覆盖值必须排在最后
    expect(args[args.length - 1]).toBe('--shortcut-mod=lsuper')
  })
})

/*
 * UHID 键盘：把 PC 键盘模拟成设备上的物理 USB 键盘。
 *
 * sdk（默认注入）模式下，部分固件（实测 DJI RC Plus 2 / Android 11）会忽略
 * 程序化注入的 COPY 键码 —— PC 键盘 Ctrl+A / Ctrl+C 在设备上毫无反应。
 * UHID 让按键走真实 HID 事件路径，全选/复制由设备端应用自己完成。
 */
describe('buildScrcpyArgs：UHID 键盘', () => {
  it('默认带 --keyboard=uhid', () => {
    const args = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: DEFAULT_MAX_SIZE })
    expect(args).toContain('--keyboard=uhid')
    expect(SCRCPY_KEYBOARD_MODE).toBe('uhid')
  })

  it('用户自定义参数里已有 --keyboard 时自动让位（避免 duplicate option 起不来）', () => {
    const args = buildScrcpyArgs({
      serial: 'ABC123',
      token: 't1',
      maxSize: DEFAULT_MAX_SIZE,
      extraArgs: ['--keyboard=sdk'],
    })
    expect(args).toContain('--keyboard=sdk')
    expect(args.filter((a) => a.startsWith('--keyboard'))).toHaveLength(1)
  })

  it('让位判定对 --keyboard= 前缀同样生效', () => {
    const args = buildScrcpyArgs({
      serial: 'ABC123',
      token: 't1',
      maxSize: DEFAULT_MAX_SIZE,
      extraArgs: ['--keyboard=sdk', '--no-mouse-hover'],
    })
    expect(args.filter((a) => a.startsWith('--keyboard'))).toEqual(['--keyboard=sdk'])
  })
})

describe('mirrorTitleOf', () => {
  it('有型号用型号 + serial 后 4 位', () => {
    expect(mirrorTitleOf({ serial: '9N9CN2G0012A3P', model: 'DJI RC Plus 2' })).toBe('DJI RC Plus 2 (2A3P)')
  })

  it('无型号回退「设备」', () => {
    expect(mirrorTitleOf({ serial: '9N9CN2G0012A3P' })).toBe('设备 (2A3P)')
  })

  it('空字符串型号也回退（不显示空括号前缀）', () => {
    expect(mirrorTitleOf({ serial: 'ABCD1234', model: '' })).toBe('设备 (1234)')
  })
})

describe('classifyScrcpyFailure', () => {
  it('认不出设备 → E_DEVICE_OFFLINE', () => {
    expect(classifyScrcpyFailure('ERROR: Could not find any ADB device')).toBe('E_DEVICE_OFFLINE')
  })

  it('ADB 设备找不到（带 serial 的变体）→ E_DEVICE_OFFLINE', () => {
    expect(classifyScrcpyFailure('ERROR: Could not find ADB device 9N9CN2G0012A3P')).toBe('E_DEVICE_OFFLINE')
  })

  it('adb server 起不来 → E_SCRCPY_NO_ADB', () => {
    expect(classifyScrcpyFailure('ERROR: Could not start adb server')).toBe('E_SCRCPY_NO_ADB')
  })

  it('Command not found: [adb] → E_SCRCPY_NO_ADB', () => {
    expect(
      classifyScrcpyFailure("ERROR: Command not found: [/e/AI/x/adb.exe], [start-server]"),
    ).toBe('E_SCRCPY_NO_ADB')
  })

  it('其余 → E_MIRROR_START_FAILED', () => {
    expect(classifyScrcpyFailure('something odd happened')).toBe('E_MIRROR_START_FAILED')
  })

  it('空串 → E_MIRROR_START_FAILED（不抛）', () => {
    expect(classifyScrcpyFailure('')).toBe('E_MIRROR_START_FAILED')
  })
})

describe('availableRect', () => {
  it('扣掉顶栏（上）与右侧侧边栏', () => {
    const r = availableRect({ width: 480, height: 900 }, 1)
    expect(r.x).toBe(0)
    expect(r.y).toBe(HEADER_HEIGHT)
    expect(r.width).toBe(480 - SIDEBAR_WIDTH)
    expect(r.height).toBe(900 - HEADER_HEIGHT)
  })

  it('scaleFactor 2 时全部翻倍（MoveWindow 要物理像素）', () => {
    const r = availableRect({ width: 480, height: 900 }, 2)
    expect(r.y).toBe(HEADER_HEIGHT * 2)
    expect(r.width).toBe(960 - SIDEBAR_WIDTH * 2)
    expect(r.height).toBe(1800 - HEADER_HEIGHT * 2)
  })

  it('scaleFactor 非法（0 / 负数）时按 1 处理，不产生负尺寸', () => {
    for (const bad of [0, -1, Number.NaN]) {
      const r = availableRect({ width: 400, height: 400 }, bad)
      expect(r.width).toBeGreaterThan(0)
      expect(r.height).toBeGreaterThan(0)
    }
  })

  it('窗口比侧边栏还窄时宽度夹到 0（不出现负数）', () => {
    const r = availableRect({ width: 40, height: 100 }, 1)
    expect(r.width).toBe(0)
  })
})

describe('fitRect', () => {
  it('横屏视频放进竖长区域 → 撑满宽度、上下留黑边、垂直居中', () => {
    const r = fitRect({ x: 0, y: 36, width: 368, height: 864 }, 1024, 640)
    expect(r.width).toBe(368)
    expect(r.height).toBe(Math.round(640 * (368 / 1024)))
    // 垂直居中：上下剩余相等
    const topGap = r.y - 36
    const bottomGap = 36 + 864 - (r.y + r.height)
    expect(Math.abs(topGap - bottomGap)).toBeLessThanOrEqual(1)
  })

  it('竖屏视频放进宽区域 → 撑满高度、左右留黑边、水平居中', () => {
    const r = fitRect({ x: 0, y: 0, width: 1000, height: 500 }, 500, 1000)
    expect(r.height).toBe(500)
    expect(r.width).toBe(250)
    expect(r.x).toBe(Math.floor((1000 - 250) / 2))
  })

  it('宽高比一致时不产生黑边（铺满可用区域）', () => {
    const r = fitRect({ x: 10, y: 20, width: 400, height: 200 }, 400, 200)
    expect(r).toEqual({ x: 10, y: 20, width: 400, height: 200 })
  })

  it('视频尺寸未知（0）→ 回落到铺满，不产生 NaN', () => {
    const area = { x: 0, y: 0, width: 100, height: 80 }
    expect(fitRect(area, 0, 640)).toEqual(area)
    expect(fitRect(area, 1024, 0)).toEqual(area)
  })

  it('可用区域为 0 → 回退原值，不抛', () => {
    const area = { x: 0, y: 0, width: 0, height: 0 }
    expect(fitRect(area, 1024, 640)).toEqual(area)
  })

  it('结果永远不超出可用区域', () => {
    for (const [vw, vh] of [[1024, 640], [640, 1024], [1920, 1080], [100, 300]]) {
      const area = { x: 5, y: 7, width: 400, height: 900 }
      const r = fitRect(area, vw, vh)
      expect(r.width).toBeLessThanOrEqual(area.width)
      expect(r.height).toBeLessThanOrEqual(area.height)
      expect(r.x).toBeGreaterThanOrEqual(area.x)
      expect(r.y).toBeGreaterThanOrEqual(area.y)
    }
  })
})

describe('windowFitSize', () => {
  it('窗口刚好装下 16:10 画面：宽 = 视频宽 + 侧边栏，高 = 视频高 + 顶栏', () => {
    const size = windowFitSize(1024, 640, 1, 2000)
    expect(size.width).toBe(1024 + SIDEBAR_WIDTH)
    expect(size.height).toBe(640 + HEADER_HEIGHT)
  })

  it('scaleFactor 2 时视频尺寸减半（DIP 更小），但侧边栏/顶栏不缩', () => {
    const size = windowFitSize(1024, 640, 2, 2000)
    expect(size.width).toBe(512 + SIDEBAR_WIDTH)
    expect(size.height).toBe(320 + HEADER_HEIGHT)
  })

  it('超过 maxHeight 时按比例缩，不拉伸画面', () => {
    const size = windowFitSize(1024, 1024, 1, 500)
    expect(size.height).toBe(500)
    // 等比：宽高比与视频一致（差异只来自取整与固定减项）
    expect(size.width).toBeLessThan(1024 + SIDEBAR_WIDTH)
  })

  it('视频未知（0）→ 给可用的默认尺寸，不是 0×0', () => {
    const size = windowFitSize(0, 0, 1)
    expect(size.width).toBeGreaterThan(SIDEBAR_WIDTH)
    expect(size.height).toBeGreaterThan(HEADER_HEIGHT)
  })

  it('极窄视频也不会把窗口压到放不下六个键', () => {
    const size = windowFitSize(40, 400, 1, 2000)
    expect(size.width).toBeGreaterThanOrEqual(SIDEBAR_WIDTH + 120)
  })

  it('永远不返回负尺寸或 NaN', () => {
    for (const [w, h, s] of [[1024, 640, 1], [0, 640, 1], [1024, 640, 0], [-5, -5, -1]]) {
      const size = windowFitSize(w, h, s)
      expect(Number.isFinite(size.width)).toBe(true)
      expect(size.width).toBeGreaterThan(0)
      expect(size.height).toBeGreaterThan(0)
    }
  })
})

/*
 * 「投屏窗口大小」档位（用户反馈「横屏窗口太大了」）。
 *
 * 三条硬要求：
 *   1. 比例只缩画面，侧边栏与顶栏保持固定像素（小档下按钮不能小到点不准）；
 *   2. 默认档位不当场改变老行为之外的东西 —— 它是中档 70%，横屏不再顶满整块屏；
 *   3. 坏比例（0 / 负数 / 大于 1）按 1 处理：宁可窗口大，也不要缩成一条缝。
 */
describe('投屏窗口大小的档位', () => {
  it('三个档位是 50% / 70% / 100%，默认中档', () => {
    expect(MIRROR_WINDOW_SCALE_RATIO.small).toBe(0.5)
    expect(MIRROR_WINDOW_SCALE_RATIO.medium).toBe(0.7)
    expect(MIRROR_WINDOW_SCALE_RATIO.large).toBe(1)
    expect(DEFAULT_MIRROR_WINDOW_SCALE).toBe('medium')
    expect(MIRROR_WINDOW_SCALES).toEqual(['small', 'medium', 'large'])
  })

  it('只认三个档位（存储层的白名单要用它）', () => {
    expect(isMirrorWindowScale('small')).toBe(true)
    expect(isMirrorWindowScale('large')).toBe(true)
    expect(isMirrorWindowScale('huge')).toBe(false)
    expect(isMirrorWindowScale('Medium')).toBe(false)
    expect(isMirrorWindowScale(undefined)).toBe(false)
    expect(isMirrorWindowScale(0.7)).toBe(false)
  })

  it('不传比例 = 1.0，与本功能上线前的尺寸完全一致', () => {
    expect(windowFitSize(1920, 1200, 1, 900)).toEqual(windowFitSize(1920, 1200, 1, 900, 1))
  })

  it('比例只缩画面：侧边栏与顶栏的像素不缩', () => {
    const full = windowFitSize(1920, 1200, 1, 2000, 1)
    const half = windowFitSize(1920, 1200, 1, 2000, 0.5)
    expect(full.width).toBe(1920 + SIDEBAR_WIDTH)
    expect(half.width).toBe(960 + SIDEBAR_WIDTH)
    // 差的就是被缩掉的那一半画面，侧边栏一个像素都没少
    expect(full.width - half.width).toBe(960)
    expect(half.width - 960).toBe(SIDEBAR_WIDTH)
    expect(half.height - 600).toBe(HEADER_HEIGHT)
  })

  it('中档 0.7：1920 宽的横屏画面不再顶满屏幕（用户报的那个问题）', () => {
    const size = windowFitSize(1920, 1200, 1, 900, 0.7)
    // 1344 + 56 = 1400，比 1920 的屏幕窄出一大截
    expect(size.width).toBe(1400)
    expect(size.width).toBeLessThan(1920)
  })

  it('坏比例（0 / 负数 / 大于 1）按 1 处理，不缩成一条缝也不放大', () => {
    const full = windowFitSize(1920, 1200, 1, 2000, 1)
    for (const bad of [0, -0.5, 2, Number.NaN]) {
      expect(windowFitSize(1920, 1200, 1, 2000, bad), String(bad)).toEqual(full)
    }
  })

  it('再小也不会把窗口压到放不下侧边栏', () => {
    const size = windowFitSize(1920, 1200, 1, 2000, 0.01)
    expect(size.width).toBeGreaterThanOrEqual(SIDEBAR_WIDTH + 120)
  })
})

describe('MAX_SIZE_OPTIONS', () => {
  it('含默认值', () => {
    expect(MAX_SIZE_OPTIONS).toContain(DEFAULT_MAX_SIZE)
  })

  it('全部为正整数且递增', () => {
    for (let i = 0; i < MAX_SIZE_OPTIONS.length; i++) {
      expect(Number.isInteger(MAX_SIZE_OPTIONS[i])).toBe(true)
      expect(MAX_SIZE_OPTIONS[i]).toBeGreaterThan(0)
      if (i > 0) expect(MAX_SIZE_OPTIONS[i]).toBeGreaterThan(MAX_SIZE_OPTIONS[i - 1])
    }
  })
})

describe('自定义 scrcpy 参数：追加与切分', () => {
  it('extraArgs 追加在固定参数**之后**（我们的参数优先，不被用户值顶掉）', () => {
    const args = buildScrcpyArgs({
      serial: 'ABC123',
      token: 't1',
      maxSize: 1024,
      extraArgs: ['--turn-screen-off', '--show-touches'],
    })
    expect(args.slice(-2)).toEqual(['--turn-screen-off', '--show-touches'])
    // 固定参数仍在原位：-s serial 必须是开头两个
    expect(args.slice(0, 2)).toEqual(['-s', 'ABC123'])
    expect(args.indexOf('--max-size=1024')).toBeLessThan(args.indexOf('--turn-screen-off'))
  })

  it('不给 extraArgs 时参数与修前完全一致（不多出空串参数）', () => {
    const withoutExtra = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: 1024 })
    const withEmpty = buildScrcpyArgs({ serial: 'ABC123', token: 't1', maxSize: 1024, extraArgs: [] })
    expect(withoutExtra).toEqual(withEmpty)
    expect(withoutExtra).not.toContain('')
  })

  it('空串 / 纯空白 → 零个参数', () => {
    expect(parseScrcpyExtraArgs('').args).toEqual([])
    expect(parseScrcpyExtraArgs('   \t  ').args).toEqual([])
  })

  it('按空白切分多个参数', () => {
    expect(parseScrcpyExtraArgs('--turn-screen-off  --show-touches').args).toEqual([
      '--turn-screen-off',
      '--show-touches',
    ])
  })

  it('成对引号里的空格不切断参数', () => {
    expect(parseScrcpyExtraArgs('--crop="100:200:300:400" --x=1').args).toEqual([
      '--crop=100:200:300:400',
      '--x=1',
    ])
    expect(parseScrcpyExtraArgs("--record 'C:/a b/c.mp4'").args).toEqual(['--record', 'C:/a b/c.mp4'])
  })

  it('未闭合的引号按「到结尾都是值」处理（不吞掉用户写的东西）', () => {
    expect(parseScrcpyExtraArgs('--record "C:/a b').args).toEqual(['--record', 'C:/a b'])
  })
})

describe('自定义 scrcpy 参数：红线参数被拒绝', () => {
  it('-s / --serial 被拒绝（否则会投到别的设备上）', () => {
    const a = parseScrcpyExtraArgs('-s OTHERDEV')
    expect(a.args).toEqual([])
    expect(a.ignored).toEqual(['-s', 'OTHERDEV'])
    const b = parseScrcpyExtraArgs('--serial=OTHERDEV')
    expect(b.args).toEqual([])
    expect(b.ignored).toEqual(['--serial=OTHERDEV'])
  })

  it('带值保留项的**值**也被吃掉（否则游离参数会被 scrcpy 当成设备序列号）', () => {
    // 这是修前的真实缺陷：只丢 -s，OTHERDEV 会作为位置参数传给 scrcpy = 绕过红线
    const r = parseScrcpyExtraArgs('-s OTHERDEV --show-touches')
    expect(r.args).toEqual(['--show-touches'])
    expect(r.ignored).toEqual(['-s', 'OTHERDEV'])
  })

  it('紧随开关后面的参数不被连坐（--window-borderless 不吃值）', () => {
    const r = parseScrcpyExtraArgs('--window-borderless --show-touches')
    expect(r.args).toEqual(['--show-touches'])
    expect(r.ignored).toEqual(['--window-borderless'])
  })

  it('下一个 token 是另一个开关时不吞（--max-size --show-touches）', () => {
    const r = parseScrcpyExtraArgs('--max-size --show-touches')
    expect(r.args).toEqual(['--show-touches'])
    expect(r.ignored).toEqual(['--max-size'])
  })

  it('--window-title / --window-borderless 被拒绝（嵌入靠它们定位窗口）', () => {
    const r = parseScrcpyExtraArgs('--window-title=hack --window-borderless')
    expect(r.args).toEqual([])
    expect(r.ignored).toEqual(['--window-title=hack', '--window-borderless'])
  })

  it('--window-x / --window-y 被拒绝（改掉就会先看到一张浮在桌面上的画面）', () => {
    expect(parseScrcpyExtraArgs('--window-x=0 --window-y=0').ignored).toEqual(['--window-x=0', '--window-y=0'])
    // 空格写法：值也要一起丢掉，不能留一个游离的 0
    expect(parseScrcpyExtraArgs('--window-x 0').ignored).toEqual(['--window-x', '0'])
  })

  it('--max-size 两种写法都被拒绝（窗口初始尺寸按 1024 预计算）', () => {
    expect(parseScrcpyExtraArgs('--max-size=720').ignored).toEqual(['--max-size=720'])
    // 空格写法会连同值一起被吃掉，不留一个游离的 '720'
    expect(parseScrcpyExtraArgs('--max-size 720').ignored).toEqual(['--max-size', '720'])
  })

  it('被拒的只剔除自己，其余参数照常保留', () => {
    const r = parseScrcpyExtraArgs('--turn-screen-off --max-size=720 --show-touches')
    expect(r.args).toEqual(['--turn-screen-off', '--show-touches'])
    expect(r.ignored).toEqual(['--max-size=720'])
  })

  it('大小写与多余横线也能认出来（--Max-Size / ---serial）', () => {
    expect(parseScrcpyExtraArgs('--Max-Size=720').ignored).toHaveLength(1)
    expect(parseScrcpyExtraArgs('---serial').ignored).toHaveLength(1)
  })

  it('长得像但不相关的参数不被误杀（--stay-awake / -S）', () => {
    expect(parseScrcpyExtraArgs('--stay-awake --show-touches').args).toEqual([
      '--stay-awake',
      '--show-touches',
    ])
    // 大小写归一化：-S 落到保留项 s 上，一并拒掉（宁可多拒，也不赌 scrcpy 版本行为）
    expect(parseScrcpyExtraArgs('-S').ignored).toEqual(['-S'])
  })

  it('界面用的清单与判定表覆盖同一组参数（有条目、不重复）', () => {
    expect(SCRCPY_RESERVED_DISPLAY.length).toBe(5)
    expect(new Set(SCRCPY_RESERVED_DISPLAY).size).toBe(SCRCPY_RESERVED_DISPLAY.length)
  })
})

/**
 * z 序判定（第五个实机缺陷）。
 *
 * 症状：投屏成功后一会儿鼠标点不动，画面却正常。
 * 成因：宿主 resize 时 Chromium 把渲染子窗口插回 z 序最顶，把 scrcpy 压下去；
 * 被压住的窗口画面照样合成，鼠标事件却全被渲染层吃掉。
 *
 * 这里锁的是「什么时候要动手」：动手太频繁会抖，不动手就点不动。
 */
describe('needsRaise', () => {
  it('scrcpy 已在最顶层 → 不动手（否则每 500ms 抖一次）', () => {
    expect(needsRaise([100, 200], 100)).toBe(false)
  })

  it('scrcpy 被渲染层压到下面 → 必须动手', () => {
    expect(needsRaise([200, 100], 100)).toBe(true)
  })

  it('scrcpy 排在第三个也要动手（中间多几个兄弟窗口同理）', () => {
    expect(needsRaise([200, 300, 100], 100)).toBe(true)
  })

  it('列表为空（还没挂上 / 枚举失败）→ 不动手', () => {
    expect(needsRaise([], 100)).toBe(false)
  })

  it('列表里没有 scrcpy（已被销毁）→ 不动手', () => {
    expect(needsRaise([200, 300], 100)).toBe(false)
  })

  it('句柄是 0 → 不动手（SetWindowPos 对 0 必然失败，不要白调一次）', () => {
    expect(needsRaise([200], 0)).toBe(false)
    expect(needsRaise([], 0)).toBe(false)
  })

  it('只有一个子窗口且就是它 → 不动手', () => {
    expect(needsRaise([100], 100)).toBe(false)
  })
})

/**
 * 「宿主窗口是不是被置顶了」。
 *
 * 用户在实机上提的：投屏窗口一旦置顶，切到别的应用时它照样盖在上面。
 * 值直接取自实机读数（0x200100 = 普通窗口，0x200108 = 被置顶）。
 */
describe('hasTopmostExStyle', () => {
  it('实机读到的置顶值 0x200108 判为置顶', () => {
    expect(hasTopmostExStyle(0x200108)).toBe(true)
  })

  it('普通窗口 0x200100 不判为置顶', () => {
    expect(hasTopmostExStyle(0x200100)).toBe(false)
  })

  it('只有 WS_EX_TOPMOST 这一位也判出来（不依赖其它位）', () => {
    expect(hasTopmostExStyle(EXSTYLE_TOPMOST)).toBe(true)
    expect(hasTopmostExStyle(EXSTYLE_TOPMOST | 0x200100)).toBe(true)
  })

  it('只差这一位就不是置顶（差值恰好是 8）', () => {
    expect(hasTopmostExStyle(EXSTYLE_TOPMOST - 1)).toBe(false)
    expect(hasTopmostExStyle(0)).toBe(false)
  })
})
