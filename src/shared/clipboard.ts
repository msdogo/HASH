import { canonicalRemotePath, isRemoteInside, remoteBaseName, remoteParent } from './path-guard'

/**
 * 文件剪贴板（复制 / 剪切 → 导航 → 粘贴）的纯逻辑。
 *
 * 为什么全部放在 shared：
 *   - 粘贴前置校验（同目录 / 贴入自身子目录 / 跨设备 / 忙碌）、剪切半透明集合、
 *     粘贴后保留策略、快捷键与输入框隔离都是用户可直接感知的行为规则，
 *     必须有表驱动单测压着，组件只负责渲染与事件转发。
 *
 * 红线：本文件同时被渲染层与主进程工程编译，不得 import node 内置模块或 DOM 类型。
 */

export type ClipboardMode = 'copy' | 'cut'

export interface FileClipboard {
  mode: ClipboardMode
  serial: string
  /** 源条目所在目录。 */
  sourceDir: string
  /** 待复制/移动的完整设备路径（非空）。 */
  targets: readonly string[]
  /** 与 targets 一一对应的条目名（用于摘要展示与源目录半透明标记）。 */
  names: readonly string[]
}

export type PasteBlockReason = 'empty' | 'otherDevice' | 'sameDir' | 'intoSelf' | 'busy'

export type PasteGuard =
  | { allowed: true }
  | { allowed: false; reason: PasteBlockReason }

export type ClipboardKeyCommand =
  | { kind: 'none' }
  | { kind: 'copy' }
  | { kind: 'cut' }
  | { kind: 'paste' }

const EMPTY_CUT_NAMES: ReadonlySet<string> = new Set()

/** 创建剪贴板快照；targets 为空时返回 null，避免产生无效剪贴板。 */
export function createClipboard(input: {
  mode: ClipboardMode
  serial: string
  sourceDir: string
  targets: readonly string[]
}): FileClipboard | null {
  if (input.targets.length === 0) return null
  const targets = [...input.targets]
  const names = targets.map((target) => remoteBaseName(target) || target)
  return {
    mode: input.mode,
    serial: input.serial,
    sourceDir: input.sourceDir,
    targets,
    names,
  }
}

/**
 * 当前目录是否允许把剪贴板内容粘贴进来。
 *
 * 校验顺序有讲究：先判归属（空/别的设备），再判位置合法性（同目录/自包含），
 * 最后判 busy —— 这样在源目录里即使正好在跑其他操作，提示仍然是「请进入目标目录」，
 * 而进入合法目标目录后点粘贴才会进入 busy 态。
 */
export function pasteGuard(
  clipboard: FileClipboard | null,
  context: { serial: string; dstDir: string; busy: boolean },
): PasteGuard {
  if (clipboard === null || clipboard.targets.length === 0) {
    return { allowed: false, reason: 'empty' }
  }
  if (clipboard.serial !== context.serial) {
    return { allowed: false, reason: 'otherDevice' }
  }
  const dstCanonical = canonicalRemotePath(context.dstDir)
  if (canonicalRemotePath(clipboard.sourceDir) === dstCanonical) {
    return { allowed: false, reason: 'sameDir' }
  }
  for (const target of clipboard.targets) {
    const parent = remoteParent(target)
    if (parent !== null && canonicalRemotePath(parent) === dstCanonical) {
      return { allowed: false, reason: 'sameDir' }
    }
    if (isRemoteInside(target, context.dstDir)) {
      return { allowed: false, reason: 'intoSelf' }
    }
  }
  if (context.busy) {
    return { allowed: false, reason: 'busy' }
  }
  return { allowed: true }
}

/**
 * 粘贴完成后是否应该清空剪贴板（收起顶部待粘贴提示条）。
 *
 * 粘贴动作一旦发起并完成，无论复制/剪切、成败几条，都收起提示条，
 * 避免用户以为还可以再贴同一批（剪切失败后源文件仍在，需重新复制/剪切）。
 */
export function shouldClearAfterPaste(
  _mode: ClipboardMode,
  _summary: { ok: number; failed: number },
): boolean {
  return true
}

/**
 * 当前目录里应该以「剪切半透明」显示的条目名集合。
 *
 * 复用共享空集合常量：无剪切内容时返回同一引用，避免无关重渲染。
 */
export function cutNamesInDir(
  clipboard: FileClipboard | null,
  serial: string | null,
  cwd: string,
): ReadonlySet<string> {
  if (clipboard === null || serial === null) return EMPTY_CUT_NAMES
  if (clipboard.mode !== 'cut') return EMPTY_CUT_NAMES
  if (clipboard.serial !== serial) return EMPTY_CUT_NAMES
  if (canonicalRemotePath(clipboard.sourceDir) !== canonicalRemotePath(cwd)) return EMPTY_CUT_NAMES
  return new Set(clipboard.names)
}

function isEditableTarget(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false
  if ('tagName' in target && typeof target.tagName === 'string') {
    const tag = target.tagName.toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA') return true
  }
  if ('isContentEditable' in target && target.isContentEditable === true) return true
  return false
}

/**
 * 把键盘事件识别为复制 / 剪切 / 粘贴指令。
 *
 * 焦点在输入控件内、或带 Alt/Shift 修饰键时一律放行，避免劫持文本框编辑或 DevTools 快捷键。
 */
export function keyToClipboardAction(event: {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  target?: unknown
}): ClipboardKeyCommand {
  if (isEditableTarget(event.target)) return { kind: 'none' }
  if (event.ctrlKey !== true && event.metaKey !== true) return { kind: 'none' }
  if (event.altKey === true || event.shiftKey === true) return { kind: 'none' }
  const lower = event.key.toLowerCase()
  if (lower === 'c') return { kind: 'copy' }
  if (lower === 'x') return { kind: 'cut' }
  if (lower === 'v') return { kind: 'paste' }
  return { kind: 'none' }
}
