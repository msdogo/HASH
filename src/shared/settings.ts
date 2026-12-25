import type { AdbState, AdbSource } from './types'
import type { MirrorWindowScale } from './mirror'
import type { AppLanguage } from './i18n'

/**
 * 设置页与「默认下载路径」的共享类型与纯规则（R2-2）。
 *
 * 红线（与其他 shared 文件一致）：本文件同时被渲染层与主进程编译，
 * 不得 import 任何 node 内置模块 —— 所以「绝对路径判定」在这里自己实现，
 * 主进程的设置存储也复用它（规则只有一个来源）。
 */

/* ============ adb 状态的只读快照 ============ */

/**
 * 设置页展示的 adb 信息。
 *
 * 直接复用 types.ts 的 AdbState，但**收窄成设置页真正需要的三个字段**：
 * checking 时没有 path/version，error 时只有一个错误码。
 * 用可判别联合而不是三个 `string | null`：后者会让「正在查找」与「查到了但没路径」
 * 看起来一样，界面就会把未就绪误显示成「无」。
 */
export type SettingsAdb =
  | { state: 'ok'; source: AdbSource; path: string; version: string }
  | { state: 'checking' }
  | { state: 'error'; code: string }

/**
 * AdbState → 设置页快照（纯函数，可单测）。
 *
 * 降维规则：ok 原样带走 source/path/version；checking 与 error 只保留判别标签。
 * 刻意**不**在这里拼中文：文案由 i18n 决定（组件里禁止硬编码中文）。
 */
export function toSettingsAdb(state: AdbState): SettingsAdb {
  if (state.state === 'ok') {
    return { state: 'ok', source: state.source, path: state.path, version: state.version }
  }
  if (state.state === 'checking') return { state: 'checking' }
  return { state: 'error', code: state.code }
}

/* ============ settings:get 的返回数据 ============ */

/** 设置页需要的一份完整数据（settings:get / settings:set-download-dir 都返回它）。 */
export interface SettingsData {
  /**
   * 当前生效的默认下载路径。
   *
   * **一定是可用值**：存储里的坏值（空串 / 相对路径 / 不存在的目录）在读取时
   * 就已经降级为本机「下载」目录（见 electron/settings/store.ts），
   * 所以渲染层拿到它就可以直接当下载目标。
   */
  downloadDir: string
  /** 本机「下载」目录 —— 「恢复默认」按钮写回的値，也用来判断当前是不是默认值。 */
  defaultDownloadDir: string
  /**
   * 应用自己的版本号（R7）。
   *
   * 唯一来源是主进程的 `app.getVersion()`（与 package.json 的 version 同源）。
   * 渲染层**不得硬编码**（发版时容易只改一处，界面就显示旧版本），
   * 也**不得** import package.json（见 electron-builder.json 的 files：渲染产物只有
   * dist/ 与 dist-electron/，vite 会把 import 进来的 package.json 内容在**构建期**
   * 内联进 bundle —— 那等于把版本号拍进产物，与直接写常量是同一种失效方式）。
   * 发版只改 package.json 一处，主进程读完经 IPC 送过来，这里自动跟着走。
   *
   * 理论上不会为空串；为空时界面显示占位符而不是空白（见 SettingsPage 的「关于」）。
   */
  appVersion: string
  /** adb 的只读状态（不给改）。 */
  adb: SettingsAdb
  /**
   * 自定义 scrcpy 参数（原始输入，未切分）。
   *
   * 空串 = 用户主动清空（投屏只用内置参数）。首次使用读到的是
   * DEFAULT_SCRCPY_ARGS（见 src/shared/mirror.ts），不是空串。
   *
   * 为什么存**原始字符串**而不是切好的数组：
   *   - 用户下次打开设置页要看到自己写的那一行原文（切完再拼回去必然变形）；
   *   - 红线过滤发生在使用点（electron/mirror/service.ts），
   *     存的时候不做过滤 —— 否则用户把 `--max-size` 从输入框里删掉再存，
   *     被拒的那些参数已经找不回来了。
   */
  scrcpyArgs: string
  /**
   * 「投屏参数」的默认值 —— 「恢复默认」写回它，界面也用它判断当前是不是默认。
   *
   * 由主进程给（唯一来源是 src/shared/mirror.ts 的 DEFAULT_SCRCPY_ARGS），
   * 渲染层不自己写一份：默认值将来要改，改一处就够。
   */
  defaultScrcpyArgs: string
  /**
   * 「Ctrl 交给手机」开关（投屏剪贴板）。
   *
   * true（默认）= --shortcut-mod=lalt,lsuper：Ctrl 不进 scrcpy 的快捷键修饰键，
   * 于是 Ctrl+A / Ctrl+C / Ctrl+V 原样转发给手机，由设备上的应用自己响应；
   * scrcpy 在转发 Ctrl+V 前仍会先把电脑剪贴板同步进设备，双向同步照旧。
   *
   * false = --shortcut-mod=lalt,lsuper,lctrl：退回让 scrcpy 拦下 Ctrl 的老行为
   * （改为给设备发 COPY / PASTE 键码）。只有「开启后设备上按键确实没反应」时才试它。
   */
  clipboardCtrlShortcuts: boolean
  /**
   * 投屏窗口大小档位（small / medium / large = 50% / 70% / 100%）。
   *
   * 读的时候坏值已降级成 DEFAULT_MIRROR_WINDOW_SCALE，所以拿到的一定是三个合法档位之一。
   *
   * 生效时机：下一次「算窗口尺寸」的时候 —— 重开投屏窗口、设备转屏、
   * 或点「重置窗口大小」。已经开着的窗口不会当场变形（那是启动参数级的设置，
   * 与 scrcpyArgs / clipboardCtrlShortcuts 同一条限制）。
   */
  windowScale: MirrorWindowScale
  /** 投屏分辨率长边上限（px；0 = 原画不缩放；默认 1920）。 */
  mirrorMaxSize?: number
  /** 投屏帧率上限（FPS；0 = 不限；默认 60）。 */
  mirrorMaxFps?: number
  /** 界面语言（'zh' = 简体中文，'en' = English；默认 'zh'）。 */
  language?: AppLanguage
}

/* ============ 绝对路径判定（shared 不能 import node:path） ============ */

/**
 * 这个字符串是不是一个绝对本地路径。
 *
 * 为什么不用 path.isAbsolute：shared 被渲染层编译，不能 import node:path。
 * 规则与 node 在本项目支持的两种平台上的行为对齐：
 *   - POSIX：以 '/' 开头；
 *   - Windows：'C:\' / 'C:/' 形式的盘符，或 '\\\\server\share' 形式的 UNC。
 * 反面例子（必须返回 false）：'relative/dir'、'C:foo'（盘符相对）、''。
 *
 * 主进程的设置存储也用它做校验 —— 渲染层与主进程对「什么算绝对路径」
 * 必须只有一个答案，否则会出现「界面显示已设置、主进程判定它非法」的分叉。
 */
export function isAbsolutePath(candidate: string): boolean {
  if (candidate === '') return false
  if (candidate.startsWith('/')) return true
  if (candidate.startsWith('\\\\')) return true
  return /^[A-Za-z]:[\\/]/.test(candidate)
}

/* ============ 普通下载的目标目录（用户裁决的唯一优先级实现） ============ */

/**
 * 判定普通下载目标时唯一要看的候选。
 *
 * 【用户裁决 / R2-2】本地面板的当前目录**不是**下载目标：
 * 普通下载一律用设置里持久化的 downloadDir，「拖拽下载」的落点由资源管理器决定
 * （那条路不经过这里，见 electron/drag/service.ts）。
 *
 * 【R4 事项 2】这里原本还有一个 `localPanelCwd` 字段，纯粹是为了让「本地面板目录
 * 不参与判定」这条规则可被测试证明（`void localPanelCwd`）。本地面板已被用户裁决删除，
 * 那个入参失去了证明对象 —— 保留它只会让人以为「下载目标还有第二个来源」。
 * 现在就一个字段：`settingsDir` 是唯一来源，缺了就返回失败，没有任何回退路径。
 */
export interface DownloadTargetCandidates {
  /** 设置里持久化的默认下载路径（唯一合法来源）。 */
  settingsDir: string | undefined
}

/** 普通下载目标的判定结果：ok 时给出要用的目录，否则给出降级原因。 */
export type DownloadTarget =
  | { ok: true; dir: string }
  | { ok: false; reason: 'no-settings' | 'invalid-settings' }

/**
 * 普通下载（工具条「下载到本地」）的目标目录（R2-2 用户裁决）。
 *
 * 三条规则，顺序即优先级：
 * 1. 设置里有值且是绝对路径 → 用它；
 * 2. 设置里没有值（还没加载 / 首次启动读失败）→ no-settings，调用方必须给用户提示。
 *    这里**刻意不**回退到本地面板目录：静默换目录会让文件落到用户没想到的地方；
 * 3. 设置里的值不是绝对路径（理论上主进程已经拦掉，这里是第二道）→ invalid-settings。
 */
export function downloadTargetOf(candidates: DownloadTargetCandidates): DownloadTarget {
  const dir = candidates.settingsDir
  if (dir === undefined || dir.trim() === '') return { ok: false, reason: 'no-settings' }
  if (!isAbsolutePath(dir.trim())) return { ok: false, reason: 'invalid-settings' }
  return { ok: true, dir: dir.trim() }
}

/**
 * 普通下载「交给下载流程的目标目录」—— makeDownloadHandler 的 localDir 注入点。
 *
 * 为什么这层薄封装仍值得存在（而不是让 FilesPage 内联两行）：
 * FilesPage 是**组件**，本项目的测试工程（tsconfig.node，无 DOM）import 不进 src/pages，
 * 「下载目标到底取了哪一份」在组件里是观测不到的 —— 而它正是用户抱怨的那件事
 * （修前普通下载用的是本地面板目录）。把判定放在 shared，测试就能直接喂各种设置，
 * 断言结果永远取设置里的目录，且设置缺失时返回 undefined（调用方据此提示）。
 *
 * 【R4 事项 2】第二参数 localPanelCwd 已随本地面板一起删除：它此前唯一的作用是
 * 「被丢弃，以便测试证明它不参与判定」。本地面板不存在了，这个证明对象也消失了，
 * 留着它只会暗示「下载目标还有第二个来源」—— 现在签名就一个参数，没有回退路径可言。
 *
 * 语义与 makeDownloadHandler 的约定对齐：undefined = 「没有可用的本地目标」，
 * 它会提示 t('op.needLocalDir')；返回目录则直接作为 transfer.enqueue 的 dstDir。
 */
export function downloadDirForDownload(settings: SettingsData | null): string | undefined {
  const target = downloadTargetOf({ settingsDir: settings?.downloadDir })
  return target.ok ? target.dir : undefined
}
