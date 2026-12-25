/**
 * 投屏（scrcpy 嵌入窗口）的共享类型与纯函数。
 *
 * 红线：本文件同时被渲染层与主进程编译，不得 import 任何 node 内置模块，
 * 也不得出现 Electron / adb 的具体实现 —— 这里只有「拼参数」与「判定」。
 */

/**
 * scrcpy 窗口标题前缀。
 *
 * 嵌入方靠它精确定位 HWND（见 electron/mirror/embed.ts 的 EnumWindows）。
 * 标题里必须带**唯一 token**，否则两台设备同时投屏时会认错窗口 ——
 * 认错的后果是把 A 设备的画面塞进 B 设备的投屏窗口。
 */
export const SCRCPY_WINDOW_PREFIX = 'adbfm-scrcpy-'

/**
 * scrcpy 窗口被嵌入前的「暂存位置」（屏幕外）。
 *
 * ===== 为什么必须把它挪出屏幕（用户反馈的第二次闪烁）=====
 * scrcpy 的窗口一建出来就是**独立顶层窗口**并在自己的位置显示，约 0.4 秒后才被
 * SetParent 拽进投屏窗口。实机采样（EnumWindows，每 40ms）：
 *   t=3.11s 建 SDL_app（隐藏）→ t=3.31s vis=true（在自己的位置）→ t=3.67s parent=宿主。
 * 这 0.36 秒里用户看到的是一张**浮在桌面上的投屏画面**，然后它突然跳进窗口 ——
 * 就是用户说的「scrcpy 界面 B」。
 *
 * 给它一个屏幕外的坐标，窗口照常创建、照常渲染（实测 --window-x=-32000 时
 * 窗口 rect 稳定停在 -32008，画面正常解码），只是没人看得见；
 * 等 MoveWindow 把它摆进客户区时才第一次真正露面。
 *
 * -32000 是 Win32 惯用的「离屏」坐标（SM_XVIRTUALSCREEN 最小也就 -7680 量级），
 * 单屏/多屏/负坐标副屏都不会误露出来。
 */
export const SCRCPY_OFFSCREEN_X = -32000
export const SCRCPY_OFFSCREEN_Y = -32000

/**
 * 默认最大分辨率（设备侧先缩放到这个长边再送 PC）。
 *
 * ===== 为什么从 1024 提到 1920（用户反馈"投屏有点模糊"）=====
 * 1024 会把设备原生画面**缩小**再送过来：DJI RC Plus 2 是 1920×1200，
 * 1024 档下实际只传 1024×640，PC 上再放大到窗口尺寸显示 ——
 * 细笔画文字（"航线管理"、表格里的路线名）细节被抹平，看起来发虚。
 *
 * 实测对照：原生分辨率下 scrcpy 窗口 1497×936，文字锐利；
 * 1024 档下 1024×640，放大后明显发软。
 *
 * 提升到 1920 = 不再缩小（长边 ≤1920 的设备按原样传）。
 * 代价是解码与带宽，但本功能走的是有线 USB，实测无压力；
 * 无线 adb 或低配机器可以用设置页的自定义参数把 --max-size 调回去。
 */
export const DEFAULT_MAX_SIZE = 1920

/**
 * 「投屏窗口大小」的三个档位。
 *
 * ===== 为什么要这个东西（用户反馈）=====
 * 横向投屏时窗口宽度是「视频宽 + 侧边栏」，视频长边又被顶到 1920，
 * 于是在 1920 宽的屏幕上窗口正好顶满整块屏 —— 用户的原话是
 * 「横屏屏幕的宽高太大了」。竖屏窗口只有 443x908，对比之下横屏显得特别夸张。
 *
 * 所以给一个用户可选的档位，默认 70%：横屏窗口约 1400x647，四周留白，
 * 竖屏几乎不受影响（它本来就被 maxHeight 钳住，不是被宽度顶满的）。
 */
export type MirrorWindowScale = 'small' | 'medium' | 'large'

/**
 * 档位 → 画面缩放比例。
 *
 * 注意这个比例**只作用于画面那部分**，侧边栏与顶栏不缩：
 * 56px 的侧边栏要放六个按键，缩到 28px 就点不准了；顶栏文字同理。
 * 见 windowFitSize 的实现。
 */
export const MIRROR_WINDOW_SCALE_RATIO: Record<MirrorWindowScale, number> = {
  small: 0.5,
  medium: 0.7,
  large: 1,
}

/** 默认档位：中档（70%）。首次启动、以及存储里是坏值时都用它。 */
export const DEFAULT_MIRROR_WINDOW_SCALE: MirrorWindowScale = 'medium'

/** 三个档位的固定顺序（界面按这个顺序排，测试按它断言）。 */
export const MIRROR_WINDOW_SCALES: MirrorWindowScale[] = ['small', 'medium', 'large']

/**
 * 这个值是不是合法档位。
 *
 * 存储层用它做白名单校验：设置文件是用户可编辑的，写进一个不存在的档位
 * （比如手改成 "huge"）时必须降级回默认值，而不是让界面渲染出一个空选项。
 */
export function isMirrorWindowScale(value: unknown): value is MirrorWindowScale {
  return value === 'small' || value === 'medium' || value === 'large'
}

/**
 * windowFitSize 的默认高度上限（DIP）。
 *
 * 提出来是因为调用方现在还要传比例（第 5 个参数），
 * 而 JS 的位置参数不能跳过一个 —— 把 900 抄到每个调用点必然会有一天对不上。
 */
export const DEFAULT_WINDOW_MAX_HEIGHT = 900

/**
 * 「投屏参数」输入框的默认值（用户第一次打开设置页看到的就是它）。
 *
 * ===== 为什么放在这里而不是硬编码进 buildScrcpyArgs =====
 * 它是一条**可改的默认**，不是不可变的约束：用户可以把这行删掉。
 * 如果写死在 buildScrcpyArgs 里，用户在输入框里怎么写都关不掉它 ——
 * 那就会看到「设置里明明删了，行为却没变」这种最让人困惑的形态。
 *
 * ===== 为什么是 --no-mouse-hover =====
 * 内嵌窗口里鼠标划过画面时，scrcpy 会把每次移动都当 hover 送到设备，
 * 遥控器这类设备上会看到「光标到处乱飘」。点击与拖拽仍然照常转发。
 *
 * 与红线参数（-s / --window-title / --window-borderless / --max-size）的区别：
 * 那几条改了会让嵌入或设备隔离直接失效，所以用户写不了；这条只是行为偏好。
 */
export const DEFAULT_SCRCPY_ARGS = '--no-mouse-hover'

/**
 * scrcpy 的「快捷键修饰键」：左 Alt / 左 Super —— **刻意不含 Ctrl**。
 *
 * ===== 为什么 Ctrl 不能进来（0.11.4 踩过的坑）=====
 * scrcpy 的规则是：只要按住快捷键修饰键，那个键就归 scrcpy 自己处理、不再转发给设备。
 * 把 lctrl 加进来之后：
 *   - Ctrl+C 变成只发一个 Android「COPY 键码」，而不少固件（实测 DJI RC Plus 2 /
 *     华为 JAD-AL50）**忽略程序化注入的键码** —— 按下去什么都没发生；
 *   - Ctrl+V 走 scrcpy 自己的「写设备剪贴板 + 注入 PASTE」，应用收不到真实按键。
 * 用户要的却是「Ctrl+A / Ctrl+C / Ctrl+V 由手机上的应用自己响应」。
 *
 * 把 Ctrl 让给手机之后，scrcpy 仍会在转发 Ctrl+V 之前先把电脑剪贴板同步进设备
 * （input_manager.c：clipboard_autosync && is_ctrl_v → set_device_clipboard，然后照常转发按键），
 * 所以「电脑复制 → 手机粘贴」照样成立，而且 Ctrl+A / Ctrl+C 都是真按键。
 *
 * Alt / Super 仍然保留：没有它们，scrcpy 自己的窗口快捷键（全屏、旋转…）就没了。
 */
export const SCRCPY_SHORTCUT_MOD = 'lalt,lsuper'

/**
 * 「让 scrcpy 拦下 Ctrl」的兼容档修饰键：左 Alt / 左 Super / 左 Ctrl。
 *
 * 只给「设备端应用完全不响应 Ctrl 组合键」的老设备当退路：此时 Ctrl+C / Ctrl+V
 * 变成 scrcpy 注入的 COPY / PASTE 键码 —— 能用的设备上有效，忽略注入键码的固件上依然无效。
 */
export const SCRCPY_LEGACY_CTRL_SHORTCUT_MOD = 'lalt,lsuper,lctrl'

/**
 * 「Ctrl 交给手机」开关的默认值：开。
 *
 * 开（推荐）= Ctrl+C / Ctrl+A / Ctrl+V 原样转发给手机，由应用自己响应，
 * 这也是 escrcpy 那类工具「键盘映射正常」的原因；
 * 关 = 退回 0.11.4 的老行为，让 scrcpy 把 Ctrl 当自己的快捷键，仅在老设备上试。
 */
export const DEFAULT_CLIPBOARD_CTRL_SHORTCUTS = true

/**
 * 键盘注入模式：UHID（把 PC 键盘模拟成设备的物理 USB 键盘）。
 *
 * ===== 为什么不用默认的 sdk 模式 =====
 * sdk 模式走 Android API 层注入（KeyEvent/文本事件），部分固件（实测 DJI RC Plus 2 /
 * Android 11）会**忽略程序化注入的 COPY 键码** —— 用户在 PC 上按 Ctrl+A / Ctrl+C，
 * 设备上的选区与剪贴板纹丝不动，「全选复制」整条链路失效。
 *
 * UHID 模式下按键以真实 HID 键盘事件进入设备，Ctrl+A / Ctrl+C / Ctrl+V 由
 * 设备端应用自己响应，绕开固件对注入键码的忽略；剪贴板同步仍走
 * scrcpy 默认的 clipboard-autosync（设备剪贴板一变就同步回 PC），链路不变。
 *
 * 放在固定参数区，用户仍可在设置页自定义参数里用 --keyboard=sdk 覆盖：
 * buildScrcpyArgs 检测到 extraArgs 里已有 --keyboard 时会自动让位（见下）。
 */
export const SCRCPY_KEYBOARD_MODE = 'uhid'

/**
 * 可选的最大分辨率档位。
 *
 * 1024 是默认值：这个尺寸在 1080p 屏幕上单窗口显示清晰，
 * 又不至于让 4K 原图把解码线程压满。
 */
export const MAX_SIZE_OPTIONS = [720, 1024, 1280, 1920] as const

/** 设置页可选的投屏分辨率上限（长边 px；0 = 原画不缩放）。 */
export const MIRROR_MAX_SIZE_OPTIONS = [1080, 1440, 1920, 0] as const
export type MirrorMaxSize = (typeof MIRROR_MAX_SIZE_OPTIONS)[number]
export const DEFAULT_MIRROR_MAX_SIZE: MirrorMaxSize = 1920

/** 设置页可选的投屏帧率上限（FPS；0 = 不限，跟随设备刷新率）。 */
export const MIRROR_MAX_FPS_OPTIONS = [30, 60, 90, 120, 0] as const
export type MirrorMaxFps = (typeof MIRROR_MAX_FPS_OPTIONS)[number]
export const DEFAULT_MIRROR_MAX_FPS: MirrorMaxFps = 60

/**
 * 一台设备的投屏会话。
 *
 * 放在 shared 而不是 electron/mirror/service.ts：渲染层的 DshApi 要引用它，
 * 而渲染层不能 import 主进程目录（tsconfig 的 app 工程不含 electron/）。
 */
export interface MirrorSession {
  serial: string
  /** 子进程 pid（极早期退出时可能为 undefined）。 */
  pid: number | undefined
  /** 会话建立时刻（毫秒）。 */
  startedAt: number
  /** 窗口标题里的唯一 token（EnumWindows 靠它定位 HWND）。 */
  token: string
  /** scrcpy 来源与版本，供界面/日志显示。 */
  source: 'bundled' | 'path'
  version: string
  /** 显示名（型号 + serial 尾号）。 */
  title: string
  /**
   * 启动前探测到的屏幕尺寸（已按旋转方向）。
   *
   * 投屏窗口据此**一次性**建出正确比例，避免「先竖后横」的跳变。
   * 探测失败时是 DEFAULT_SCREEN —— 那种情况下退化成旧行为，不影响功能。
   */
  screen: ScreenSize
  /** macOS / Linux 嵌入式投屏的本地 WebSocket 视频与控制流地址（Windows 为 undefined）。 */
  streamUrl?: string
}

/** 会话变化事件（主进程 → 渲染层）。 */
export type MirrorEvent =
  | { kind: 'started'; session: MirrorSession }
  | { kind: 'exited'; serial: string; code: number | null }
  | { kind: 'failed'; serial: string; code: string }

/**
 * 拖拽期间的冻结帧（主进程 → 渲染层，通道 mirror:drag-frame）。
 *
 * ===== 为什么右上角拖动时要「冻一帧」=====
 * 拖动走 Windows 原生 modal move loop，DWM 每移动 1px 都要重新合成
 * 「宿主窗口 + 一个持续刷新中的视频子窗口」—— 这就是「拖动顶栏卡顿」的成因。
 * 解决办法是拖动期间把视频子窗口 SW_HIDE 掉，让移动的只剩一个空壳窗口。
 *
 * 但藏起来之后宿主自己的 HTML 就露出来了：那块区域是 bg-neutral-900 的空画布，
 * 上面还写着「正在等待设备画面出现…」。用户实际看到的是「拖一下就黑一下」。
 *
 * 所以进拖拽那一刻先用 PrintWindow 抓一帧当前画面交给渲染层，用 <img> 盖在
 * 画面区上；松手时（dataUrl 为空串）撤掉，真正恢复的视频窗口随即盖住一切。
 *
 * 为什么必须交给渲染层画、不能用 Win32 覆盖层：Chromium 的内容由它自己的
 * Intermediate D3D Window（DirectComposition）合成，GDI 子窗口的 z 序管不到
 * DComp 视觉树 —— 实测建出来的 STATIC 覆盖层 z 序确实在视频窗口之上、
 * IsWindowVisible 也是 true，但屏幕上一片黑。
 */
/**
 * 全屏转屏时，渲染层用 CSS 把冻帧从旧 fitRect 旋到新 fitRect。
 *
 * 坐标是画面区里的 CSS 像素（不含顶栏）。主进程算好，渲染层只负责播放。
 */
export interface MirrorSpinMotion {
  durationMs: number
  /** 顺时针为正。竖→横为 90，横→竖为 -90。 */
  degrees: number
  dx: number
  dy: number
  scale: number
  from: Rect
}

export interface MirrorDragFrame {
  /**
   * 冻结帧（JPEG data URL）。**空串表示解冻**：把这张图撤掉。
   *
   * 用 JPEG 而不是 PNG：一帧 1344×605 的桌面截图 PNG 有几 MB，走 IPC 要几十毫秒；
   * JPEG 质量 80 大约 60~120KB，转码与传输都在几毫秒量级，而它只显示一次。
   */
  dataUrl: string
  /**
   * 转屏遮罩。缺省 = 拖顶栏冻帧（按比例居中，不模糊、不旋转）。
   *
   * still：模糊底 + 原比例静帧。窗口模式淡出淡入时用，不用竖图硬撑满横屏。
   * spin：全屏外框不动，CSS 把这一帧旋到新朝向的 fitRect。
   */
  motion?: 'still' | 'spin'
  spin?: MirrorSpinMotion
}

/** 侧边栏宽度（CSS 像素 = DIP；MirrorWindow.tsx 的 w-14 必须与它一致）。 */
export const SIDEBAR_WIDTH = 56

/** 顶栏高度（CSS 像素 = DIP；MirrorWindow.tsx 的 h-9 必须与它一致）。 */
export const HEADER_HEIGHT = 36

/** 矩形（物理像素）。 */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * 把「视频该占的区域」算出来：在可用区域里按视频宽高比居中。
 *
 * ===== 为什么必须按宽高比，而不是铺满 =====
 * 实机踩到的缺陷（见 docs/superpowers/spike/scrcpy-embed-production.md 第六节）：
 * 直接把 scrcpy 窗口 MoveWindow 成「可用区域那么大」，视频是 1024×640（16:10）而
 * 竖长的窗口是 424×900 —— scrcpy 会把它自己那层画布铺满窗口、视频居中留黑边，
 * 于是屏幕上下各出现一条巨大的黑带，用户以为投屏坏了。
 *
 * 正确做法：保持视频宽高比，在不超出可用区域的前提下尽量放大，然后居中。
 *
 * @param available 可用区域（不含顶栏与侧边栏），物理像素。
 * @param videoWidth 视频原始宽（scrcpy 窗口的初始宽度）。
 * @param videoHeight 视频原始高。
 */
export function fitRect(available: Rect, videoWidth: number, videoHeight: number): Rect {
  // 退化输入（0 或负数）直接回落到铺满，宁可留黑边也不要算出 NaN 让 MoveWindow 失败
  if (videoWidth <= 0 || videoHeight <= 0 || available.width <= 0 || available.height <= 0) {
    return available
  }
  const scale = Math.min(available.width / videoWidth, available.height / videoHeight)
  const width = Math.max(1, Math.round(videoWidth * scale))
  const height = Math.max(1, Math.round(videoHeight * scale))
  return {
    // 居中：两侧/上下平均分配剩余空间
    x: available.x + Math.floor((available.width - width) / 2),
    y: available.y + Math.floor((available.height - height) / 2),
    width,
    height,
  }
}

/**
 * 两个矩形是不是「同一块地方」（逐边比较，默认容差 1 像素）。
 *
 * 只给窗口管理器的**自愈**判定用：子窗口该在哪、实际在哪，差一两个像素属于
 * DIP → 物理像素换算里的取整抖动（fitRect 用 Math.round/Math.floor），
 * 不值得每 500ms 挪一次 —— 那样画面会持续微抖。差得多才说明真被外部改过。
 */
export function sameRect(a: Rect, b: Rect, tolerance = 1): boolean {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  )
}

/**
 * 缓动曲线：ease-out cubic（起步快、收尾慢）。
 *
 * 转屏补间用它而不是线性插值：人眼对尾段的减速更敏感，加一点缓出，
 * 窗口像是被「甩」到目标尺寸而不是匀速推开 —— 这是「自然」观感的来源。
 *
 * @param t 进度 0..1（越界会被夹住，调用方不必自己钳）
 */
export function easeOutCubic(t: number): number {
  const ratio = t <= 0 ? 0 : t >= 1 ? 1 : t
  const rest = 1 - ratio
  return 1 - rest * rest * rest
}

/**
 * 两个矩形之间按进度线性插值（四个分量各自插值，结果取整）。
 *
 * x/y 与宽高一起插值：只补宽度不补位置的话，窗口会在动画最后一帧
 * 「跳」到正确位置（setContentSize 不动左上角），看上去比瞬跳更糟。
 */
export function lerpRect(from: Rect, to: Rect, t: number): Rect {
  const ratio = t <= 0 ? 0 : t >= 1 ? 1 : t
  const at = (a: number, b: number): number => Math.round(a + (b - a) * ratio)
  return {
    x: at(from.x, to.x),
    y: at(from.y, to.y),
    width: at(from.width, to.width),
    height: at(from.height, to.height),
  }
}

/**
 * 视频区在窗口里的位置（可用区域）。
 *
 * 三个减项都对应屏幕上真实存在的东西，少减一个就会被原生子窗口盖住：
 *   - 顶栏（HEADER_HEIGHT）：原生窗口永远画在渲染层之上，盖住顶栏会让
 *     「投屏中 / 关闭按钮」全部消失；
 *   - 侧边栏（SIDEBAR_WIDTH）：在**右侧**，所以只减宽度、x 从 0 开始；
 *   - 各乘以 scaleFactor：MoveWindow 要物理像素，Electron 给的是 DIP。
 */
export function availableRect(
  content: { width: number; height: number },
  scaleFactor: number,
): Rect {
  const scale = scaleFactor > 0 ? scaleFactor : 1
  const sidebar = Math.round(SIDEBAR_WIDTH * scale)
  const header = Math.round(HEADER_HEIGHT * scale)
  return {
    x: 0,
    y: header,
    width: Math.max(0, Math.round(content.width * scale) - sidebar),
    height: Math.max(0, Math.round(content.height * scale) - header),
  }
}

/**
 * 窗口内容区该多大（DIP），让画面**刚刚好**装下、不留黑边。
 *
 * ===== 为什么需要这一步（实机踩到的第三个缺陷）=====
 * 一开始窗口固定 480×900。而设备画面是 1024×640（16:10 横屏）——
 * 一个竖长的窗口装横屏画面，无论怎么居中，上下都会留出几百像素的黑带。
 * 实测截图里画面只占窗口中间约 1/3，看起来像「投屏只投了一小块」。
 *
 * 正确做法：窗口尺寸由视频尺寸决定。宽 = 视频宽 + 侧边栏，高 = 视频高 + 顶栏。
 * 这样默认打开就严丝合缝；用户拉窗口时再由 fitRect 居中（那时黑边是用户自己的选择）。
 *
 * @param maxHeight 屏幕可用高度的上限（DIP），防止 4K 设备把窗口撑出屏幕。
 * @param ratio     画面缩放比例（1 = 原始大小）。来自设置页的「投屏窗口大小」，
 *   **只缩画面**：侧边栏与顶栏保持固定像素，否则小档下按钮会小到点不准。
 */
export function windowFitSize(
  videoWidth: number,
  videoHeight: number,
  scaleFactor: number,
  maxHeight = DEFAULT_WINDOW_MAX_HEIGHT,
  ratio = 1,
): { width: number; height: number } {
  const scale = scaleFactor > 0 ? scaleFactor : 1
  // 退化输入 → 给一个能用的默认值，不要算出 0×0 的窗口（用户会以为程序没启动）
  if (videoWidth <= 0 || videoHeight <= 0) return { width: 420, height: 780 }

  // 比例越界（0 / 负数 / 大于 1）一律按 1 处理：宁可窗口大，也不要缩成一条缝
  const shrink = ratio > 0 && ratio <= 1 ? ratio : 1

  // 视频换算到 DIP、按档位缩放后再加上顶栏/侧边栏（后两者不缩）
  let width = Math.round((videoWidth * shrink) / scale) + SIDEBAR_WIDTH
  let height = Math.round((videoHeight * shrink) / scale) + HEADER_HEIGHT

  // 太高就按比例缩回去（不能只压高度，否则画面被拉伸）
  if (height > maxHeight) {
    const ratio = maxHeight / height
    width = Math.round(width * ratio)
    height = maxHeight
  }
  // 太窄的窗口连六个按键都放不下（侧边栏 56 + 画面至少 120）
  const minWidth = SIDEBAR_WIDTH + 120
  if (width < minWidth) {
    const ratio = minWidth / width
    width = minWidth
    height = Math.round(height * ratio)
  }
  return { width, height }
}

/**
 * 把窗口尺寸钳进屏幕可用区域（DIP）。
 *
 * ===== 为什么 windowFitSize 不够（真机踩到的）=====
 * windowFitSize 只钳高度（maxHeight=900），宽度是「视频宽 / scale + 侧边栏」算出来的。
 * 设备转成横屏时视频是 1920 档（videoSizeFor 的长边上限），在 1920 宽的屏幕上
 * 算出的窗口宽 ≈ 1959 DIP —— 比屏幕还宽，窗口右侧直接被推出屏幕外，
 * 用户看到的是「转屏后窗口一半在屏幕外，按钮点不到」。
 *
 * 实测：竖屏窗口 427×900 → 转横屏后 1956×900，右边界 1990 > 1920。
 * 而**首次打开**不会：那条路径用的是实测的视频矩形（约 1384×768），本来就更小。
 * 所以这个钳制专门为「按设备分辨率推算尺寸」的路径补上。
 *
 * 按比例缩（不是只压宽），否则画面被拉伸。
 *
 * @param workArea 屏幕可用区域（**DIP**）。Electron 的 screen 模块一律返回 DIP
 *   （Display.workAreaSize 就是 DIP），而 windowFitSize 的返回值也是 DIP、
 *   win.setContentSize 收的也是 DIP —— 三者同一口径，这里不再二次换算。
 * @param frame    窗口边框占的额外宽高（DIP）。size 是**内容区**尺寸，
 *   但屏幕上占到的是内容区 + 边框。真机实测：内容区 1920 时外框 1928，
 *   右边界 1928 > 1920 —— 只差 8px，窗口右边仍被切掉一点。默认 0（无边框）。
 */
export function clampToWorkArea(
  size: { width: number; height: number },
  workArea: { width: number; height: number },
  frame: { width: number; height: number } = { width: 0, height: 0 },
): { width: number; height: number } {
  const availWidth = Math.floor(workArea.width - Math.max(0, frame.width))
  const availHeight = Math.floor(workArea.height - Math.max(0, frame.height))
  // 测不到可用区域（0/负）时原样返回：宁可窗口偏大，也不要把窗口缩成 0
  if (availWidth <= 0 || availHeight <= 0 || size.width <= 0 || size.height <= 0) return size
  const ratio = Math.min(1, availWidth / size.width, availHeight / size.height)
  if (ratio >= 1) return size
  return {
    width: Math.max(1, Math.round(size.width * ratio)),
    height: Math.max(1, Math.round(size.height * ratio)),
  }
}

/**
 * 「重置窗口大小」要动的**是哪一对边**：左右有黑块动宽，上下有黑块动高，都没有就不动。
 *
 * 只修带黑边的那一对，另一维一个像素都不改 —— 用户拉窗口时通常就是想让某个方向
 * 更长一些，此时那一维已经贴合，再按画面比例整体重算会把他的调整抹掉，
 * 看起来像「点了重置，白拉了」。
 */
export type ResetAxis = 'width' | 'height' | 'none'

/** 黑块判定容差（DIP）：一两个像素是取整抖动，不算黑块，否则每点一次窗口都会微抖。 */
const BARS_TOLERANCE = 1

/** 收窄后画面至少要留出的边长（DIP）：再小侧边栏按键就挤到点不到了。 */
const MIN_VIDEO_EXTENT = 120

/**
 * 按**当前画面**判断窗口多出来的黑块在哪一对方向，只收那一边（DIP）。
 *
 * ===== 黑块怎么来的 =====
 * 原生子窗口按画面比例在可用区里居中（见 fitRect）：可用区比画面「胖」时左右留黑，
 * 比画面「瘦」时上下留黑。所以
 *   可用宽 - 可用高 × 画面比例 > 0  → 左右有黑块
 *   可用高 - 可用宽 ÷ 画面比例 > 0  → 上下有黑块
 * 两者互斥（同一组数据不可能同时成立），所以每次只会动一个方向。
 *
 * ===== 为什么不用 windowFitSize 直接重算 =====
 * 那个算式给出的是「原始画面大小」（还带 900 的封顶），会把窗口改成另一个形状，
 * 连已经贴合的边一起改掉。用户要的是「把黑块去掉」，不是「恢复出厂尺寸」。
 *
 * @param videoWidth  当前画面的物理像素宽（scrcpy 子窗口实测或会话屏参推算）
 * @param videoHeight 当前画面的物理像素高
 * @param size        窗口当前内容区尺寸（DIP，win.getContentSize() 的原值）
 * @returns 需要改的轴与改完的内容区尺寸；axis 为 'none' 时尺寸原样返回
 */
export function resetContentSize(
  videoWidth: number,
  videoHeight: number,
  size: { width: number; height: number },
): { axis: ResetAxis; width: number; height: number } {
  const unchanged: { axis: ResetAxis; width: number; height: number } = {
    axis: 'none',
    width: size.width,
    height: size.height,
  }
  // 退化输入不猜：画面尺寸未知、或窗口小到没有画面区时，原样返回
  if (videoWidth <= 0 || videoHeight <= 0 || size.width <= 0 || size.height <= 0) {
    return unchanged
  }
  const usableWidth = size.width - SIDEBAR_WIDTH
  const usableHeight = size.height - HEADER_HEIGHT
  if (usableWidth <= 0 || usableHeight <= 0) return unchanged

  const ratio = videoWidth / videoHeight
  const barsWidth = usableWidth - usableHeight * ratio // > 0 → 左右有黑块
  const barsHeight = usableHeight - usableWidth / ratio // > 0 → 上下有黑块

  /*
   * 收窄有下限：窗口再矮也不能把侧边栏那几个按键挤没（MIN_VIDEO_EXTENT 是画面
   * 至少留出来的边）。这种极小窗口是用户自己拉出来的极端形状，此时宁可留着黑边 ——
   * 按键点不到比黑边严重得多。
   */
  const minWidth = SIDEBAR_WIDTH + MIN_VIDEO_EXTENT
  const minHeight = HEADER_HEIGHT + MIN_VIDEO_EXTENT

  // 左右有黑块：高度不动，宽度收到画面刚好撑满
  if (barsWidth > BARS_TOLERANCE) {
    const width = Math.max(minWidth, Math.round(usableHeight * ratio) + SIDEBAR_WIDTH)
    if (width >= size.width) return unchanged
    return { axis: 'width', width, height: size.height }
  }
  // 上下有黑块：宽度不动，高度收到画面刚好撑满
  if (barsHeight > BARS_TOLERANCE) {
    const height = Math.max(minHeight, Math.round(usableWidth / ratio) + HEADER_HEIGHT)
    if (height >= size.height) return unchanged
    return { axis: 'height', width: size.width, height }
  }
  // 已经贴合（或只差一两个像素的取整抖动）：什么都不动
  return unchanged
}

/**
 * 把窗口挪回屏幕可用区域内（DIP）。
 *
 * ===== 为什么夹了尺寸还得夹位置（真机截图暴露的）=====
 * clampToWorkArea 只保证窗口**装得下**，但 Electron 的 setContentSize 保持左上角不动。
 * 竖屏窗口在屏幕右侧（x=738），转横屏后宽度变成 1920 —— 右边界 2674 远超 1920，
 * 用户看到的是「画面一半在屏幕外、右上角的关闭按钮点不到」。
 * 所以尺寸夹完之后，位置也要跟着夹一次。
 *
 * 优先级：先保证左边可见，再保证右边可见（窗口比屏幕宽时以左边为准，
 * 因为侧边栏按钮在左侧，是必须能点到的）。
 *
 * @param bounds   窗口当前的屏幕坐标与尺寸（DIP）
 * @param workArea 屏幕可用区域（DIP，Electron Display.workArea 就是这个口径）
 */
export function clampWindowPosition(
  bounds: Rect,
  workArea: Rect,
  frame: { width: number; height: number } = { width: 0, height: 0 },
): { x: number; y: number } {
  /*
   * ===== 为什么右下边界要按「内容区 + 边框」算（真机缺陷）=====
   * frame:false 的窗口在 Windows 上有一圈约 8px/边的不可见缩放边框，
   * 但 Electron 的 getBounds() 对这类窗口只返回内容区尺寸。
   * 于是按内容宽判「放得下」会把它放行到 x = 屏幕宽 - 内容宽（实测 17），
   * 真实外框右边界随即变成 17 + 1920 = 1937 > 1920 —— 窗口右边被推出屏幕。
   * 左上同理让出半个边框：外框比内容区左右各多出 frame.width / 2。
   *
   * frame 缺省 0 时与旧行为完全一致（无边框场景不变）。
   */
  const extraWidth = Math.max(0, Math.round(frame.width))
  const extraHeight = Math.max(0, Math.round(frame.height))
  const insetX = Math.round(extraWidth / 2)
  const insetY = Math.round(extraHeight / 2)
  const minX = workArea.x + insetX
  const minY = workArea.y + insetY
  const maxX = workArea.x + workArea.width - bounds.width - (extraWidth - insetX)
  const maxY = workArea.y + workArea.height - bounds.height - (extraHeight - insetY)
  return {
    x: Math.max(minX, Math.min(bounds.x, maxX)),
    y: Math.max(minY, Math.min(bounds.y, maxY)),
  }
}

/**
 * 屏幕尺寸（设备当前生效分辨率，与**旋转方向一致**）。
 *
 * 是旋转后的尺寸：设备横过来时 dumpsys 报 cur=1920x1200，
 * 而不是 Physical size 的 1200x1920。我们要的正是旋转后的那个 ——
 * 它决定了 scrcpy 送来的画面是横的还是竖的。
 */
export interface ScreenSize {
  width: number
  height: number
}

/**
 * 从 `adb shell dumpsys window displays` 的输出里解析当前分辨率。
 *
 * 为什么认 `cur=` 而不是 `init=` / `Physical size`：
 *   - `init=` 与 `Physical size` 不随旋转变化
 *     （实测 DJI RC Plus 2 恒报 1200x1920，即使设备已经横屏）；
 *   - `cur=` 才是当前生效的分辨率（同一台机器横屏时报 1920x1200）。
 * 拿物理尺寸去建窗口，横屏设备就会开出竖窗口 —— 那正是要修的观感问题。
 *
 * @returns 解析失败返回 null（调用方回退默认值，绝不因此让投屏失败）。
 */
export function parseScreenSize(stdout: string): ScreenSize | null {
  /*
   * 一行里可能有多个 `cur=`（多显示器时每个 DisplayDeviceInfo 一段）。
   * 取**第一个**：主显示器在 dumpsys 里排在前面，投屏投的就是主屏。
   */
  const match = /\bcur=(\d+)x(\d+)/.exec(stdout)
  if (match === null) return null
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  return { width, height }
}

/**
 * 按 scrcpy 的 `--max-size` 语义算视频尺寸：**长边**缩到 maxSize，短边等比。
 *
 * 实测对得上：屏幕 1920x1200 + maxSize 1024 → 视频 1024x640（比例 0.533），
 * 与生产环境量到的 scrcpy 子窗口尺寸完全一致；
 * 屏幕 1080x1920 + maxSize 1024 → 视频 1024x576。
 *
 * 只缩不放：设备分辨率比 maxSize 小时保持原样 ——
 * 放大只会让 scrcpy 多传像素，画面并不会更清楚。
 */
export function videoSizeFor(screen: ScreenSize, maxSize: number): ScreenSize {
  if (screen.width <= 0 || screen.height <= 0) return { width: 0, height: 0 }
  const longEdge = Math.max(screen.width, screen.height)
  if (longEdge <= maxSize || maxSize <= 0) return { width: screen.width, height: screen.height }
  const scale = maxSize / longEdge
  return {
    width: Math.max(1, Math.round(screen.width * scale)),
    height: Math.max(1, Math.round(screen.height * scale)),
  }
}

/**
 * 这份尺寸是不是竖向（高 ≥ 宽）。
 *
 * 用「高 ≥ 宽」而不是「高 > 宽」：正方形（投影仪 1:1）按竖屏处理 ——
 * 它没有可翻转的横竖之分，判成竖屏能让「切一下」的行为仍然是确定的。
 */
export function isPortraitScreen(screen: ScreenSize): boolean {
  return screen.height >= screen.width
}

/**
 * 窗口尺寸记忆的朝向键（横 / 竖）。
 *
 * ===== 为什么要按朝向分开记（用户需求）=====
 * 用户的原话是「记住上一次横竖屏当时我手动调整的窗口宽高」——
 * 横屏下他手拉成 1200x800 是为了看表格，竖屏下拉成 460x908 是为了贴边。
 * 只记一个尺寸的话，转一次屏就把他另一个朝向的形状覆盖掉了。
 */
export type MirrorOrientation = 'portrait' | 'landscape'

/** 记住的投屏窗口**内容区**尺寸（DIP，不含窗口边框，与 setContentSize 同口径）。 */
export interface MirrorWindowSize {
  width: number
  height: number
}

/**
 * 这份屏幕尺寸属于哪个朝向键。
 *
 * 用 isPortraitScreen 同一判据（高 ≥ 宽即竖），保证「记录」与「读取」
 * 永远落在同一个键上 —— 两处判据不一致会让记忆静默失效。
 */
export function orientationOf(screen: ScreenSize): MirrorOrientation {
  return isPortraitScreen(screen) ? 'portrait' : 'landscape'
}

/**
 * 这份值能不能当窗口尺寸记忆用。
 *
 * 记忆落在用户可手改的 settings.json 里，所以读回来什么都可能有：
 * 字符串、0、负数、NaN、缺字段。校验不过就当作「没记过」，
 * 让调用方回退到自动算式 —— 绝不拿一个坏值去 setContentSize（会算出 0×0 的窗口）。
 */
export function isMirrorWindowSize(value: unknown): value is MirrorWindowSize {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { width?: unknown; height?: unknown }
  const usable = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n > 0
  return usable(candidate.width) && usable(candidate.height)
}

/**
 * 用户手动拉窗口之后，多久没有新动作才把它记下来（毫秒）。
 *
 * 拖拽一次实测触发 30+ 次 resize；每次都写盘既是无谓 IO，也会把中间态
 * （比如刚拖到 500px 就松手）记下来。400ms 是「松手了」与「还在拖」的折中。
 */
export const MIRROR_SIZE_MEMORY_DEBOUNCE_MS = 400

/**
 * 两份尺寸的**朝向**是否一致（都为横，或都为竖）。
 *
 * ===== 为什么只比朝向，不比具体像素 =====
 * 转屏跟随的唯一触发条件就是「横竖翻转了」。同一朝向内的尺寸变化（分屏、导航栏
 * 收起、分辨率被改成非标准值）不该把投屏窗口重新捏一遍 —— 那会让用户正在看的
 * 窗口莫名其妙跳尺寸，而画面本身其实还是同一个方向。
 *
 * 任一份尺寸退化（0 或负）时返回 true（当作「没变」）：宁可不动作，
 * 也不要在测不到尺寸的时刻去重排窗口。
 */
export function sameOrientation(a: ScreenSize, b: ScreenSize): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return true
  return isPortraitScreen(a) === isPortraitScreen(b)
}

/**
 * 子窗口这块尺寸是不是「上一帧画面转了 90 度」，而不是还在 resize 的半截。
 *
 * scrcpy 转屏时会先把自己的窗口改成中间尺寸，面积会明显变小。
 * 那种样本不能拿来重排宿主，否则窗口会先缩一下再撑开，看起来抖了一次。
 * 转完之后面积和原来接近（只是宽高对调），所以用面积比卡在 0.5～2。
 */
export function isPlausibleRotation(previous: ScreenSize, next: ScreenSize): boolean {
  if (sameOrientation(previous, next)) return false
  if (previous.width < 320 || previous.height < 320 || next.width < 320 || next.height < 320) return false
  const previousArea = previous.width * previous.height
  if (previousArea <= 0) return false
  const ratio = (next.width * next.height) / previousArea
  return ratio >= 0.5 && ratio <= 2
}

/**
 * 全屏 CSS 旋转的方向。
 *
 * 设备没把传感器方向传上来，只知道宽高对调。方向固定成「竖→横顺时针、横→竖逆时针」，
 * 同一次转屏不会忽左忽右。同朝向（分屏、导航栏）不转。
 */
export function rotationDegrees(
  from: { width: number; height: number },
  to: { width: number; height: number },
): number {
  if (from.width <= 0 || from.height <= 0 || to.width <= 0 || to.height <= 0) return 0
  const fromPortrait = from.height >= from.width
  const toPortrait = to.height >= to.width
  if (fromPortrait === toPortrait) return 0
  return fromPortrait ? 90 : -90
}

/**
 * 把旧画面矩形旋到新 fitRect 需要的平移、角度和缩放。
 *
 * 元素先摆在 from 上，transform-origin 在中心。±90° 之后宽高对调，
 * 再乘 scale，中心再平移 (dx, dy)，视觉外框就和 to 重合。
 * 全屏 SW_SHOW 时原生子窗口已经 MoveWindow 到同一个 to，两层对齐。
 */
export function spinPose(from: Rect, to: Rect): { degrees: number; dx: number; dy: number; scale: number } {
  const degrees = rotationDegrees(from, to)
  const fromCx = from.x + from.width / 2
  const fromCy = from.y + from.height / 2
  const toCx = to.x + to.width / 2
  const toCy = to.y + to.height / 2
  const swapped = degrees === 90 || degrees === -90
  const basisW = swapped ? from.height : from.width
  const basisH = swapped ? from.width : from.height
  const scaleW = basisW > 0 ? to.width / basisW : 1
  const scaleH = basisH > 0 ? to.height / basisH : 1
  const scale = Math.min(scaleW, scaleH)
  return {
    degrees,
    dx: toCx - fromCx,
    dy: toCy - fromCy,
    scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
  }
}

/** 探测不出分辨率时的回退值（常见竖屏手机 1080×1920，缩到 1024 长边）。 */
export const DEFAULT_SCREEN: ScreenSize = { width: 1080, height: 1920 }

/* ============ 嵌入窗口的 z 序判定 ============ */

/**
 * WS_EX_TOPMOST（winuser.h 原值）。
 *
 * 放在 shared 里是为了让「宿主窗口是不是被置顶了」这条判定有真门禁：
 * 投屏窗口**不该**置顶 —— 用户切到别的应用时，投屏窗口必须让位。
 */
export const EXSTYLE_TOPMOST = 0x00000008

/**
 * 宿主的扩展样式里是否带着「总在最前」。
 *
 * ===== 为什么要专门判这件事 =====
 * 投屏窗口被置顶后，用户切到浏览器/聊天工具时它照样盖在上面，
 * 看起来像「投屏把别的应用挡住了」。这是用户在实机上直接提出要去掉的行为。
 *
 * 置顶位可能由系统或 Chromium 在某些时机补上（实测宿主会在运行中被置为
 * 0x200108），所以只能在运行期反复核对并清掉，不能只在建窗口时设一次。
 */
export function hasTopmostExStyle(exStyle: number): boolean {
  return (exStyle & EXSTYLE_TOPMOST) !== 0
}

/**
 * 宿主窗口里「鼠标会落到谁身上」—— 该不该把 scrcpy 子窗口重新提到最上层。
 *
 * ===== 为什么需要这条判定（实机踩到的第五个缺陷）=====
 * 投屏窗口是「Chromium 的渲染子窗口 + 我们 SetParent 进来的 scrcpy 子窗口」两个兄弟窗口，
 * 谁在 z 序上面谁收鼠标。实测：
 *   - 刚嵌入时 ShowWindow 会把 scrcpy 顶上去，所以「投屏成功后一会儿鼠标是能点的」；
 *   - 之后**只要宿主窗口发生一次 resize**（嵌入流程自己那次 setContentSize、用户拉窗口、
 *     甚至切焦点引起的重排），Chromium 就把自己的 Chrome_RenderWidgetHostHWND 重新插回
 *     z 序最顶，把 scrcpy 压到下面；
 *   - 而且这个覆盖是「粘住」的：尺寸改回去也不回升，MoveWindow 又只改位置不动 z 序。
 *
 * 症状正是用户报的「画面还在，鼠标点了没反应」—— 事件全被渲染层吃掉，
 * 而侧边栏按键走 adb 所以看起来一切正常。
 *
 * @param visibleTopDown 宿主窗口的**可见**子窗口句柄，按 z 序从上到下。
 * @param childHwnd 我们嵌进去的那个 scrcpy 窗口句柄。
 * @returns true = 需要把它提到顶层。
 *
 * 判定只看「是不是第一个」：z 序里只有最上面那个窗口能收到鼠标。
 * 不可见的子窗口（scrcpy 自己的 OimeTsfNotifyWindow 就是 0×0 且不可见）
 * 由调用方在枚举时过滤掉，所以这里不做可见性判断 —— 那是 Win32 的事，不是纯函数的。
 */
export function needsRaise(visibleTopDown: readonly number[], childHwnd: number): boolean {
  if (childHwnd === 0) return false
  /*
   * 列表为空 = 宿主还没有子窗口（或枚举失败）。
   *
   * 此时**不**提层：没有证据说明它被压住了，而无条件 SetWindowPos 会在
   * 每个看门狗周期都触发一次重排，画面会抖。
   */
  if (visibleTopDown.length === 0) return false
  /*
   * 找不到 childHwnd = 窗口已经被销毁或还没挂上去。
   * 提一个不存在的窗口没有意义（SetWindowPos 会失败），交给调用方处理。
   */
  if (!visibleTopDown.includes(childHwnd)) return false
  return visibleTopDown[0] !== childHwnd
}

/** 拼 scrcpy 命令行参数所需的输入。 */
export interface ScrcpyArgsInput {
  /** 设备序列号。**每条 scrcpy 命令都必须带 -s**，与 adb 调用同一条红线。 */
  serial: string
  /** 本窗口的唯一 token（由调用方生成，如 serial 尾号 + 时间戳）。 */
  token: string
  /** 最大分辨率（长边像素）。 */
  maxSize: number
  /**
   * 是否把左 Ctrl 也当成 scrcpy 的快捷键修饰键（决定 Ctrl+C / Ctrl+V 是否等于
   * 「在手机上复制 / 粘贴」）。省略时按 {@link DEFAULT_CLIPBOARD_CTRL_SHORTCUTS} 处理。
   */
  clipboardCtrlShortcuts?: boolean
  /**
   * 用户在设置里填的自定义参数（已过 parseScrcpyExtraArgs 过滤）。
   *
   * 追加在**固定参数之后**：固定参数是嵌入与多设备隔离的前提，
   * 顺序写反会让用户的值被我们覆盖，而覆盖是静默的 —— 用户会以为自己填错了。
   */
  extraArgs?: readonly string[]
}

/**
 * 拼 scrcpy 命令行参数。
 *
 * 刻意**不加** `--render-driver`：spike 实测（docs/superpowers/spike/scrcpy-embed-result.md）
 * 默认 d3d11 在真子窗口下画面正常，多一个开关就多一个「换台机器就黑屏」的变量。
 *
 * 刻意加 `--no-audio`：本功能不涉及声音，少一个线程模型变量，
 * 也避免与设备的音频焦点打架。
 */
export function buildScrcpyArgs(input: ScrcpyArgsInput): string[] {
  const ctrlShortcuts = input.clipboardCtrlShortcuts !== false
  return [
    '-s',
    input.serial,
    '--window-borderless',
    '--window-title=' + SCRCPY_WINDOW_PREFIX + input.token,
    /*
     * 先把窗口建在屏幕外，嵌入时再 MoveWindow 拽进客户区。
     * 不这么做的话，scrcpy 会先在自己的位置显示约 0.4 秒 —— 用户看到的
     * 是一张浮在桌面上的投屏画面，随后才跳进窗口（实测 t=3.31s→3.67s）。
     */
    '--window-x=' + String(SCRCPY_OFFSCREEN_X),
    '--window-y=' + String(SCRCPY_OFFSCREEN_Y),
    '--no-audio',
    '--max-size=' + String(input.maxSize),
    /*
     * 剪贴板的关键一行：修饰键**不含** Ctrl，把 Ctrl 留给手机上的应用自己响应。
     * scrcpy 会在转发 Ctrl+V 之前先把电脑剪贴板同步进设备，双向同步照样成立。
     * 关掉开关则退回「让 scrcpy 拦下 Ctrl」的老行为（仅老设备兼容用）。
     * 放在固定参数区（而不是 extraArgs 之后），是为了让用户仍能在自定义参数里
     * 用 --shortcut-mod 覆盖它 —— 这是唯一需要覆盖它的场景。
     */
    '--shortcut-mod=' + (ctrlShortcuts ? SCRCPY_SHORTCUT_MOD : SCRCPY_LEGACY_CTRL_SHORTCUT_MOD),
    /*
     * UHID 键盘：让 Ctrl+A / Ctrl+C 成为设备端真实响应的物理键盘事件。
     * 若用户已在自定义参数里写了 --keyboard（任何模式），我们这条自动让位 ——
     * scrcpy 对重复的 --keyboard 会报「duplicate option」，宁可少一条也不能让它起不来。
     */
    ...(input.extraArgs?.some((a) => /^--keyboard(=.*)?$/.test(a))
      ? ([] as const)
      : (['--keyboard=' + SCRCPY_KEYBOARD_MODE] as const)),
    // 自定义参数放最后：我们自己的固定参数优先，用户值只做追加
    ...(input.extraArgs ?? []),
  ]
}

/**
 * 投屏窗口的显示名：型号 + serial 后 4 位。
 *
 * 为什么带后 4 位：同事的机器与自己的机器型号相同是常态，
 * 只显示型号的话任务栏里两个窗口长得一模一样。
 */
export function mirrorTitleOf(device: { serial: string; model?: string }): string {
  const tail = device.serial.slice(-4)
  const name = device.model !== undefined && device.model !== '' ? device.model : '设备'
  return name + ' (' + tail + ')'
}

/**
 * 把 scrcpy 的 stderr 收敛成错误码。
 *
 * 只认两条最关键的失败形态（其余一律归为启动失败）：
 * 认不出设备、找不到 adb。前者用户能自己修（插线/授权），
 * 后者的修法是装 scrcpy 或配 PATH —— 两者给同一句「启动失败」等于把用户堵死。
 */
export function classifyScrcpyFailure(stderr: string): string {
  if (/Could not find any ADB device|Could not find ADB device/i.test(stderr)) return 'E_DEVICE_OFFLINE'
  if (/Could not start adb server|Command not found: \[.*adb/i.test(stderr)) return 'E_SCRCPY_NO_ADB'
  return 'E_MIRROR_START_FAILED'
}

/* ============ 自定义 scrcpy 参数（设置页的一个输入框） ============ */

/**
 * 用户**不能**覆盖的参数。
 *
 * 每一条都是「写错了不是难看，而是功能直接坏」：
 *   - `-s` / `--serial`：会把画面投到**另一台设备**上，用户完全看不出发生了什么；
 *   - `--window-title`：嵌入靠标题里的唯一 token 找 HWND，改掉就永远找不到窗口；
 *   - `--window-borderless`：有边框的 scrcpy 窗口 SetParent 之后画面异常（spike 实测）；
 *   - `--max-size`：投屏窗口的初始尺寸按 DEFAULT_MAX_SIZE 预先算好，
 *     用户改了会让窗口「先按 1024 建、再校正」，也就是用户可见的跳变。
 *
 * 存的是**比较用的归一化形式**（去前导横线、小写、只留主干），
 * 这样 `--max-size 720` 与 `--max-size=720` 能被同一条规则拦下。
 */
const RESERVED_SCRCPY_OPTIONS: readonly { name: string; takesValue: boolean }[] = [
  // 带值的四项：写 `-s X` 时 X 也得一起丢掉，否则它会变成一个游离参数
  { name: 's', takesValue: true },
  { name: 'serial', takesValue: true },
  { name: 'window-title', takesValue: true },
  { name: 'max-size', takesValue: true },
  // 窗口先在屏幕外建好，嵌入时再摆进客户区；用户改掉就会先看到一张浮窗
  { name: 'window-x', takesValue: true },
  { name: 'window-y', takesValue: true },
  // 纯开关：没有值可丢，紧跟其后的参数是用户自己的，不能连坐
  { name: 'window-borderless', takesValue: false },
]

/**
 * 给界面显示的「会被忽略的参数」清单。
 *
 * 与上面的判定表分开写：判定表存归一化形式（`s`），这里存用户看得懂的形式（`-s`）。
 * 合成一份会让要么判定漏掉 `--serial`、要么界面显示一行没有横线的怪东西。
 */
export const SCRCPY_RESERVED_DISPLAY: readonly string[] = [
  '-s / --serial',
  '--window-title',
  '--window-borderless',
  '--max-size',
  '--window-x / --window-y',
]

/**
 * 把用户填的一整行参数切成 argv。
 *
 * ===== 为什么要自己切，而不是 raw.split(' ') =====
 * `--crop=100:200` 这种没空格没关系，但 `--window-title="a b"`（用户想传带空格的
 * 值）用空格切会变成两个参数，其中一个是残缺的引号串，scrcpy 直接报"invalid argument"。
 * 所以支持成对引号：遇 `"` 或 `'` 进入引号模式，直到同一个字符再闭合。
 *
 * ===== 为什么不做 shell 语法（反斜杠转义 / 变量展开） =====
 * 这里**不是 shell**：scrcpy 收到的是 argv 数组，多余的解释只会制造
 * 「我写的命令在命令行能跑、在这里跑不了」的困惑。只做「空白分隔 + 成对引号」两件事。
 *
 * @returns args 是可直接追加进 argv 的片段；ignored 是被拒绝的原始参数（界面要显示出来，
 *          否则用户填的值静默消失，他会以为是自己没保存）。
 */
export function parseScrcpyExtraArgs(raw: string): { args: string[]; ignored: string[] } {
  const args: string[] = []
  const ignored: string[] = []

  const tokens = splitArgs(raw)
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const reserved = reservedScrcpyOption(token)
    if (reserved === undefined) {
      args.push(token)
      continue
    }
    ignored.push(token)
    /*
     * 带值的保留项还要吃掉它的值。
     *
     * 不吃的话 `-s OTHERDEV` 会变成「`-s` 被拒 + `OTHERDEV` 作为游离参数传给 scrcpy」——
     * 而 scrcpy 的游离参数恰恰就是设备序列号，等于换个写法绕过了红线。
     * 只在没有 `=` 时才吃下一个 token：`--max-size=720` 的值已经在同一个 token 里。
     * 下一个 token 以 `-` 开头时不吞（那是用户的下一个开关，不是一个值）。
     */
    if (reserved.takesValue && !token.includes('=')) {
      const next = tokens[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        ignored.push(next)
        i++
      }
    }
  }
  return { args, ignored }
}

/**
 * 按空白切分，支持成对引号。
 *
 * 未闭合的引号（用户写了一半）按「到结尾为止都是值」处理，而不是丢弃 ——
 * 丢弃会让用户填的东西凭空少一段，比给 scrcpy 一个奇怪的参数更难排查。
 */
function splitArgs(raw: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: string | null = null
  let started = false // 区分「空串参数」与「还没开始」（'' 是合法参数，不能被吞掉）

  for (const ch of raw) {
    if (quote !== null) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (started || current !== '') {
        out.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (started || current !== '') out.push(current)
  return out
}

/**
 * 这个参数是不是被红线保留的选项。
 *
 * 三种写法都要认：`-s`、`--serial`、`--serial=ABC`。
 * 归一化后前面两段都落到 `s` / `serial` 上，所以只比较主干即可。
 */
function reservedScrcpyOption(token: string): { name: string; takesValue: boolean } | undefined {
  if (!token.startsWith('-')) return undefined
  const body = token.replace(/^-+/, '')
  /*
   * 归一化时**忽略大小写**：scrcpy 自己的选项是大小写敏感的，我们用更严的判定 ——
   * `--MAX-SIZE=720` 在 scrcpy 那儿会被当未知参数忽略，但用户显然是想改分辨率；
   * 与其赌每个版本的行为，不如统一拒掉并在界面上显示出来。
   */
  const name = (body.split('=')[0] ?? '').toLowerCase()
  return RESERVED_SCRCPY_OPTIONS.find((option) => option.name === name)
}
