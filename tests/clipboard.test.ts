import { describe, it, expect } from 'vitest'
import {
  createClipboard,
  cutNamesInDir,
  keyToClipboardAction,
  pasteGuard,
  shouldClearAfterPaste,
} from '../src/shared/clipboard'

describe('createClipboard：构建剪贴板快照', () => {
  it('空目标列表返回 null（不创建空剪贴板）', () => {
    expect(createClipboard({ mode: 'copy', serial: 'DEV1', sourceDir: '/sdcard', targets: [] })).toBeNull()
  })

  it('从完整路径自动提取显示名（单一事实源）', () => {
    const clip = createClipboard({
      mode: 'copy',
      serial: 'DEV1',
      sourceDir: '/sdcard/TJH',
      targets: ['/sdcard/TJH/DOWNLOAD', '/sdcard/TJH/range_test.kml'],
    })
    expect(clip).toEqual({
      mode: 'copy',
      serial: 'DEV1',
      sourceDir: '/sdcard/TJH',
      targets: ['/sdcard/TJH/DOWNLOAD', '/sdcard/TJH/range_test.kml'],
      names: ['DOWNLOAD', 'range_test.kml'],
    })
  })
})

describe('pasteGuard：能否粘贴到当前目录的唯一判定', () => {
  const sample = createClipboard({
    mode: 'copy',
    serial: 'DEV1',
    sourceDir: '/sdcard/TJH',
    targets: ['/sdcard/TJH/DOWNLOAD', '/sdcard/TJH/a.txt'],
  })!

  it('空剪贴板 → 禁止（empty）', () => {
    expect(pasteGuard(null, { serial: 'DEV1', dstDir: '/sdcard/DCIM', busy: false })).toEqual({
      allowed: false,
      reason: 'empty',
    })
  })

  it('不同设备 → 禁止（otherDevice）', () => {
    expect(pasteGuard(sample, { serial: 'DEV2', dstDir: '/sdcard/DCIM', busy: false })).toEqual({
      allowed: false,
      reason: 'otherDevice',
    })
  })

  it('同目录 → 禁止（sameDir）', () => {
    expect(pasteGuard(sample, { serial: 'DEV1', dstDir: '/sdcard/TJH', busy: false })).toEqual({
      allowed: false,
      reason: 'sameDir',
    })
  })

  it('同目录的存储别名写法（/storage/emulated/0 vs /sdcard）→ 同样判为 sameDir', () => {
    expect(pasteGuard(sample, { serial: 'DEV1', dstDir: '/storage/emulated/0/TJH', busy: false })).toEqual({
      allowed: false,
      reason: 'sameDir',
    })
  })

  it('贴入被选文件夹本身或更深子目录 → 禁止（intoSelf）', () => {
    expect(pasteGuard(sample, { serial: 'DEV1', dstDir: '/sdcard/TJH/DOWNLOAD', busy: false })).toEqual({
      allowed: false,
      reason: 'intoSelf',
    })
    expect(pasteGuard(sample, { serial: 'DEV1', dstDir: '/sdcard/TJH/DOWNLOAD/sub/deep', busy: false })).toEqual({
      allowed: false,
      reason: 'intoSelf',
    })
    expect(pasteGuard(sample, { serial: 'DEV1', dstDir: '/storage/emulated/0/TJH/DOWNLOAD/sub', busy: false })).toEqual({
      allowed: false,
      reason: 'intoSelf',
    })
  })

  it('名字前缀相似但不是同一个文件夹（DOWNLOAD2）→ 允许', () => {
    expect(pasteGuard(sample, { serial: 'DEV1', dstDir: '/sdcard/TJH/DOWNLOAD2', busy: false })).toEqual({
      allowed: true,
    })
  })

  it('不同目录且不忙 → 允许', () => {
    expect(pasteGuard(sample, { serial: 'DEV1', dstDir: '/sdcard/DCIM', busy: false })).toEqual({
      allowed: true,
    })
    expect(pasteGuard(sample, { serial: 'DEV1', dstDir: '/sdcard', busy: false })).toEqual({
      allowed: true,
    })
  })

  it('目标合法但当前正在执行其他操作 → 禁止（busy）', () => {
    expect(pasteGuard(sample, { serial: 'DEV1', dstDir: '/sdcard/DCIM', busy: true })).toEqual({
      allowed: false,
      reason: 'busy',
    })
  })
})

describe('shouldClearAfterPaste：粘贴结束后收起待粘贴提示条', () => {
  it('复制 / 剪切、成功或失败，一律清空剪贴板', () => {
    expect(shouldClearAfterPaste('copy', { ok: 2, failed: 0 })).toBe(true)
    expect(shouldClearAfterPaste('copy', { ok: 0, failed: 2 })).toBe(true)
    expect(shouldClearAfterPaste('cut', { ok: 2, failed: 0 })).toBe(true)
    expect(shouldClearAfterPaste('cut', { ok: 0, failed: 2 })).toBe(true)
  })
})

describe('cutNamesInDir：源目录内的剪切半透明集合', () => {
  const cutClip = createClipboard({
    mode: 'cut',
    serial: 'DEV1',
    sourceDir: '/sdcard/TJH',
    targets: ['/sdcard/TJH/a.txt', '/sdcard/TJH/DOWNLOAD'],
  })!
  const copyClip = createClipboard({
    mode: 'copy',
    serial: 'DEV1',
    sourceDir: '/sdcard/TJH',
    targets: ['/sdcard/TJH/a.txt'],
  })!

  it('剪切且同设备同目录（含别名）→ 返回待移动文件名集合', () => {
    expect([...cutNamesInDir(cutClip, 'DEV1', '/sdcard/TJH')]).toEqual(['a.txt', 'DOWNLOAD'])
    expect([...cutNamesInDir(cutClip, 'DEV1', '/storage/emulated/0/TJH')]).toEqual(['a.txt', 'DOWNLOAD'])
  })

  it('复制态 / 不同设备 / 不同目录 / 空剪贴板 → 空集合', () => {
    expect(cutNamesInDir(copyClip, 'DEV1', '/sdcard/TJH').size).toBe(0)
    expect(cutNamesInDir(cutClip, 'DEV2', '/sdcard/TJH').size).toBe(0)
    expect(cutNamesInDir(cutClip, 'DEV1', '/sdcard/DCIM').size).toBe(0)
    expect(cutNamesInDir(null, 'DEV1', '/sdcard/TJH').size).toBe(0)
  })
})

describe('keyToClipboardAction：Ctrl/Cmd + C / X / V 识别与输入框隔离', () => {
  it('Ctrl/Cmd + c/x/v（含大写）识别为对应动作', () => {
    expect(keyToClipboardAction({ key: 'c', ctrlKey: true })).toEqual({ kind: 'copy' })
    expect(keyToClipboardAction({ key: 'C', metaKey: true })).toEqual({ kind: 'copy' })
    expect(keyToClipboardAction({ key: 'x', ctrlKey: true })).toEqual({ kind: 'cut' })
    expect(keyToClipboardAction({ key: 'X', metaKey: true })).toEqual({ kind: 'cut' })
    expect(keyToClipboardAction({ key: 'v', ctrlKey: true })).toEqual({ kind: 'paste' })
    expect(keyToClipboardAction({ key: 'V', metaKey: true })).toEqual({ kind: 'paste' })
  })

  it('没按 Ctrl/Cmd、或带 Alt/Shift 修饰键 → none', () => {
    expect(keyToClipboardAction({ key: 'c' })).toEqual({ kind: 'none' })
    expect(keyToClipboardAction({ key: 'x' })).toEqual({ kind: 'none' })
    expect(keyToClipboardAction({ key: 'v' })).toEqual({ kind: 'none' })
    expect(keyToClipboardAction({ key: 'c', ctrlKey: true, shiftKey: true })).toEqual({ kind: 'none' })
    expect(keyToClipboardAction({ key: 'v', ctrlKey: true, altKey: true })).toEqual({ kind: 'none' })
  })

  it('焦点在 INPUT / TEXTAREA / contentEditable 中时不拦截', () => {
    expect(keyToClipboardAction({ key: 'c', ctrlKey: true, target: { tagName: 'INPUT' } })).toEqual({ kind: 'none' })
    expect(keyToClipboardAction({ key: 'x', ctrlKey: true, target: { tagName: 'TEXTAREA' } })).toEqual({ kind: 'none' })
    expect(keyToClipboardAction({ key: 'v', ctrlKey: true, target: { tagName: 'DIV', isContentEditable: true } })).toEqual({ kind: 'none' })
  })
})
