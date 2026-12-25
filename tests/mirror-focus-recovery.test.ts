import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  WM_PARENTNOTIFY,
  parseParentNotifyClick,
  pointInRect,
  shouldRefocusEmbedded,
} from '../electron/mirror/focus-guard'
import { isEmbeddedFocused } from '../electron/mirror/embed'

/**
 * 投屏窗口「鼠标能点、键盘无法输入」的回归门禁。
 *
 * 根因：嵌入的 SDL_app 是跨进程 WS_CHILD 子窗口：
 *   1. 拖动窗口 / 转屏时 SW_HIDE 会把 Win32 键盘焦点剥离回宿主/渲染层，SW_SHOW 不会恢复；
 *   2. 点侧边栏按键或顶栏后焦点落到 Chrome_RenderWidgetHostHWND，再点回画面区时
 *      宿主已是前台（不触发 win.on('focus')），而 SDL3 对 WM_LBUTTONDOWN 不会 SetFocus；
 *   3. 首次 show() 或获焦时 Chromium 可能异步抢回焦点。
 *
 * 修法：
 *   - 监听 WM_PARENTNOTIFY，点中画面区时立刻交回焦点；
 *   - 所有 showEmbedded 之后及 revealOnce 之后补交焦点；
 *   - onHostFocus 补一次短延迟复核，防 Chromium 异步抢焦；
 *   - 500ms watchdog 用 GetGUIThreadInfo 读事实（isEmbeddedFocused），丢失则自动恢复。
 */

const root = path.resolve(import.meta.dirname, '..')
const embedSource = readFileSync(path.join(root, 'electron/mirror/embed.ts'), 'utf8')
const windowSource = readFileSync(path.join(root, 'electron/mirror/window.ts'), 'utf8')

function buf16(value: number): Buffer {
  const b = Buffer.alloc(8)
  b.writeUInt16LE(value & 0xffff, 0)
  return b
}

function bufPoint(x: number, y: number): Buffer {
  const b = Buffer.alloc(8)
  b.writeInt16LE(x, 0)
  b.writeInt16LE(y, 2)
  return b
}

describe('focus-guard 纯函数：WM_PARENTNOTIFY 解析与自愈判定', () => {
  it('WM_PARENTNOTIFY 为 winuser.h 原值 0x0210', () => {
    expect(WM_PARENTNOTIFY).toBe(0x0210)
  })

  it('识别鼠标按下事件并解析客户端坐标（含负数保护）', () => {
    expect(parseParentNotifyClick(buf16(0x0201), bufPoint(120, 340))).toEqual({ x: 120, y: 340 })
    expect(parseParentNotifyClick(buf16(0x0204), bufPoint(50, 80))).toEqual({ x: 50, y: 80 })
    expect(parseParentNotifyClick(buf16(0x0207), bufPoint(10, 20))).toEqual({ x: 10, y: 20 })
    expect(parseParentNotifyClick(buf16(0x020b), bufPoint(30, 40))).toEqual({ x: 30, y: 40 })
    expect(parseParentNotifyClick(buf16(0x0246), bufPoint(15, 25))).toEqual({ x: 15, y: 25 })
  })

  it('忽略非点击通知（如 WM_CREATE / WM_DESTROY）与截断缓冲', () => {
    expect(parseParentNotifyClick(buf16(0x0001), bufPoint(10, 10))).toBeNull()
    expect(parseParentNotifyClick(buf16(0x0002), bufPoint(10, 10))).toBeNull()
    expect(parseParentNotifyClick(Buffer.alloc(1), bufPoint(10, 10))).toBeNull()
    expect(parseParentNotifyClick(buf16(0x0201), Buffer.alloc(2))).toBeNull()
  })

  it('pointInRect 只命中画面区，点顶栏或右侧栏不误判', () => {
    const stage = { x: 0, y: 36, width: 387, height: 859 }
    expect(pointInRect({ x: 200, y: 400 }, stage)).toBe(true)
    // 顶栏（y < 36）
    expect(pointInRect({ x: 200, y: 18 }, stage)).toBe(false)
    // 右侧边栏（x >= 387）
    expect(pointInRect({ x: 400, y: 400 }, stage)).toBe(false)
    // 退化空矩形
    expect(pointInRect({ x: 0, y: 0 }, { x: 0, y: 0, width: 0, height: 0 })).toBe(false)
  })

  it('shouldRefocusEmbedded：仅在宿主激活、子窗口可见、未处于隐藏过渡且焦点不在子窗口时补交', () => {
    expect(
      shouldRefocusEmbedded({
        hostFocused: true,
        embeddedVisible: true,
        embeddedFocused: false,
        hiddenByTransition: false,
      }),
    ).toBe(true)
    // 已经在子窗口上：不重复抢
    expect(
      shouldRefocusEmbedded({
        hostFocused: true,
        embeddedVisible: true,
        embeddedFocused: true,
        hiddenByTransition: false,
      }),
    ).toBe(false)
    // 宿主没激活（用户在别的软件打字）：绝不抢前台焦点
    expect(
      shouldRefocusEmbedded({
        hostFocused: false,
        embeddedVisible: true,
        embeddedFocused: false,
        hiddenByTransition: false,
      }),
    ).toBe(false)
    // 拖拽/转屏藏起期间不抢
    expect(
      shouldRefocusEmbedded({
        hostFocused: true,
        embeddedVisible: true,
        embeddedFocused: false,
        hiddenByTransition: true,
      }),
    ).toBe(false)
    // 子窗口不可见时不抢
    expect(
      shouldRefocusEmbedded({
        hostFocused: true,
        embeddedVisible: false,
        embeddedFocused: false,
        hiddenByTransition: false,
      }),
    ).toBe(false)
  })
})

describe('isEmbeddedFocused：入参护栏（不能抛）', () => {
  it('句柄 0 返回 false', () => {
    expect(isEmbeddedFocused(0)).toBe(false)
  })

  it('不存在的句柄返回 false 而不是抛错', () => {
    expect(isEmbeddedFocused(0x7ffffff0)).toBe(false)
  })
})

describe('主进程接线：拖拽/转屏恢复、点击画面区、获焦复核与看门狗都恢复焦点', () => {
  it('embed.ts 绑定 GetGUIThreadInfo 并导出 isEmbeddedFocused', () => {
    expect(embedSource).toContain('GetGUIThreadInfo')
    expect(embedSource).toContain('export function isEmbeddedFocused(')
  })

  it('window.ts 挂接 WM_PARENTNOTIFY 并在 cleanup 摘除', () => {
    expect(windowSource).toContain('win.hookWindowMessage(WM_PARENTNOTIFY,')
    expect(windowSource).toContain('win.unhookWindowMessage(WM_PARENTNOTIFY)')
  })

  it('window.ts 在 onExitSizeMove、revealVideo、disarmRotation 显示子窗口后交回焦点', () => {
    const exitIdx = windowSource.indexOf('const onExitSizeMove = (): void => {')
    const hookIdx = windowSource.indexOf('win.hookWindowMessage(WM_ENTERSIZEMOVE', exitIdx)
    expect(windowSource.slice(exitIdx, hookIdx)).toContain('focusEmbeddedIfHostFocused()')

    const revealIdx = windowSource.indexOf('const revealVideo = (): void => {')
    const revealEnd = windowSource.indexOf('const resizeThenReveal', revealIdx)
    expect(windowSource.slice(revealIdx, revealEnd)).toContain('focusEmbeddedIfHostFocused()')

    const disarmIdx = windowSource.indexOf('entry.disarmRotation = (): void => {')
    const disarmEnd = windowSource.indexOf('entry.cleanup.push', disarmIdx)
    expect(windowSource.slice(disarmIdx, disarmEnd)).toContain('focusEmbeddedIfHostFocused()')
  })

  it('window.ts 在 watchdog 里检查 isEmbeddedFocused 并在丢失时补交焦点', () => {
    const watchdogIdx = windowSource.indexOf('const watchdog = setInterval(() => {')
    const watchdogEnd = windowSource.indexOf('}, ZORDER_WATCHDOG_MS)', watchdogIdx)
    const body = windowSource.slice(watchdogIdx, watchdogEnd)
    expect(body).toContain('isEmbeddedFocused(childHwnd)')
    expect(body).toContain('shouldRefocusEmbedded(')
    expect(body).toContain('focusEmbedded(childHwnd)')
  })
})

const sdlPath = path.join(root, 'resources', 'scrcpy', 'SDL3.dll')

describe.skipIf(process.platform !== 'win32' || !existsSync(sdlPath))(
  '真 SDL3.dll 实证：isEmbeddedFocused 能准确识别焦点是否在子窗口上',
  () => {
    it('SetFocus 到子窗口返回 true，SW_HIDE 剥离焦点后返回 false', () => {
      const require = createRequire(import.meta.url)
      const koffi = require('koffi') as {
        load: (name: string) => { func: (def: string) => (...args: never[]) => unknown }
        address: (ptr: unknown) => bigint | number
      }
      const user32 = koffi.load('user32.dll')
      const sdl = koffi.load(sdlPath)
      const SetParent = user32.func('void *__stdcall SetParent(void *child, void *parent)') as (
        c: unknown, p: unknown,
      ) => unknown
      const GetWindowLongPtrW = user32.func('intptr __stdcall GetWindowLongPtrW(void *hwnd, int index)') as (
        h: unknown, i: number,
      ) => number
      const SetWindowLongPtrW = user32.func('intptr __stdcall SetWindowLongPtrW(void *hwnd, int index, intptr value)') as (
        h: unknown, i: number, v: number,
      ) => number
      const SetFocus = user32.func('void *__stdcall SetFocus(void *hwnd)') as (h: unknown) => unknown
      const ShowWindow = user32.func('bool __stdcall ShowWindow(void *hwnd, int cmd)') as (h: unknown, c: number) => boolean
      const SDL_Init = sdl.func('bool SDL_Init(uint32_t flags)') as (f: number) => boolean
      const SDL_Quit = sdl.func('void SDL_Quit()') as () => void
      const SDL_CreateWindow = sdl.func('void *SDL_CreateWindow(str title, int w, int h, uint64_t flags)') as (
        t: string, w: number, h: number, f: number,
      ) => unknown
      const SDL_DestroyWindow = sdl.func('void SDL_DestroyWindow(void *win)') as (w: unknown) => void
      const SDL_GetWindowProperties = sdl.func('uint32_t SDL_GetWindowProperties(void *win)') as (w: unknown) => number
      const SDL_GetPointerProperty = sdl.func('void *SDL_GetPointerProperty(uint32_t props, str name, void *def)') as (
        p: number, n: string, d: unknown,
      ) => unknown
      const SDL_SetWindowPosition = sdl.func('bool SDL_SetWindowPosition(void *win, int x, int y)') as (
        w: unknown, x: number, y: number,
      ) => boolean
      const SDL_ShowWindow = sdl.func('bool SDL_ShowWindow(void *win)') as (w: unknown) => boolean
      const SDL_PumpEvents = sdl.func('void SDL_PumpEvents()') as () => void

      expect(SDL_Init(0x20)).toBe(true)
      const host = SDL_CreateWindow('adbfm-focus-host', 200, 200, 0x10)
      const child = SDL_CreateWindow('adbfm-focus-child', 120, 120, 0x10)
      try {
        SDL_SetWindowPosition(host, -32000, -32000)
        SDL_SetWindowPosition(child, -32000, -32000)
        SDL_ShowWindow(host)
        SDL_ShowWindow(child)
        SDL_PumpEvents()
        const hostPtr = SDL_GetPointerProperty(SDL_GetWindowProperties(host), 'SDL.window.win32.hwnd', null)
        const childPtr = SDL_GetPointerProperty(SDL_GetWindowProperties(child), 'SDL.window.win32.hwnd', null)
        const childHwnd = Number(koffi.address(childPtr))

        const style = Number(GetWindowLongPtrW(childPtr, -16))
        SetWindowLongPtrW(childPtr, -16, (style | 0x40000000) & ~0x80000000 & ~0x00c00000 & ~0x00040000)
        SetParent(childPtr, hostPtr)
        ShowWindow(childPtr, 5)
        SDL_PumpEvents()

        SetFocus(hostPtr)
        expect(isEmbeddedFocused(childHwnd)).toBe(false)

        SetFocus(childPtr)
        expect(isEmbeddedFocused(childHwnd)).toBe(true)

        // SW_HIDE 会把焦点剥离回宿主，SW_SHOW 后依然不会自动回到子窗口
        ShowWindow(childPtr, 0)
        expect(isEmbeddedFocused(childHwnd)).toBe(false)
        ShowWindow(childPtr, 5)
        expect(isEmbeddedFocused(childHwnd)).toBe(false)
      } finally {
        SDL_DestroyWindow(child)
        SDL_DestroyWindow(host)
        SDL_Quit()
      }
    })
  },
)
