import { BrowserWindow, nativeImage, screen } from 'electron'
import type { MirrorDragFrame, MirrorSession, MirrorSpinMotion } from '../../src/shared/mirror'
import {
  DEFAULT_MAX_SIZE,
  DEFAULT_WINDOW_MAX_HEIGHT,
  MIRROR_WINDOW_SCALE_RATIO,
  SCRCPY_WINDOW_PREFIX,
  availableRect,
  clampToWorkArea,
  clampWindowPosition,
  easeOutCubic,
  fitRect,
  needsRaise,
  sameOrientation,
  MIRROR_SIZE_MEMORY_DEBOUNCE_MS,
  orientationOf,
  resetContentSize,
  sameRect,
  spinPose,
  videoSizeFor,
  windowFitSize,
  type MirrorOrientation,
  type MirrorWindowScale,
  type MirrorWindowSize,
  type Rect,
  type ScreenSize,
} from '../../src/shared/mirror'
import {
  captureWindow,
  clearHostTopmost,
  embedWindow,
  findWindowByTitle,
  focusEmbedded,
  hideEmbedded,
  isEmbeddedFocused,
  isEmbeddedOnTop,
  isEmbeddedVisible,
  raiseEmbedded,
  releaseStuckModifiers,
  resizeEmbedded,
  showEmbedded,
  visibleChildHandles,
  windowRectOf,
  type EmbeddedWindow,
} from './embed'
import {
  WM_PARENTNOTIFY,
  parseParentNotifyClick,
  pointInRect,
  shouldRefocusEmbedded,
} from './focus-guard'
import { CH } from '../ipc/channels'

/**
 * 投屏窗口（每台设备一个）。
 *
 * ===== 结构 =====
 * 一个 frame:false 的 BrowserWindow，渲染层画左侧 56px 的竖排六个按键（侧边栏），
 * 右侧留空 —— 那块空白**不是** DOM，而是用 SetParent 把 scrcpy 的原生窗口嵌进去。
 * 这样控制区是真正的 HTML（可做悬停/禁用/主题），画面是真正的 scrcpy（零转码延迟）。
 *
 * ===== 为什么画面那块必须留空 =====
 * 嵌入的原生窗口是宿主窗口的**子窗口**，它永远画在渲染层之上。
 * 如果那块区域还画了东西，用户会看到「一个洞」—— 内容被原生窗口盖住。
 * 所以渲染层只画侧边栏，其余部分保持透明/空。
 */

export interface MirrorWindowManagerDeps {
  /** 开发/生产入口（与主窗口同一套 loadURL 逻辑）。 */
  loadView: (win: BrowserWindow, hash: string) => void
  /** 窗口图标与 preload 路径。 */
  preloadPath: string
  iconPath: string
  /** 用户关掉投屏窗口 = 结束这次投屏（杀 scrcpy）。 */
  onClosed: (serial: string) => void
  /** 嵌入失败（原生窗口没出现 / SetParent 不成立）时的上报。 */
  onEmbedFailed: (serial: string, reason: string) => void
  /**
   * 探设备当前屏幕尺寸（转屏跟随用）。
   *
   * 注入而不是在这里 import adb：窗口管理器要能在不碰 Electron/adb 的地方被理解，
   * 而「怎么问设备」已经有现成的探测实现（electron/mirror/orientation.ts）。
   * 失败/超时由实现自己回退成默认值，这里不做异常分支。
   */
  screenOf: (serial: string) => Promise<ScreenSize>
  /**
   * 当前的「投屏窗口大小」档位（设置页三选一，默认 medium）。
   *
   * 注入而不是在这里读设置：窗口管理器要能在不碰 Electron 设置文件的地方被理解，
   * 与 screenOf 同一条理由。**每次算尺寸时现取**，所以用户改完设置之后
   * 下一次重开窗口 / 转屏 / 重置窗口大小就会用新档位。
   *
   * 省略时按大档（1.0）算 —— 那是这个功能存在之前的行为，
   * 省略只可能出现在测试里，不该让测试意外看到被缩小的窗口。
   */
  getWindowScale?: () => MirrorWindowScale
  /**
   * 读「用户上次在这个朝向下手拉过的窗口尺寸」（DIP，内容区）。
   *
   * 返回值优先于自动算式与「投屏窗口大小」档位 —— 手拉的比档位更具体，
   * 用户拖到 1200 宽之后被档位改回 700 宽会被当成"没记住"。
   * 没记过 / 记的值坏了都返回 null，走原来的自动算式。
   */
  getMirrorSize?: (serial: string, orientation: MirrorOrientation) => MirrorWindowSize | null
  /** 记住一次用户手拉的尺寸（调用方已做去抖，这里只负责落盘）。 */
  setMirrorSize?: (
    serial: string,
    orientation: MirrorOrientation,
    size: MirrorWindowSize,
  ) => void
  /**
   * 忘掉记忆（「重置窗口大小」用）。
   *
   * 省略 orientation = 两个朝向一起忘掉：只清当前朝向的话，用户重置完
   * 转一次屏又变回他手拉的大窗口，重置像没生效。
   */
  clearMirrorSize?: (serial: string, orientation?: MirrorOrientation) => void
}

interface Entry {
  win: BrowserWindow
  session: MirrorSession
  embedded: EmbeddedWindow | null
  /**
   * **自动算式**算出的内容区尺寸（DIP），「重置窗口大小」恢复的就是它。
   *
   * 刻意不存「开窗这一刻的实际尺寸」：开窗若用了记忆值，两者相等，
   * 重置就会把窗口设回同一个记忆尺寸（0.11.18 的缺陷）。无记忆时两者等价。
   *
   * open() 里在窗口第一次显示之前记录；嵌入还没走完就被重置时仍为 null
   * （此时 resetSize 回退到旧算式）。
   */
  defaultSize: { width: number; height: number } | null
  /**
   * 当前画面的物理像素尺寸（scrcpy 子窗口的实测值）。
   *
   * 「重新计算画面尺寸」要按**当前**比例重算，而 defaultSize 记的是
   * 「投屏成功那一刻」的比例 —— 设备转过屏之后两者就不一致了。
   * 只在 liveVideo 被赋值的同一处写入，不另开数据源，避免两处口径漂移。
   */
  video: { width: number; height: number } | null
  cleanup: Array<() => void>
  /**
   * 侧边栏点旋转时，在 adb 命令之前盖上冻帧并藏起子窗口。
   * 嵌入还没完成时是空操作。
   */
  armRotation: () => Promise<void>
  /** adb 转屏失败时把遮罩和透明度还回去。 */
  disarmRotation: () => void
}

export interface MirrorWindowManager {
  /** 打开（或聚焦）某台设备的投屏窗口，并把 scrcpy 窗口嵌进去。 */
  open: (session: MirrorSession) => void
  /** 按 serial 关窗口（会话结束时调用；窗口已关则是空操作）。 */
  close: (serial: string) => void
  /** 全部关掉（应用退出）。 */
  closeAll: () => void
  /** 当前打开的窗口数（测试与日志用）。 */
  count: () => number
  /**
   * 把窗口恢复到「刚好装下画面」的默认尺寸。
   *
   * 用户手动放大/缩小之后，画面会按 fitRect 居中并留出黑边（那是用户自己的选择）。
   * 这个操作把窗口退回初始尺寸 —— 也就是第一次打开时的那个尺寸。
   *
   * 幂等 + 安全空操作：窗口不存在 / 已销毁时什么也不做（不抛）。
   */
  resetSize: (serial: string) => void
  /**
   * 侧边栏旋转按钮的前置通知。
   *
   * 必须在 adb 转屏命令之前调用：先抓当前好帧、等渲染层画完、再藏子窗口。
   * 否则 scrcpy 会先把画面缩成半截，用户看到的是「缩一下再切窗」。
   */
  prepareRotation: (serial: string) => Promise<void>
  /** 转屏命令失败时撤掉遮罩，把窗口透明度还回 1。 */
  cancelRotation: (serial: string) => void
}

export function createMirrorWindowManager(deps: MirrorWindowManagerDeps): MirrorWindowManager {
  const entries = new Map<string, Entry>()

  /**
   * 当前「投屏窗口大小」档位对应的画面比例。
   *
   * 现取而不是建管理器时读一次：设置是用户随时可改的，
   * 缓存下来就会出现「改完设置得重启应用才生效」。
   * 没注入（只有测试会这样）→ 1.0，即这个功能存在之前的行为。
   */
  const windowRatio = (): number => {
    const scale = deps.getWindowScale?.() ?? 'large'
    return MIRROR_WINDOW_SCALE_RATIO[scale] ?? 1
  }

  /**
   * 到这个时刻之前发生的 resize 一律**不当作**用户手拉。
   *
   * 为什么不能用布尔标志：Electron 的 setContentSize / setBounds 在 Windows 上
   * 触发 'resize' 是**异步**的，调用返回时标志已经复位，程序性改变会被误记成
   * 用户意图 —— 于是「投屏窗口大小」档位从此被记忆覆盖，用户改档位也没反应。
   * 用时间窗兜住"调用之后若干毫秒内的事件"，才与真实时序对齐。
   *
   * 700ms 覆盖：setContentSize 往返（实测 <50ms）+ 180ms 转屏补间 + settle 收尾。
   */
  let programmaticSizeUntil = 0
  const PROGRAMMATIC_SIZE_GUARD_MS = 700
  const markProgrammaticSize = (): void => {
    programmaticSizeUntil = Date.now() + PROGRAMMATIC_SIZE_GUARD_MS
  }

  /**
   * 读记忆并按当前屏幕可用区域夹一次（用户可能把窗口拖到别的显示器上，
   * 换屏之后旧尺寸会超出新屏）。
   */
  const rememberedContentSize = (
    serial: string,
    win: BrowserWindow,
    currentScreen: ScreenSize,
  ): MirrorWindowSize | null => {
    const size = deps.getMirrorSize?.(serial, orientationOf(currentScreen)) ?? null
    if (size === null) return null
    const clamped = clampToWorkArea(
      size,
      screen.getDisplayMatching(win.getBounds()).workAreaSize,
      measuredFrame(win),
    )
    return { width: clamped.width, height: clamped.height }
  }

  /**
   * 这条会话当前是横的还是竖的 —— **以画面为准**，不以探针结论为准。
   *
   * entry.session.screen 来自 adb 轮询（electron/mirror/orientation.ts）：滞后
   * 1.5 秒，而且探测失败/超时会静默回退成 DEFAULT_SCREEN（1080×1920，竖屏）。
   * 拿它当记忆的键，一次超时就会把横屏尺寸写进竖屏键（或反过来）——
   * 用户转回来看到的就不是自己手拉的那个尺寸，而且完全静默、无从复现。
   *
   * scrcpy 子窗口的尺寸**就是**设备屏幕的尺寸（转屏时 scrcpy 自己会跟着改），
   * 而且它此刻就是用户眼前画面的形状：既实时，又不会回退成默认值。
   * 只有画面还没量出来（嵌入中/嵌入失败）时才退回探针值。
   */
  const orientationFor = (entry: Entry): MirrorOrientation => {
    if (entry.video !== null && entry.video.width > 0 && entry.video.height > 0) {
      return orientationOf({ width: entry.video.width, height: entry.video.height })
    }
    return orientationOf(entry.session.screen)
  }

  const disposeEntry = (serial: string): void => {
    const entry = entries.get(serial)
    if (entry === undefined) return
    entries.delete(serial)
    for (const fn of entry.cleanup) {
      try {
        fn()
      } catch {
        // 监听器摘除失败不影响收尾
      }
    }
    entry.embedded?.detach()
    if (!entry.win.isDestroyed()) entry.win.destroy()
  }

  return {
    open(session: MirrorSession): void {
      const existing = entries.get(session.serial)
      if (existing !== undefined && !existing.win.isDestroyed()) {
        // 已开着 → 聚焦（幂等，与 service.start 的幂等语义配套）
        if (existing.win.isMinimized()) existing.win.restore()
        existing.win.focus()
        return
      }

      /*
       * 初始尺寸由**探测到的屏幕方向**决定，不写死。
       *
       * 写死 480×900（竖）时，横屏设备（遥控器）会先出现一个竖窗口，
       * 等 scrcpy 出画面、量到视频尺寸后 setContentSize 再变成横向 ——
       * 用户看到的就是「先竖后横」的跳变。
       *
       * 这里用与后续 setContentSize 完全相同的口径（videoSizeFor 算视频尺寸，
       * windowFitSize 加上顶栏/侧边栏），所以窗口一开出来就是最终尺寸，
       * 后面那次 setContentSize 只是校正，不再有可见跳变。
       */
      const initialVideo = videoSizeFor(session.screen, DEFAULT_MAX_SIZE)
      const autoInitialSize = windowFitSize(
        initialVideo.width,
        initialVideo.height,
        screen.getPrimaryDisplay().scaleFactor,
        DEFAULT_WINDOW_MAX_HEIGHT,
        windowRatio(),
      )
      /*
       * 有记忆就用记忆 —— 但**没法在 new BrowserWindow 之前夹屏**，因为那时还没有
       * 窗口可以问「你在哪个显示器上」。所以这里只做粗略兜底（主屏可用区域），
       * 精确夹屏留给窗口出现后的首次量画面那一步（它会走同一个记忆值再夹一次）。
       */
      const remembered = deps.getMirrorSize?.(session.serial, orientationOf(session.screen)) ?? null
      const primaryWork = screen.getPrimaryDisplay().workAreaSize
      const initialSize =
        remembered === null
          ? autoInitialSize
          : {
              width: Math.min(remembered.width, primaryWork.width),
              height: Math.min(remembered.height, primaryWork.height),
            }
      const win = new BrowserWindow({
        width: initialSize.width,
        height: initialSize.height,
        minWidth: 240,
        minHeight: 320,
        frame: false,
        /*
         * 任务栏按钮显示的名字（Win11 任务栏/Alt-Tab 都取它）。
         *
         * 不写这个的话所有窗口都继承 index.html 的 <title>HASH</title>，
         * 开两台设备就是两个一模一样的「HASH」。session.title 由
         * service.ts 用 mirrorTitleOf 算好（型号 + serial 后 4 位），
         * 开窗这一刻就可用 —— 不用等 started 事件，也就没有「先 HASH 再变」的闪烁。
         *
         * 注意这**不是** scrcpy 的原生窗口标题：那个被红线参数 --window-title
         * 占死成 SCRCPY_WINDOW_PREFIX + token（嵌入靠它找 HWND），两者互不相干。
         */
        title: session.title,
        // 与主窗口一致（main.ts 的 #F7F8FA）：窗口第一帧到渲染完成之间
        // 露出的底色不能是深色，否则每次开会闪一下黑框。
        backgroundColor: '#F7F8FA',
        show: false,
        webPreferences: {
          preload: deps.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      })
      if (deps.iconPath !== '') win.setIcon(deps.iconPath)

      /*
       * 拒绝渲染层改标题。
       *
       * 构造参数里的 title 只在页面加载前有效：渲染层一加载，Chromium 就把
       * document.title（index.html 的 HASH）回写给窗口，任务栏的「MI 6 (1A2B)」
       * 会被瞬间打回「HASH」。page-title-updated 是这条回写的唯一入口，
       * preventDefault 掉之后窗口标题就只归主进程管。
       *
       * 必须挂在 **BrowserWindow** 上，不是 webContents 上 —— 实测（Electron 45，
       * 见下表）只有 BrowserWindow 的 preventDefault 能真的拦住回写：
       *   none       → title=HASH        （构造参数的 MI 6 (1A2B) 被覆盖）
       *   webContents→ title=HASH        （preventDefault 无效，照旧被覆盖）
       *   window     → title=MI 6 (1A2B) （真的拦住了）
       *
       * 主窗口/设置窗口不装这个监听 —— 它们本来就该叫 HASH。
       */
      win.on('page-title-updated', (event) => {
        event.preventDefault()
      })

      const entry: Entry = {
        win,
        session,
        embedded: null,
        defaultSize: null,
        video: null,
        cleanup: [],
        armRotation: async () => undefined,
        disarmRotation: () => undefined,
      }
      entries.set(session.serial, entry)

      deps.loadView(win, '#/mirror/' + encodeURIComponent(session.serial))

      /*
       * ===== 为什么这里不 show()（用户反馈的第一次/第三次闪烁）=====
       *
       * 以前的写法是 win.once('ready-to-show', () => win.show())：渲染层一就绪就
       * 把窗口推出来。可那时 scrcpy 窗口还没出现，画面区只有深色底 + 一行「正在等待
       * 设备画面出现」—— 这就是用户说的「投屏界面 A」。实机采样：宿主窗口在
       * t=2.66s 显示，scrcpy 窗口 t=3.31s 才建出来、t=3.67s 才嵌进来。
       *
       * 之后再 setContentSize 校正尺寸，窗口又在画面已经出现之后**跳一次**（界面 C）。
       *
       * 现在改成「全部就绪才露一次脸」：等 scrcpy 窗口出现 → 量到稳定视频尺寸 →
       * 按最终尺寸 setContentSize → 嵌入 → 提层 → 才 show()。窗口首次出现就是最终
       * 样子，中间所有尺寸/位置变化都发生在不可见状态下。
       *
       * 代价是点「投屏」到窗口出现之间有一段（实测约 1 秒、冷启动更久）什么都没有。
       * 所以每条失败路径都必须把窗口显示出来 —— 否则用户会以为点了没反应。
       */
      const revealOnce = (): void => {
        if (win.isDestroyed()) return
        if (win.isVisible()) return
        win.show()
      }
      win.on('closed', () => {
        entries.delete(session.serial)
        deps.onClosed(session.serial)
      })

      /*
       * 嵌入是异步的：scrcpy 要 6–8 秒才建窗口（spike 实测），
       * 所以不能阻塞 open()。失败要上报 —— 用户看到的是一个空窗口，
       * 没有说明就成了「点了投屏，出来一个黑框」。
       */
      /*
       * 兜底：无论嵌入流程卡在哪一步，这些毫秒之后窗口必须出现。
       *
       * 只靠每条分支自己 reveal 是不够的 —— 漏掉一条分支的后果是「点了投屏，
       * 屏幕上什么也没发生」，而那时 scrcpy 进程还在后台跑，用户看不到任何线索。
       * findWindowByTitle 自己最多等 10 秒，这里留 12 秒。
       */
      const revealTimer = setTimeout(revealOnce, REVEAL_TIMEOUT_MS)
      revealTimer.unref?.()
      entry.cleanup.push(() => { clearTimeout(revealTimer) })

      void (async () => {
        const hwnd = await findWindowByTitle(SCRCPY_WINDOW_PREFIX + session.token)
        if (hwnd === 0) {
          /*
           * 窗口始终没出现 —— 这次投屏失败。先把自己显示出来再上报：
           * onEmbedFailed 会把窗口关掉，不先显示的话用户连一眼都看不到。
           */
          revealOnce()
          deps.onEmbedFailed(session.serial, 'scrcpy 窗口未在 10 秒内出现')
          return
        }
        // 窗口可能在这段时间里被用户关掉了
        if (win.isDestroyed() || !entries.has(session.serial)) return
        const hostHwnd = hwndOfHost(win)

        /*
         * 先从 scrcpy 窗口自己的尺寸读出**视频**的宽高比。
         *
         * 为什么不能「铺满可用区域」：scrcpy 的窗口是无边框的，初始尺寸就等于视频尺寸
         * （实测 1024×640）。把它 MoveWindow 成宽高比完全不同的矩形时，scrcpy 会把自己的
         * 画布铺满那个矩形、再把视频居中留黑边 —— 实测在 424×900 的竖长区域里出现
         * 上下各约 260px 的黑带，看起来像投屏坏了。
         */
        const videoRect = await measureStableVideoRect(hwnd)
        /*
         * 视频尺寸是**可变**的（liveVideo），刻意不用 const 常量。
         *
         * 设备中途转屏时，scrcpy 会把自己的子窗口改成另一个方向的尺寸，
         * 而父窗口的形状是我们建的 —— 必须跟着变形。用常量时，转屏之后
         * onResize 仍按旧宽高比摆画面，用户看到的是「手机已经竖过来了、
         * 投屏窗口还是横的，画面挤在中间一条」。
         */
        const liveVideo = {
          width: videoRect === null ? 0 : videoRect.right - videoRect.left,
          height: videoRect === null ? 0 : videoRect.bottom - videoRect.top,
        }

        /*
         * 把窗口收缩到「刚好装下画面」的尺寸。
         *
         * 窗口是 6–8 秒前按固定尺寸建好的（那时还不知道视频多大）。
         * 不这一步的话，16:10 的横屏画面会塞进竖长窗口里 —— 实测上下各留
         * 约 260px 黑带，画面只占窗口中间一小块，看起来像投屏出了问题。
         *
         * 用 setContentSize：它设的是内容区（不含窗口边框），
         * 与 windowFitSize 的语义一致（那个函数已经把顶栏/侧边栏算进去了）。
         */
        /*
         * 「自动尺寸」= 不看记忆、纯按算式算完并夹进屏幕的那一版，给它自己留个位置。
         *
         * 这里只**算**不应用：clampToWorkArea 与 fitContentIntoWorkArea 的首趟是同一套
         * 算法（后者多的一趟只是用实测边框复核），所以算出来的数就等于「没有记忆时
         * 窗口会变成的形状」。有记忆时把它填进 defaultSize —— 那才是「重置」该回的位置。
         */
        let autoDefaultSize: { width: number; height: number } | null = null
        if (liveVideo.width > 0 && liveVideo.height > 0) {
          /*
           * 画面朝向与探针结论不一致时，以画面为准（理由见 orientationFor）。
           *
           * 必须放在**下面读记忆之前**：rememberedContentSize 的键就是这条会话的
           * 朝向，探针超时回退过就会取到另一个朝向的记忆 —— 用户报的
           * 「重新投屏时横屏宽高被重置」正是这条路径。
           */
          if (orientationOf(liveVideo) !== orientationOf(session.screen)) {
            entry.session.screen = { width: liveVideo.width, height: liveVideo.height }
          }
          const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor
          /*
           * 优先用「用户上次在这个朝向下手拉的尺寸」。这里必须再做一次记忆读取
           * （open() 开头那次只是给 new BrowserWindow 用）：那时还不知道窗口落在
           * 哪个显示器上，夹屏只能用主屏；这一次能按真实所在显示器夹。
           */
          const remembered = rememberedContentSize(session.serial, win, session.screen)
          markProgrammaticSize()
          const autoWanted = windowFitSize(
            liveVideo.width,
            liveVideo.height,
            scale,
            DEFAULT_WINDOW_MAX_HEIGHT,
            windowRatio(),
          )
          if (remembered !== null) {
            /*
             * 先按自动尺寸**真正应用一次**、量到落实后的结果，再切回记忆尺寸。
             *
             * 为什么不直接 clampToWorkArea 估一下就走：估算与真正落地之间还差
             * fitContentIntoWorkArea 的第二趟（用 Win32 实测边框补缩）。那几像素
             * 差会被 fitRect 摊成上下/左右黑边 —— 正是 0.11.14 修过的那个缺陷。
             * 此刻窗口仍是 show:false（revealOnce 还没跑），这一步用户看不见。
             */
            autoDefaultSize = fitContentIntoWorkArea(win, autoWanted)
          }
          fitContentIntoWorkArea(win, remembered ?? autoWanted)
          /*
           * 尺寸定完还要夹位置：开窗的初始坐标来自用户上次的位置，
           * 可能贴着屏幕右边。此时内容区 + 那圈不可见边框会把右边界顶出屏幕
           * （真机实测外框右边界 1937 > 1920），必须按实测边框再推回来。
           */
          const here = win.getBounds()
          const pushed = clampWindowPosition(
            { x: here.x, y: here.y, width: here.width, height: here.height },
            screen.getDisplayMatching(here).workArea,
            measuredFrame(win),
          )
          if (pushed.x !== here.x || pushed.y !== here.y) {
            win.setPosition(pushed.x, pushed.y)
          }
        }

        const result = embedWindow(
          hostHwnd,
          hwnd,
          fitRect(hostArea(win), liveVideo.width, liveVideo.height),
        )
        if (!result.ok || result.window === undefined) {
          revealOnce()
          deps.onEmbedFailed(session.serial, result.reason ?? 'unknown')
          return
        }
        entry.embedded = result.window
        /*
         * 尺寸跟随：宿主被拉大/缩小的时候，子窗口不会自己变 ——
         * 必须显式 MoveWindow。用 'resize' 而不是 'resized'：前者在拖拽过程中
         * 就持续触发，画面能跟着一起变；后者只在松手时触发一次，拖拽期间是个洞。
         */
        const childHwnd = result.window.childHwnd
        /*
         * 转屏补间进行中的标志。
         *
         * 补间期间窗口正一帧一帧地爬向目标尺寸，500ms 的几何自愈看门狗此时拿
         * 「应有矩形」去比对，必然判成「尺寸不对」，一把把画面拽到动画终点 ——
         * 补间立刻退化成瞬跳。所以动画期间让看门狗别管几何（z 序照常维护）。
         */
        let animating = false
        /*
         * 拖拽期间把画面藏起来（解决「拖动顶栏卡顿」）。
         *
         * 拖拽走的是 Windows 原生 modal move loop —— 期间 Electron **根本不派发**
         * 'resize'，所以下面 onResize / 看门狗 / focusEmbedded 都不在拖拽路径上。
         * 实测（Win32 探针）：拖动时消息循环 p50 0.9ms、窗口与光标零滞后、
         * MoveWindow 本身只要 1.5ms —— 慢的只有 DWM 合成：宿主每移动 1px，
         * 都要把「宿主窗口 + 一个持续刷新中的视频子窗口」重新合成一遍。
         *
         * 所以让移动的只剩一个空壳窗口：进入拖拽就 SW_HIDE 画面，松手 SW_SHOW 回来
         * （那一帧还在，不重建渲染表面，不会闪）。
         *
         * 用系统消息判定而不是「N 毫秒没有 resize 就当拖完了」：WM_ENTERSIZEMOVE /
         * WM_EXITSIZEMOVE 就是按下列标题栏与松手的那一刻，比任何超时猜测都准，
         * 也不用去排除补间（animating）与程序性改尺寸（programmaticSizeUntil）。
         */
        let dragFrozen = false
        /*
         * 拖拽期间给渲染层一张「冻住的画面」。
         *
         * 藏起视频子窗口之后露出的是宿主自己的 HTML（bg-neutral-900 空画布 +
         * 「正在等待设备画面出现」），用户看到的就是拖一下黑一下。所以进拖拽那一刻
         * 先抓一帧交给渲染层，用 <img> 盖住那块地方。
         *
         * 顺序必须是「先抓帧、再隐藏」：反过来的话 PrintWindow 抓到的是隐藏后的
         * 空窗口（实测全黑），冻结帧本身就是黑的，等于没修。
         *
         * payload 用 JPEG data URL 而不是位图 Buffer：走 IPC 要序列化，
         * 一帧 1344x605 的 PNG 有几 MB，JPEG 质量 80 只有几十 KB。
         */
        const sendDragFrame = (): void => {
          const frame = captureWindow(childHwnd)
          if (frame === null) return
          /*
           * 位图是顶朝下的 32 位 BGRA —— 正是 createFromBitmap 要的布局，
           * 所以 scaleFactor 传 1（像素即 DIP），尺寸就是子窗口的物理像素。
           */
          const image = nativeImage.createFromBitmap(frame.bitmap, {
            width: frame.width,
            height: frame.height,
            scaleFactor: 1,
          })
          if (image.isEmpty()) return
          /*
           * 手动拼 data URL 而不是 image.toDataURL()：后者只出 PNG，
           * 而一帧 1344x605 的 PNG 有几 MB —— 走 IPC 序列化要几十毫秒，
           * 正好卡在用户手指刚按下、窗口还没开始动的那一瞬间。
           * toJPEG(80) 只有 60~120KB，且这张图只显示一次，不需要无损。
           */
          win.webContents.send(CH.MIRROR_DRAG_FRAME, {
            dataUrl: 'data:image/jpeg;base64,' + image.toJPEG(80).toString('base64'),
          })
        }
        let frameHeld = false
        let lastGoodFrame = ''
        let lastStillAt = 0
        let rotationArmed = false
        let rotationGen = 0
        let coverStartedAt = 0
        let fadeOutJob: Promise<void> = Promise.resolve()
        /**
         * 只收「和当前画面矩形对得上」的帧。
         *
         * 转屏时 scrcpy 会先把子窗口缩成半截。那一帧若写进 lastGoodFrame，
         * 遮罩上就是一条小图。对不上就保留上一张好帧。全黑帧同样丢掉。
         */
        const captureStill = (): string => {
          if (liveVideo.width <= 0 || liveVideo.height <= 0) return ''
          const wanted = fitRect(hostArea(win), liveVideo.width, liveVideo.height)
          const measured = windowRectOf(childHwnd)
          if (measured === null) return ''
          const width = measured.right - measured.left
          const height = measured.bottom - measured.top
          if (Math.abs(width - wanted.width) > 48 || Math.abs(height - wanted.height) > 48) return ''
          const frame = captureWindow(childHwnd)
          if (frame === null) return ''
          let luma = 0
          let samples = 0
          const step = Math.max(4, Math.floor(frame.bitmap.length / 1024 / 4) * 4)
          for (let offset = 0; offset + 2 < frame.bitmap.length; offset += step) {
            luma += (frame.bitmap[offset] ?? 0) + (frame.bitmap[offset + 1] ?? 0) + (frame.bitmap[offset + 2] ?? 0)
            samples++
          }
          if (samples > 0) luma = luma / samples
          if (luma < 28) return ''
          const image = nativeImage.createFromBitmap(frame.bitmap, {
            width: frame.width,
            height: frame.height,
            scaleFactor: 1,
          })
          if (image.isEmpty()) return ''
          return 'data:image/jpeg;base64,' + image.toJPEG(80).toString('base64')
        }
        const rememberStill = (): void => {
          if (dragFrozen || frameHeld || animating) return
          const still = captureStill()
          if (still !== '') lastGoodFrame = still
        }
        const hostFillsWorkArea = (): boolean => {
          const hostBounds = win.getBounds()
          const hostWork = screen.getDisplayMatching(hostBounds).workArea
          return (
            win.isFullScreen()
            || win.isMaximized()
            || (
              Math.abs(hostBounds.width - hostWork.width) <= 32
              && Math.abs(hostBounds.height - hostWork.height) <= 32
            )
          )
        }
        const spinPayload = (
          fromVideo: { width: number; height: number },
          toVideo: { width: number; height: number },
          dataUrl: string,
        ): MirrorDragFrame => {
          const from = cssVideoRect(win, fromVideo)
          const to = cssVideoRect(win, toVideo)
          const pose = spinPose(from, to)
          const spin: MirrorSpinMotion = {
            durationMs: ORIENTATION_SPIN_MS,
            degrees: pose.degrees,
            dx: pose.dx,
            dy: pose.dy,
            scale: pose.scale,
            from,
          }
          return { dataUrl, motion: 'spin', spin }
        }
        /**
         * 先把冻帧交给渲染层，等两帧真正画完，再 SW_HIDE。
         *
         * 只 send 不等绘制就藏，用户会先看到一帧黑底（IPC 和 React 还没画上）。
         * 已经盖住过就只补一次隐藏，不把动画从头再放一遍。
         */
        const paintThenHide = (payload: MirrorDragFrame): Promise<void> => {
          if (frameHeld) {
            hideEmbedded(childHwnd)
            return Promise.resolve()
          }
          frameHeld = true
          coverStartedAt = Date.now()
          const hideNow = (): void => {
            if (!win.isDestroyed()) hideEmbedded(childHwnd)
          }
          if (payload.dataUrl === '') {
            hideNow()
            return Promise.resolve()
          }
          win.webContents.send(CH.MIRROR_DRAG_FRAME, payload)
          return win.webContents.executeJavaScript(
            'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
          ).then(hideNow, hideNow)
        }
        const coverThenHide = (
          motion: 'spin' | 'still',
          spinFrom?: { width: number; height: number },
          spinTo?: { width: number; height: number },
        ): Promise<void> => {
          if (frameHeld) {
            hideEmbedded(childHwnd)
            return Promise.resolve()
          }
          const fresh = captureStill()
          if (fresh !== '') lastGoodFrame = fresh
          if (motion === 'spin' && spinFrom !== undefined && spinTo !== undefined && lastGoodFrame !== '') {
            return paintThenHide(spinPayload(spinFrom, spinTo, lastGoodFrame))
          }
          return paintThenHide({ dataUrl: lastGoodFrame, motion: 'still' })
        }
        const focusEmbeddedIfHostFocused = (): void => {
          if (win.isDestroyed() || !win.isFocused()) return
          focusEmbedded(childHwnd)
        }
        const onEnterSizeMove = (): void => {
          if (win.isDestroyed() || dragFrozen) return
          dragFrozen = true
          releaseStuckModifiers(childHwnd)
          sendDragFrame()
          hideEmbedded(childHwnd)
        }
        const onExitSizeMove = (): void => {
          if (!dragFrozen) return
          dragFrozen = false
          if (win.isDestroyed()) return
          showEmbedded(childHwnd)
          /*
           * 解冻：先把冻结帧撤掉，再（下面的）resize/raise。
           *
           * 顺序无所谓「画面会不会黑一帧」—— 视频子窗口在上一行已经显示出来了，
           * 它永远画在渲染层之上，冻结帧撤掉的那一刻被它盖住，看不到闪烁。
           * 但必须**在**这一帧内撤掉，否则 GIF 一样的静态图会一直盖在真画面上。
           */
          win.webContents.send(CH.MIRROR_DRAG_FRAME, { dataUrl: '' })
          /*
           * 松手后照常摆一次几何并重新提层。
           *
           * 拖拽只改位置不改客户区大小，但期间 scrcpy 可能自己改过子窗口尺寸
           * （设备转屏），而隐藏期间 resizeEmbedded 的效果看不出来 —— 这里统一按
           * 当前比例重摆一次，顺便把 z 序与宿主置顶位收拾干净。
           */
          resizeEmbedded(childHwnd, fitRect(hostArea(win), liveVideo.width, liveVideo.height))
          raiseEmbedded(hostHwnd, childHwnd)
          clearHostTopmost(hostHwnd)
          releaseStuckModifiers(childHwnd)
          /*
           * 拖拽开始时 SW_HIDE 会把 Win32 键盘焦点从 SDL_app 剥离回宿主/渲染层，
           * SW_SHOW 不会自动恢复；松手后必须把焦点交回给 SDL_app，否则拖动窗口后无法打字。
           */
          focusEmbeddedIfHostFocused()
        }
        win.hookWindowMessage(WM_ENTERSIZEMOVE, onEnterSizeMove)
        win.hookWindowMessage(WM_EXITSIZEMOVE, onExitSizeMove)
        entry.cleanup.push(() => {
          /*
           * 兜底：拖拽中途关窗/解嵌时，子窗口还停在隐藏状态。
           * 窗口没了就无所谓，还在就必须显式 ShowWindow —— 否则用户再打开看到的是
           * 一个永远黑着的投屏窗口（SW_HIDE 是粘住的）。
           */
          if (!win.isDestroyed()) {
            win.unhookWindowMessage(WM_ENTERSIZEMOVE)
            win.unhookWindowMessage(WM_EXITSIZEMOVE)
            if (dragFrozen) showEmbedded(childHwnd)
            /* 窗口还在但拖拽中途被解嵌时，冻结帧也得撤掉 —— 否则那张静态图
             * 会一直挂在渲染层上，用户以为投屏卡死在那一帧。 */
            win.webContents.send(CH.MIRROR_DRAG_FRAME, { dataUrl: '' })
          }
          dragFrozen = false
        })
        /*
         * 点击画面区时零延迟交回键盘焦点。
         *
         * 用户点过右侧边栏或顶栏后，焦点会落到 Chrome_RenderWidgetHostHWND；
         * 再点回手机画面时宿主已是前台（不会再触发 win.on('focus')），而 SDL3 对
         * WM_LBUTTONDOWN 不会调 SetFocus。借 WM_PARENTNOTIFY 识别画面区点击立刻补交。
         */
        const onParentNotify = (wParam: Buffer, lParam: Buffer): void => {
          if (win.isDestroyed() || dragFrozen || frameHeld) return
          const click = parseParentNotifyClick(wParam, lParam)
          if (click === null) return
          if (!pointInRect(click, hostArea(win))) return
          if (!isEmbeddedFocused(childHwnd)) focusEmbedded(childHwnd)
        }
        win.hookWindowMessage(WM_PARENTNOTIFY, onParentNotify)
        entry.cleanup.push(() => {
          if (!win.isDestroyed()) win.unhookWindowMessage(WM_PARENTNOTIFY)
        })
        /*
         * 把键盘焦点交给 scrcpy。
         *
         * 不交的话 Ctrl+V / Ctrl+C / Ctrl+A 全落到 Chromium 渲染层上，
         * 投屏里「电脑复制 → 手机粘贴」和「手机复制 → 电脑粘贴」都失效
         * （用户在 0.11.1 上实测两个方向都没反应，根因就是这一条）。
         * 详见 embed.ts 的 focusEmbedded。
         */
        focusEmbedded(childHwnd)
        /*
         * 窗口每次被激活都要重新交一次。
         *
         * win.focus() / 用户点任务栏 / Alt+Tab 回来时，Windows 会把焦点还给宿主窗口，
         * Chromium 随即把焦点放到自己的渲染子窗口上 —— 用户这时按 Ctrl+V 又是无效的。
         * 所以挂 'focus' 而不是只在嵌入那一刻设一次。
         */
        const onHostFocus = (): void => {
          if (win.isDestroyed()) return
          releaseStuckModifiers(childHwnd)
          focusEmbedded(childHwnd)
          // Chromium 可能在 BrowserWindow 'focus' 之后异步把焦点拉回渲染层，补一次短延迟复核
          const recheck = setTimeout(() => {
            if (win.isDestroyed() || !win.isFocused() || dragFrozen || frameHeld) return
            if (!isEmbeddedFocused(childHwnd)) focusEmbedded(childHwnd)
          }, 60)
          recheck.unref?.()
        }
        /*
         * 窗口失焦时无条件释放嵌入子窗口的修饰键状态。
         *
         * WS_CHILD 永远收不到 WM_ACTIVATE，Alt+Tab / Ctrl+Alt+A 等切焦快捷键
         * 会让 WM_KEYUP 落到新窗口，导致 SDL3 的 LCTRL/LALT 永久卡死（左键拖动
         * 变成双指捏合缩放：桌面滑不动、设置页上下滑动反向）。
         * 失焦瞬间用户手指往往还按在 Alt/Ctrl 上，所以必须 force: true。
         */
        const onHostBlur = (): void => {
          if (win.isDestroyed()) return
          releaseStuckModifiers(childHwnd, { force: true })
        }
        win.on('focus', onHostFocus)
        entry.cleanup.push(() => { win.off('focus', onHostFocus) })
        win.on('blur', onHostBlur)
        entry.cleanup.push(() => { win.off('blur', onHostBlur) })
        /*
         * 记住用户手拉的尺寸。
         *
         * 拖一次实测触发 30+ 次 resize，所以去抖：停下 MIRROR_SIZE_MEMORY_DEBOUNCE_MS
         * 之后才写盘一次。拖拽中间态（刚拉到 500px 就继续拖）不该被记住。
         *
         * 三种 resize **不算**用户手拉，必须排除，否则记忆会被程序自己写坏：
         *   - 补间进行中（animating）：那是转屏动画在爬坡；
         *   - 程序刚改过尺寸（programmaticSizeUntil 时间窗）：setContentSize 的
         *     resize 是异步回来的，布尔标志复位太早；
         *   - 最大化/全屏：那时 getContentSize 是屏幕尺寸，记下来会让下次开窗
         *     直接铺满 —— 用户会以为记忆坏了。
         */
        let memoryTimer: ReturnType<typeof setTimeout> | null = null
        const onResize = (): void => {
          if (win.isDestroyed()) return
          /*
           * 转屏补间的每一帧已经在铺画面。
           * 这里再铺一次，还会 raiseEmbedded：16ms 提一次层，窗口会肉眼抖几次。
           */
          if (animating) return
          // 尺寸变化后按同一宽高比重新居中（拉伸窗口不会拉伸画面）
          resizeEmbedded(childHwnd, fitRect(hostArea(win), liveVideo.width, liveVideo.height))
          if (
            deps.setMirrorSize !== undefined &&
            !animating &&
            !win.isMaximized() &&
            !win.isFullScreen() &&
            Date.now() >= programmaticSizeUntil
          ) {
            if (memoryTimer !== null) clearTimeout(memoryTimer)
            memoryTimer = setTimeout(() => {
              memoryTimer = null
              if (win.isDestroyed()) return
              const [width, height] = win.getContentSize()
              deps.setMirrorSize?.(session.serial, orientationFor(entry), { width, height })
            }, MIRROR_SIZE_MEMORY_DEBOUNCE_MS)
            memoryTimer.unref?.()
          }
          /*
           * resize 之后必须重新提层。
           *
           * 实测（Win32 EnumChildWindows 采样）：宿主每 resize 一次，Chromium 就把自己的
           * Chrome_RenderWidgetHostHWND 重新插回 z 序最顶，把 scrcpy 压到下面；而被压下去的
           * 窗口画面照常有（被合成），鼠标事件却全被渲染层吃掉 ——
           * 这就是「投屏刚开始能点、一会儿之后点不动」的真正成因。
           * 而且覆盖是粘住的：尺寸改回去也不会自己恢复，只能显式 SetWindowPos。
           */
          raiseEmbedded(hostHwnd, childHwnd)
          // 同一时机顺带摘掉宿主的置顶（见下方看门狗的说明）
          clearHostTopmost(hostHwnd)
        }
        win.on('resize', onResize)
        entry.cleanup.push(() => {
          win.off('resize', onResize)
          // 关窗时把还在去抖中的那次写盘取消掉：窗口已经没了，写它没有意义
          if (memoryTimer !== null) {
            clearTimeout(memoryTimer)
            memoryTimer = null
          }
        })

        /*
         * 立刻把当前内容区尺寸写进记忆，不等去抖。
         *
         * 为什么需要它：onResize 的写盘攒 400ms，而转屏那一步会 markProgrammaticSize()
         * 开一个 700ms 的时间窗 —— 用户「刚松手就转屏」的那次拖动正好落在窗口里，
         * 被当成程序性改动丢掉。转回来自然还是旧尺寸（用户报的第二个现象）。
         *
         * 写盘条件与 onResize 保持一致：最大化/全屏时 getContentSize 是屏幕尺寸，
         * 记下来会让下次开窗直接铺满。
         */
        const flushSizeMemory = (orientation: MirrorOrientation = orientationFor(entry)): void => {
          if (deps.setMirrorSize === undefined) return
          if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return
          if (memoryTimer !== null) {
            clearTimeout(memoryTimer)
            memoryTimer = null
          }
          const [width, height] = win.getContentSize()
          deps.setMirrorSize(session.serial, orientation, { width, height })
        }

        /*
         * 看门狗：兜住「不是 resize 引起」的抢层。
         *
         * 已知的触发点除了 resize 还有切焦点、DPI 变化、Chromium 自己重排；逐个去挂监听
         * 既漏又难验证。这里改成轮询**事实**：只读一次子窗口 z 序，发现第一个可见子窗口
         * 不是 scrcpy 才动手。读操作没有副作用，动手的那次也只在真被压住时发生 ——
         * 所以正常情况下这个定时器对画面完全无感（不会每 500ms 抖一下）。
         *
         * 500ms 是「来得及」与「不折腾」的折中：真被压住后最多半秒内自动恢复，
         * 而人手点一下的间隔远大于它。
         */
        /*
         * 每 500ms 核对三件**事实**，只在不对时才动手：
         *   - 子窗口被压到下面 → 提回顶层；
         *   - 宿主被置顶       → 摘掉置顶；
         *   - 子窗口尺寸不对   → 按当前比例重新摆好。
         *
         * 「宿主被置顶」是用户在实机上提的：投屏窗口一旦置顶，切到浏览器/聊天工具时
         * 它照样盖在最上面，看起来像「投屏把别的应用挡住了」。置顶位不是我们设的
         * （整个工程里没有 alwaysOnTop；实测宿主会在投屏后十几秒自己变成 0x200108，
         * 而且是粘住的 —— 不改就一直在），所以只能运行期反复核对并清掉。
         *
         * 「尺寸不对」是真机踩到的缺陷：scrcpy 在设备转屏的**那一瞬间**会自己
         * Resize 它自己的子窗口，与我们同一时刻算出的矩形撞车时，后到的 scrcpy 赢 ——
         * 子窗口就停死在一个错误尺寸上。实测：宿主窗口 443x908 完全正常，画面却只剩
         * 168x369（同比例缩到 0.45 倍），用户看到的是「画面只占左上角一小块」，
         * 而此后再没有任何事件会去纠正它（转屏轮询只在「朝向翻转」那一次动作，
         * resize 事件也不会再发生）。
         *
         * 用「应有矩形 vs 实测矩形」比对，就完全不依赖事件时序：谁抢过尺寸，
         * 500ms 内都会被纠回来。
         */
        /*
         * 子窗口先转、宿主后转。跟随用的是设备分辨率对调后的尺寸，
         * 不用 scrcpy 那一下半截窗口当目标，否则会先看到一条小图。
         */
        let orienting = false
        /** 子窗口尺寸已经偏离当前画面：藏着，别把半截小画面露出来。 */
        let rotationHold = false
        let rotationQuietUntil = 0
        let followOrientation: (screenSize: ScreenSize) => void = () => {}
        const watchdog = setInterval(() => {
          if (win.isDestroyed()) return
          /*
           * 兜底清理卡死修饰键（只放物理键盘上未按着的键，SDL3 幂等零开销）：
           * 专门兜住「按住 Ctrl 点击本窗口侧边栏/顶栏」这类 BrowserWindow 自身不触发
           * blur、但焦点从 SDL_app 切走导致漏掉 WM_KEYUP 的情况。
           */
          releaseStuckModifiers(childHwnd)
          // 补间期间几何由动画负责，别跟它抢（详见 animating 的声明处）
          if (animating) return
          if (orienting) return
          /*
           * 拖拽期间画面是藏着的（dragFrozen，见其声明处）：
           * 这时既不该提层，也不该按「应有矩形」去摆一个看不见的窗口。
           */
          if (dragFrozen) return
          /*
           * 转屏遮罩已经盖上时，子窗口是藏着的。按旧比例把它拽回去，
           * 揭开时会先闪一帧旧朝向。
           */
          if (frameHeld) return
          /*
           * 好帧只留在内存里，最多两秒换一次，不推给渲染层。
           * 设备自己转屏时来不及在半截窗口上现抓，用的就是这一张。
           * 不再另开 300ms 的抓帧定时器。
           */
          if (Date.now() - lastStillAt > 2000) {
            lastStillAt = Date.now()
            rememberStill()
          }
          /*
           * scrcpy 转屏时会先改自己的子窗口。若这里按旧比例把它拽回去，
           * 接着朝向轮询再把宿主补间过去，用户会看到缩、放、再夹，抖好几下。
           * 新朝向先记下，下一拍仍然成立才跟随；这一拍绝不按旧比例重摆。
           */
          if (liveVideo.width > 0 && liveVideo.height > 0) {
            const measuredNow = windowRectOf(childHwnd)
            if (measuredNow !== null) {
              const childSize = {
                width: measuredNow.right - measuredNow.left,
                height: measuredNow.bottom - measuredNow.top,
              }
              if (!sameOrientation(childSize, liveVideo)) {
                // 不按子窗口的半截尺寸重排宿主，那个尺寸就是先变小的那一下。
                // followOrientation 里会先盖上一帧再藏视频。
                const screenNow = entry.session.screen
                followOrientation({ width: screenNow.height, height: screenNow.width })
                return
              }
            }
          }
          if (needsRaise(visibleChildHandles(hostHwnd), childHwnd)) {
            raiseEmbedded(hostHwnd, childHwnd)
          }
          clearHostTopmost(hostHwnd)
          if (
            shouldRefocusEmbedded({
              hostFocused: win.isFocused(),
              embeddedVisible: isEmbeddedVisible(childHwnd),
              embeddedFocused: isEmbeddedFocused(childHwnd),
              hiddenByTransition: dragFrozen || frameHeld || animating || rotationHold,
            })
          ) {
            focusEmbedded(childHwnd)
          }
          /*
           * 几何自愈只比**宽高**，不比位置。
           *
           * 位置没法直接比：MoveWindow 的子窗口坐标相对**父窗口客户区**，
           * 而 windowRectOf 给的是**屏幕坐标**，两者之间差一个「宿主客户区原点」，
           * 而无边框窗口还有约 8px 量不准的隐形边框（见 fitContentIntoWorkArea）。
           * 好在位置本来就是我们自己设的、scrcpy 只改尺寸不改位置 ——
           * 尺寸一不对，下面这次 resizeEmbedded 会把位置一起写回正确值。
           *
           * liveVideo 还是 0（视频尺寸没量出来）时不动手：那时 fitRect 会退化成
           * 「铺满可用区域」，等于把画面拉伸到变形，比维持现状更糟。
           */
          if (rotationHold) return
          if (liveVideo.width <= 0 || liveVideo.height <= 0) return
          const measured = windowRectOf(childHwnd)
          if (measured === null) return
          const wanted = fitRect(hostArea(win), liveVideo.width, liveVideo.height)
          const actualSize = { x: 0, y: 0, width: measured.right - measured.left, height: measured.bottom - measured.top }
          if (sameRect(actualSize, { x: 0, y: 0, width: wanted.width, height: wanted.height })) return
          resizeEmbedded(childHwnd, wanted)
          raiseEmbedded(hostHwnd, childHwnd)
          clearHostTopmost(hostHwnd)
        }, ZORDER_WATCHDOG_MS)
        // 不让这个定时器拖住应用退出（与 devices/apps 的轮询同一手法）
        watchdog.unref?.()
        entry.cleanup.push(() => { clearInterval(watchdog) })
        // 补一次：嵌入发生在 setContentSize 之后，上一轮 resize 可能已经把子窗口压下去了
        if (!isEmbeddedOnTop(hostHwnd, childHwnd)) raiseEmbedded(hostHwnd, childHwnd)
        // 建窗口/显示可能把宿主弄成置顶 —— 嵌入完成的这一刻先摘一次
        clearHostTopmost(hostHwnd)

        /*
         * 记下「投屏成功这一刻」的内容区尺寸 —— 这是「重置窗口大小」要恢复的值。
         *
         * 必须记在这里，不能记得更早：:262 那次 setContentSize 用的是
         * measureStableVideoRect 量到的**实测**视频尺寸，早于它记到的是
         * 建窗时的推算值（竖屏 MI 6：推算 523×900 vs 实测 539×900）。
         * 记早一步，重置就会把窗口缩窄 16px，那 16px 被 fitRect 摊成上下各 17px
         * 黑边 —— 正是用户报的缺陷。
         */
        const [defaultWidth, defaultHeight] = win.getContentSize()
        /*
         * 有记忆时**不能**记「这一刻的实际尺寸」：那个尺寸正是记忆值本身，
         * 于是重置把它设回同一个数 —— 记忆清了、窗口没动，用户看到的是
         * 「点了重置完全没反应」（0.11.18 真机复现的就是这一条）。
         * 无记忆时仍记实测值：实测 539×900 与推算 523×900 差 16px，
         * 重算会把那 16px 摊成上下黑边（0.11.14 修过的缺陷，不能退回去）。
         */
        entry.defaultSize = autoDefaultSize ?? { width: defaultWidth, height: defaultHeight }
        /*
         * 同时记下此刻画面的**物理像素**尺寸：「重新计算画面尺寸」按它算比例。
         * 与 liveVideo 同源（measureStableVideoRect 的实测值），不是另算一份 ——
         * 另算一份就会出现「重置后黑边回来了」这类两处口径不一致的老问题。
         */
        entry.video =
          liveVideo.width > 0 && liveVideo.height > 0
            ? { width: liveVideo.width, height: liveVideo.height }
            : null

        /*
         * 转屏跟随：每 800ms 问一句设备「你现在是横的还是竖的」。
         * 侧边栏按钮不靠这次轮询（按下时已经先盖上遮罩）。
         * 子窗口尺寸对调由 16ms 的 rotationWatch 发现。这里只兜设备已经转了、
         * 但子窗口尺寸还没被认成翻转的情况。
         *
         * ===== 为什么只能轮询 =====
         * adb 没有「方向变了」的推送通道；scrcpy 自己会跟着设备转，但它只改
         * **自己**的子窗口尺寸，不会去动父窗口 —— 而父窗口的形状是我们建的。
         * 所以唯一可靠的信息源就是问设备，且只能在宿主侧轮询。
         *
         * ===== 为什么只比朝向 =====
         * sameOrientation 让「同一朝向内的尺寸微调」（分屏、导航栏收起、分辨率被
         * 改成非标准值）不触发任何动作 —— 那些情况下画面方向没变，
         * 重排窗口只会让用户正在看的窗口莫名其妙跳一下。
         *
         * 800ms：一次 dumpsys 大约 140ms，200ms 一轮会把 adb 打满。
         * 这一轮还没回来时下一轮直接跳过（probing 闸门），设备卡住也不会堆积命令。
         */
        followOrientation = (screenSize) => {
          if (win.isDestroyed() || !entries.has(session.serial)) return
          if (sameOrientation(screenSize, entry.session.screen)) return
          if (animating || orienting) return
          orienting = true
          animating = true
          const gen = rotationGen
          const release = (): void => {
            orienting = false
          }
          const stale = (): boolean => gen !== rotationGen || win.isDestroyed()
          const finishAnimatingLater = (): void => {
            setTimeout(() => {
              if (gen === rotationGen) animating = false
            }, 80)
          }
          try {
            const previousVideo = { width: liveVideo.width, height: liveVideo.height }
            flushSizeMemory()
            entry.session.screen = screenSize
            markProgrammaticSize()
            const nextVideo = videoSizeFor(screenSize, DEFAULT_MAX_SIZE)
            liveVideo.width = nextVideo.width
            liveVideo.height = nextVideo.height
            entry.video = { width: nextVideo.width, height: nextVideo.height }
            const childFills = (): boolean => {
              if (win.isDestroyed()) return false
              const next = fitRect(hostArea(win), liveVideo.width, liveVideo.height)
              const measured = windowRectOf(childHwnd)
              if (measured === null) return false
              const width = measured.right - measured.left
              const height = measured.bottom - measured.top
              return Math.abs(width - next.width) <= 48 && Math.abs(height - next.height) <= 48
            }
            const revealVideo = (): void => {
              if (stale()) {
                animating = false
                release()
                return
              }
              win.setOpacity(1)
              showEmbedded(childHwnd)
              win.webContents.send(CH.MIRROR_DRAG_FRAME, { dataUrl: '' })
              raiseEmbedded(hostHwnd, childHwnd)
              clearHostTopmost(hostHwnd)
              focusEmbeddedIfHostFocused()
              rotationHold = false
              frameHeld = false
              rotationArmed = false
              rotationQuietUntil = Date.now() + 500
              release()
              finishAnimatingLater()
            }
            /*
             * 新尺寸一对上就揭开，不再额外空等一轮稳定。
             * holdMs 只留给全屏 CSS：动画没播完就 SW_SHOW，会把旋转盖掉。
             */
            const resizeThenReveal = (holdMs: number): void => {
              const placeChild = (): void => {
                resizeEmbedded(childHwnd, fitRect(hostArea(win), liveVideo.width, liveVideo.height))
              }
              placeChild()
              const started = Date.now()
              const waitChild = setInterval(() => {
                if (stale()) {
                  clearInterval(waitChild)
                  animating = false
                  release()
                  return
                }
                if (!childFills() && Date.now() - started < 800) {
                  placeChild()
                  return
                }
                if (Date.now() - coverStartedAt < holdMs && Date.now() - started < 800) return
                clearInterval(waitChild)
                revealVideo()
              }, 16)
              entry.cleanup.push(() => { clearInterval(waitChild) })
            }
            if (hostFillsWorkArea()) {
              /*
               * 全屏 / 最大化：外框不动。渲染层用 CSS 把冻帧旋到新 fitRect，
               * 藏着的 scrcpy 同时 MoveWindow。动画落点对齐后再显示。
               * 按钮已经盖过遮罩时不再重发，避免动画从头跳一次。
               */
              const begin = frameHeld
                ? Promise.resolve()
                : coverThenHide('spin', previousVideo, nextVideo)
              void begin.then(() => {
                if (stale()) {
                  animating = false
                  release()
                  return
                }
                resizeThenReveal(ORIENTATION_SPIN_MS)
              })
              return
            }
            const display = screen.getDisplayMatching(win.getBounds())
            const scale = display.scaleFactor
            const frame = measuredFrame(win)
            const remembered = rememberedContentSize(session.serial, win, screenSize)
            const autoSize = clampToWorkArea(
              windowFitSize(
                nextVideo.width,
                nextVideo.height,
                scale,
                DEFAULT_WINDOW_MAX_HEIGHT,
                windowRatio(),
              ),
              display.workAreaSize,
              frame,
            )
            const fitted = remembered === null
              ? autoSize
              : clampToWorkArea(remembered, display.workAreaSize, frame)
            const current = win.getBounds()
            const target = { x: current.x, y: current.y, width: fitted.width, height: fitted.height }
            const placed = clampWindowPosition(target, display.workArea, frame)
            target.x = placed.x
            target.y = placed.y
            entry.defaultSize = { width: autoSize.width, height: autoSize.height }
            const unchanged =
              sameRect(
                { x: 0, y: 0, width: current.width, height: current.height },
                { x: 0, y: 0, width: target.width, height: target.height },
              ) &&
              current.x === target.x &&
              current.y === target.y
            const hostMatches = (): boolean => {
              if (win.isDestroyed()) return false
              const now = win.getBounds()
              return Math.abs(now.width - target.width) <= 8 && Math.abs(now.height - target.height) <= 8
            }
            /*
             * 普通窗口优先走覆盖层：真窗口藏起来，假窗口 CSS 过渡到新矩形。
             * 覆盖层没起来时退回方案 B 的淡出 / 一步改尺寸 / 淡入。
             */
            const settleHiddenWindow = async (): Promise<boolean> => {
              if (!unchanged && !win.isDestroyed()) {
                win.setBounds({ x: target.x, y: target.y, width: target.width, height: target.height })
              }
              const boundsStarted = Date.now()
              await new Promise<void>((resolve) => {
                const waitBounds = setInterval(() => {
                  if (stale()) {
                    clearInterval(waitBounds)
                    resolve()
                    return
                  }
                  if (!unchanged && !hostMatches() && Date.now() - boundsStarted < 400) return
                  clearInterval(waitBounds)
                  resolve()
                }, 16)
                entry.cleanup.push(() => { clearInterval(waitBounds) })
              })
              if (stale()) return false
              resizeEmbedded(childHwnd, fitRect(hostArea(win), liveVideo.width, liveVideo.height))
              const childStarted = Date.now()
              await new Promise<void>((resolve) => {
                const waitChild = setInterval(() => {
                  if (stale()) {
                    clearInterval(waitChild)
                    resolve()
                    return
                  }
                  if (!childFills() && Date.now() - childStarted < 800) {
                    resizeEmbedded(childHwnd, fitRect(hostArea(win), liveVideo.width, liveVideo.height))
                    return
                  }
                  clearInterval(waitChild)
                  resolve()
                }, 16)
                entry.cleanup.push(() => { clearInterval(waitChild) })
              })
              return !stale()
            }
            /*
             * 普通窗口：setOpacity 走 DWM，不触发 Chromium 重排。
             * 约 70ms 淡出 → 不可见时一步 setBounds + MoveWindow → 约 120ms 淡入。
             * 淡入期间子窗口保持隐藏，避开透明度和 D3D 子窗口抢合成。
             */
            void (async () => {
              if (!frameHeld) {
                await coverThenHide('still')
                if (stale()) {
                  animating = false
                  release()
                  return
                }
                await fadeWindowOpacity(win, 1, 0, ORIENTATION_FADE_OUT_MS, () => !stale())
              } else {
                await fadeOutJob
              }
              if (stale()) {
                animating = false
                release()
                return
              }
              const fitted = await settleHiddenWindow()
              if (!fitted) {
                animating = false
                release()
                return
              }
              await new Promise((resolve) => setTimeout(resolve, 48))
              if (stale()) {
                animating = false
                release()
                return
              }
              const fresh = captureStill()
              if (fresh !== '' && !win.isDestroyed()) {
                lastGoodFrame = fresh
                win.webContents.send(CH.MIRROR_DRAG_FRAME, { dataUrl: fresh, motion: 'still' })
              }
              await fadeWindowOpacity(win, 0, 1, ORIENTATION_FADE_IN_MS, () => !stale())
              revealVideo()
            })()
          } catch {
            animating = false
            release()
          }
        }
        let probing = false
        const orientationTimer = setInterval(() => {
          if (win.isDestroyed() || probing || dragFrozen) return
          probing = true
          void (async () => {
            try {
              const screenSize = await deps.screenOf(session.serial)
              if (win.isDestroyed() || !entries.has(session.serial) || dragFrozen) return
              followOrientation(screenSize)
            } catch {
              // 探测失败不该影响投屏：下一轮再来
            } finally {
              probing = false
            }
          })()
        }, ORIENTATION_WATCHDOG_MS)
        orientationTimer.unref?.()
        entry.cleanup.push(() => { clearInterval(orientationTimer) })

        /*
         * 16ms 看子窗口尺寸。转屏时 scrcpy 会先把画面缩成半截，
         * 这时宿主还是旧尺寸，用户看到的就是「先变小，再变成正常」。
         * 朝向一对调就藏起来，并按设备分辨率对调后的尺寸重排宿主。
         * 同一朝向只是尺寸漂了，立刻铺回去，不要藏出等待文案。
         */
        const rotationWatch = setInterval(() => {
          if (win.isDestroyed() || animating || orienting || dragFrozen) return
          if (liveVideo.width <= 0 || liveVideo.height <= 0) return
          const measuredNow = windowRectOf(childHwnd)
          if (measuredNow === null) return
          const childSize = {
            width: measuredNow.right - measuredNow.left,
            height: measuredNow.bottom - measuredNow.top,
          }
          if (childSize.width < 200 || childSize.height < 200) return
          // 和「此刻应该铺在宿主里的矩形」比，不和视频缓冲像素比。
          const wanted = fitRect(hostArea(win), liveVideo.width, liveVideo.height)
          const off = Math.abs(childSize.width - wanted.width) > 48
            || Math.abs(childSize.height - wanted.height) > 48
          const quiet = Date.now() < rotationQuietUntil
          /*
           * 按钮已经先藏起画面。这里只负责在子窗口朝向对调后启动跟随，
           * 不能把子窗口提前显示出来。
           */
          if (rotationArmed) {
            if (!off || sameOrientation(childSize, liveVideo)) return
            const screenNow = entry.session.screen
            if (screenNow.width < 200 || screenNow.height < 200) return
            followOrientation({ width: screenNow.height, height: screenNow.width })
            return
          }
          if (!off) {
            if (rotationHold) {
              showEmbedded(childHwnd)
              win.webContents.send(CH.MIRROR_DRAG_FRAME, { dataUrl: '' })
              focusEmbeddedIfHostFocused()
            }
            rotationHold = false
            return
          }
          // 同一朝向只是尺寸漂了：直接铺回去，不要藏。藏起来会露出等待文案，就是闪一下。
          if (quiet || sameOrientation(childSize, liveVideo)) {
            resizeEmbedded(childHwnd, wanted)
            return
          }
          const screenNow = entry.session.screen
          if (screenNow.width < 200 || screenNow.height < 200) return
          rotationHold = true
          followOrientation({ width: screenNow.height, height: screenNow.width })
        }, 16)
        rotationWatch.unref?.()
        entry.cleanup.push(() => { clearInterval(rotationWatch) })
        entry.armRotation = async (): Promise<void> => {
          if (win.isDestroyed() || dragFrozen || frameHeld || orienting || animating) return
          const gen = ++rotationGen
          const still = captureStill()
          if (still !== '') lastGoodFrame = still
          rotationArmed = true
          if (hostFillsWorkArea() && liveVideo.width > 0 && liveVideo.height > 0) {
            const next = videoSizeFor(
              { width: entry.session.screen.height, height: entry.session.screen.width },
              DEFAULT_MAX_SIZE,
            )
            await paintThenHide(spinPayload(
              { width: liveVideo.width, height: liveVideo.height },
              next,
              lastGoodFrame,
            ))
            return
          }
          let settleFade = (): void => undefined
          fadeOutJob = new Promise<void>((resolve) => {
            settleFade = resolve
          })
          await paintThenHide({ dataUrl: lastGoodFrame, motion: 'still' })
          if (gen !== rotationGen || win.isDestroyed()) {
            settleFade()
            return
          }
          /*
           * 淡出和 adb 重叠。prepareRotation 在藏住画面后就返回，
           * 跟随逻辑会等这次淡出结束再改窗口尺寸。
           */
          void fadeWindowOpacity(
            win,
            1,
            0,
            ORIENTATION_FADE_OUT_MS,
            () => gen === rotationGen && !win.isDestroyed(),
          ).then(settleFade, settleFade)
        }
        entry.disarmRotation = (): void => {
          rotationGen += 1
          rotationArmed = false
          frameHeld = false
          orienting = false
          animating = false
          fadeOutJob = Promise.resolve()
          if (win.isDestroyed()) return
          win.setOpacity(1)
          showEmbedded(childHwnd)
          win.webContents.send(CH.MIRROR_DRAG_FRAME, { dataUrl: '' })
          raiseEmbedded(hostHwnd, childHwnd)
          focusEmbeddedIfHostFocused()
        }
        entry.cleanup.push(() => {
          if (!win.isDestroyed()) win.setOpacity(1)
        })

        /*
         * 到这一步画面已经在窗口里、位置和尺寸都已定型 —— 第一次显示就是最终样子。
         * 顺序不能颠倒：先 show 再嵌的话，用户会先看到一个没有画面的空窗口。
         */
        revealOnce()
        focusEmbeddedIfHostFocused()
      })()
    },

    close(serial: string): void {
      disposeEntry(serial)
    },

    closeAll(): void {
      for (const serial of [...entries.keys()]) disposeEntry(serial)
    },

    count(): number {
      return entries.size
    },

    async prepareRotation(serial: string): Promise<void> {
      const entry = entries.get(serial)
      if (entry === undefined || entry.win.isDestroyed()) return
      await entry.armRotation()
    },

    cancelRotation(serial: string): void {
      const entry = entries.get(serial)
      if (entry === undefined || entry.win.isDestroyed()) return
      entry.disarmRotation()
    },

    resetSize(serial: string): void {
      const entry = entries.get(serial)
      if (entry === undefined || entry.win.isDestroyed()) return

      /*
       * 点「重置窗口大小」= 按**当前画面**重算尺寸，让宽高正好撑满、不留黑边。
       *
       * ===== 为什么不再恢复开窗时的记录值（用户报的缺陷）=====
       * 旧实现恢复 entry.defaultSize（投屏成功那一刻实测的内容区尺寸）。它只在
       * 「画面比例从此没变过」时才消黑边；一旦设备中途转过屏、或开窗时用的是记忆值，
       * 记录值就是旧比例 —— fitRect 只能按新比例居中，于是上下或左右留下大块黑带，
       * 用户看到的就是「点了重置，黑块还在」（他在截图里用黄色方框标出来的那两块）。
       *
       * 新实现现场重算：当前画面比例 → windowFitSize → clampToWorkArea。屏幕装不下时
       * 按比例缩，比例不变，于是缩完仍然没有黑边。
       */
      /**
       * 当前画面的物理像素尺寸。三级回退，越靠前越准：
       *   1. entry.video —— 与 liveVideo 同源（open() 实测值 / 转屏后同步），首选；
       *   2. 子窗口实测 —— 兜住「entry.video 还没写」的极短窗口期；
       *   3. 会话屏参折算 —— 连子窗口都没有（嵌入失败）时的最后手段。
       * 与下面摆子窗口那段用同一套口径，两处不能各算一套（否则黑边又回来）。
       */
      const currentVideo = (): { width: number; height: number } | null => {
        if (entry.video !== null && entry.video.width > 0 && entry.video.height > 0) {
          return entry.video
        }
        if (entry.embedded !== null) {
          const rect = windowRectOf(entry.embedded.childHwnd)
          if (rect !== null) {
            const width = rect.right - rect.left
            const height = rect.bottom - rect.top
            if (width > 0 && height > 0) return { width, height }
          }
        }
        const guessed = videoSizeFor(entry.session.screen, DEFAULT_MAX_SIZE)
        return guessed.width > 0 && guessed.height > 0 ? guessed : null
      }

      /**
       * 按给定画面尺寸把窗口内容区设成「刚好装下它」，并把窗口挪回屏幕内。
       *
       * 顺序：先 setContentSize 再摆子窗口（见下方注释），位置最后夹 —— 位置不影响
       * 比例，所以夹完不会重新引入黑边。
       */
      const fitToVideo = (video: { width: number; height: number }): void => {
        const display = screen.getDisplayMatching(entry.win.getBounds())
        const frame = measuredFrame(entry.win)
        /*
         * 「当前尺寸」必须现读，不能记在 entry 里：用户正是靠拖拽改它，
         * 记下来的值一定比真实值旧，那样判出来的黑块方向就是错的。
         * 读的位置也必须在 unmaximize() 之后（调用方已保证），最大化时 getContentSize
         * 返回的是屏幕尺寸，会误判成「上下有黑块」。
         */
        const [contentWidth, contentHeight] = entry.win.getContentSize()
        const size = resetContentSize(video.width, video.height, {
          width: contentWidth,
          height: contentHeight,
        })
        // axis 为 none 说明画面已经贴合，尺寸一个像素都不改（只做下面的位置夹取）
        if (size.axis !== 'none') entry.win.setContentSize(size.width, size.height)
        /*
         * 窗口缩小后左上角没动，可能整块落在屏幕外（用户把它拖到右下角再点重置）。
         * 只挪位置不动尺寸，所以不会破坏上面算好的比例。
         */
        const bounds = entry.win.getBounds()
        const position = clampWindowPosition(bounds, display.workArea, frame)
        if (position.x !== bounds.x || position.y !== bounds.y) {
          entry.win.setPosition(position.x, position.y)
        }
      }

      // 嵌入还没走完就点了重置（defaultSize 仍为 null）时，只能按会话屏参推算
      const fallbackSize = (): void => {
        const video = videoSizeFor(entry.session.screen, DEFAULT_MAX_SIZE)
        fitToVideo({ width: video.width, height: video.height })
      }

      /*
       * 重置**不清记忆**，反而是往记忆里写（见方法末尾）。
       *
       * 旧实现这里调 clearMirrorSize —— 那时「重置」的语义是「回到自动算式」，
       * 记忆会把窗口又拉回用户手拉的大尺寸，必须一起清。现在的语义已经改成
       * 「按当前画面重算」：算出来的就是用户想要的形状，清掉记忆反而让他在
       * 转一次屏再转回来之后丢掉这个形状（用户原话：「重置也是一种手动调整
       * 宽高的一种」）。
       */
      markProgrammaticSize()

      /*
       * 最大化 / 全屏状态下 setContentSize 是空操作。
       * 不先还原，用户点了重置会觉得「完全没反应」—— 窗口还是铺满屏幕那个样子。
       */
      if (entry.win.isFullScreen()) entry.win.setFullScreen(false)
      if (entry.win.isMaximized()) entry.win.unmaximize()

      // defaultSize 为 null 只出现在「嵌入还没走完就点了重置」，此时退回推算尺寸
      if (entry.defaultSize === null) fallbackSize()
      else {
        const video = currentVideo()
        if (video === null) {
          /*
           * 三级回退都量不到画面（极罕见：设备刚拔、嵌入已失效）。没有比例可依据，
           * 只能用开窗时记下的形状兜底 —— 总比窗口原地不动、让用户以为按钮坏了强。
           */
          entry.win.setContentSize(entry.defaultSize.width, entry.defaultSize.height)
        } else {
          fitToVideo(video)
        }
      }

      /*
       * 重置出来的尺寸就是用户要的形状，记成**当前朝向**的记忆。
       *
       * 只在真的改完了才写（上面三条分支都走完）：这样转屏转回来、关掉重开，
       * 拿到的都是这次重置的结果，而不是自动算式。
       * 不去清另一个朝向：用户只调了这一面，另一面该保留他上次的样子。
       */
      if (
        deps.setMirrorSize !== undefined &&
        !entry.win.isDestroyed() &&
        !entry.win.isMaximized() &&
        !entry.win.isFullScreen()
      ) {
        const [width, height] = entry.win.getContentSize()
        deps.setMirrorSize(serial, orientationFor(entry), { width, height })
      }

      /*
       * 嵌入的子窗口不会跟着窗口自己变 —— 必须显式 MoveWindow。
       *
       * 顺序：先设窗口尺寸，再摆子窗口。反过来的话 fitRect 用的是**旧的**
       * 客户区大小，画面会按旧尺寸居中，看起来像"重置没生效"。
       *
       * 画面宽高比取**子窗口的实测尺寸**：设备转屏后 scrcpy 会自己改子窗口大小，
       * 这时若还按 session.screen 推算，转屏后的画面会被拉扁。量不到再回退会话值。
       */
      if (entry.embedded !== null) {
        const childRect = windowRectOf(entry.embedded.childHwnd)
        const measuredWidth = childRect === null ? 0 : childRect.right - childRect.left
        const measuredHeight = childRect === null ? 0 : childRect.bottom - childRect.top
        const video =
          measuredWidth > 0 && measuredHeight > 0
            ? { width: measuredWidth, height: measuredHeight }
            : videoSizeFor(entry.session.screen, DEFAULT_MAX_SIZE)
        resizeEmbedded(
          entry.embedded.childHwnd,
          fitRect(hostArea(entry.win), video.width, video.height),
        )
      }
    },
  }
}

/**
 * z 序/置顶看门狗的轮询周期（毫秒）。
 *
 * 两个恢复延迟都由它决定：子窗口被压住后多久能再点、宿主被置顶后多久让位。
 * 500ms 对人眼来说察觉不到，而再小没有收益（人手一次点击的间隔远大于它），
 * 只会多读几次窗口样式。
 */
const ZORDER_WATCHDOG_MS = 500

/**
 * 拖拽（Windows 原生 move loop）的进出消息号，winuser.h 原值。
 *
 * WM_ENTERSIZEMOVE / WM_EXITSIZEMOVE 覆盖两种自然操作：拖标题栏移动、拖边缘缩放。
 * 两者都会让 DWM 反复重合成「宿主 + 视频子窗口」，也正是「拖动顶栏卡顿」的成因。
 */
const WM_ENTERSIZEMOVE = 0x0231
const WM_EXITSIZEMOVE = 0x0232

/**
 * 转屏跟随的轮询周期（毫秒）。
 *
 * 用户手动把手机转过去之后，投屏窗口最多 0.7 秒发现 —— 再慢会被当成「没适配」。
 * 原来是 1.5 秒：即使后面加了补间，光是「发现转屏」就要等 1.5 秒，观感仍然是
 * 「点了没反应，然后突然动」；0.7 秒才和 180ms 的补间配得上。
 * 代价是 dumpsys 频率从每 1.5 秒一次变每 0.7 秒一次（每次实测约 140ms）——
 * 只在投屏窗口存在时跑，可接受。
 */
const ORIENTATION_WATCHDOG_MS = 800

/**
 * 全屏 CSS 旋转时长（毫秒）。
 *
 * 外框不动，动画在渲染层的 GPU 合成上完成。220ms 能看清旋转，又短于
 * 一次 dumpsys 的往返，落点对齐后原生子窗口再接手。
 */
const ORIENTATION_SPIN_MS = 220

/** 普通窗口淡出。短到看不出「窗口没了」，只感到轻隐。 */
const ORIENTATION_FADE_OUT_MS = 70

/** 普通窗口淡入。比重现略长，新朝向浮出来。 */
const ORIENTATION_FADE_IN_MS = 120

/** 透明度补间的帧间隔（毫秒）。16 ≈ 60fps。setOpacity 不触发页面重排。 */
const ORIENTATION_ANIMATION_FRAME_MS = 16

/**
 * 「点了投屏但窗口迟迟不出现」的兜底上限（毫秒）。
 *
 * findWindowByTitle 自己最多等 10 秒（scrcpy 冷启动实测 6–8 秒），这里留 2 秒余量。
 * 兜底一提早，就会在 scrcpy 只是慢的机器上抢先把「等待中」的空窗口推出来 ——
 * 那正是我们要消除的东西。
 */
const REVEAL_TIMEOUT_MS = 12_000

/** 宿主窗口的 HWND。 */
function hwndOfHost(win: BrowserWindow): number {
  const buf = win.getNativeWindowHandle()
  // 64 位下是 8 字节小端；HWND 实际值远小于 2^53
  return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0)
}

/** 量视频尺寸时的最小可信边长（像素）。比这小说明窗口还没被 scrcpy 定型。 */
const MIN_TRUSTED_VIDEO_SIDE = 320

/**
 * 把内容区尺寸夹进屏幕可用区域，并**真正应用**到窗口上。
 *
 * ===== 为什么要两趟（真机踩到的第五个缺陷）=====
 * 无边框窗口（frame:false）在 Windows 上仍有约 8px 的隐形缩放边框，只体现在
 * 窗口外框上，getBounds() - getContentSize() 在**改尺寸之前**读不到它
 * （实测：改之前差 0，改完之后外框 1936 而内容区 1920）。
 * 于是按「边框 0」算出的 1920 内容区，落到屏幕上占 1936 —— 右边被切掉 8px。
 *
 * 所以先按当前边框估一次并应用，再量一次**新尺寸下**的真实边框，超标才补缩一次。
 * 只补一次即可：边框宽度与内容区尺寸无关，第二趟量到的就是最终值。
 *
 * @returns 最终应用的内容区尺寸
 */
function fitContentIntoWorkArea(
  win: BrowserWindow,
  wanted: { width: number; height: number },
): { width: number; height: number } {
  const display = screen.getDisplayMatching(win.getBounds())
  const workArea = display.workAreaSize
  const scale = display.scaleFactor > 0 ? display.scaleFactor : 1
  /*
   * 这里必须用 measuredFrame 而不是 frameOf：frameOf 对 frame:false 的窗口恒为 0，
   * 第一趟就会按满宽 setContentSize（实测内容区 1920 → 外框 1936），
   * 虽然紧随其后的复核会补缩回来，但屏幕上会闪一帧「窗口比屏幕还宽」。
   * 真机 0.11.14 采样抓到了这一帧（host=1936x891 持续约 46ms）。
   */
  const applied = clampToWorkArea(wanted, workArea, measuredFrame(win))
  win.setContentSize(applied.width, applied.height)

  /*
   * 用 Win32 的**真实**窗口矩形复核。
   * frame:false 的窗口在 Windows 上有一圈不可见的缩放边框（实测 8px/边），
   * 但 Electron 的 getBounds() 对这类窗口返回的是内容区尺寸 ——
   * getBounds() - getContentSize() 恒为 0，frameOf() 永远测不出这圈边框。
   * 只有 GetWindowRect 才看得见它，所以这里用实测值反推该让出多少。
   */
  const real = windowRectOf(hwndOfHost(win))
  if (real === null) return applied
  const realWidth = (real.right - real.left) / scale
  const realHeight = (real.bottom - real.top) / scale
  if (realWidth <= workArea.width + 1 && realHeight <= workArea.height + 1) return applied
  const shrunk = clampToWorkArea(applied, workArea, {
    width: Math.max(0, realWidth - applied.width),
    height: Math.max(0, realHeight - applied.height),
  })
  if (shrunk.width !== applied.width || shrunk.height !== applied.height) {
    win.setContentSize(shrunk.width, shrunk.height)
  }
  return shrunk
}

/**
 * 宿主窗口**真实**的边框尺寸（DIP）。
 *
 * 与 frameOf 的区别：frameOf 用 getBounds() - getContentSize()，对 frame:false 的窗口
 * 恒为 0 —— Electron 对这类窗口的 getBounds 直接返回内容区尺寸，看不见那圈约 8px
 * 的不可见缩放边框；这里改用 GetWindowRect 实测，任何时刻都量得到。
 * 补间要求「动手之前一次算准目标矩形」，所以需要这个值。
 */
function measuredFrame(win: BrowserWindow): { width: number; height: number } {
  const real = windowRectOf(hwndOfHost(win))
  if (real === null) return frameOf(win)
  const display = screen.getDisplayMatching(win.getBounds())
  const scale = display.scaleFactor > 0 ? display.scaleFactor : 1
  const content = win.getContentBounds()
  return {
    width: Math.max(0, Math.round((real.right - real.left) / scale - content.width)),
    height: Math.max(0, Math.round((real.bottom - real.top) / scale - content.height)),
  }
}

/**
 * 用 DWM 的窗口透明度做淡入淡出。
 *
 * setOpacity 不改布局、不触发 Chromium 重排，逐帧调用仍是合成器上的 60fps。
 * 逐帧 setBounds 做不到这一点：Windows 会把中间尺寸吞掉，看起来像连抖。
 */
function fadeWindowOpacity(
  win: BrowserWindow,
  from: number,
  to: number,
  durationMs: number,
  alive: () => boolean = () => true,
): Promise<void> {
  return new Promise((resolve) => {
    if (win.isDestroyed() || !alive()) {
      resolve()
      return
    }
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (win.isDestroyed() || !alive()) {
        clearInterval(timer)
        resolve()
        return
      }
      const elapsed = Date.now() - startedAt
      const t = durationMs <= 0 ? 1 : Math.min(1, elapsed / durationMs)
      win.setOpacity(from + (to - from) * easeOutCubic(t))
      if (t >= 1) {
        clearInterval(timer)
        win.setOpacity(to)
        resolve()
      }
    }, ORIENTATION_ANIMATION_FRAME_MS)
    timer.unref?.()
  })
}

/**
 * 窗口边框占的额外宽高（DIP）。
 *
 * setContentSize 设的是内容区，但窗口在屏幕上占到的是「内容区 + 边框」。
 * 真机实测：内容区 1920 时外框 1928 —— 右边界 1928 > 1920，被切掉 8px。
 * 夹尺寸时把这个差额算进可用区域，窗口才真的完整落在屏幕里。
 */
function frameOf(win: BrowserWindow): { width: number; height: number } {
  const outer = win.getBounds()
  const [contentWidth, contentHeight] = win.getContentSize()
  return {
    width: Math.max(0, outer.width - contentWidth),
    height: Math.max(0, outer.height - contentHeight),
  }
}

/**
 * 等 scrcpy 窗口尺寸**稳定**下来，再返回它的矩形。
 *
 * ===== 为什么必须等（实机踩到的第四个缺陷）=====
 * scrcpy 建窗口的时序是：先在屏幕某处建一个小窗口 → 拿到首帧后再 resize 到视频尺寸。
 * 第一次实现在 `findWindowByTitle` 一返回就立刻量尺寸，量到的是那个**中间态**
 * （实测 256×256），于是窗口被算成 328×328 —— 画面缩成一小块。
 *
 * 判据是「连续两次量到同一尺寸 且 边长不低于可信下限」：
 *   - 只比一次不够：scrcpy 可能刚好在两次采样之间又开始 resize；
 *   - 只看稳定也不够：刚建出来的小窗口也可能稳定几百毫秒。
 *
 * @returns 稳定后的矩形；始终不稳（窗口消失等）返回 null，调用方走保底逻辑。
 */
async function measureStableVideoRect(hwnd: number): Promise<{ left: number; top: number; right: number; bottom: number } | null> {
  const deadline = Date.now() + 6_000
  let previous: string | null = null
  for (;;) {
    const rect = windowRectOf(hwnd)
    if (rect !== null) {
      const width = rect.right - rect.left
      const height = rect.bottom - rect.top
      const key = String(width) + 'x' + String(height)
      if (key === previous && width >= MIN_TRUSTED_VIDEO_SIDE && height >= MIN_TRUSTED_VIDEO_SIDE) {
        return rect
      }
      previous = key
    }
    if (Date.now() >= deadline) {
      // 超时：宁可用一个可能是中间态的尺寸，也不要让投屏卡在「等待」上
      return windowRectOf(hwnd)
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/**
 * 宿主窗口里「可以放视频」的区域（物理像素）。
 *
 * Electron 给的 bounds 是 DIP，而 MoveWindow 要物理像素 ——
 * 在 125%/150% 缩放的屏幕上直接用 DIP 会让画面比窗口小一圈。
 * 换算与两个减项（顶栏 / 右侧侧边栏）都在 shared 的 availableRect 里，有单测。
 */
/**
 * 视频在画面区里的 CSS 矩形（相对画面区左上角，不含顶栏）。
 *
 * fitRect 给的是宿主客户区里的物理像素，y 含顶栏。渲染层的 img 挂在顶栏下面的
 * 画面 div 里，所以要减掉舞台原点再除以缩放。
 */
function cssVideoRect(win: BrowserWindow, video: { width: number; height: number }): Rect {
  const bounds = win.getContentBounds()
  const scale = screen.getDisplayMatching(bounds).scaleFactor
  const stage = availableRect({ width: bounds.width, height: bounds.height }, scale)
  const fitted = fitRect(stage, video.width, video.height)
  const s = scale > 0 ? scale : 1
  return {
    x: (fitted.x - stage.x) / s,
    y: (fitted.y - stage.y) / s,
    width: fitted.width / s,
    height: fitted.height / s,
  }
}

function hostArea(win: BrowserWindow): Rect {
  const bounds = win.getContentBounds()
  const scale = screen.getDisplayMatching(bounds).scaleFactor
  return availableRect({ width: bounds.width, height: bounds.height }, scale)
}
