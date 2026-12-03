import { describe, it, expect, vi } from 'vitest'
import { makePrepareDelete, planLocalDelete } from '../src/shared/delete-flow'
import { EMPTY_OP_STATE, canConfirm, opReducer, type OpAction, type OpFacts, type OpState } from '../src/shared/op-view'
import { E_PROTECTED_PATH } from '../src/shared/errors'

describe('删除确认用当前列表，不再上设备', () => {
  it('文件只计入数量，目录让确认框带上「里面会一起删」', () => {
    const plan = planLocalDelete([
      { path: '/sdcard/a.txt', isDir: false },
      { path: '/sdcard/照片', isDir: true },
    ])
    expect(plan.facts.count).toBe(2)
    expect(plan.facts.hasNonEmptyDir).toBe(true)
    expect(plan.facts.blocked).toEqual([])
    expect(plan.directories).toEqual(['/sdcard/照片'])
    expect(plan.targets).toEqual(['/sdcard/a.txt', '/sdcard/照片'])
  })

  it('全是文件时不提示文件夹', () => {
    const plan = planLocalDelete([{ path: '/sdcard/a.txt', isDir: false }])
    expect(plan.facts.hasNonEmptyDir).toBe(false)
    expect(plan.directories).toEqual([])
  })

  it('受保护路径不计入将删除的数量，也不进 directories', () => {
    const plan = planLocalDelete([
      { path: '/sdcard', isDir: true },
      { path: '/sdcard/a.txt', isDir: false },
    ])
    expect(plan.facts.count).toBe(1)
    expect(plan.facts.names).toEqual(['a.txt'])
    expect(plan.facts.blocked).toEqual([{ name: 'sdcard', ok: false, code: E_PROTECTED_PATH }])
    expect(plan.directories).toEqual([])
    expect(plan.targets).toEqual(['/sdcard', '/sdcard/a.txt'])
  })

  it('打开确认框恰好一次，目录名单一起交给对话框', () => {
    let state: OpState = { ...EMPTY_OP_STATE }
    const openConfirm = vi.fn((facts: OpFacts, targets: string[], directories: string[]) => {
      state = opReducer(state, { type: 'openConfirm', kind: 'delete', targets, facts, directories } as OpAction)
    })
    const prepareDelete = makePrepareDelete({ openConfirm })
    expect(prepareDelete([
      { path: '/sdcard/a.txt', isDir: false },
      { path: '/sdcard/DCIM', isDir: true },
    ])).toBeNull()
    expect(openConfirm).toHaveBeenCalledTimes(1)
    expect(state.dialog?.facts?.count).toBe(2)
    expect(state.dialog?.directories).toEqual(['/sdcard/DCIM'])
    expect(canConfirm(state)).toBe(true)
  })

  it('只选了受保护路径时框仍打开，但确认按钮不可用', () => {
    let state: OpState = { ...EMPTY_OP_STATE }
    const prepareDelete = makePrepareDelete({
      openConfirm: (facts, targets, directories) => {
        state = opReducer(state, { type: 'openConfirm', kind: 'delete', targets, facts, directories })
      },
    })
    prepareDelete([{ path: '/sdcard', isDir: true }])
    expect(state.dialog?.facts?.count).toBe(0)
    expect(canConfirm(state)).toBe(false)
  })
})
