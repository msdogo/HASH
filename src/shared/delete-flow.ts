import { E_PROTECTED_PATH } from './errors'
import type { FsRemoveFactsData } from './file-ops'
import { deleteConfirmSummary } from './fs-ops'
import { checkRemotePath, isProtectedRemotePath, remoteBaseName } from './path-guard'
import type { OpFacts } from './op-view'

/**
 * 删除确认（不再上设备核对）。
 *
 * 列表里已经有「是不是目录」。受保护路径在本机就能拒。
 * 确认框用这些信息立刻打开，不再为每一项 stat / ls。
 *
 * 红线：不 import 任何 node 内置模块，也不碰 window。
 */

/** 当前列表里的一项选中。isDir 来自已加载的条目，链接的 isDir 为 false。 */
export interface DeletePick {
  path: string
  isDir: boolean
}

/** 确认框要的事实，加上真正删除时哪些路径按目录递归。 */
export interface LocalDeletePlan {
  facts: OpFacts
  /** 用户选中的全部路径（受保护项也在，删除时主进程会再拒一次）。 */
  targets: string[]
  /** 其中的目录。文件和链接不在这里，删除时用 rm -f。 */
  directories: string[]
}

/**
 * 用当前列表算出确认框。不访问设备。
 *
 * 目录一律当成「里面的内容会一起删」：不再 ls 区分空目录和非空目录。
 * 受保护 / 非法路径进 blocked，不计入将删除的数量。
 */
export function planLocalDelete(items: readonly DeletePick[]): LocalDeletePlan {
  const blocked: FsRemoveFactsData['blocked'] = []
  const candidates: Array<{ name: string; isDir: boolean; nonEmpty: boolean }> = []
  const directories: string[] = []

  for (const item of items) {
    const verdict = checkRemotePath(item.path)
    if (!verdict.ok) {
      blocked.push({ name: remoteBaseName(item.path) || item.path, ok: false, code: verdict.code })
      continue
    }
    if (isProtectedRemotePath(verdict.path)) {
      blocked.push({ name: remoteBaseName(verdict.path) || verdict.path, ok: false, code: E_PROTECTED_PATH })
      continue
    }
    candidates.push({
      name: remoteBaseName(verdict.path),
      isDir: item.isDir,
      nonEmpty: item.isDir,
    })
    if (item.isDir) directories.push(verdict.path)
  }

  const summary = deleteConfirmSummary(candidates)
  return {
    facts: { ...summary, blocked },
    targets: items.map((item) => item.path),
    directories,
  }
}

/** 打开确认框。事实在调用 openConfirm 之前就算完，中间没有设备往返。 */
export interface PrepareDeleteDeps {
  openConfirm: (facts: OpFacts, targets: string[], directories: string[]) => void
}

export function makePrepareDelete(deps: PrepareDeleteDeps): (items: readonly DeletePick[]) => null {
  return (items) => {
    const plan = planLocalDelete(items)
    deps.openConfirm(plan.facts, plan.targets, plan.directories)
    return null
  }
}
