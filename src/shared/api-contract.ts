import { z } from 'zod'
import type { DevicesChangedBatch, DevicesListData, FsListData, IpcResult } from './types'
import type { TransferSnapshot, TransferTask } from './transfer'
import type { FsOpData, FsRemoveFactsData, LocalFileStat, LocalListData } from './file-ops'
import type { BatchRunData } from './batch'
import type { DragOutFailure, DragOutProgress } from './drag'
import type { SettingsData } from './settings'
import type { CaptureResult, RecordStarted } from './capture'
import type { AppDetail, AppEntry, InstallProgress } from './apps'
import { DEVICE_KEYS, DEVICE_POWER_ACTIONS } from './device-key'
import type { MirrorDragFrame, MirrorEvent, MirrorSession, ScreenSize } from './mirror'

/**
 * IPC API 契约的【单一事实源】（审查轮 1 / I3、I4）。
 *
 * 修前的问题：同一份 API 形状有三处副本 ——
 *   1. electron/preload.ts 里自写的 `interface DevicesListPayload`
 *   2. src/shared/api.d.ts 里再写一份 `DevicesListPayload` / `FsListPayload`
 *   3. electron/ipc/handlers.ts 里手写的 zod schema
 * 三份靠人肉同步，守卫还是单向的（只从 preload 往 api.d.ts 比）。
 *
 * 修后：本文件是唯一事实源，包含
 *   - 入参的 zod schema（handlers 直接复用，不再各写一份）
 *   - 出参的类型（从 shared/types 派生，不重新定义）
 *   - API 面清单（preload 与 api.d.ts 都据此派生，测试做双向比对）
 *
 * 红线：本文件同时被渲染层与主进程编译。zod 是纯 JS 依赖（无 node 内置模块），
 * 渲染层可以安全 import。
 */

/* ============ 入参 schema（唯一副本） ============ */

/** fs:list 入参。 */
export const FS_LIST_INPUT = z.object({
  serial: z.string().min(1),
  dir: z.string().min(1),
})

/** fs:list 入参的类型（从 schema 派生，永远与校验一致）。 */
export type FsListInput = z.infer<typeof FS_LIST_INPUT>

/**
 * devices:list 入参。
 *
 * 它不接收任何有意义的载荷（handler 只用自己的会话表），但仍然写成 schema：
 * 一是「所有 IPC 入参一律 zod 校验」这条契约不能有例外，
 * 二是显式记录「这个通道会忽略载荷」——用 unknown() 而不是 z.undefined()，
 * 这样任何输入都能被安全解析、不会因为渲染层多传字段就报 E_BAD_ARGS。
 */
export const DEVICES_LIST_INPUT = z.unknown()

/**
 * transfer:enqueue 入参。
 *
 * 三条判据都要在 zod 层拦住（而不是到主进程里再判断）：
 * - serial 必填非空：没有设备就不知道该传给谁；
 * - direction 只认 push/pull：防止渲染层传出主进程无法解释的方向；
 * - src / dstDir 非空字符串：路径拼接在下游做，这里只保证「不是空/不是别的类型」。
 *
 * 注意这里**不校验路径是否绝对 / 是否含换行**：那是主进程的职责
 * （走 fs/remote 的 normalizeDir 与 shellsafe 的 shellQuote，错误码更精确）。
 */
export const TRANSFER_ENQUEUE_INPUT = z.object({
  serial: z.string().min(1),
  direction: z.enum(['push', 'pull']),
  src: z.string().min(1),
  dstDir: z.string().min(1),
})

export type TransferEnqueueInput = z.infer<typeof TRANSFER_ENQUEUE_INPUT>

/** transfer:cancel / transfer:retry 入参。 */
export const TRANSFER_ID_INPUT = z.object({
  id: z.string().min(1),
})

export type TransferIdInput = z.infer<typeof TRANSFER_ID_INPUT>

/** transfer:clear 入参（无意义载荷，统一走 unknown 保持「一律 zod 校验」的契约）。 */
export const TRANSFER_CLEAR_INPUT = z.unknown()

/**
 * transfer:begin-drag-out 入参（简报 C：把设备文件拖给资源管理器）。
 *
 * 为什么**没有** dstDir：拖拽的落点由用户在资源管理器里松手的位置决定，
 * 而那要等 startDrag 之后才知道 —— 我们只能先把文件准备到主进程自己的临时目录
 * （app.getPath('temp')/adbfm-drag）。让渲染层指定 dstDir 等于给它一个
 * 任意本地写入入口，绕开本地根目录闸门，所以这里刻意不接受。
 *
 * paths 上限 100 与 fs 批量操作同量级：拖 100 个文件时用户已经分不清自己在拖什么。
 */
export const DRAG_OUT_INPUT = z.object({
  serial: z.string().min(1),
  paths: z.array(z.string().min(1)).min(1).max(100),
})

export type DragOutInput = z.infer<typeof DRAG_OUT_INPUT>

/**
 * 「File 对象 → 本地路径」的入参形状（**不经过 IPC**，仅用于类型自证）。
 *
 * 为什么不给它一个通道：File 对象无法穿过 IPC —— 结构化克隆过去之后
 * 它已经不是一个可解析的磁盘绑定，webUtils.getPathForFile 只能看到空串。
 * 而 webUtils 是【渲染进程】的 API（Electron 只允许从 preload 里 import），
 * 所以这一步在 preload 里同步完成，见 DshApi.transfer.getPathForFile。
 * 保留这个 schema 是为了让「空串=不是磁盘文件」这条判定有单一事实源。
 */
export const DRAG_PATH_INPUT = z.object({ file: z.unknown() })

/* ============ 任务 9：文件操作（新建 / 重命名 / 删除 / 复制 / 移动） ============ */

/**
 * 所有远程写操作的公共外壳。
 *
 * 为什么单独抽 serial：每一条写命令都必须打到「用户正在看的那台设备」上，
 * 而 serial 在四条通道里的语义完全相同 —— 重复写四遍只会漂移。
 *
 * 注意**不在这里**校验路径是否绝对 / 是否含 '..'：那是主进程
 * shared/path-guard 的 assertSafeRemotePath 的职责（错误码更精确，
 * 且渲染层的列表数据本来就来自主进程，没必要在校验层再猜一次）。
 */
const serialBase = { serial: z.string().min(1) }

/** fs:mkdir 入参。 */
export const FS_MKDIR_INPUT = z.object({
  ...serialBase,
  dir: z.string().min(1),
  name: z.string().min(1),
})
export type FsMkdirInput = z.infer<typeof FS_MKDIR_INPUT>

/** fs:rename 入参。 */
export const FS_RENAME_INPUT = z.object({
  ...serialBase,
  from: z.string().min(1),
  name: z.string().min(1),
})
export type FsRenameInput = z.infer<typeof FS_RENAME_INPUT>

/**
 * 批量操作入参（删除 / 复制 / 移动共用）。
 *
 * sources 数组上限 500：一次删几千项既不是用户能确认的量（确认框只列前 3 个），
 * 也会把单次 IPC 变成一个长事务。超过就该分批/换用法。
 */
export const FS_BATCH_INPUT = z.object({
  ...serialBase,
  sources: z.array(z.string().min(1)).min(1).max(500),
  /** 目标目录（复制/移动必填；删除时为 undefined）。 */
  dstDir: z.string().min(1).optional(),
})
export type FsBatchInput = z.infer<typeof FS_BATCH_INPUT>

/**
 * 删除前的确认事实入参。
 *
 * 与 fs:remove 分开是**刻意的**：确认框必须先看到「N 项 / 前 3 个名字 / 是否有非空目录」
 * 才能问用户，而这份事实只能由主进程去 stat 出来。
 * 让渲染层自己拼就是「界面猜了一个数字，然后删掉的是另一批东西」。
 */
export const FS_REMOVE_FACTS_INPUT = z.object({
  ...serialBase,
  targets: z.array(z.string().min(1)).min(1).max(500),
})
export type FsRemoveFactsInput = z.infer<typeof FS_REMOVE_FACTS_INPUT>

/**
 * 真正删除的入参。
 *
 * directories 是当前列表里的目录。主进程对这些路径用 rm -rf，其余用 rm -f。
 * 缺省当成没有目录：漏传只会让目录删除失败（rm -f 报 Is a directory），不会误递归。
 */
export const FS_REMOVE_INPUT = FS_REMOVE_FACTS_INPUT.extend({
  directories: z.array(z.string().min(1)).max(500).optional(),
})
export type FsRemoveInput = z.infer<typeof FS_REMOVE_INPUT>

/** local:list 入参（dir 可省略，省略即根目录）。 */
export const LOCAL_LIST_INPUT = z.object({
  dir: z.string().min(1).optional(),
})
export type LocalListInput = z.infer<typeof LOCAL_LIST_INPUT>

/**
 * local:file-stat 入参（R10：双击下载前的同名文件预检）。
 *
 * 两个字段都 min(1)，且**名字必须是单个路径段**：
 * 名字来自远端 ls，含分隔符时若在这里放行，下游 path.join 就会写到别处去。
 * 这里只做「非空 + 单段」的语法拦截，真正的收敛在主进程的 checkName（与所有
 * 写路径共用同一份名字规则，见 src/shared/path-guard.ts）。
 *
 * 为什么 dir 也 min(1)：空串在这条通道上没有「用默认下载目录」的语义 ——
 * 下载目标由渲染层从设置里取好后显式传进来，隐式回退会让「文件落到哪」变得不可预测。
 */
export const LOCAL_FILE_STAT_INPUT = z.object({
  dir: z.string().min(1),
  name: z.string().min(1),
})
export type LocalFileStatInput = z.infer<typeof LOCAL_FILE_STAT_INPUT>

/** local:pick-root 入参（无意义载荷，统一走 unknown 保持「一律 zod 校验」）。 */
export const LOCAL_PICK_ROOT_INPUT = z.unknown()

/* ============ R2-2：设置（默认下载路径） ============ */

/**
 * settings:get 入参（无意义载荷，统一走 unknown 保持「一律 zod 校验」）。
 *
 * 为什么不是 settings:get({ key })：设置页现在只展示「默认下载路径 + adb 状态」，
 * 后者每次都要现取（adb 自检可能还在跑），按 key 取会让界面自己拼一份不一致的快照。
 * 整份返回才有唯一的一份真值。
 */
export const SETTINGS_GET_INPUT = z.unknown()

/**
 * settings:set-download-dir 入参。
 *
 * 为什么**不**做一个通用的 settings:set({ patch })：
 * 用户裁决「设置页目前只加默认下载路径」，通用 patch 会让「再塞一个字段」变成零成本，
 * 而每个字段的校验规则其实不同（这是路径，将来可能是开关或枚举）。
 * 一个通道一件事，校验就永远精确。
 *
 * min(1)：空串没有「用默认目录」的合理含义 —— 想回默认应该点「恢复默认」，
 * 那是**动作用户明确点出来的**，而不是一个空值的隐式副作用。
 */
export const SETTINGS_SET_DOWNLOAD_DIR_INPUT = z.object({
  downloadDir: z.string().min(1),
})
export type SettingsSetDownloadDirInput = z.infer<typeof SETTINGS_SET_DOWNLOAD_DIR_INPUT>

/**
 * settings:pick-download-dir 入参（无意义载荷，统一走 unknown）。
 *
 * 为什么**不复用** local:pick-root：那个通道的副作用是把本地面板的起始浏览目录
 * 改成新选的目录（main.ts 里的 `startDir = ...`）。在设置页换个下载路径
 * 不该顺手把本地栏跳走 —— 那是两件不同的事，只是都会弹同一个系统对话框。
 */
export const SETTINGS_PICK_DOWNLOAD_DIR_INPUT = z.unknown()

/** settings:reset-download-dir 入参（无意义载荷，统一走 unknown 保持「一律 zod 校验」）。 */
export const SETTINGS_RESET_DOWNLOAD_DIR_INPUT = z.unknown()

/**
 * settings:set-scrcpy-args 入参。
 *
 * 空串**合法**：它表示「不用自定义参数」，是用户点「恢复默认」的自然结果，
 * 与 downloadDir 的「空串不是用默认」正相反 —— 那里空串没有合理语义，
 * 这里空串恰好就是「没有额外参数」。
 *
 * max(500)：一行参数写 500 字已经远超正常用法（常用参数都是十几字符），
 * 上限存在的意义是拦住「把整个 shell 脚本粘进来」而不是表达业务规则。
 *
 * 这里**不**做红线过滤：过滤发生在启动投屏时（electron/mirror/service.ts），
 * 存的时候保留用户原文，界面才能告诉他「你写的这条被忽略了」，
 * 而不是在他保存时静默删掉。
 */
export const SETTINGS_SET_SCRCPY_ARGS_INPUT = z.object({
  scrcpyArgs: z.string().max(500),
})
export type SettingsSetScrcpyArgsInput = z.infer<typeof SETTINGS_SET_SCRCPY_ARGS_INPUT>

/**
 * settings:set-clipboard-shortcuts 入参（投屏剪贴板开关）。
 *
 * 收**布尔**而不是 'true'/'false' 字符串：它不是用户手写的一行参数，而是一个二选一的行为。
 * 传错类型时 zod 会直接拒掉（E_BAD_ARGS），而不是让 Boolean('false') === true
 * 这种经典事故把「关掉」存成「开着」。
 */
export const SETTINGS_SET_CLIPBOARD_SHORTCUTS_INPUT = z.object({
  enabled: z.boolean(),
})
export type SettingsSetClipboardShortcutsInput = z.infer<typeof SETTINGS_SET_CLIPBOARD_SHORTCUTS_INPUT>

/**
 * settings:set-window-scale 入参（投屏窗口大小档位）。
 *
 * 用 z.enum 而不是 z.string()：档位是一个封闭集合，传给它的只可能是三个值之一。
 * 用字符串会让 "Medium" / "SMALL" 这种大小写错误静默落盘，
 * 然后读的时候被白名单降级回默认 —— 用户点的「中」看起来没生效。
 */
export const SETTINGS_SET_WINDOW_SCALE_INPUT = z.object({
  scale: z.enum(['small', 'medium', 'large']),
})
export type SettingsSetWindowScaleInput = z.infer<typeof SETTINGS_SET_WINDOW_SCALE_INPUT>

export const SETTINGS_SET_MIRROR_MAX_SIZE_INPUT = z.object({
  maxSize: z.union([z.literal(1080), z.literal(1440), z.literal(1920), z.literal(0)]),
})
export type SettingsSetMirrorMaxSizeInput = z.infer<typeof SETTINGS_SET_MIRROR_MAX_SIZE_INPUT>

export const SETTINGS_SET_MIRROR_MAX_FPS_INPUT = z.object({
  maxFps: z.union([z.literal(30), z.literal(60), z.literal(90), z.literal(120), z.literal(0)]),
})
export type SettingsSetMirrorMaxFpsInput = z.infer<typeof SETTINGS_SET_MIRROR_MAX_FPS_INPUT>

export const SETTINGS_SET_LANGUAGE_INPUT = z.object({
  language: z.enum(['zh', 'en']),
})
export type SettingsSetLanguageInput = z.infer<typeof SETTINGS_SET_LANGUAGE_INPUT>

/* ===== R9：按设备序列号记住上次停留的目录 ===== */

/**
 * settings:get-device-cwd 入参。
 *
 * serial 必须非空：空串代表「设备没有序列号」，那种情况下压根不该有记录
 * （存储层也拒绝写入空 key）。在这里就拒掉，省得下游每一步都判一次空串。
 */
export const SETTINGS_GET_DEVICE_CWD_INPUT = z.object({
  serial: z.string().min(1),
})
export type SettingsGetDeviceCwdInput = z.infer<typeof SETTINGS_GET_DEVICE_CWD_INPUT>

/**
 * settings:set-device-cwd 入参。
 *
 * 两个字段都 min(1)：空 serial 会产生垃圾键，空 cwd 没有语义。
 * 这里**不**校验 cwd 是不是绝对路径、是不是以 / 开头 —— 那是主进程存储层的职责
 * （它还要兼容 Windows 风格路径），校验规则只能有一个来源（src/shared/settings.ts）。
 */
export const SETTINGS_SET_DEVICE_CWD_INPUT = z.object({
  serial: z.string().min(1),
  cwd: z.string().min(1),
})
export type SettingsSetDeviceCwdInput = z.infer<typeof SETTINGS_SET_DEVICE_CWD_INPUT>

/* ============ 任务 10：批量操作（全设备总览页） ============ */

/**
 * 四个批量通道共用的 serials 列表。
 *
 * 上限 16 的理由（R6 的反面）：批量是给人用的（3~5 台），超过 16 台说明用法不对；
 * 而且并发 3 下 16 台要跑好几分钟，界面上的「运行中」会变成一种折磨。
 * 下限 1：空列表没有任何动作可做，直接在 zod 层拒，省得下游每种动作都写一次「没选设备」。
 */
const batchSerials = z.array(z.string().min(1)).min(1).max(16)

/**
 * batch:screenshot 入参。
 *
 * 【复审 I5】dstDir 由 batch:pick-directory 的选择框提供（界面拿不到本地绝对路径，
 * <input type=file> 在 Electron 里不可用）。主进程仍会用 resolveLocalPath
 * 再校验一次（语法 + 真实路径）—— 不信任渲染层给的任何路径。
 *
 * R2-1：本地根目录沙箱已移除，dstDir 可以是任意合法绝对路径。
 *
 * 为什么目录不能为空：空串在这里没有「用默认目录」的合理含义，
 * 默认目录（用户主目录）对一个批量截图动作来说太容易误写。
 */
export const BATCH_SCREENSHOT_INPUT = z.object({
  serials: batchSerials,
  dstDir: z.string().min(1),
})
export type BatchScreenshotInput = z.infer<typeof BATCH_SCREENSHOT_INPUT>

/**
 * batch:install 入参。
 *
 * apkPath 来自 transfer:pick-files 的选择结果（渲染层拿不到绝对路径）。
 * 这里不校验 .apk 后缀：用户完全可以把一个改名成 .bin 的包推上去，
 * 而 adb 自己会给出失败原因 —— 按后缀拒绝只会误伤。
 */
export const BATCH_INSTALL_INPUT = z.object({
  serials: batchSerials,
  apkPath: z.string().min(1),
})
export type BatchInstallInput = z.infer<typeof BATCH_INSTALL_INPUT>

/**
 * batch:push 入参。
 *
 * files 上限 50：每个文件对每台设备都是一条独立传输任务，
 * 50 个文件 × 16 台 = 800 条任务，队列已经失去可读性。
 */
export const BATCH_PUSH_INPUT = z.object({
  serials: batchSerials,
  files: z.array(z.string().min(1)).min(1).max(50),
  dstDir: z.string().min(1),
})
export type BatchPushInput = z.infer<typeof BATCH_PUSH_INPUT>

/**
 * batch:shell 入参。
 *
 * command 上限 4096：与设备侧单行命令的实际上限同量级（PATH_MAX），
 * 再长必然被截断，而截断的命令执行结果无从解释。
 */
export const BATCH_SHELL_INPUT = z.object({
  serials: batchSerials,
  command: z.string().min(1).max(4096),
})
export type BatchShellInput = z.infer<typeof BATCH_SHELL_INPUT>

/* ============ 出参类型（从 shared/types 派生，不重复定义） ============ */

export type { DevicesChangedBatch, DevicesListData, FsListData, IpcResult } from './types'
export type { TransferSnapshot, TransferTask } from './transfer'
export type { DragOutFailure, DragOutProgress } from './drag'
export type { FsOpData, FsRemoveFactsData, LocalFileStat, LocalListData, LocalItem } from './file-ops'
export type { BatchItemResult, BatchRunData } from './batch'
export type { SettingsAdb, SettingsData } from './settings'

/* ============ 唯一 API 接口（I3：编译期强制的唯一事实源） ============ */

/** 退订函数。 */
export type Unsubscribe = () => void

/**
 * window.api 的**唯一**接口定义（审查轮 2 / I3）。
 *
 * 为什么必须放在这里：原来的实现里 api.d.ts 自己写了一份 DshApi，
 * 与 preload 的实现之间【没有任何编译期约束】—— 往 d.ts 里注入一个 rename() 方法，
 * 测试照样全绿。那比不修更危险：后续任务会以为有护栏而大胆加 API。
 *
 * 现在两侧都绑到这一个接口，防护是三层（审查轮 4 更正：此前这里写的是"靠 satisfies 绑定"，
 * 那是轮 3 之前的机制，已经不准确了）：
 *   1. electron/preload.ts 的返回类型标注 `function buildApi(deps): DshApi`
 *      → 挡住「少实现」（缺必填成员）；
 *   2. 同一函数里 `return { ... } satisfies DshApi` → 检查点落在**字面量本身**，
 *      挡住「多实现」（多余属性），并且即使将来把字面量提取成中间变量也仍然生效；
 *   3. tests/api-contract-binding.test.ts 的 never 断言 → 把「标注 ≡ 契约」也钉住。
 *   - src/shared/api.d.ts：`interface Window { api: DshApi }` ← 声明与实现同源
 * 于是「改一侧不同步另一侧」是**编译错误**，不再依赖正则比对。
 *
 * 已知限制：方法参数的二变性意味着「形参改成更宽的结构兼容类型」不会报错，
 * 参数签名的精确一致性仍需人工核对。
 */
/* ============ P1 第一批：单机截图 / 录屏 ============ */

/**
 * capture:screenshot 入参。
 *
 * dstDir 允许空串：空串 = 用设置里的默认下载路径。
 * 为什么不在 zod 层要求非空：默认下载路径是用户偏好，界面不该为了「必须传个目录」
 * 而自己抄一份设置值 —— 抄的那份一旦过期，文件会落到用户没想到的地方。
 */
export const CAPTURE_SCREENSHOT_INPUT = z.object({
  serial: z.string().min(1),
  dstDir: z.string(),
})

export type CaptureScreenshotInput = z.infer<typeof CAPTURE_SCREENSHOT_INPUT>

/** capture:record-start 入参（与截图同一形状）。 */
export const CAPTURE_RECORD_START_INPUT = z.object({
  serial: z.string().min(1),
  dstDir: z.string(),
})

export type CaptureRecordStartInput = z.infer<typeof CAPTURE_RECORD_START_INPUT>

/** capture:record-stop 入参（只需 serial：落点在建会话时就已经定了）。 */
export const CAPTURE_RECORD_STOP_INPUT = z.object({
  serial: z.string().min(1),
})

export type CaptureRecordStopInput = z.infer<typeof CAPTURE_RECORD_STOP_INPUT>

/* ============ P1 第二批：应用管理 ============ */

/**
 * 应用管理的入参。
 *
 * 包名在这里只做「非空字符串」这一层的最小约束：
 * 真正的合法性（是否像一个 Android 包名）由主进程的 isSafePackageName 判 ——
 * 那是**安全闸门**（拼进 shell 命令之前必须过），不是入参形状问题。
 * 放在 zod 里会让渲染层拿到一个「参数不合法」的内部错误码，而用户真正该看到的是
 * 「这个包名不能用」。
 */
export const APPS_LIST_INPUT = z.object({ serial: z.string().min(1) })
export const APPS_DETAIL_INPUT = z.object({ serial: z.string().min(1), packageName: z.string().min(1) })
export const APPS_PULL_APK_INPUT = z.object({
  serial: z.string().min(1),
  packageName: z.string().min(1),
  /** 空串 = 用设置里的默认下载路径。 */
  dstDir: z.string(),
})
export const APPS_INSTALL_INPUT = z.object({ serial: z.string().min(1), apkPath: z.string().min(1) })
export const APPS_PACKAGE_INPUT = z.object({ serial: z.string().min(1), packageName: z.string().min(1) })

export type AppsListInput = z.infer<typeof APPS_LIST_INPUT>
export type AppsDetailInput = z.infer<typeof APPS_DETAIL_INPUT>
export type AppsPullApkInput = z.infer<typeof APPS_PULL_APK_INPUT>
export type AppsInstallInput = z.infer<typeof APPS_INSTALL_INPUT>
export type AppsPackageInput = z.infer<typeof APPS_PACKAGE_INPUT>

/* ============ 设备按键 + scrcpy 投屏 ============ */

/**
 * device:keyevent 入参。
 *
 * key 用 z.enum(DEVICE_KEYS) —— **枚举而非字符串**是本通道的安全本体：
 * 它让「渲染层传一条 adb 命令进来」在 zod 层就被拒，
 * 主进程随即用 keyCodeOf 把枚举翻成数字码，全程没有拼接。
 */
export const DEVICE_KEYEVENT_INPUT = z.object({
  serial: z.string().min(1),
  key: z.enum(DEVICE_KEYS),
})

export type DeviceKeyeventInput = z.infer<typeof DEVICE_KEYEVENT_INPUT>

/**
 * device:power 入参。
 *
 * action 只有 shutdown / reboot。参数表在主进程，渲染层不能传 `reboot -p`
 * 或其他命令片段 —— 和按键通道是同一条安全线，只是命令不是 keyevent。
 */
export const DEVICE_POWER_INPUT = z.object({
  serial: z.string().min(1),
  action: z.enum(DEVICE_POWER_ACTIONS),
})

export type DevicePowerInput = z.infer<typeof DEVICE_POWER_INPUT>

/**
 * device:rotate 入参。
 *
 * 只有一个 serial：**转成哪个方向不归渲染层决定**。主进程先探设备当前朝向，
 * 再锁到相反的那一个 —— 这样按钮的语义永远只是「切一下」，
 * 既不依赖渲染层自己记状态，也不会出现「连点两次其实只转了一次」。
 */
export const DEVICE_ROTATE_INPUT = z.object({ serial: z.string().min(1) })

export type DeviceRotateInput = z.infer<typeof DEVICE_ROTATE_INPUT>

/** mirror:start 入参。 */
export const MIRROR_START_INPUT = z.object({ serial: z.string().min(1) })
export type MirrorStartInput = z.infer<typeof MIRROR_START_INPUT>

/** mirror:stop 入参（与 start 同形：只需要 serial）。 */
export const MIRROR_STOP_INPUT = z.object({ serial: z.string().min(1) })
export type MirrorStopInput = z.infer<typeof MIRROR_STOP_INPUT>

/** mirror:list 入参（无意义载荷，统一走 unknown 保持「一律 zod 校验」）。 */
export const MIRROR_LIST_INPUT = z.unknown()

export interface DshApi {
  app: {
    /** 桥是否活着。 */
    ping(): string
  }
  /**
   * 窗口控制（自绘顶栏）。
   *
   * 窗口是 frame:false 建的 —— 系统标题栏与它的三个按钮都不存在了，
   * 所以最小化 / 最大化 / 关闭必须由界面自己提供，并回到主进程执行。
   */
  window: {
    /** 最小化到任务栏。 */
    minimize(): Promise<IpcResult<void>>
    /** 最大化 ↔ 还原（同一个按钮）；返回切换后的状态。 */
    toggleMaximize(): Promise<IpcResult<boolean>>
    /** 关闭窗口 —— 也就是退出应用（没有托盘驻留）。 */
    close(): Promise<IpcResult<void>>
    /** 当前是否最大化（窗口刚打开时选图标用）。 */
    isMaximized(): Promise<IpcResult<boolean>>
    /** 打开（或聚焦）设置子窗口 —— 设置不是主窗口内的一页。 */
    openSettings(): Promise<IpcResult<void>>
    /** 订阅最大化状态变化；返回退订函数。 */
    onMaximizedChanged(callback: (maximized: boolean) => void): Unsubscribe
  }
  devices: {
    /** 取设备表 + adb 自检状态（含首屏与迟到订阅者的自愈入口）。 */
    list(): Promise<IpcResult<DevicesListData>>
    /** 订阅设备变更推送；返回退订函数。批次必然携带 adb 状态（I8）。 */
    onChanged(callback: (batch: DevicesChangedBatch) => void): Unsubscribe
  }
  fs: {
    /** 列举远程目录；入参类型从 FsListInput（zod schema 派生）来。 */
    list(payload: FsListInput): Promise<IpcResult<FsListData>>
    /* ---- 任务 9：写操作（全部逐项返回，见 shared/file-ops） ---- */
    /** 新建目录。 */
    mkdir(payload: FsMkdirInput): Promise<IpcResult<FsOpData>>
    /** 重命名（同目录改名，不覆盖）。 */
    rename(payload: FsRenameInput): Promise<IpcResult<FsOpData>>
    /**
     * 取删除确认框要显示的事实（数量 / 前 3 个名字 / 是否有非空目录）。
     * 必须先调它拿到事实，再由界面问用户，最后才调 remove —— 顺序不能反。
     */
    removeFacts(payload: FsRemoveFactsInput): Promise<IpcResult<FsRemoveFactsData>>
    /**
     * 删除（不可逆）。逐项返回结果：一项失败不影响其余（裁决 4）。
     * 受保护的根路径会被主进程拒绝（E_PROTECTED_PATH）。
     */
    remove(payload: FsRemoveInput): Promise<IpcResult<FsOpData>>
    /** 复制到目标目录（同设备内 cp，不走 USB / 不进队列）。 */
    copy(payload: FsBatchInput): Promise<IpcResult<FsOpData>>
    /** 移动到目标目录（同设备内 mv，原子语义，目标已存在则拒绝）。 */
    move(payload: FsBatchInput): Promise<IpcResult<FsOpData>>
  }
  local: {
    /** 列举本地目录（任意合法绝对路径；不存在的返回 E_NOT_FOUND）。 */
    list(payload: LocalListInput): Promise<IpcResult<LocalListData>>
    /** 让用户挑选本地栏的起始浏览目录（不是访问边界）；取消返回空串（不是错误）。 */
    pickRoot(): Promise<IpcResult<string>>
    /**
     * 预检「这个本地目录里有没有同名文件、它多大」（R10 双击下载前）。
     *
     * 返回形状只有两种：存在（带 size）与不存在。「查不到」（权限 / 竞态 / 非法名字）
     * 也收敛成 exists:false —— 渲染层据此照常下载，绝不因为查不了就拦。
     */
    fileStat(payload: LocalFileStatInput): Promise<IpcResult<LocalFileStat>>
  }
  /* ---- R2-2：设置（默认下载路径 + adb 只读状态） ---- */
  settings: {
    /**
     * 取一份设置快照：生效中的默认下载路径、本机默认下载目录、adb 只读状态。
     *
     * downloadDir 一定是**可用值**（主进程已在读取时把坏值降级为本机「下载」目录），
     * 所以「普通下载」直接拿它当目标 —— 见 src/shared/settings.ts 的 downloadTargetOf。
     */
    get(): Promise<IpcResult<SettingsData>>
    /**
     * 写默认下载路径。
     *
     * 非法值（非绝对路径 / 目录不存在）返回错误码而不是静默回退：
     * 这是用户的显式动作，必须能区分「改成了」与「没改成」。
     */
    setDownloadDir(payload: SettingsSetDownloadDirInput): Promise<IpcResult<SettingsData>>
    /**
     * 弹出目录选择框挑默认下载路径；取消返回空串（不是错误）。
     *
     * 与 local:pick-root 分开：那个通道会顺带改本地面板的起始浏览目录，
     * 在设置页换下载路径不该让本地栏跳走。
     */
    pickDownloadDir(): Promise<IpcResult<string>>
    /** 恢复默认（写回本机「下载」目录）。 */
    resetDownloadDir(): Promise<IpcResult<SettingsData>>
    /**
     * 写自定义 scrcpy 参数（一行文本，全局一套）。
     *
     * 原样落盘，不在保存时过滤：被红线拒绝的参数要能在界面上显示出来
     * （「已忽略：--max-size=720」），否则用户以为自己保存失败了。
     */
    setScrcpyArgs(payload: SettingsSetScrcpyArgsInput): Promise<IpcResult<SettingsData>>
    /**
     * 开 / 关「Ctrl 当复制粘贴快捷键」（投屏双向剪贴板的总闸门）。
     *
     * 对**新打开**的投屏窗口生效：快捷键修饰键是交给 scrcpy 的启动参数，
     * 改不了已经在跑的进程（与 scrcpyArgs 同一条限制）。
     */
    setClipboardCtrlShortcuts(
      payload: SettingsSetClipboardShortcutsInput,
    ): Promise<IpcResult<SettingsData>>
    /**
     * 写「投屏窗口大小」档位（小 / 中 / 大 = 50% / 70% / 100%）。
     *
     * 对**下一次算窗口尺寸**生效：重开投屏窗口、设备转屏、或点「重置窗口大小」。
     * 已经开着的窗口不会当场变形 —— 与 scrcpyArgs 同一条限制（尺寸在算的那一刻定死）。
     */
    setWindowScale(payload: SettingsSetWindowScaleInput): Promise<IpcResult<SettingsData>>
    /** 写投屏分辨率长边上限（1080 / 1440 / 1920 / 0=原画）。 */
    setMirrorMaxSize(payload: SettingsSetMirrorMaxSizeInput): Promise<IpcResult<SettingsData>>
    /** 写投屏帧率上限（30 / 60 / 90 / 120 / 0=不限）。 */
    setMirrorMaxFps(payload: SettingsSetMirrorMaxFpsInput): Promise<IpcResult<SettingsData>>
    /** 切换应用界面语言（'zh' | 'en'）。 */
    setLanguage(payload: SettingsSetLanguageInput): Promise<IpcResult<SettingsData>>
    /* ---- R9：按设备记住上次停留的目录 ---- */
    /**
     * 读某台设备上次停留的目录。
     *
     * 返回**空串**表示没有记录（首次使用 / 记录是坏值被降级）——
     * 不是错误：目录记忆是可选能力，「没记过」是它的正常初始状态。
     */
    getDeviceCwd(payload: SettingsGetDeviceCwdInput): Promise<IpcResult<string>>
    /**
     * 记住某台设备停留的目录。
     *
     * **调用方不要 await**（裁决 A：每次成功进入目录就写，fire-and-forget）：
     * 目录记忆是便利功能，它的写盘延迟不该进入用户的浏览路径。
     */
    setDeviceCwd(payload: SettingsSetDeviceCwdInput): Promise<IpcResult<void>>
    /**
     * 订阅设置变更推送（跨窗口同步）；返回退订函数。
     *
     * 设置窗口是独立 BrowserWindow，写设置后主进程把最新快照广播给所有存活窗口，
     * 主窗口的文件页据此立刻拿到新下载路径，不再停在旧目录。
     */
    onChanged(callback: (data: SettingsData) => void): Unsubscribe
  }
  transfer: {
    /** 加入传输队列（上传或下载）。 */
    enqueue(payload: TransferEnqueueInput): Promise<IpcResult<TransferTask>>
    /** 取消一个传输（在跑的会被真杀进程树）。 */
    cancel(payload: TransferIdInput): Promise<IpcResult<TransferTask>>
    /** 重试一个失败/被取消的传输。 */
    retry(payload: TransferIdInput): Promise<IpcResult<TransferTask>>
    /** 取当前队列快照。 */
    list(): Promise<IpcResult<TransferSnapshot>>
    /** 清掉已完成的传输（失败/取消的保留以便重试）。 */
    clear(): Promise<IpcResult<TransferSnapshot>>
    /**
     * 打开系统文件选择框，返回选中的本地文件绝对路径。
     *
     * 为什么必须走主进程：渲染层没有 node 能力、也没有 dialog，
     * 而 <input type=file> 在 Electron 里拿不到真实绝对路径（只有 File 对象）。
     * 取消选择返回空数组（不是错误）。
     */
    pickFiles(): Promise<IpcResult<string[]>>
    /** 订阅传输变化推送（进度已在主进程节流）；返回退订函数。 */
    onChanged(callback: (snapshot: TransferSnapshot) => void): Unsubscribe
    /* ---- 简报 C：设备 ↔ 资源管理器双向拖拽 ---- */
    /**
     * File → 本地磁盘绝对路径。**同步**，且不经过 IPC。
     *
     * 唯一实现是 Electron 的 webUtils.getPathForFile（渲染层没有 node 能力，
     * 拿不到 File 的磁盘路径；<input type=file> 也一样）。
     * 返回**空串**表示这个 File 不是磁盘上的真实文件（例如从网页里拖来的图片），
     * 调用方必须跳过它 —— 空串绝不能拿去入队。
     */
    getPathForFile(file: unknown): string
    /**
     * 拖出：把设备上的文件拖给资源管理器。
     *
     * 主进程会先下载到临时目录（不设大小门槛，500 MB 也一样），
     * 全部成功后才调 webContents.startDrag；任一失败则不拖并推 onDragOutFailed。
     * 因此这个 Promise **在所有任务进终态后才 resolve** —— 期间界面显示
     * onDragOutProgress 的「正在准备拖拽（N/M）」。
     */
    beginDragOut(payload: DragOutInput): Promise<IpcResult<void>>
    /** 订阅拖出准备进度（「正在准备拖拽（N/M）」）。 */
    onDragOutProgress(callback: (payload: DragOutProgress) => void): Unsubscribe
    /** 订阅拖出失败（任一文件失败就整体不拖）。 */
    onDragOutFailed(callback: (payload: DragOutFailure) => void): Unsubscribe
  }
  /* ---- 任务 10：批量操作（全设备总览页的四个动作） ---- */
  batch: {
    /**
     * 批量截图：每台设备各存一张 png 到**用户在弹出的选择框里挑的目录**。
     *
     * 目标目录刻意不从渲染层传：渲染层拿不到本地绝对路径，
     * 而「往哪里写文件」不该由一个只认识 serial 的界面决定。
     * 用户取消选择时返回 { results: [] }（空结果，不是错误）。
     */
    screenshot(payload: BatchScreenshotInput): Promise<IpcResult<BatchRunData>>
    /** 批量安装（adb install -r）：apk 由主进程的选取框给出。 */
    install(payload: BatchInstallInput): Promise<IpcResult<BatchRunData>>
    /**
     * 批量推送：对每台设备各产生传输任务，立刻返回结果矩阵。
     *
     * 结果里的 ok 表示「已加入队列」，**不是**「已完成」——
     * 真正的传输在队列里跑，进度在底栏看（R2）。
     */
    push(payload: BatchPushInput): Promise<IpcResult<BatchRunData>>
    /** 在所有勾选设备上跑同一条 shell 命令（输出截断到 8 KB）。 */
    shell(payload: BatchShellInput): Promise<IpcResult<BatchRunData>>
    /** 弹出目录选择框（批量截图的目标目录）；取消返回空串。 */
    pickDirectory(): Promise<IpcResult<string>>
    /** 弹出文件选择框挑一个 .apk；取消返回空串。 */
    pickApk(): Promise<IpcResult<string>>
  }
  /* ---- P1 第一批：单机截图 / 录屏 ---- */
  capture: {
    /**
     * 对一台设备截图。
     *
     * 结果里的 taskId 是**传输任务 id**：真正的下载在队列里跑，
     * 落地进度见底栏。localPath 是预期的落点，界面用它做「复制路径」。
     */
    screenshot(payload: CaptureScreenshotInput): Promise<IpcResult<CaptureResult>>
    /**
     * 开始录屏。返回时文件还没生成 —— 停止（或到时间上限）之后才拉回本地。
     */
    recordStart(payload: CaptureRecordStartInput): Promise<IpcResult<RecordStarted>>
    /** 停止录屏并把 mp4 拉回本地。没有在录时返回 E_NOT_RECORDING。 */
    recordStop(payload: CaptureRecordStopInput): Promise<IpcResult<CaptureResult>>
  }
  /* ---- P1 第二批：应用管理 ---- */
  apps: {
    /** 列出第三方应用（一条 pm list，含 versionCode）。 */
    list(payload: AppsListInput): Promise<IpcResult<AppEntry[]>>
    /** 单个应用详情（逐包 dumpsys；只在展开时调）。 */
    detail(payload: AppsDetailInput): Promise<IpcResult<AppDetail>>
    /** 把 APK 拉入传输队列（split APK 全部入队，进度见底栏）。 */
    pullApk(payload: AppsPullApkInput): Promise<IpcResult<{ packageName: string; files: string[]; taskIds: string[] }>>
    /** 安装本地 APK（adb install -r）。 */
    install(payload: AppsInstallInput): Promise<IpcResult<void>>
    /** 强制停止。 */
    forceStop(payload: AppsPackageInput): Promise<IpcResult<void>>
    /** 清空数据（不可逆）。 */
    clearData(payload: AppsPackageInput): Promise<IpcResult<void>>
    /** 卸载（不可逆）。 */
    uninstall(payload: AppsPackageInput): Promise<IpcResult<void>>
    /** 启动（monkey LAUNCHER 意图）。 */
    launch(payload: AppsPackageInput): Promise<IpcResult<void>>
    /** 弹出文件选择框挑一个 .apk；取消返回空串。 */
    pickApk(): Promise<IpcResult<string>>
    /**
     * 订阅安装进度。
     *
     * 为什么是事件而不是 invoke 的返回值：装一个 150 MB 的包要几十秒，
     * 而 IPC 的 invoke 只给一个最终结果 —— 期间用户看不到任何东西。
     * 进度走单向推送（与传输队列同一套模式）。
     */
    onInstallProgress(callback: (payload: InstallProgress) => void): () => void
  }
  /* ---- 设备按键（投屏侧边栏用） ---- */
  device: {
    /**
     * 给一台设备发一次按键。
     *
     * 入参的 key 是六个枚举之一（back/home/recents/volumeUp/volumeDown/power），
     * 不是数字也不是命令 —— 这是把「按键」与「任意 shell」彻底分开的那条线。
     */
    pressKey(payload: DeviceKeyeventInput): Promise<IpcResult<void>>
    /**
     * 关机或重启。
     *
     * action 只有 shutdown / reboot。渲染层先向用户确认，再把枚举送上来；
     * 主进程查表执行，不接受命令字符串。
     */
    power(payload: DevicePowerInput): Promise<IpcResult<void>>
    /**
     * 把设备切到另一个朝向（横⇄竖）。
     *
     * 返回切换后的屏幕尺寸：投屏窗口那一侧要按它重算形状，所以由主进程在
     * 命令生效后**复探一次**再返回，而不是让渲染层猜。
     */
    rotate(payload: DeviceRotateInput): Promise<IpcResult<ScreenSize>>
  }
  /* ---- scrcpy 投屏（P1 第三批） ---- */
  mirror: {
    /** 开始投屏；已在该设备上投屏时返回已有会话（幂等）。 */
    start(payload: MirrorStartInput): Promise<IpcResult<MirrorSession>>
    /** 结束投屏；没有会话时是安全空操作。 */
    stop(payload: MirrorStopInput): Promise<IpcResult<void>>
    /** 当前全部会话（多设备并行）。 */
    list(): Promise<IpcResult<MirrorSession[]>>
    /**
     * 把投屏窗口恢复到默认尺寸。
     *
     * 用户手动放大/缩小之后，画面按宽高比居中并留黑边（那是用户的选择）；
     * 这个操作把窗口退回「刚好装下画面」的初始尺寸，常用于"调乱了想恢复"。
     */
    resetSize(payload: MirrorStopInput): Promise<IpcResult<void>>
    /**
     * 点旋转后、真正发 adb 之前调用。
     * 主进程抓当前画面、等渲染层画完、再藏起投屏子窗口。
     */
    prepareRotation(payload: MirrorStopInput): Promise<IpcResult<void>>
    /** 转屏命令失败时撤掉遮罩，避免画面一直被冻帧盖住。 */
    cancelRotation(payload: MirrorStopInput): Promise<IpcResult<void>>
    /** 订阅会话变化；返回退订函数。 */
    onChanged(callback: (event: MirrorEvent) => void): Unsubscribe
    /**
     * 订阅「拖拽冻结帧」；返回退订函数。
     *
     * 拖动顶栏期间视频子窗口被隐藏，渲染层用这一帧画面盖住露出来的黑底。
     * dataUrl 为空串表示解冻（松手了）。
     */
    onDragFrame(callback: (frame: MirrorDragFrame) => void): Unsubscribe
  }
}

/*
 * 【复审 I4】这里原本还有一个 API_SURFACE 清单（DshApi 键集合的字面量副本）
 * 与 apiMethodNames / apiGroupNames 辅助函数。全部删除，理由：
 *   1. 全仓**零消费者**（tests/ 里也零命中），是纯死代码；
 *   2. 它的注释声称「preload 与 api.d.ts 都据此派生，测试做双向比对」，
 *      但那个比对测试在上一轮就删了 —— 注释在撒谎，比没有更危险；
 *   3. DshApi 的守卫已经由三层编译期机制保证：
 *      buildApi 的返回类型标注 + 对象字面量的 satisfies + tests/api-contract-binding
 *      的 never 断言（任一方向不同步都编译失败）。
 */
