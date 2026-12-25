import { create } from 'zustand'
import type { OpItemResult, OpSummary } from '@shared/fs-ops'
import { EMPTY_OP_STATE, opReducer, summarizeWithBlocked, type OpAction, type OpState } from '@shared/op-view'
import { pasteGuard, shouldClearAfterPaste, type FileClipboard } from '@shared/clipboard'
import { toErrorCode } from '@shared/errors'
import { runDownload } from '@shared/download-flow'
import { makePrepareDelete, type DeletePick } from '@shared/delete-flow'

/**
 * 文件操作状态与调用（任务 9）。
 *
 * 设计要点：
 * 1. **状态机在 shared/op-view**（有单测），这里只做「调 IPC + 派发 action」；
 * 2. 每个操作先等结果，再统一 finish —— 界面在任何时刻只有一个「正在跑」的操作，
 *    避免用户连点导致同一批文件被操作两次；
 * 3. 删除确认用当前列表立刻算好数量和「有没有文件夹」，不再为了弹框去 stat / ls。
 */

/** 逐项结果数据（与主进程 FsOpData 同构）。 */
interface FsOpResult {
  results: OpItemResult[]
}

type OpCall = () => Promise<{ ok: true; data: FsOpResult } | { ok: false; error: string }>

interface OpStoreState extends OpState {
  /** 待粘贴的剪贴板（复制 / 剪切）；按 serial 校验归属。 */
  clipboard: FileClipboard | null
  open: (action: OpAction) => void
  close: () => void
  dismissSummary: () => void
  setClipboard: (next: FileClipboard | null) => void
  clearClipboard: () => void
  /** 把剪贴板粘贴到当前目录；实际执行了操作返回 true（调用方据此刷新目录）。 */
  paste: (serial: string, dstDir: string) => Promise<boolean>
  /** 用当前列表打开删除确认框。返回 null 表示框已经打开。 */
  prepareDelete: (items: readonly DeletePick[]) => null
  remove: (serial: string, targets: string[], directories: string[]) => Promise<void>
  mkdir: (serial: string, dir: string, name: string) => Promise<void>
  rename: (serial: string, from: string, name: string) => Promise<void>
  copy: (serial: string, sources: string[], dstDir: string) => Promise<void>
  move: (serial: string, sources: string[], dstDir: string) => Promise<void>
  /** 下载到本地（走传输队列，裁决 7）。 */
  download: (serial: string, sources: string[], localDir: string) => Promise<string | null>
}

export const useOpStore = create<OpStoreState>((set, get) => {
  /*
   * 【终审 I-1】删除确认链路本体在 shared/delete-flow.ts。
   *
   * «先取事实，再开框» 这条顺序以前是靠「源码里 removeFacts( 出现在 openConfirm 之前」
   * 的文本位置断言守的 —— 注释就能满足。抽成注入式纯函数后，
   * 有测试真跑流程：成功时 openConfirm 恰好一次且拿到主进程给的事实，
   * 失败/抛异常时零调用。这里只剩一行注入。
   */
  const prepareDeleteWith = makePrepareDelete({
    openConfirm: (facts, targets, directories) => {
      get().open({ type: 'openConfirm', kind: 'delete', targets, facts, directories })
    },
  })

  /** 统一的「跑一个操作」：置 busy → 调 → finish（成功/失败都收敛成逐项汇总）。 */
  const run = async (call: OpCall): Promise<OpSummary> => {
    get().open({ type: 'setBusy', busy: true })
    try {
      const result = await call()
      if (!result.ok) {
        // IPC 层失败（校验/会话/网络）：折算成一项失败，界面照样有话说
        const summary: OpSummary = { ok: 0, failed: 1, total: 1, failures: [{ name: '', ok: false, code: result.error }] }
        get().open({ type: 'finish', summary })
        return summary
      }
      const summary = summarizeWithBlocked(result.data.results)
      get().open({ type: 'finish', summary })
      return summary
    } catch (err) {
      const summary: OpSummary = { ok: 0, failed: 1, total: 1, failures: [{ name: '', ok: false, code: toErrorCode(err) }] }
      get().open({ type: 'finish', summary })
      return summary
    }
  }

  return {
    ...EMPTY_OP_STATE,
    clipboard: null,
    open: (action) => { set((state) => opReducer(state, action)) },
    close: () => { set((state) => opReducer(state, { type: 'close' })) },
    dismissSummary: () => { set((state) => opReducer(state, { type: 'dismissSummary' })) },
    setClipboard: (next) => { set({ clipboard: next }) },
    clearClipboard: () => { set((state) => (state.clipboard === null ? state : { clipboard: null })) },

    paste: async (serial, dstDir) => {
      const { clipboard, busy } = get()
      const guard = pasteGuard(clipboard, { serial, dstDir, busy })
      if (!guard.allowed || clipboard === null) return false
      const active = clipboard
      const sources = [...active.targets]
      const summary = await run(async () => (
        active.mode === 'copy'
          ? window.api.fs.copy({ serial, sources, dstDir })
          : window.api.fs.move({ serial, sources, dstDir })
      ))
      if (shouldClearAfterPaste(active.mode, summary) && get().clipboard === active) {
        get().clearClipboard()
      }
      return true
    },

    /**
     * 打开删除确认框。
     *
     * 数量和「有没有文件夹」来自当前列表，本机就算完。
     * 受保护路径仍会被标成不会删除。
     */
    prepareDelete: (items) => prepareDeleteWith(items),

    remove: async (serial, targets, directories) => {
      await run(async () => window.api.fs.remove({ serial, targets, directories }))
    },

    mkdir: async (serial, dir, name) => {
      await run(async () => window.api.fs.mkdir({ serial, dir, name }))
    },

    rename: async (serial, from, name) => {
      await run(async () => window.api.fs.rename({ serial, from, name }))
    },

    copy: async (serial, sources, dstDir) => {
      await run(async () => window.api.fs.copy({ serial, sources, dstDir }))
    },

    move: async (serial, sources, dstDir) => {
      await run(async () => window.api.fs.move({ serial, sources, dstDir }))
    },

    /**
     * 下载到本地（裁决 7：任务 8 的队列已有 pull 能力，本任务补界面入口）。
     *
     * 走 transfer.enqueue（**不是** fs.copy —— 跨端传输必须经过队列：
     * 大文件要有进度可取消，而同一设备内的 cp/mv 才允许直接走 shell）。
     */
    /*
     * 下载流程本体在 shared/download-flow.ts。
     *
     * 【第 2 轮复审 N1】这段逻辑原来整个写在这里，于是它零测试覆盖 ——
     * 测试工程（tsconfig.node，无 DOM）import 不进 src/store，
     * 「成功路径忘记复位 busy」这种一跑就死机的缺陷只能靠复审手工发现。
     * 抽成只依赖注入的纯函数后，状态机可以直接在 node 里跑完整流程。
     */
    download: async (serial, sources, localDir) =>
      runDownload(
        {
          enqueue: (input) => window.api.transfer.enqueue(input),
          dispatch: (action) => { get().open(action) },
        },
        serial,
        sources,
        localDir,
      ),
  }
})
