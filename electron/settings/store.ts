import Store from 'electron-store'
import { existsSync, statSync } from 'node:fs'
import { E_INVALID_PATH, E_NOT_FOUND } from '../../src/shared/errors'
import { isAbsolutePath } from '../../src/shared/settings'
import {
  DEFAULT_MIRROR_WINDOW_SCALE,
  isMirrorWindowScale,
  isMirrorWindowSize,
  type MirrorOrientation,
  type MirrorWindowScale,
  type MirrorWindowSize,
} from '../../src/shared/mirror'

/**
 * 设置持久化（R2-2）：唯一职责是「默认下载路径」的读写与坏值降级。
 *
 * ===== 为什么是注入式工厂而不是模块级单例 =====
 * electron-store 依赖 Electron 的 app 对象：直接 `new Store()` 在测试环境（纯 node）
 * 会抛「You can only use this module from the Electron main process」。而本轮要求
 * 「持久化必须用真读写证明：写 → 重建 → 读回」—— 那就必须让测试能指定存储文件位置。
 * 所以这里只接受 `filePath`（目录）与 `defaultDownloadDir`（两个绝对值都由调用方给），
 * 生产在 electron/main.ts 里传 `app.getPath('userData')` 与 `app.getPath('downloads')'。
 *
 * ===== 为什么坏值要降级而不是报错 =====
 * 设置文件是用户可编辑的（也可能被别的版本写坏）。一条坏值如果直接抛，
 * 整个设置页打不开、下载也做不了；而它本来只是一条「偏好」。
 * 所以读到不可用的值时退回系统「下载」目录，并且**只告警一次**
 * （每次读都打日志会把控制台刷满，反而看不到真正的错误）。
 */

/** 存储文件名（electron-store 的 name，落盘为 <filePath>/settings.json）。 */
export const SETTINGS_FILE_NAME = 'settings'

/** 设置存储的依赖（全部由调用方注入，测试才能用临时目录）。 */
export interface SettingsStoreDeps {
  /** 存储目录（生产是 app.getPath('userData')）。electron-store 会自建不存在的子目录。 */
  filePath: string
  /** 本机「下载」目录（生产是 app.getPath('downloads')），默认值与「恢复默认」都用它。 */
  defaultDownloadDir: string
  /**
   * 「投屏参数」的默认值（生产传 src/shared/mirror.ts 的 DEFAULT_SCRCPY_ARGS）。
   *
   * 由调用方给而不是在这里 import：存储层只该碰设置文件，
   * 它不需要知道默认参数具体是什么，也就不该因为那个常量改了而重新编译。
   */
  defaultScrcpyArgs: string
  /**
   * 「Ctrl 当复制粘贴快捷键」的默认值（生产传 src/shared/mirror.ts 的
   * DEFAULT_CLIPBOARD_CTRL_SHORTCUTS）。
   *
   * 与 defaultScrcpyArgs 同理由调用方注入：存储层不该知道默认值是 true 还是 false，
   * 也就不该因为那个常量改了而重新编译。省略时按「开」处理 ——
   * 这个开关的产品默认值是开的，缺省成 false 会让注入漏写变成一次静默的功能回退。
   */
  defaultClipboardCtrlShortcuts?: boolean
  /**
   * 「投屏窗口大小」的默认档位（生产传 src/shared/mirror.ts 的
   * DEFAULT_MIRROR_WINDOW_SCALE）。省略时按那个常量处理。
   */
  defaultWindowScale?: MirrorWindowScale
  /** 告警出口（测试可注入以断言「坏值只记一次」）。缺省 console.warn。 */
  warn?: (message: string) => void
}

/** 设置存储对上层暴露的最小面。 */
export interface SettingsStore {
  /** 当前生效的默认下载路径；存储里的坏值已降级为本机「下载」目录。 */
  getDownloadDir(): string
  /** 本机「下载」目录（默认值 / 「恢复默认」的目标）。 */
  getDefaultDownloadDir(): string
  /**
   * 写入默认下载路径。
   *
   * 非法值**抛错**（不是静默回退）：这是用户的显式动作，告诉他没成比假装成了好。
   *   - 不是绝对路径 → E_INVALID_PATH
   *   - 不存在或不是目录 → E_NOT_FOUND
   * @returns 实际写入的值（已 trim）。
   */
  setDownloadDir(dir: string): string
  /** 恢复默认：等价于 setDownloadDir(defaultDownloadDir)。 */
  resetDownloadDir(): string
  /**
   * 该设备上次停留的目录（R9）。
   *
   * 没有记录、或记录是坏值（空串 / 非绝对路径 / 不是字符串）时返回 `undefined`，
   * 并且坏值只 warn 一次 —— 与 getDownloadDir 同一条降级范式：
   * 一条坏记录不该让应用起不来，它本来只是一条「便利记忆」。
   *
   * 【分层边界】这里**不**校验「目录在设备上是否还存在」：那要发一条 adb 命令，
   * 是渲染层恢复时才有的能力。硬塞进存储层会让「设置持久化」依赖设备在线，
   * 而且与这个类「只碰本机设置文件」的职责冲突。
   */
  getDeviceCwd(serial: string): string | undefined
  /**
   * 记住某台设备停留的目录（R9：每次成功进入目录都会调用）。
   *
   * 空 serial（设备没序列号）与空 cwd 一律**拒绝写入**：前者会产生一串垃圾键，
   * 后者没有语义。拒绝是静默的（只 warn）—— 这是便利功能，
   * 写不进去不该让浏览中断。
   */
  setDeviceCwd(serial: string, cwd: string): void
  /**
   * 自定义 scrcpy 参数（原始输入）。
   *
   * 没设过 → 返回 **DEFAULT_SCRCPY_ARGS**（默认那行参数，用户可在输入框里删掉）；
   * 用户显式存了空串 → 返回空串（那是他的选择，不能当成「没设过」再塞回默认值）。
   *
   * 坏值（类型不对 / 存成了 null）降级成默认值并 warn 一次，**不抛错** ——
   * 与 getDownloadDir 同一条降级范式：一条投屏偏好不该让设置页打不开。
   */
  getScrcpyArgs(): string
  /** 默认参数（「恢复默认」写回它，界面也用它判断当前是不是默认）。 */
  getDefaultScrcpyArgs(): string
  /** 恢复默认参数；返回实际写入的值。 */
  resetScrcpyArgs(): string
  /**
   * 写自定义 scrcpy 参数；返回实际写入的值（已 trim）。
   *
   * 空串是合法输入（= 清空，只用内置参数），所以不像 downloadDir 那样拒绝空值。
   * 长度上限由 IPC 层的 zod 管（500），存储层不重复设一个不同的上限。
   */
  setScrcpyArgs(raw: string): string
  /**
   * 「Ctrl 当复制粘贴快捷键」开关（投屏剪贴板）。
   *
   * 读取时坏值（存成字符串 / 数字）已降级成 deps 给的默认值，所以拿到的一定是布尔。
   */
  getClipboardCtrlShortcuts(): boolean
  /** 写开关；返回实际写入的值。 */
  setClipboardCtrlShortcuts(enabled: boolean): boolean
  /**
   * 「投屏窗口大小」档位（small / medium / large = 50% / 70% / 100%）。
   *
   * 坏值（存成不认识的字符串 / 数字 / null）已在读取时降级成
   * DEFAULT_MIRROR_WINDOW_SCALE，所以拿到的一定是三个合法档位之一。
   */
  getWindowScale(): MirrorWindowScale
  /** 写档位；返回实际写入的值。 */
  setWindowScale(scale: MirrorWindowScale): MirrorWindowScale
  /**
   * 读某个设备某个朝向「用户手动调整过」的窗口内容区尺寸（DIP）。
   *
   * 没记过（首次投屏 / 从没手拉过 / 记的值是坏值）返回 null，
   * 调用方据此回退到自动算式（videoSizeFor → windowFitSize）。
   */
  getMirrorSize(serial: string, orientation: MirrorOrientation): MirrorWindowSize | null
  /** 记住一次用户手拉的尺寸；坏值（非正数 / NaN）拒绝写入。 */
  setMirrorSize(serial: string, orientation: MirrorOrientation, size: MirrorWindowSize): void
  /**
   * 忘掉记忆。
   *
   * 省略 orientation = 忘掉这台设备的**两个朝向**（「重置窗口大小」用这个，
   * 否则重置完下次开窗又变回他手拉的大尺寸 —— 用户会觉得重置没用）。
   */
  clearMirrorSize(serial: string, orientation?: MirrorOrientation): void
  /** 存储文件路径（诊断 / 报告用，不参与判定）。 */
  storagePath(): string
}

/** 目录是否真实存在（默认实现；测试若需要可以不必替换 —— 临时目录本身就是真的）。 */
function directoryExists(dir: string): boolean {
  if (!existsSync(dir)) return false
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * 造一个设置存储。
 *
 * 注意 electron-store 的 schema 会先把**类型**错的値清成 undefined
 * （实测：写 "downloadDir": 123 进去，get 回来是 undefined），
 * 而「类型对但语义不可用」（空串 / 相对路径 / 目录已被删）由下面的校验兜住。
 */
export function createSettingsStore(deps: SettingsStoreDeps): SettingsStore {
  const warn = deps.warn ?? ((message: string): void => { console.warn(message) })
  /*
   * clearInvalidConfig：整个文件是坏 JSON 时不要抛 —— 抛了应用就起不来。
   * 实测（node 环境，electron-store 12.0.0）：坏 JSON → get 返回 undefined，
   * 随后一次 set 会把文件重写成合法 JSON。所以「坏值」与「坏文件」走同一条降级路径。
   */
  const store = new Store<{
    downloadDir?: string
    deviceCwds?: Record<string, string>
    scrcpyArgs?: string
    clipboardCtrlShortcuts?: boolean
    windowScale?: string
    mirrorSizes?: Record<string, { width: number; height: number }>
  }>({
    cwd: deps.filePath,
    name: SETTINGS_FILE_NAME,
    clearInvalidConfig: true,
    /*
     * deviceCwds（R9）：serial → 该设备上次停留的目录。
     *
     * schema 只能声明到「顶层是个对象」这一层 —— electron-store 12 的 schema 走 ajv，
     * 对**嵌套 record 的内部字段**没有任何校验能力（键是设备序列号，事先不可能枚举）。
     * 所以每个值必须由下面的 getDeviceCwd 自己验（是字符串 / 非空 / 绝对路径）。
     * 这里声明 type: 'object' 只为拦住「整个值不是对象」这种形态，
     * 免得一个手改坏的文件让 electron-store 在读取时抛出去。
     */
    schema: {
      downloadDir: { type: 'string' },
      deviceCwds: { type: 'object' },
      scrcpyArgs: { type: 'string' },
      // 剪贴板开关：布尔。schema 会把类型错的值（例如手改成字符串）清成 undefined，
      // 于是它走 getClipboardCtrlShortcuts 的「没设过 → 默认值」分支，不会崩。
      clipboardCtrlShortcuts: { type: 'boolean' },
      /*
       * 投屏窗口大小：三个档位之一。
       *
       * 这里只能声明 type: 'string' —— electron-store 的 ajv schema 表达得了
       * "是字符串"，但把 enum 写在这里会让"手改成不认识的档位"变成读取期抛错；
       * 而我们要的是降级（见 getWindowScale 的白名单）。所以值域校验在下面自己做。
       */
      windowScale: { type: 'string' },
      /*
       * 投屏窗口尺寸记忆：serial|朝向 → { width, height }。
       *
       * 与 deviceCwds 同形（键事先不可枚举），所以 schema 只声明「顶层是对象」，
       * 每个值由下面的 getMirrorSize 自己验（正有限数）。手改坏一个值不该
       * 让整个设置文件读不出来。
       */
      mirrorSizes: { type: 'object' },
    },
  })

  /** 已告警过的原因（同一条坏值只吵一次）。 */
  const warned = new Set<string>()
  const warnOnce = (key: string, message: string): void => {
    if (warned.has(key)) return
    warned.add(key)
    warn(message)
  }

  const getDownloadDir = (): string => {
    const stored = store.get('downloadDir')
    // 没设过（首次启动 / 类型被 schema 清掉 / 整个文件坏掉）→ 默认值，且这不是异常
    if (stored === undefined) return deps.defaultDownloadDir
    if (!isAbsolutePath(stored)) {
      warnOnce(
        'not-absolute:' + stored,
        '[settings] 默认下载路径不是绝对路径：' + JSON.stringify(stored) + '，已退回系统下载目录 ' + deps.defaultDownloadDir,
      )
      return deps.defaultDownloadDir
    }
    if (!directoryExists(stored)) {
      warnOnce(
        'missing:' + stored,
        '[settings] 默认下载路径指向的目录不存在：' + stored + '，已退回系统下载目录 ' + deps.defaultDownloadDir,
      )
      return deps.defaultDownloadDir
    }
    return stored
  }

  const setDownloadDir = (dir: string): string => {
    const trimmed = dir.trim()
    if (!isAbsolutePath(trimmed)) throw new Error(E_INVALID_PATH)
    if (!directoryExists(trimmed)) throw new Error(E_NOT_FOUND)
    store.set('downloadDir', trimmed)
    return trimmed
  }

  /**
   * 读设备目录表；整体坏值（不是对象 / 是数组）当作空表，并只告警一次。
   *
   * 为什么返回 undefined 而不是空对象：调用方要能区分「没有这张表」
   * 与「有表但这次查不到这个 serial」—— 前者一律没有记录，
   * 后者可能是坏值（要告警）。语义分开后 warnOnce 的键才不会互相污染。
   */
  const readDeviceCwds = (): Record<string, string> | undefined => {
    const raw = store.get('deviceCwds')
    if (raw === undefined) return undefined
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      warnOnce(
        'device-cwds:not-object',
        '[settings] 设备目录记录不是对象：' + JSON.stringify(raw) + '，已忽略全部设备目录',
      )
      return undefined
    }
    return raw
  }

  const getDeviceCwd = (serial: string): string | undefined => {
    const key = serial.trim()
    // 没有序列号的设备不可能是记录来源（setDeviceCwd 也拒绝写），直接当作没有
    if (key === '') return undefined
    const map = readDeviceCwds()
    if (map === undefined) return undefined
    const stored: unknown = map[key]
    if (stored === undefined) return undefined
    if (typeof stored !== 'string') {
      warnOnce(
        'device-cwd:not-string:' + key,
        '[settings] 设备 ' + key + ' 的目录记录不是字符串：' + JSON.stringify(stored) + '，已忽略',
      )
      return undefined
    }
    if (stored === '') {
      warnOnce('device-cwd:empty:' + key, '[settings] 设备 ' + key + ' 的目录记录是空串，已忽略')
      return undefined
    }
    if (!isAbsolutePath(stored)) {
      warnOnce(
        'device-cwd:not-absolute:' + key,
        '[settings] 设备 ' + key + ' 的目录记录不是绝对路径：' + JSON.stringify(stored) + '，已忽略',
      )
      return undefined
    }
    return stored
  }

  const setDeviceCwd = (serial: string, cwd: string): void => {
    const key = serial.trim()
    const value = cwd.trim()
    // 设备没序列号：不产生垃圾键（也不告警 —— 无线调试短暂无序列号时会走到这里）
    if (key === '') return
    if (value === '') {
      warnOnce('device-cwd:set-empty:' + key, '[settings] 拒绝把空目录记为设备 ' + key + ' 的上次目录')
      return
    }
    if (!isAbsolutePath(value)) {
      warnOnce(
        'device-cwd:set-not-absolute:' + key,
        '[settings] 拒绝把非绝对路径记为设备 ' + key + ' 的上次目录：' + JSON.stringify(value),
      )
      return
    }
    // 读-改-写：保留其它设备的记录（裁决：key = 序列号，不设数量上限，永不淘汰）
    const map = readDeviceCwds() ?? {}
    store.set('deviceCwds', { ...map, [key]: value })
  }

  /**
   * 读窗口尺寸记忆表；整体坏值（不是对象 / 是数组）当作空表，并只告警一次。
   *
   * 与 readDeviceCwds 同构：返回 undefined 表示「根本没有这张表」；
   * 对调用方来说两者都等于「没记过」，但告警口径不同，所以不合并成空对象。
   */
  const readMirrorSizes = (): Record<string, unknown> | undefined => {
    const raw = store.get('mirrorSizes')
    if (raw === undefined) return undefined
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      warnOnce(
        'mirror-sizes:not-object',
        '[settings] 投屏窗口尺寸记忆不是对象：' + JSON.stringify(raw) + '，已忽略全部记忆',
      )
      return undefined
    }
    return raw as Record<string, unknown>
  }

  /**
   * 整表写回。
   *
   * 单独包一层只为类型：conf 的 `set` 对**已知键**要求 value 与泛型字段严格同型，
   * 而我们读回来的是 `Record<string, unknown>`（要逐个验）。断言在函数边界上收口，
   * 比在两处调用点各写一遍 as 更好审 —— 每个值在写入前都已过 isMirrorWindowSize。
   */
  const writeMirrorSizes = (map: Record<string, unknown>): void => {
    store.set('mirrorSizes', map as Record<string, { width: number; height: number }>)
  }

  /** 记忆键：设备序列号 + 朝向。横竖各存一套，转屏时互不覆盖。 */
  const mirrorSizeKey = (serial: string, orientation: MirrorOrientation): string =>
    serial.trim() + '|' + orientation

  const getMirrorSize = (
    serial: string,
    orientation: MirrorOrientation,
  ): MirrorWindowSize | null => {
    // 空序列号不可能有记忆（setMirrorSize 也拒绝写），直接当作没记过，免得拼出垃圾键
    if (serial.trim() === '') return null
    const map = readMirrorSizes()
    if (map === undefined) return null
    const key = mirrorSizeKey(serial, orientation)
    const stored = map[key]
    if (stored === undefined) return null
    /*
     * 记忆值是用户可手改的，所以这里必须自己验（schema 只声明顶层是对象）：
     * 0 / 负数 / NaN / 字符串都会让 setContentSize 算出 0×0 的窗口。
     * 验不过就当作没记过，让调用方回退到自动算式。
     */
    if (!isMirrorWindowSize(stored)) {
      warnOnce(
        'mirror-size:not-size:' + key,
        '[settings] 设备 ' + key + ' 的窗口尺寸记忆不是正数尺寸：' + JSON.stringify(stored) + '，已忽略',
      )
      return null
    }
    // 取整：setContentSize 收整数，带小数的记忆值会让每次开窗尺寸都差一点、看起来在抖
    return { width: Math.round(stored.width), height: Math.round(stored.height) }
  }

  const setMirrorSize = (
    serial: string,
    orientation: MirrorOrientation,
    size: MirrorWindowSize,
  ): void => {
    const key = mirrorSizeKey(serial, orientation)
    if (serial.trim() === '') return
    if (!isMirrorWindowSize(size)) {
      warnOnce(
        'mirror-size:set-not-size:' + key,
        '[settings] 拒绝把非法尺寸记为 ' + key + ' 的窗口记忆：' + JSON.stringify(size),
      )
      return
    }
    // 读-改-写，保留其它设备与另一朝向的记忆
    const map = readMirrorSizes() ?? {}
    writeMirrorSizes({
      ...map,
      [key]: { width: Math.round(size.width), height: Math.round(size.height) },
    })
  }

  const clearMirrorSize = (serial: string, orientation?: MirrorOrientation): void => {
    const trimmed = serial.trim()
    if (trimmed === '') return
    const map = readMirrorSizes()
    if (map === undefined) return
    /*
     * 省略 orientation = 两个朝向都忘掉。
     *
     * 「重置窗口大小」**不再**走这条：重置现在算一次手动调整，会把重算后的
     * 尺寸写进当前朝向的记忆（见 electron/mirror/window.ts 的 resetSize）——
     * 清掉记忆的话，用户重置后转一次屏再转回来，看到的又是他手拉的那个尺寸，
     * 重置像没生效。整台设备的记忆要作废时才用省略参数的写法。
     */
    const prefix = trimmed + '|'
    const next: Record<string, unknown> = {}
    let removed = 0
    for (const [key, value] of Object.entries(map)) {
      const drop = orientation === undefined ? key.startsWith(prefix) : key === prefix + orientation
      if (drop) {
        removed += 1
        continue
      }
      next[key] = value
    }
    // 没命中就不写盘：避免每次关闭窗口都把整张表重写一遍
    if (removed === 0) return
    writeMirrorSizes(next)
  }

  /**
   * 读自定义 scrcpy 参数。
   *
   * electron-store 的 schema 会把**类型错**的值（例如存成数字）清成 undefined，
   * 所以这里只剩「没设过」与「字符串」两种情况；仍然再判一次类型，
   * 因为 schema 校验的是写入时的手改文件，不是每次读取。
   */
  const getScrcpyArgs = (): string => {
    const stored = store.get('scrcpyArgs')
    // 没设过（首次启动 / 整个文件坏掉）→ 默认参数。这与「用户存了空串」是两件事，
    // 后者会命中下面的 typeof 分支并原样返回空串。
    if (stored === undefined) return deps.defaultScrcpyArgs
    if (typeof stored !== 'string') {
      warnOnce(
        'scrcpy-args:not-string',
        '[settings] 自定义投屏参数不是字符串：' + JSON.stringify(stored) + '，已按默认值处理',
      )
      return deps.defaultScrcpyArgs
    }
    return stored
  }

  const setScrcpyArgs = (raw: string): string => {
    const value = raw.trim()
    store.set('scrcpyArgs', value)
    return value
  }

  /**
   * 「Ctrl 当复制粘贴快捷键」的默认值。
   *
   * deps 没给时按 true：这个开关的默认行为是开着（否则用户第一次投屏就会发现
   * Ctrl+V 什么都不做，而设置页上又写着「默认已开启」）。
   */
  const defaultClipboardCtrlShortcuts = deps.defaultClipboardCtrlShortcuts ?? true

  const getClipboardCtrlShortcuts = (): boolean => {
    const stored = store.get('clipboardCtrlShortcuts')
    // 没设过（首次启动 / 整个文件坏掉）→ 默认值。与「用户显式关掉」是两件事。
    if (stored === undefined) return defaultClipboardCtrlShortcuts
    if (typeof stored !== 'boolean') {
      warnOnce(
        'clipboard-ctrl-shortcuts:not-boolean',
        '[settings] 剪贴板快捷键开关不是布尔值：' + JSON.stringify(stored) + '，已按默认值处理',
      )
      return defaultClipboardCtrlShortcuts
    }
    return stored
  }

  const setClipboardCtrlShortcuts = (enabled: boolean): boolean => {
    store.set('clipboardCtrlShortcuts', enabled)
    return enabled
  }

  /**
   * 「投屏窗口大小」的默认档位。
   *
   * 与上面两个默认值同理由调用方注入（存储层不该知道默认是 medium）；
   * 缺省也按 medium —— 注入漏写时退化成产品默认值，而不是变成一个不认识的档位。
   */
  const defaultWindowScale = deps.defaultWindowScale ?? DEFAULT_MIRROR_WINDOW_SCALE

  const getWindowScale = (): MirrorWindowScale => {
    const stored = store.get('windowScale')
    // 没设过（首次启动 / 类型被 schema 清掉 / 整个文件坏掉）→ 默认档位
    if (stored === undefined) return defaultWindowScale
    /*
     * 白名单而不是 typeof 检查：设置文件是用户可编辑的，
     * 手改成 "huge" 这种"是字符串但不认识的档位"必须降级 ——
     * 否则界面会渲染出一个选中项不存在的单选框（三个选项全不勾）。
     */
    if (!isMirrorWindowScale(stored)) {
      warnOnce(
        'window-scale:not-allowed',
        '[settings] 投屏窗口大小档位不认识：' + JSON.stringify(stored) + '，已按默认档位处理',
      )
      return defaultWindowScale
    }
    return stored
  }

  const setWindowScale = (scale: MirrorWindowScale): MirrorWindowScale => {
    store.set('windowScale', scale)
    return scale
  }

  return {
    getDownloadDir,
    getDefaultDownloadDir: () => deps.defaultDownloadDir,
    setDownloadDir,
    resetDownloadDir: () => setDownloadDir(deps.defaultDownloadDir),
    getDeviceCwd,
    setDeviceCwd,
    getScrcpyArgs,
    getDefaultScrcpyArgs: () => deps.defaultScrcpyArgs,
    setScrcpyArgs,
    resetScrcpyArgs: () => setScrcpyArgs(deps.defaultScrcpyArgs),
    getClipboardCtrlShortcuts,
    setClipboardCtrlShortcuts,
    getWindowScale,
    setWindowScale,
    getMirrorSize,
    setMirrorSize,
    clearMirrorSize,
    storagePath: () => store.path,
  }
}
