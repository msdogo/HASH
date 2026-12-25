import { isTerminal, type TransferTask } from './transfer'

/**
 * 传输队列弹窗的自动显示与定时收起状态机。
 *
 * 与 upload-refresh.ts 同构：全部判断与计时逻辑放在 shared 纯模块里，
 * 以便用假时钟做确定性单元测试；App.tsx 只负责订阅 store 与绑定回调。
 * 红线：本文件同时被渲染层与主进程编译，不得 import 任何 node 内置模块。
 */

/** 传输触发自动显示后，默认 10 秒无新任务即自动收起。 */
export const TRANSFER_AUTO_HIDE_MS = 10_000

/** 鼠标悬停暂停后再移开时，至少保留的缓冲时长，避免指针刚移开就瞬间消失。 */
export const TRANSFER_HOVER_RESUME_MIN_MS = 2_000

/**
 * 判断「上一份快照 → 新快照」是否产生了新的传输活动：
 * 1. 新出现了此前不存在的任务 id：
 *    - 若首屏基线已建立（loaded === true），即使极小文件在首帧推送前就已 done 也算新传输；
 *    - 若首屏基线尚未建立，仅当该任务处于活跃态（queued / running）才算新传输，
 *      避免页面刷新/重载时把历史已完成记录误判为新传输。
 * 2. 已有任务从终态（failed / cancelled / done）重新回到活跃态（例如点击重试）。
 *
 * 正在传输中的进度刷新（running -> running）、正常完成（running -> done）
 * 以及清除已完成（列表变短）均返回 false，不会重复弹窗或打断用户的手动关闭。
 */
export function hasNewTransferActivity(
  previous: readonly TransferTask[],
  next: readonly TransferTask[],
  baselineEstablished: boolean,
): boolean {
  const prevStatus = new Map(previous.map((task) => [task.id, task.status]))
  for (const task of next) {
    const before = prevStatus.get(task.id)
    if (before === undefined) {
      if (baselineEstablished || !isTerminal(task.status)) return true
      continue
    }
    if (isTerminal(before) && !isTerminal(task.status)) {
      return true
    }
  }
  return false
}

export interface TransferDrawerControllerDeps {
  openTransfer: () => void
  closeTransfer: () => void
  schedule: (delayMs: number, run: () => void) => () => void
  autoHideMs?: number
  hoverResumeMinMs?: number
  now?: () => number
}

export interface TransferDrawerInitialState {
  tasks: readonly TransferTask[]
  loaded: boolean
}

export interface TransferDrawerController {
  /** 收到新的传输快照（由 useTransferStore.subscribe 驱动）。 */
  onSnapshot: (tasks: readonly TransferTask[], loaded: boolean) => void
  /** 用户主动点击底部「传输队列」按钮：打开时常驻不自动收起，关闭时清掉定时。 */
  toggleManual: (currentlyOpen: boolean) => void
  /** 外部关闭（点弹窗 ×、按 Esc、或切换到日志抽屉）：清掉定时并回到关闭态。 */
  close: () => void
  /** 指针移入自动弹出的传输弹窗：暂停倒计时，防止阅读或点击取消时突然消失。 */
  onHoverStart: () => void
  /** 指针移出传输弹窗：恢复剩余倒计时（保底 hoverResumeMinMs）。 */
  onHoverEnd: () => void
  /** 卸载清理（幂等）。 */
  dispose: () => void
}

type DrawerMode = 'closed' | 'auto' | 'manual'

export function createTransferDrawerController(
  deps: TransferDrawerControllerDeps,
  initial: TransferDrawerInitialState,
): TransferDrawerController {
  const autoHideMs = deps.autoHideMs ?? TRANSFER_AUTO_HIDE_MS
  const hoverResumeMinMs = deps.hoverResumeMinMs ?? TRANSFER_HOVER_RESUME_MIN_MS
  const now = deps.now ?? ((): number => Date.now())

  let previousTasks = initial.tasks
  let baselineEstablished = initial.loaded
  let mode: DrawerMode = 'closed'
  let hovered = false
  let remainingMs = autoHideMs
  let dueAt: number | null = null
  let cancelTimer: (() => void) | null = null
  let disposed = false

  const clearTimer = (): void => {
    if (cancelTimer !== null) {
      cancelTimer()
      cancelTimer = null
    }
    dueAt = null
  }

  const armTimer = (delayMs: number): void => {
    clearTimer()
    if (disposed || mode !== 'auto' || hovered) return
    const waitMs = Math.max(0, delayMs)
    remainingMs = waitMs
    dueAt = now() + waitMs
    cancelTimer = deps.schedule(waitMs, () => {
      cancelTimer = null
      dueAt = null
      if (disposed || mode !== 'auto' || hovered) return
      mode = 'closed'
      remainingMs = autoHideMs
      deps.closeTransfer()
    })
  }

  return {
    onSnapshot: (tasks, loaded) => {
      if (disposed) return
      const triggered = hasNewTransferActivity(previousTasks, tasks, baselineEstablished)
      previousTasks = tasks
      if (loaded) baselineEstablished = true
      if (!triggered) return
      // 用户手动点开查看时保持常驻，不擅自切回自动关闭
      if (mode === 'manual') return
      mode = 'auto'
      remainingMs = autoHideMs
      deps.openTransfer()
      if (!hovered) {
        armTimer(autoHideMs)
      }
    },

    toggleManual: (currentlyOpen) => {
      if (disposed) return
      clearTimer()
      hovered = false
      remainingMs = autoHideMs
      if (currentlyOpen) {
        mode = 'closed'
        deps.closeTransfer()
      } else {
        mode = 'manual'
        deps.openTransfer()
      }
    },

    close: () => {
      if (disposed) return
      clearTimer()
      hovered = false
      remainingMs = autoHideMs
      mode = 'closed'
    },

    onHoverStart: () => {
      if (disposed) return
      hovered = true
      if (mode !== 'auto') return
      if (dueAt !== null) {
        remainingMs = Math.max(hoverResumeMinMs, dueAt - now())
      }
      clearTimer()
    },

    onHoverEnd: () => {
      if (disposed) return
      hovered = false
      if (mode !== 'auto') return
      armTimer(remainingMs)
    },

    dispose: () => {
      disposed = true
      clearTimer()
      hovered = false
      mode = 'closed'
    },
  }
}
