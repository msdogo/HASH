import path from 'node:path'
import { readdirSync, statSync } from 'node:fs'
import type { AdbClient } from '../adb/client'
import type { TransferTask } from '../../src/shared/transfer'
import {
  E_DEVICE_OFFLINE,
  E_INVALID_PATH,
  E_NOT_A_DIRECTORY,
  E_NOT_FOUND,
  E_PROTECTED_PATH,
} from '../../src/shared/errors'
import {
  assertSafeRemotePath,
  isProtectedTransferDirectory,
  isProtectedTransferPath,
  remoteJoin,
} from '../../src/shared/path-guard'
import { resolveLocalPath } from '../fs/local'
import { TransferManager, type TransferEvent } from './manager'
import { TransferRunner, type RunContext, type TransferRun } from './runner'

/**
 * 生产装配层：把「渲染层的意图」翻译成「完整的源/目标路径」，再交给调度器。
 *
 * 为什么要多这一层，而不是让 IPC handler 直接拼路径：
 *   1. 方向不同、路径语义完全相反（push 的 src 在本地、dst 在设备；pull 反过来），
 *      拼错了不会报错，只会往错误的位置传文件；把它收在一个地方才好测。
 *   2. **传输是整个应用里跨端写入口之一**（另一条是 fs:*），
 *      所以它和其他写路径一样必须过统一的路径闸门 ——
 *      复审 C1/C2 正是修前它一条都没过：pull 能写到用户根目录之外、
 *      push 能写进 /data（真机验证过）、pull 能拉走 /data 下任意 shell 可读文件。
 *   3. 总量探测（裁决 5）依赖 runner，而 runner 需要 adb client —— 都在这一层装配。
 */

/** 目录 + 文件名 → 完整路径（本地用 path.join，远程用正斜杠）。 */
export function fileNameOf(targetPath: string): string {
  // 远程路径一律正斜杠；本地路径在 Windows 上可能带反斜杠
  const normalized = targetPath.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  return index < 0 ? normalized : normalized.slice(index + 1)
}

/** 名字是否可以作为「最后一段」（拒绝空、点、点点、含分隔符、首尾空白）。*/
export function assertPlainName(name: string): string {
  if (name === '' || name === '.' || name === '..') throw new Error(E_INVALID_PATH)
  if (name.includes('/') || name.includes('\\')) throw new Error(E_INVALID_PATH)
  if (name.trim() !== name) throw new Error(E_INVALID_PATH)
  return name
}

/**
 * 校验并拼出一个完整目标路径。
 *
 * **改用了 assertSafeRemotePath（严格语义），不再用 normalizeDir（容错归一化）。**
 *
 * 为什么必须换：normalizeDir 的职责是「用户想看某个目录」，所以点点会被折叠后放行；
 * 而这里是「要往设备上写一个文件」，/sdcard/../data/local/tmp 折叠成
 * /data/local/tmp 之后只和名字比，就绕过了受保护名单 —— 真机上确实写进去了。
 * 严格闸门对含点点的输入一律 E_PATH_UNSAFE，不留「归一化后看起来合法」的口子。
 */
export function resolveTargetPath(dir: string, name: string): string {
  assertPlainName(name)
  /*
   * 【复审 N3】根必须拒绝。
   *
   * 修前这里给 '/' 开了特例（"往根下放一个文件语义上合法"），
   * 结果是 /sdcard（用户存储根）被拒而 /（真正的系统根）反而能写 ——
   * 完全自相矛盾的判定。往设备根写文件没有任何合理场景，直接拒。
   */
  if (dir === '/') throw new Error(E_PROTECTED_PATH)
  const safeDir = assertSafeRemotePath(dir)
  /*
   * 【复审 N2】目标**目录**的可写判定 ≠ 对象本身是否受保护。
   *
   * /sdcard 是「不能删/不能移」的受保护对象，但它同时是用户存储区的根 ——
   * 首屏默认目录（file-view.ts 的 DEFAULT_CWD）就是它，往里放文件完全正常。
   * 修前把两者混成一个判定，导致「在首屏默认目录上传文件」直接失败，
   * 文案还说「禁止删除或移动」。改用 isProtectedTransferDirectory。
   */
  if (isProtectedTransferDirectory(safeDir)) throw new Error(E_PROTECTED_PATH)
  const target = assertSafeRemotePath(remoteJoin(safeDir, name))
  // 目标本身（一个具体文件）仍要过对象级闸门：不能覆盖 /sdcard/Android 这类受保护对象
  if (isProtectedTransferPath(target)) throw new Error(E_PROTECTED_PATH)
  return target
}

/**
 * 校验一条**设备上的源路径**（pull 的输入，C2）。
 *
 * pull 修前是**零校验**：src 原样塞进 adb pull。于是 /data/local/tmp/x
 * 这类 shell 可读的路径都能被拉走。这里统一过同一个闸门，并拒绝受保护根。
 */
export function assertRemoteSource(src: string): string {
  const safe = assertSafeRemotePath(src)
  if (isProtectedTransferPath(safe)) throw new Error(E_PROTECTED_PATH)
  // 源必须是具体文件：最后一段不能是 . / ..（否则拼出来的本地目标会跑偏）
  assertPlainName(fileNameOf(safe))
  return safe
}

/**
 * 校验 APK 拉取的可信源路径（仅主进程 pm path 的输出可以走这里）。
 *
 * 普通渲染层入队仍必须走 assertRemoteSource，/data 整棵子树照旧拒绝。
 * 这里放宽的只有「pm path 给出的 /data/app/ 下 APK」这一类源：
 * 仍然要求路径语法合法、是具体文件，且必须位于 /data/app/ 内，
 * 不允许借这个入口去读 /data 下的其它文件。
 */
export function assertTrustedApkSource(src: string): string {
  const safe = assertSafeRemotePath(src)
  assertPlainName(fileNameOf(safe))
  if (!safe.startsWith('/data/app/')) throw new Error(E_PROTECTED_PATH)
  return safe
}

/*
 * 【第 2 轮复审】这里原本有一个 assertSameDevice（跨 FS 判定），但生产代码
 * 一次都没调用它 —— 真正生效的那份在 RemoteOps.move 内部（那里能拿到 client、
 * 也就在同一次 shell 往返里做判定）。只被测试调用的导出函数是死代码：
 * 它让「跨 FS 已防护」看起来有两处实现，实际只有一处。
 * 已删除；I4 的行为断言仍在 tests/operations.test.ts（走真实的 move）。 */

/** 传输服务依赖。 */
export interface TransferServiceDeps {
  /** 当前 adb 路径；空串表示还没定位到。 */
  adbPath: () => string
  /** 按 serial 造 AdbClient。 */
  clientFor: (serial: string) => AdbClient
  /** 事件出口（main.ts 里转成 webContents.send）。 */
  emit: (event: TransferEvent) => void
  /** 单设备 / 全局并发。 */
  maxPerDevice?: number
  maxGlobal?: number
  /**
   * 仅测试注入。
   *
   * 参数是 **getter** 而不是取好的字符串：这样才能测出「构造时未就绪、
   * 执行时就绪」这条生产路径（C1 的回归用例正是这么造的）。
   */
  runner?: (adbPath: () => string) => TransferRunner
}

/** 渲染层入队的意图（与 TransferController.enqueue 的入参同构）。 */
export interface EnqueueIntent {
  serial: string
  direction: 'push' | 'pull'
  src: string
  dstDir: string
}

export class TransferService {
  readonly manager: TransferManager
  private readonly runner: TransferRunner
  /**
   * 给 IPC 层用的控制器形状（enqueue 直接吃渲染层意图）。
   *
   * 与 manager 分开：manager.enqueue 吃的是「已解析好的完整 src/dst」，
   * 而渲染层只知道「用户选了哪个本地文件、当前在哪个目录」。
   * 让它俩用同一个签名，必然有一方要假装自己知道对方的事。
   *
   * enqueue 现在是 **async**：本地路径解析要 realpath（把符号链接展开成真实位置），
   * 那是 IO，同步签名做不到。IPC handler 本来就是 async，代价为零。
   */
  readonly controller: {
    enqueue: (input: EnqueueIntent) => Promise<TransferTask>
    cancel: (id: string) => boolean
    retry: (id: string) => boolean
    get: (id: string) => TransferTask | undefined
    snapshot: () => ReturnType<TransferManager['snapshot']>
    clearFinished: () => number
  }

  constructor(private readonly deps: TransferServiceDeps) {
    /*
     * 【审查 C1】这里**不能**调 deps.adbPath() 把值取出来固化。
     *
     * 生产里 TransferService 是在 main.ts 模块顶层构造的，此刻 adb 自检还在
     * checking、getter 返回 ''。修前正是把 '' 存进了 runner，导致真实应用里
     * 每一次传输都 spawn('') 失败（E_SYNC_FAILED），而所有单测都注入了 runner
     * 或直连 createTransferRunner，恰好把这条路径全绕开了。
     *
     * 现在原样传 getter，由 runner 在每次执行时现取。
     */
    this.runner = deps.runner !== undefined
      ? deps.runner(deps.adbPath)
      : new TransferRunner({
          adbPath: deps.adbPath,
          clientFor: deps.clientFor,
        })

    this.manager = new TransferManager({
      maxPerDevice: deps.maxPerDevice,
      maxGlobal: deps.maxGlobal,
      emit: deps.emit,
      execute: (task, ctx) => this.execute(task, ctx),
      resolveTotalBytes: async (task) => {
        return this.runner.resolveTotalBytes(task.direction, task.src, task.serial)
      },
    })

    this.controller = {
      enqueue: (input) => this.enqueue(input),
      cancel: (id) => this.manager.cancel(id),
      retry: (id) => this.manager.retry(id),
      get: (id) => this.manager.get(id),
      snapshot: () => this.manager.snapshot(),
      clearFinished: () => this.manager.clearFinished(),
    }
  }

  /** 执行一个任务（调度器回调）。 */
  private async execute(
    task: TransferRun,
    ctx: RunContext,
  ): Promise<{ ok: true; bytes?: number; overwrote?: boolean } | { ok: false; code: string }> {
    return this.runner.run(task, ctx)
  }

  /**
   * 渲染层入队。
   *
   * push: src 是本地文件（必须存在、是普通文件、任意位置均可），dstDir 是设备上的目录。
   * pull: src 是设备上的文件（**过统一远程闸门**），dstDir 是本地已存在的目录（任意位置）。
   *
   * 四道闸门：
   *   1. push 的本地 src → resolveLocalPath（R2-1：只校验语法并把路径归一成真实路径；
   *      **不再**限制在某个根目录内 —— 本地根沙箱已由用户裁决移除）；
   *   2. push 的远程 dst → assertSafeRemotePath + 受保护判定（C2）；
   *   3. pull 的远程 src → 同上（C2：修前零校验）；
   *   4. pull 的本地 dst → resolveLocalPath（同上，任意位置可写）。
   *
   * 目标名一律过 assertPlainName：名字是点或点点时 path.join 会直接上跳一级，
   * 复审实测 pull 的 src 以点点结尾时目标真的跳到了 dstDir 的父目录。
   */
  async enqueue(input: EnqueueIntent): Promise<TransferTask> {
    const name = assertPlainName(fileNameOf(input.src))

    if (input.direction === 'push') {
      // 1) 本地源：语法合法 + 真实路径（R2-1：不再限制根目录范围）
      const localAccess = await resolveLocalPath(input.src)
      if (!localAccess.ok) throw new Error(localAccess.code)
      let info
      try {
        info = statSync(localAccess.path)
      } catch {
        throw new Error(E_INVALID_PATH)
      }
      if (!info.isFile()) throw new Error(E_NOT_A_DIRECTORY)
      // 2) 远程目标：严格闸门 + 受保护名单
      const dst = resolveTargetPath(input.dstDir, name)
      return this.manager.enqueue({
        serial: input.serial,
        direction: 'push',
        // 用 realpath 之后的路径：判定与执行必须是同一个路径，否则链接能在两步之间换目标
        src: localAccess.path,
        dst,
        // push 的总量用本地 stat（裁决 5：push 用本地）
        totalBytes: info.size,
      })
    }

    // 3) 远程源：严格闸门（修前原样塞给 adb pull）
    const remoteSrc = assertRemoteSource(input.src)

    // 4) 本地目标目录：语法合法 + 真实路径（R2-1：不再限制根目录范围）
    const localAccess = await resolveLocalPath(input.dstDir)
    if (!localAccess.ok) throw new Error(localAccess.code)
    /*
     * 目标目录必须**已经存在**且是目录。
     *
     * 复审建议「根内中间目录不存在时仍放行」，这里**刻意不放行**并说明理由：
     * pull 的落盘要写到 <dir>/<name>.adbfm-part，父目录不存在时 adb pull 会失败，
     * 而失败发生在执行阶段、错误码是笼统的 E_SYNC_FAILED —— 用户看到的是
     * 「传输没有完成」而不是「这个目录不存在」。入队时就拒能让错误落在正确的位置。
     * 需要新建目录的场景由用户在本地栏先建目录（这是显式操作，不是隐藏副作用）。
     * 与「路径合法性」正交：resolveLocalPath 负责语法与真实路径，存在性由下面这条负责。
     */
    let dirInfo
    try {
      dirInfo = statSync(localAccess.path)
    } catch {
      /*
       * 【复审 C1 错误码】这里原来说是 E_INVALID_PATH（文案「路径含非法字符」），
       * 但真实语义是「这个目录不存在」。用户看到「路径不合法」会去检查拼写，
       * 而正确的动作是「先建这个目录 / 换一个已存在的目录」。
       */
      throw new Error(E_NOT_FOUND)
    }
    if (!dirInfo.isDirectory()) throw new Error(E_NOT_A_DIRECTORY)

    /*
     * 目标路径用 path.resolve 而不是裸 path.join。
     *
     * path.join(dir, name) 在 name 是点点时会静默上跳一级（复审实测的漏洞形态）；
     * 这里名字已经过 assertPlainName，但**多一道 resolve 的成本近乎为零**，
     * 而它保证「最终落盘位置」本身也是合法路径 —— 判定用的路径与执行用的必须是同一个。
     */
    const dst = path.resolve(localAccess.path, name)
    if (dst === localAccess.path) throw new Error(E_INVALID_PATH)
    const dstAccess = await resolveLocalPath(dst)
    if (!dstAccess.ok) throw new Error(dstAccess.code)

    // pull 的总量由远程 stat 异步补（resolveTotalBytes 的 resolveTotal 钩子）
    return this.manager.enqueue({
      serial: input.serial,
      direction: 'pull',
      src: remoteSrc,
      dst: dstAccess.path,
      totalBytes: null,
    })
  }

  /**
   * 主进程可信 APK 拉取入队（只给 AppsService 调用，不挂 IPC）。
   *
   * 为什么单独留这个入口：APK 源在 /data/app 下，普通 enqueue 的路径闸门
   * 必须继续拒绝 /data；而渲染层仍然只能传包名，不能直接调用这里。
   * 源路径由主进程 pm path 取得，经 assertTrustedApkSource 校验后入队，
   * 后续进度、取消、重试完全复用传输队列。
   */
  async enqueueApkPull(input: { serial: string; src: string; dst: string }): Promise<TransferTask> {
    const remoteSrc = assertTrustedApkSource(input.src)
    const localAccess = await resolveLocalPath(input.dst)
    if (!localAccess.ok) throw new Error(localAccess.code)
    assertPlainName(path.basename(localAccess.path))
    let parentInfo
    try {
      parentInfo = statSync(path.dirname(localAccess.path))
    } catch {
      throw new Error(E_NOT_FOUND)
    }
    if (!parentInfo.isDirectory()) throw new Error(E_NOT_A_DIRECTORY)
    return this.manager.enqueue({
      serial: input.serial,
      direction: 'pull',
      src: remoteSrc,
      dst: localAccess.path,
      totalBytes: null,
    })
  }

  /**
   * 设备上下线（由 main.ts 的 tracker 推送调用，见 electron/app/transfer-wiring.ts）。
   *
   * 【审查 I1】这个方法在首版里没有任何生产调用方，导致「掉线暂停」只在测试里成立。
   * 现在 main.ts 的 onDevicesChanged 会做快照差分并调到这里。
   */
  setDeviceOnline(serial: string, online: boolean): void {
    this.manager.setDeviceOnline(serial, online)
  }

  /** 退出时收尾。 */
  dispose(): void {
    this.manager.dispose()
  }
}

/**
 * 本地目录里可以选来上传的文件（渲染层只给「用户选了哪些」，校验在这里做）。
 * 单独导出便于测试；空目录/不存在目录返回空数组而不是抛错 ——
 * 「没有可选文件」是正常的空状态，不是异常。
 */
export function listLocalFiles(dir: string): Array<{ name: string; path: string; size: number }> {
  try {
    const names = readdirSync(dir, { withFileTypes: true })
    const out: Array<{ name: string; path: string; size: number }> = []
    for (const entry of names) {
      if (!entry.isFile()) continue
      const full = path.join(dir, entry.name)
      try {
        out.push({ name: entry.name, path: full, size: statSync(full).size })
      } catch {
        // 单个文件 stat 失败不影响整批（权限/竞态）
      }
    }
    return out
  } catch {
    return []
  }
}

/** 供 main.ts 用的错误码小工具：把异常翻成已知错误码。 */
export function isOfflineCode(code: string): boolean {
  return code === E_DEVICE_OFFLINE
}
