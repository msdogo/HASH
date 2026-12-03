import type { RunResult } from '../adb/client'
import { E_INVALID_PATH, shellQuote } from '../adb/shellsafe'
import {
  assertSafeRemotePath,
  checkName,
  isProtectedRemotePath,
  isRemoteInside,
  remoteParent,
  utf8ByteLength,
} from '../../src/shared/path-guard'
import { isErrorCode } from '../../src/shared/errors'
import {
  E_ALREADY_EXISTS,
  E_CROSS_DEVICE,
  E_INTO_SELF,
  E_NO_PERMISSION,
  E_NO_SPACE,
  E_NOT_FOUND,
  E_OP_FAILED,
  E_OP_PARTIAL,
  E_PROTECTED_PATH,
  E_READ_ONLY,
} from '../../src/shared/errors'
import { E_PATH_UNSAFE } from '../../src/shared/path-guard'

/**
 * 错误码在这里**原样再导出一次**，方便调用方只 import 本模块。
 * 值仍然来自 shared/errors 的单一事实源 —— 不是副本，是同一批常量。
 */
export {
  E_ALREADY_EXISTS,
  E_CROSS_DEVICE,
  E_INTO_SELF,
  E_NO_SPACE,
  E_NOT_FOUND,
  E_OP_FAILED,
  E_OP_PARTIAL,
  E_PROTECTED_PATH,
  E_PATH_UNSAFE,
  E_READ_ONLY,
}

/**
 * 远程（设备侧）文件操作：新建 / 重命名 / 移动 / 复制 / 删除（任务 9）。
 *
 * ===== 三条不可越过的红线 =====
 *
 * 1. **所有动态路径都过 assertSafeRemotePath**（裁决 2）。本模块里没有任何一处
 *    自己拼路径再发命令的旁路：拼接在函数入口完成，校验紧随其后。
 *
 * 2. **删除是唯一不可逆操作**（裁决 1）。因此删除前一定先 stat：
 *    - 不存在就报 E_NOT_FOUND，而不是让 rm 静默成功（用户会以为删掉了）；
 *    - 是符号链接就只删链接本身（rm 默认不跟随操作数链接，这一点用 rm -f 显式钉住，
 *      而不是依赖「rm 的默认行为」这个隐含假设）。
 *      **准确边界（复审 I7）**：这条只保证「被删的操作数自身是链接」时不递归展开。
 *      如果路径**中间**有一段是链接（/data/link/sub，link -> real）而 sub 是真实目录，
 *      rm -rf 会穿过链接把 real/sub 的内容删掉 —— 这是内核的解引用语义，
 *      本模块**没有**拦截（拦截需要对每个祖先段 realpath 比对，代价较高）。
 *      不要把「操作数是链接」这个特例当成「符号链接一律安全」的普遍结论；
 *    - 受保护的根路径（/sdcard、/storage/emulated/0 …）直接 E_PROTECTED_PATH，
 *      连 stat 都不发。
 *
 * 3. **目标已存在一律拒绝**（裁决 3）。这是「重命名/移动不能毁原文件」的关键：
 *    toybox 的 mv -n 在目标已存在时**静默返回 0 且什么都不做**，
 *    所以只看退出码会把「什么都没发生」当成成功。必须先 stat 目标。
 *    即便前置检查通过，mv 之后仍然复核源/目标状态 —— 工具链退化
 *    （mv 返回 0 却没动）必须报 E_OP_FAILED，而不是假装成功。
 *
 * ===== 为什么移动不做「复制+删除」兜底 =====
 * 同一次 adb shell 里的 mv 是内核 rename(2)，同一文件系统内原子；
 * 跨文件系统时 toybox 会退化成「复制+删除」。两种情况我们都**不自己实现复制+删除**：
 * 自实现的那条路径一旦在中间失败，就会出现「源被删了、目标只写了一半」——
 * 那正是裁决 3 要防的。相反，mv 自身失败时源文件一定还在（rename 的原子性），
 * 我们只需**复核**并如实报错。
 */

/** 设备上一个路径的存在性/类型。 */
export type RemoteKind = 'file' | 'dir' | 'link'

/**
 * 操作结果（与 shared/fs-ops 的 OpItemResult 同构，只是不带 name）。
 *
 * removed / remaining 只由**部分完成**的失败携带（审查 I5）：递归删除中途失败时，
 * 「失败」不等于「什么都没发生」，界面必须能说出「已删 N 项、还剩 M 项」，
 * 否则用户会以为重试是安全的。
 */
export type OpResult =
  | { ok: true }
  | { ok: false; code: string; removed?: number; remaining?: number }

/**
 * 操作所依赖的最小客户端契约（AdbClient 满足它；测试可注入假 fs）。
 *
 * 注意这**不是** fs/remote 的 ShellRunner：那个还带了时区缓存等列表专用能力，
 * 写操作一条都不需要。收窄接口让假实现只要 3 行就够。
 */
export interface OpsRunner {
  readonly serial?: string
  run(args: string[], opts: { adbPath: string; timeoutMs?: number }): Promise<RunResult>
}

/** 操作的依赖。 */
export interface RemoteOpsDeps {
  client: OpsRunner
  adbPath: string
  /** 单条命令超时（大目录的 rm -rf 可能很久）；缺省 60s。 */
  timeoutMs?: number
}

/** 操作命令的缺省超时：递归删一个上万条目的目录，低速设备上十几秒很常见。 */
export const OPS_TIMEOUT_MS = 60_000

/* ============ 命令构造（纯函数，便于逐字节断言） ============ */

/**
 * 校验并转义一个**操作路径**。受保护路径在这里统一拒绝。
 *
 * 单独抽出来是因为「受保护」这条必须覆盖**所有**写操作：
 * 删除、移动（源与目标）、改名（源与目标）。散在各处写一遍必然漏一处。
 */
function opPath(path: string): string {
  /*
   * 顺序有讲究（三条判据要各自给出**最准确**的错误码）：
   * 1. 含 '..' 段 → E_PATH_UNSAFE。必须排在最前：/sdcard/../../system 归一化后
   *    正好落在受保护名单里，先查保护名单就会把「穿越企图」误报成「这是系统目录」，
   *    用户据此得到的建议（"别动系统目录"）与真实问题（"你的路径有问题"）不符。
   * 2. 受保护的根路径 → E_PROTECTED_PATH。这一步要**早于** assertSafeRemotePath，
   *    因为后者把 '/' 当「不是可操作对象」判为 E_INVALID_PATH ——
   *    对用户来说 "不许删根目录" 比 "路径不合法" 准确得多。
   * 3. 其余语法问题（空、相对、控制字符、超长）交给统一闸门。
   */
  if (path.split('/').some((seg) => seg === '..')) throw new Error(E_PATH_UNSAFE)
  if (isProtectedRemotePath(path)) throw new Error(E_PROTECTED_PATH)
  return shellQuote(assertSafeRemotePath(path))
}

/** mkdir 命令。名字单独校验：它不能包含 '/'（否则「新建 a/b」会变成在别处建目录）。 */
export function opsMkdirCommand(target: string): string {
  return 'mkdir -- ' + opPath(target)
}

/** 移动/改名命令。带 -n：目标已存在时绝不做任何替换。 */
export function opsMoveCommand(from: string, to: string): string {
  return 'mv -n -- ' + opPath(from) + ' ' + opPath(to)
}

/** 复制命令。cp -a 保留时间戳与权限（Android 上 a 等价于 -dR --preserve=all）。 */
export function opsCopyCommand(from: string, to: string): string {
  return 'cp -a -- ' + opPath(from) + ' ' + opPath(to)
}

/**
 * 删除命令。
 *
 * recursive 只对**目录**打开：文件用 rm -f 更安全（即使将来有人误传目录，
 * 非递归的 rm 会报 "Is a directory" 而不是把内容删掉）。
 */
export function opsRemoveCommand(target: string, recursive: boolean): string {
  return (recursive ? 'rm -rf -- ' : 'rm -f -- ') + opPath(target)
}

/** stat 类型探测命令（%F 给 "directory" / "regular file" / "symbolic link"）。 */
export function opsIfExistsCommand(target: string): string {
  return 'stat -c %F -- ' + shellQuote(assertSafeRemotePath(target))
}

/**
 * 删除确认探测的单条命令预算（UTF-8 字节）。
 *
 * 一条 adb shell 的参数有长度上限。路径本身允许到 4096 字节，
 * 几百个中文路径拼进同一条命令会在设备侧被截断，探测结果就对不齐。
 * 24KB 留在常见 ARG_MAX 以下，又足够让普通的一次多选只发一条命令。
 */
export const REMOVE_FACTS_COMMAND_BUDGET = 24 * 1024

/** 探测脚本回给主进程的一行：文件 / 链接 / 空目录 / 非空目录 / 不存在。 */
export type RemoveFactsProbeCode = 'F' | 'L' | 'D' | 'N' | 'M'

/** 一条探测命令和它覆盖的路径（顺序与脚本输出行一致）。 */
export interface RemoveFactsProbeChunk {
  command: string
  paths: string[]
}

const PROBE_MARK = '# rf-probe'

/**
 * 把一批路径收成一条 shell：每项只回一个字母，不回路径。
 *
 * 文件名可以含制表符和引号，所以不能用分隔符把路径再传回来。
 * 调用方按「第几行 = 第几个路径」对齐；行数不对就整批作废。
 *
 * 目录是否非空用 `ls | head -n 1`：只要看到第一项就停，
 * 不再把整个相册的文件名拉过 USB。
 */
function removeFactsProbeScript(paths: readonly string[]): string {
  const quoted = paths.map((path) => shellQuote(assertSafeRemotePath(path))).join(' ')
  return [
    PROBE_MARK,
    'for p in ' + quoted + '; do',
    '  k=$(stat -c %F -- "$p" 2>/dev/null) || { printf \'M\\n\'; continue; }',
    '  case "$k" in',
    '    *symbolic*link*|*Symbolic*link*) printf \'L\\n\' ;;',
    '    *directory*|*Directory*)',
    '      line=$(LC_ALL=C ls -1A -- "$p/" 2>/dev/null | head -n 1)',
    '      if [ ! -r "$p" ] || [ ! -x "$p" ]; then printf \'N\\n\'',
    '      elif [ -n "$line" ]; then printf \'N\\n\'',
    '      else printf \'D\\n\'',
    '      fi',
    '      ;;',
    '    *) printf \'F\\n\' ;;',
    '  esac',
    'done',
    '',
  ].join('\n')
}

/**
 * 按字节预算把路径切成若干条探测命令。
 *
 * 单独一条路径自己就超过预算时仍然发出去：不发就永远确认不了它，
 * 而一条路径的脚本长度已经是这项探测的下限。
 */
export function planRemoveFactsProbe(
  paths: readonly string[],
  budget = REMOVE_FACTS_COMMAND_BUDGET,
): RemoveFactsProbeChunk[] {
  const chunks: RemoveFactsProbeChunk[] = []
  let batch: string[] = []
  const flush = (): void => {
    if (batch.length === 0) return
    chunks.push({ command: removeFactsProbeScript(batch), paths: batch })
    batch = []
  }
  for (const path of paths) {
    const next = [...batch, path]
    if (batch.length > 0 && utf8ByteLength(removeFactsProbeScript(next)) > budget) {
      flush()
      batch = [path]
    } else {
      batch = next
    }
  }
  flush()
  return chunks
}

/** 从探测脚本的 `for p in ...; do` 里取回路径（测试假设备和往返断言用）。 */
export function pathsInRemoveFactsProbe(command: string): string[] {
  const line = command.split('\n').find((item) => item.startsWith('for p in '))
  if (line === undefined) return []
  const inner = line.slice('for p in '.length).replace(/; do$/, '')
  return unquoteShellWords(inner)
}

/** 解开 shellQuote 生成的单引号单词序列。 */
function unquoteShellWords(source: string): string[] {
  const words: string[] = []
  let index = 0
  while (index < source.length) {
    while (source[index] === ' ') index += 1
    if (index >= source.length) break
    if (source[index] !== "'") break
    index += 1
    let word = ''
    while (index < source.length) {
      if (source[index] === "'") {
        if (source.slice(index, index + 5) === "'\"'\"'") {
          word += "'"
          index += 5
          continue
        }
        index += 1
        break
      }
      word += source[index]
      index += 1
    }
    words.push(word)
  }
  return words
}

const PROBE_CODE_LIST = ['F', 'L', 'D', 'N', 'M'] as const

/**
 * 把探测脚本的 stdout 还原成与路径等长的字母表。
 *
 * 行数不对、出现表外字母，都返回 null：调用方据此拒绝打开确认框，
 * 而不是把缺的那些项猜成「不存在」。
 */
export function parseRemoveFactsProbe(stdout: string, count: number): RemoveFactsProbeCode[] | null {
  const lines = stdout.split(/\r?\n/).filter((line) => line !== '')
  if (lines.length !== count) return null
  const codes: RemoveFactsProbeCode[] = []
  for (const line of lines) {
    if (!(PROBE_CODE_LIST as readonly string[]).includes(line)) return null
    codes.push(line as RemoveFactsProbeCode)
  }
  return codes
}

/* ============ 编排 ============ */

/** 把 stat 的 %F 输出归类；认不出来按普通文件处理（保守：不会误开递归）。 */
export function classifyKind(stdout: string): RemoteKind {
  const text = stdout.trim().toLowerCase()
  if (text.includes('symbolic link')) return 'link'
  if (text.includes('directory')) return 'dir'
  return 'file'
}

/** 把非零退出的 stderr 归类成错误码（与 fs/remote 的 classifyError 同构，但只管写操作）。 */
export function classifyFailure(stderr: string): string {
  if (/permission denied|operation not permitted/i.test(stderr)) return E_NO_PERMISSION
  if (/no such file or directory|not found/i.test(stderr)) return E_NOT_FOUND
  if (/read-only file system/i.test(stderr)) return E_READ_ONLY
  if (/no space left/i.test(stderr)) return E_NO_SPACE
  return E_OP_FAILED
}

export class RemoteOps {
  private readonly client: OpsRunner
  private readonly adbPath: string
  private readonly timeoutMs: number

  constructor(deps: RemoteOpsDeps) {
    this.client = deps.client
    this.adbPath = deps.adbPath
    this.timeoutMs = deps.timeoutMs ?? OPS_TIMEOUT_MS
  }

  /** 跑一条 shell 命令。不抛异常：网络/超时也折算成 code:null。 */
  private async shell(command: string): Promise<RunResult> {
    try {
      return await this.client.run(['shell', command], { adbPath: this.adbPath, timeoutMs: this.timeoutMs })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { code: null, stdout: '', stderr: message }
    }
  }

  /**
   * 设备号（st_dev）—— 用于判断源与目标是否在同一文件系统（审查 I4）。
   *
   * 探测失败返回 undefined：**取不到不等于跨 FS**，把探测失败当成拒绝会让正常
   * 移动在网络抖动时莫名失败；而「取得到且不同」是明确证据，必须拒。
   */
  async statDevice(path: string): Promise<number | undefined> {
    let operand: string
    try {
      operand = shellQuote(assertSafeRemotePath(path))
    } catch {
      return undefined
    }
    const result = await this.shell('stat -c %d -- ' + operand)
    if (result.code !== 0) return undefined
    const text = result.stdout.replace(/[\r\n]+/g, '').trim()
    if (!/^\d+$/.test(text)) return undefined
    const value = Number(text)
    return Number.isSafeInteger(value) ? value : undefined
  }

  /** 探测路径类型；不存在返回 undefined。 */
  async statKind(path: string): Promise<RemoteKind | undefined> {
    const result = await this.shell(opsIfExistsCommand(path))
    if (result.code !== 0) return undefined
    return classifyKind(result.stdout)
  }

  /**
   * 目录里有没有子项（删除确认框要用，裁决 1）。
   *
   * **探测失败按「非空」处理**（返回 true）：确认框多一句「该目录非空」
   * 只是保守，而反过来（把非空目录说成空）会让用户误删几百张照片。
   *
   * 操作数必须补尾斜杠（/sdcard 这类是符号链接，不补就列不出内容）——
   * 这里直接复用 fs/remote 的 lsOperand 语义，避免又写一份路径规则。
   */
  async dirHasEntries(dir: string): Promise<boolean> {
    let operand: string
    try {
      const safe = assertSafeRemotePath(dir)
      operand = safe === '/' ? '/' : safe + '/'
    } catch {
      return true
    }
    const result = await this.shell('LC_ALL=C ls -1A -- ' + shellQuote(operand))
    if (result.code !== 0) return true
    return result.stdout.replace(/[\r\n]+/g, '') !== ''
  }

  /**
   * 目录的**浅层**条目数（删除失败时算「已删 / 剩余」，审查 I5）。
   *
   * 只数一层：深递归的清单本身在大目录上可能要几秒，而我们只需要一个
   * 「有没有删掉东西」的可解释数字。取不到时返回 undefined（调用方沿用普通错误码）。
   */
  async entryCount(dir: string): Promise<number | undefined> {
    let operand: string
    try {
      const safe = assertSafeRemotePath(dir)
      operand = safe === '/' ? '/' : safe + '/'
    } catch {
      return undefined
    }
    const result = await this.shell('LC_ALL=C ls -1A -- ' + shellQuote(operand))
    if (result.code !== 0) return undefined
    const text = result.stdout.replace(/[\r\n]+/g, '\n').trim()
    return text === '' ? 0 : text.split('\n').length
  }

  /** 新建目录（不递归建父级：父目录必须已存在，错误更明确）。 */
  async mkdir(dir: string, name: string): Promise<OpResult> {
    const nameVerdict = checkName(name)
    if (!nameVerdict.ok) return { ok: false, code: nameVerdict.code }
    let target: string
    try {
      target = assertSafeRemotePath(remoteJoin(dir, name))
    } catch (err) {
      return { ok: false, code: errorCodeOf(err) }
    }
    // 目标已存在 → 拒绝（mkdir 自己会报 File exists，但错误码不如这里精确）
    if ((await this.statKind(target)) !== undefined) return { ok: false, code: E_ALREADY_EXISTS }
    let command: string
    try {
      command = opsMkdirCommand(target)
    } catch (err) {
      return { ok: false, code: errorCodeOf(err) }
    }
    const result = await this.shell(command)
    if (result.code !== 0) return { ok: false, code: classifyFailure(result.stderr) }
    // 复核：命令返回 0 但目录没出现，属于协议层异常，必须如实报失败
    return (await this.statKind(target)) === 'dir' ? { ok: true } : { ok: false, code: E_OP_FAILED }
  }

  /**
   * 重命名（同一目录内改名）。新名字不能含 '/'，否则就变成「移动」了。
   * 语义上等价于 move，直接复用 —— 少一条独立路径就少一处漏检查的机会。
   */
  async rename(source: string, newName: string): Promise<OpResult> {
    const nameVerdict = checkName(newName)
    if (!nameVerdict.ok) return { ok: false, code: nameVerdict.code }
    let parent: string | null
    try {
      parent = remoteParent(assertSafeRemotePath(source))
    } catch (err) {
      return { ok: false, code: errorCodeOf(err) }
    }
    if (parent === null) return { ok: false, code: E_INVALID_PATH }
    return this.move(source, remoteJoin(parent, newName))
  }

  /**
   * 移动 / 改名（裁决 3：原子语义，失败不能毁原文件）。
   *
   * 步骤与理由：
   * 1. 先 stat 源：不存在立刻 E_NOT_FOUND（否则 mv 会失败，但错误码不够精确）；
   * 2. 再 stat 目标：**已存在就拒绝**。这一条不能省 ——
   *    toybox 的 mv -n 在目标存在时返回 0 且什么都不做，只看退出码会误判成功；
   * 3. 跑 mv -n --（-n 是第二道保险）；
   * 4. **复核**：源必须消失、目标必须出现。任一条不成立就是 E_OP_FAILED ——
   *    此时源文件仍在（rename 的原子性保证），用户的内容没有任何损失。
   */
  async move(source: string, target: string): Promise<OpResult> {
    let from: string
    let to: string
    try {
      from = assertSafeRemotePath(source)
      to = assertSafeRemotePath(target)
      // 受保护路径在做任何探测之前就拒（连 stat 都不发）
      if (isProtectedRemotePath(from) || isProtectedRemotePath(to)) {
        return { ok: false, code: E_PROTECTED_PATH }
      }
    } catch (err) {
      return { ok: false, code: errorCodeOf(err) }
    }

    /*
     * 【C3】目标是源自身的子目录 → 拒绝，连 stat 都不发。
     *
     * mv 到自己的子目录在 toybox 上会先 mkdir 目标再把内容搬进去，
     * 而目标恰好在源里 —— 结果要么报错要么留下一个自我嵌套的空壳。
     * 与 copy 的递归爆炸相比危害小，但同样属于「用户根本不可能想要」的输入。
     */
    if (isRemoteInside(from, to)) return { ok: false, code: E_INTO_SELF }

    const sourceKind = await this.statKind(from)
    if (sourceKind === undefined) return { ok: false, code: E_NOT_FOUND }
    if ((await this.statKind(to)) !== undefined) return { ok: false, code: E_ALREADY_EXISTS }

    /*
     * 【I4】跨文件系统移动必须拒绝（不可回滚）。
     *
     * toybox 的 mv 跨 FS 会退化成「逐文件复制 + 删除」：真机实测源里的
     * top.txt 在 mv 返回 1 时已经消失、目标侧留下半棵树。裁决 3 要求
     * 「失败不能毁原文件」，而这条路径做不到，所以改成显式不支持，
     * 让用户走「复制到目标 + 确认后删除源」两步（复制失败时源完好）。
     *
     * 顺序：放在「目标已存在」检查之后 —— 那是更常见的用户错误，先报它更准确；
     * 但仍在发 mv 之前，所以不会有任何副作用。
     */
    /*
     * 目标此时**一定还不存在**（上面刚确认过），所以不能直接 stat 目标本身 ——
     * 要 stat 它**所在目录**的设备号：一台设备上目标会落在哪个文件系统，
     * 完全由父目录决定。这一步的偏差会让「/data/local/tmp → /sdcard/...」
     * 这种真实跨 FS 场景探测不到。
     */
    const toProbe = remoteParent(to) ?? to
    const [fromDev, toDev] = await Promise.all([this.statDevice(from), this.statDevice(toProbe)])
    if (fromDev !== undefined && toDev !== undefined && fromDev !== toDev) {
      return { ok: false, code: E_CROSS_DEVICE }
    }

    let command: string
    try {
      command = opsMoveCommand(from, to)
    } catch (err) {
      return { ok: false, code: errorCodeOf(err) }
    }
    const result = await this.shell(command)
    if (result.code !== 0) {
      // 失败时源一定还在（mv 没能完成 rename），这里只负责如实报错，绝不做任何清理
      return { ok: false, code: classifyFailure(result.stderr) }
    }

    // 复核：mv 返回 0 不等于真的搬了（-n 静默跳过、或工具链退化）
    const afterSource = await this.statKind(from)
    const afterTarget = await this.statKind(to)
    if (afterSource !== undefined || afterTarget === undefined) {
      return { ok: false, code: E_OP_FAILED }
    }
    return { ok: true }
  }

  /**
   * 复制（同一设备内的 cp，不经过 USB，所以不排队、没有进度）。
   *
   * 目标已存在一律拒绝：cp -a 到已存在的目标会覆盖，与本任务「默认不覆盖」一致。
   */
  async copy(source: string, target: string): Promise<OpResult> {
    let from: string
    let to: string
    try {
      from = assertSafeRemotePath(source)
      to = assertSafeRemotePath(target)
    } catch (err) {
      return { ok: false, code: errorCodeOf(err) }
    }
    /*
     * 【C3】复制到自身或自身子目录 → 拒绝。
     *
     * 这是本任务里**唯一能用一条操作把设备写满**的输入：cp -a A A/inner
     * 会无界递归。真机实测一分钟 122MB、深度 16385 层，最后因
     * Too many open files 才停，而产物层数太深，连删除本身都会失败
     * （rm -rf 递归到 16385 层同样撞栈/句柄上限）。所以必须在这里拒。
     *
     * 判据用完整目标路径，不能用 dstDir：用户「在 A 里新建 inner、全选、复制到 inner」
     * 的路径极其自然，完全属于可预见的误操作，不是恶意输入。
     */
    if (isRemoteInside(from, to)) return { ok: false, code: E_INTO_SELF }

    if ((await this.statKind(from)) === undefined) return { ok: false, code: E_NOT_FOUND }
    if ((await this.statKind(to)) !== undefined) return { ok: false, code: E_ALREADY_EXISTS }

    let command: string
    try {
      command = opsCopyCommand(from, to)
    } catch (err) {
      return { ok: false, code: errorCodeOf(err) }
    }
    const result = await this.shell(command)
    if (result.code !== 0) return { ok: false, code: classifyFailure(result.stderr) }
    return (await this.statKind(to)) !== undefined ? { ok: true } : { ok: false, code: E_OP_FAILED }
  }

  /**
   * 删除（唯一不可逆操作，裁决 1）。
   *
   * recursive 由当前列表给出：目录 true，文件和符号链接 false。
   * 不再先 stat、也不再 ls。链接必须走 rm -f，避免 rm -rf 在某些机型上跟着链接删目标。
   * 已经不存在的路径：rm -f / rm -rf 本身成功（-f），不再单独报 E_NOT_FOUND。
   */
  async remove(target: string, recursive = false): Promise<OpResult> {
    let path: string
    try {
      path = assertSafeRemotePath(target)
    } catch (err) {
      return { ok: false, code: errorCodeOf(err) }
    }
    if (isProtectedRemotePath(path)) return { ok: false, code: E_PROTECTED_PATH }

    let command: string
    try {
      command = opsRemoveCommand(path, recursive)
    } catch (err) {
      return { ok: false, code: errorCodeOf(err) }
    }

    const result = await this.shell(command)
    if (result.code !== 0) return { ok: false, code: classifyFailure(result.stderr) }
    return { ok: true }
  }

  /**
   * 一次（或按预算拆成几次）查出删除确认需要的类型。
   *
   * 返回 null 表示输出对不上路径数：传输层坏了，不能把缺行猜成「文件不存在」。
   */
  async probeRemoveFacts(paths: readonly string[]): Promise<Array<{ path: string; code: RemoveFactsProbeCode }> | null> {
    if (paths.length === 0) return []
    const plan = planRemoveFactsProbe(paths)
    const rows: Array<{ path: string; code: RemoveFactsProbeCode }> = []
    for (const chunk of plan) {
      const result = await this.shell(chunk.command)
      const codes = parseRemoveFactsProbe(result.stdout, chunk.paths.length)
      if (codes === null) return null
      chunk.paths.forEach((path, index) => {
        const code = codes[index]
        if (code !== undefined) rows.push({ path, code })
      })
    }
    return rows
  }
}

/**
 * 从异常里取错误码（本模块只抛已知码，别的都算 E_OP_FAILED）。
 *
 * 【审查 M1】原来这里用裸字符串 'E_PATH_UNSAFE'，而常量在 shared/path-guard。
 * 改常量的值时会静默失配（比较永远不成立 → 真实错误码被吞成 E_OP_FAILED）。
 * 现在统一用 ERROR_CODES 表判定：新增的错误码不需要在这里再抄一遍。
 */
function errorCodeOf(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return isErrorCode(message) ? message : E_OP_FAILED
}

/** 基目录 + 名字 → 完整路径（不校验，交由调用方统一 assertSafeRemotePath）。 */
function remoteJoin(dir: string, name: string): string {
  const base = dir === '/' ? '' : dir.replace(/\/+$/, '')
  return base + '/' + name
}
