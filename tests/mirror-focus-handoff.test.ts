import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/*
 * 「嵌入后把键盘焦点交给 scrcpy」的源码门禁。
 *
 * ===== 缺陷现场 =====
 * 0.11.1 装了以后用户实测：投屏里「电脑复制 → 手机粘贴」和「手机复制 → 电脑粘贴」
 * 两个方向都完全没反应。根因不是剪贴板参数（参数是对的，独立跑 scrcpy 双向都正常），
 * 而是 SetParent 嵌入之后键盘焦点一直留在 Chromium 的 Chrome_RenderWidgetHostHWND 上，
 * Ctrl+V / Ctrl+C / Ctrl+A 全被渲染层吃掉，scrcpy 一个键也收不到。
 *
 * 对照实验（WinForms 宿主 + SetParent 嵌入 scrcpy）：
 *   - 只激活宿主 + 点画面区 → GetFocus() 仍是宿主线程窗口，Ctrl+V 无效果；
 *   - AttachThreadInput + SetFocus(child) → GetFocus() == child，Ctrl+V 真的进设备。
 *
 * ===== 为什么是源码静态门禁 =====
 * 要观测的行为发生在主进程的真实 Win32 调用上（AttachThreadInput / SetFocus），
 * 本工程 environment: node、没有给 electron / koffi 做 mock，无法在单测里跑真窗口，
 * 所以沿用 tests/mirror-reset-restore.test.ts 的同类手法：锁住「容易被后续重构改掉」的几行。
 * 算法本身没有可纯函数化的部分，Win32 语义由真机验收负责。
 */

const root = path.resolve(import.meta.dirname, '..')
const embed = readFileSync(path.join(root, 'electron/mirror/embed.ts'), 'utf8')
const windowSource = readFileSync(path.join(root, 'electron/mirror/window.ts'), 'utf8')

/** focusEmbedded 的函数体（到下一个顶层 export 之前）。 */
const fnStart = embed.indexOf('export function focusEmbedded(')
const fnBlock = fnStart < 0 ? '' : embed.slice(fnStart, embed.indexOf('\n}\n', fnStart) + 3)

describe('focusEmbedded：跨线程把焦点交给 scrcpy 子窗口', () => {
  it('导出 focusEmbedded 且返回 boolean', () => {
    expect(embed).toContain('export function focusEmbedded(childHwnd: number): boolean')
  })

  it('hwnd 为 0 时直接返回 false（不碰 Win32）', () => {
    expect(fnBlock).toContain('if (childHwnd === 0) return false')
  })

  it('调用前先用 IsWindow 校验窗口还活着', () => {
    expect(fnBlock).toContain('if (!l.IsWindow(childHwnd)) return false')
  })

  it('先取自己线程 id 与目标窗口的线程 id', () => {
    expect(fnBlock).toContain('const self = l.GetCurrentThreadId()')
    expect(fnBlock).toContain('const target = l.GetWindowThreadProcessId(childHwnd, pid)')
  })

  it('跨线程时 AttachThreadInput 之后才 SetFocus，并在 finally 里 detach', () => {
    /*
     * 三条缺一不可：
     *   1. 不 attach 直接 SetFocus → 跨线程无效（返回 0），缺陷原样复发；
     *   2. attach 了但没 SetFocus → 焦点仍在渲染层；
     *   3. attach 了不 detach → 两个线程输入队列长期绑在一起，会互相拖累响应。
     */
    expect(fnBlock).toContain('l.AttachThreadInput(self, target, true)')
    expect(fnBlock).toContain('l.SetFocus(childHwnd)')
    expect(fnBlock).toContain('l.AttachThreadInput(self, target, false)')
    const attachAt = fnBlock.indexOf('l.AttachThreadInput(self, target, true)')
    const focusAt = fnBlock.indexOf('l.SetFocus(childHwnd)', attachAt)
    const detachAt = fnBlock.indexOf('l.AttachThreadInput(self, target, false)', focusAt)
    expect(attachAt).toBeGreaterThan(-1)
    expect(focusAt).toBeGreaterThan(attachAt)
    expect(detachAt).toBeGreaterThan(focusAt)
    expect(fnBlock).toContain('finally')
  })

  it('用 GetFocus 的事实验收，而不是信任 SetFocus 的返回值', () => {
    expect(fnBlock).toContain('return l.address(l.GetFocus()) === childHwnd')
  })

  it('Win32 绑定齐全（AttachThreadInput / SetFocus / GetFocus / GetWindowThreadProcessId / GetCurrentThreadId）', () => {
    expect(embed).toContain('void *__stdcall SetFocus(void *hwnd)')
    expect(embed).toContain('void *__stdcall GetFocus()')
    expect(embed).toContain('bool __stdcall AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, bool fAttach)')
    expect(embed).toContain('uint32_t __stdcall GetWindowThreadProcessId(void *hwnd, _Out_ uint32_t *pid)')
    expect(embed).toContain('uint32_t __stdcall GetCurrentThreadId()')
  })
})

describe('投屏窗口：嵌入后与每次激活都把焦点交给 scrcpy', () => {
  it('window.ts 引入了 focusEmbedded', () => {
    expect(windowSource).toContain('  focusEmbedded,')
  })

  it('嵌入成功后立刻调用一次', () => {
    const childAt = windowSource.indexOf('const childHwnd = result.window.childHwnd')
    const callAt = windowSource.indexOf('focusEmbedded(childHwnd)', childAt)
    expect(childAt).toBeGreaterThan(-1)
    expect(callAt).toBeGreaterThan(childAt)
  })

  it("监听宿主 'focus' 事件并注册到 cleanup", () => {
    /*
     * 只在嵌入那一刻交一次是不够的：用户切走再切回来（win.focus() / 任务栏 / Alt+Tab）时
     * Windows 会把焦点还给宿主，Chromium 随即又把它放到渲染子窗口上。
     */
    expect(windowSource).toContain("win.on('focus', onHostFocus)")
    expect(windowSource).toContain("entry.cleanup.push(() => { win.off('focus', onHostFocus) })")
  })

  it('focus 回调里先判窗口是否已销毁', () => {
    const onAt = windowSource.indexOf('const onHostFocus = (): void => {')
    const block = onAt < 0 ? '' : windowSource.slice(onAt, onAt + 200)
    expect(block).toContain('if (win.isDestroyed()) return')
    expect(block).toContain('focusEmbedded(childHwnd)')
  })
})
