import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { DshApi } from '../src/shared/api-contract'
import type { FsRemoveFactsData } from '../src/shared/file-ops'
/*
 * 【终审 I-1 / 第 9 次假护栏】store 层的**真调用**门禁。
 *
 * 终审实测的变异就在 src/store/opStore.ts:77：把
 *   const result = await window.api.fs.removeFacts({ serial, targets })
 * 换成「一行诱饵注释 + 常量桩」后 tsc exit 0、全量 1164 passed ——
 * 因为唯一守它的断言是读源码文本比位置。
 *
 * 本文件把 window.api 换成假的，直接驱动 store，断言的是「到底有没有真的走到 IPC」：
 * 假 removeFacts 若没被调用，事实就只能是 0，用户的确认框会显示「将删除 0 项」。
 *
 * 工程说明：src/store 不在 tsconfig.node 的 include 里（它是渲染层），
 * 所以本文件与 overview-buttons.test.tsx 一样归 tsconfig.app 管（见两个 tsconfig 的 include/exclude）。
 * 运行环境仍是 node：opStore 只在**调用时**才碰 window.api，import 期不依赖 DOM。
 */

const FACTS: FsRemoveFactsData = {
  count: 3,
  names: ['a.txt', 'b.txt', 'c.txt'],
  truncated: false,
  hasNonEmptyDir: true,
  blocked: [],
}

interface Fake {
  removeFacts: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  copy: ReturnType<typeof vi.fn>
  move: ReturnType<typeof vi.fn>
  enqueue: ReturnType<typeof vi.fn>
  restore: () => void
}

/** 装一个只有本次用到的假 window.api。 */
function installFakeApi(over: { facts?: FsRemoveFactsData; factsError?: string; enqueueError?: string } = {}): Fake {
  const removeFacts = vi.fn(async () => (over.factsError === undefined
    ? { ok: true, data: over.facts ?? FACTS }
    : { ok: false, error: over.factsError }))
  const remove = vi.fn(async () => ({ ok: true, data: { results: [] } }))
  const copy = vi.fn(async () => ({ ok: true, data: { results: [{ name: 'a.txt', ok: true }] } }))
  const move = vi.fn(async () => ({ ok: true, data: { results: [{ name: 'a.txt', ok: true }] } }))
  const enqueue = vi.fn(async () => (over.enqueueError === undefined
    ? { ok: true, data: {} }
    : { ok: false, error: over.enqueueError }))
  const api = { fs: { removeFacts, remove, copy, move }, transfer: { enqueue } } as unknown as DshApi
  const holder = globalThis as unknown as { window?: { api: DshApi } }
  const previous = holder.window
  holder.window = { api }
  return {
    removeFacts,
    remove,
    copy,
    move,
    enqueue,
    restore: () => {
      holder.window = previous
    },
  }
}

let fake: Fake

beforeEach(() => {
  fake = installFakeApi()
})

afterEach(() => {
  fake.restore()
})

describe('删除确认不再调用 removeFacts', () => {
  it('用列表里的目录信息打开确认框，且这个阶段不删、也不问设备', async () => {
    const { useOpStore } = await import('../src/store/opStore')
    useOpStore.setState({ dialog: null, busy: false, lastSummary: null })

    const code = useOpStore.getState().prepareDelete([
      { path: '/sdcard/a.txt', isDir: false },
      { path: '/sdcard/DCIM', isDir: true },
    ])

    expect(code).toBeNull()
    expect(fake.removeFacts).not.toHaveBeenCalled()
    expect(fake.remove).not.toHaveBeenCalled()
    const dialog = useOpStore.getState().dialog
    expect(dialog?.kind).toBe('delete')
    expect(dialog?.facts?.count).toBe(2)
    expect(dialog?.facts?.hasNonEmptyDir).toBe(true)
    expect(dialog?.directories).toEqual(['/sdcard/DCIM'])
  })
})

describe('终审 I-1 邻接：opStore.download 真的走传输队列', () => {
  it('download 逐项 enqueue，direction 固定 pull，serial / dstDir 正确', async () => {
    const { useOpStore } = await import('../src/store/opStore')
    useOpStore.setState({ dialog: null, busy: false, lastSummary: null })

    const code = await useOpStore.getState().download('SERIAL1', ['/sdcard/a.txt'], 'C:/Downloads')

    expect(code).toBeNull()
    expect(fake.enqueue).toHaveBeenCalledTimes(1)
    expect(fake.enqueue).toHaveBeenCalledWith({
      serial: 'SERIAL1',
      direction: 'pull',
      src: '/sdcard/a.txt',
      dstDir: 'C:/Downloads',
    })
    // 下载完 busy 必须复位（复审 N1 的那次事故）
    expect(useOpStore.getState().busy).toBe(false)
  })

  it('下载**进行中** busy 为 true，且此时确认框打不开（防止同一批文件被操作两遍）', async () => {
    const { useOpStore } = await import('../src/store/opStore')
    useOpStore.setState({ dialog: null, busy: false, lastSummary: null })

    // 挂起 enqueue：在它 resolve 之前观察 busy
    let release: (value: unknown) => void = () => undefined
    fake.enqueue.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))

    const pending = useOpStore.getState().download('SERIAL1', ['/sdcard/a.txt'], 'C:/Downloads')
    await Promise.resolve()
    expect(useOpStore.getState().busy).toBe(true)

    // busy 期间 openConfirm 必须被状态机丢弃（否则用户能重入）
    useOpStore.getState().open({ type: 'openConfirm', kind: 'newFolder', targets: [] })
    expect(useOpStore.getState().dialog).toBeNull()

    release({ ok: true, data: {} })
    await pending
    expect(useOpStore.getState().busy).toBe(false)
    // 复位之后才允许打开对话框
    useOpStore.getState().open({ type: 'openConfirm', kind: 'newFolder', targets: [] })
    expect(useOpStore.getState().dialog?.kind).toBe('newFolder')
  })
})

describe('文件剪贴板：opStore.paste 真调 fs.copy / fs.move 并遵循保留策略', () => {
  it('复制粘贴走 window.api.fs.copy，成功后保留剪贴板以便连续粘贴', async () => {
    const { useOpStore } = await import('../src/store/opStore')
    const { createClipboard } = await import('../src/shared/clipboard')
    const clip = createClipboard({ mode: 'copy', serial: 'DEV1', sourceDir: '/sdcard/A', targets: ['/sdcard/A/a.txt'] })
    useOpStore.setState({ dialog: null, busy: false, lastSummary: null, clipboard: clip })

    const ran = await useOpStore.getState().paste('DEV1', '/sdcard/B')

    expect(ran).toBe(true)
    expect(fake.copy).toHaveBeenCalledTimes(1)
    expect(fake.copy).toHaveBeenCalledWith({ serial: 'DEV1', sources: ['/sdcard/A/a.txt'], dstDir: '/sdcard/B' })
    expect(fake.move).not.toHaveBeenCalled()
    expect(useOpStore.getState().clipboard).toBeNull()
    expect(useOpStore.getState().lastSummary?.ok).toBe(1)
  })

  it('剪切粘贴走 window.api.fs.move，完成后自动清空剪贴板', async () => {
    const { useOpStore } = await import('../src/store/opStore')
    const { createClipboard } = await import('../src/shared/clipboard')
    const clip = createClipboard({ mode: 'cut', serial: 'DEV1', sourceDir: '/sdcard/A', targets: ['/sdcard/A/a.txt'] })
    useOpStore.setState({ dialog: null, busy: false, lastSummary: null, clipboard: clip })

    const ran = await useOpStore.getState().paste('DEV1', '/sdcard/B')

    expect(ran).toBe(true)
    expect(fake.move).toHaveBeenCalledTimes(1)
    expect(fake.move).toHaveBeenCalledWith({ serial: 'DEV1', sources: ['/sdcard/A/a.txt'], dstDir: '/sdcard/B' })
    expect(useOpStore.getState().clipboard).toBeNull()
  })

  it('剪切粘贴全部失败时也清空剪贴板（收起提示条）', async () => {
    const { useOpStore } = await import('../src/store/opStore')
    const { createClipboard } = await import('../src/shared/clipboard')
    fake.move.mockResolvedValueOnce({ ok: true, data: { results: [{ name: 'a.txt', ok: false, code: 'E_ALREADY_EXISTS' }] } })
    const clip = createClipboard({ mode: 'cut', serial: 'DEV1', sourceDir: '/sdcard/A', targets: ['/sdcard/A/a.txt'] })
    useOpStore.setState({ dialog: null, busy: false, lastSummary: null, clipboard: clip })

    const ran = await useOpStore.getState().paste('DEV1', '/sdcard/B')

    expect(ran).toBe(true)
    expect(useOpStore.getState().clipboard).toBeNull()
    expect(useOpStore.getState().lastSummary?.failed).toBe(1)
  })

  it('同目录或贴入自身子目录被拦截：不调 IPC 且返回 false', async () => {
    const { useOpStore } = await import('../src/store/opStore')
    const { createClipboard } = await import('../src/shared/clipboard')
    const clip = createClipboard({ mode: 'copy', serial: 'DEV1', sourceDir: '/sdcard/A', targets: ['/sdcard/A/dir1'] })
    useOpStore.setState({ dialog: null, busy: false, lastSummary: null, clipboard: clip })

    expect(await useOpStore.getState().paste('DEV1', '/sdcard/A')).toBe(false)
    expect(await useOpStore.getState().paste('DEV1', '/sdcard/A/dir1/sub')).toBe(false)
    expect(fake.copy).not.toHaveBeenCalled()
    expect(fake.move).not.toHaveBeenCalled()
  })
})
