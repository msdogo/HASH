import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  MODIFIER_KEYS,
  WM_KEYUP,
  isKeyPhysicallyDown,
  keyUpLParam,
  modifierKeyUpsToPost,
} from '../electron/mirror/stuck-modifiers'
import { releaseStuckModifiers } from '../electron/mirror/embed'

/**
 * 投屏画面左键长按无法滑动 + 设置页上下滑动反向 —— 修饰键卡死回归门禁。
 *
 * 根因：SDL_app 被 SetParent 嵌入成 WS_CHILD 后永远收不到 WM_ACTIVATE，
 * 而 SDL3 对 WM_KILLFOCUS / WM_SETFOCUS 均不会重置 modstate，也不对
 * Ctrl / Alt 做异步状态轮询自愈。一旦在投屏窗口获焦时触发切焦快捷键
 * （Alt+Tab、Ctrl+Alt+A 截图等），WM_KEYUP 落到新窗口，SDL3 的
 * LCTRL / LALT 永久卡死为按下。此后每次左键拖动都会被 scrcpy 当成
 * Ctrl+拖动（双指捏合缩放 vfinger），桌面出现第二个对称触点滑不动，
 * 设置页 RecyclerView 切到反向移动的第二个触点导致上下滑动相反。
 */

const root = path.resolve(import.meta.dirname, '..')
const embedSource = readFileSync(path.join(root, 'electron/mirror/embed.ts'), 'utf8')
const windowSource = readFileSync(path.join(root, 'electron/mirror/window.ts'), 'utf8')

describe('stuck-modifiers 纯函数：WM_KEYUP 载荷与物理状态判定', () => {
  it('WM_KEYUP 为 winuser.h 原值 0x0101', () => {
    expect(WM_KEYUP).toBe(0x0101)
  })

  it('keyUpLParam 按 Win32 规范编码扫描码、扩展位与松键标志', () => {
    // Left Ctrl: scan 0x1d, extended=false -> 0xc01d0001
    expect(keyUpLParam(0x1d, false)).toBe(0xc01d0001)
    // Right Ctrl: scan 0x1d, extended=true -> 0xc11d0001
    expect(keyUpLParam(0x1d, true)).toBe(0xc11d0001)
    // Left Alt: scan 0x38, extended=false -> 0xc0380001
    expect(keyUpLParam(0x38, false)).toBe(0xc0380001)
    // Right Alt: scan 0x38, extended=true -> 0xc1380001
    expect(keyUpLParam(0x38, true)).toBe(0xc1380001)
  })

  it('isKeyPhysicallyDown 只认最高位 0x8000（兼容有符号 int16 返回值）', () => {
    expect(isKeyPhysicallyDown(0)).toBe(false)
    // 最低位 0x0001 表示“上次查询后按过”，并非此刻按着，绝不能当成按下
    expect(isKeyPhysicallyDown(0x0001)).toBe(false)
    expect(isKeyPhysicallyDown(0x8000)).toBe(true)
    expect(isKeyPhysicallyDown(-32768)).toBe(true)
    expect(isKeyPhysicallyDown(-32767)).toBe(true)
  })

  it('覆盖左右 Ctrl / Alt / Shift 六个修饰键', () => {
    const names = MODIFIER_KEYS.map((k) => k.name)
    expect(names).toEqual(['LCTRL', 'RCTRL', 'LALT', 'RALT', 'LSHIFT', 'RSHIFT'])
  })

  it('物理上未按下的修饰键全部生成 WM_KEYUP', () => {
    const posts = modifierKeyUpsToPost(() => 0)
    expect(posts).toHaveLength(6)
    expect(posts[0]).toEqual({ vk: 0x11, lParam: 0xc01d0001 })
    expect(posts[1]).toEqual({ vk: 0x11, lParam: 0xc11d0001 })
    expect(posts[2]).toEqual({ vk: 0x12, lParam: 0xc0380001 })
    expect(posts[3]).toEqual({ vk: 0x12, lParam: 0xc1380001 })
  })

  it('物理上正按着 Left Ctrl 时跳过它，不打断正常的 Ctrl+拖动缩放和 Ctrl+C/V', () => {
    const posts = modifierKeyUpsToPost((vk) => (vk === 0xa2 ? -32768 : 0))
    expect(posts).toHaveLength(5)
    expect(posts.some((p) => p.vk === 0x11 && p.lParam === 0xc01d0001)).toBe(false)
    // Right Ctrl 仍应被释放
    expect(posts.some((p) => p.vk === 0x11 && p.lParam === 0xc11d0001)).toBe(true)
  })

  it('force=true（窗口失焦瞬间）无条件释放全部修饰键，兜住 Alt+Tab 切走时 Alt 仍按着的场景', () => {
    const posts = modifierKeyUpsToPost(() => -32768, { force: true })
    expect(posts).toHaveLength(6)
  })
})

describe('releaseStuckModifiers：入参护栏（不能抛）', () => {
  it('句柄 0 返回 0，不加载 koffi', () => {
    expect(releaseStuckModifiers(0)).toBe(0)
  })

  it('不存在的句柄返回 0 而不是抛错', () => {
    expect(releaseStuckModifiers(0x7ffffff0)).toBe(0)
  })
})

describe('主进程接线：失焦、获焦、拖拽和看门狗都要清理卡死修饰键', () => {
  it('embed.ts 绑定 GetAsyncKeyState 和 PostMessageW，且不再保留误判的平板手势逻辑', () => {
    expect(embedSource).toContain('GetAsyncKeyState')
    expect(embedSource).toContain('PostMessageW')
    expect(embedSource).not.toContain('MicrosoftTabletPenServiceProperty')
    expect(embedSource).not.toContain('UnregisterTouchWindow')
  })

  it('window.ts 在 blur 时无条件释放（force: true）并在 cleanup 摘除监听', () => {
    expect(windowSource).toContain("win.on('blur', onHostBlur)")
    expect(windowSource).toContain("win.off('blur', onHostBlur)")
    expect(windowSource).toContain('releaseStuckModifiers(childHwnd, { force: true })')
  })

  it('window.ts 在 focus、拖拽进出与看门狗里均调用 releaseStuckModifiers(childHwnd)', () => {
    const focusIdx = windowSource.indexOf('const onHostFocus = (): void => {')
    expect(focusIdx).toBeGreaterThan(-1)
    const focusBody = windowSource.slice(focusIdx, windowSource.indexOf('win.on(\'focus\'', focusIdx))
    expect(focusBody).toContain('releaseStuckModifiers(childHwnd)')

    const enterIdx = windowSource.indexOf('const onEnterSizeMove = (): void => {')
    const exitIdx = windowSource.indexOf('const onExitSizeMove = (): void => {')
    const hookIdx = windowSource.indexOf('win.hookWindowMessage(WM_ENTERSIZEMOVE', exitIdx)
    expect(windowSource.slice(enterIdx, exitIdx)).toContain('releaseStuckModifiers(childHwnd)')
    expect(windowSource.slice(exitIdx, hookIdx)).toContain('releaseStuckModifiers(childHwnd)')

    const watchdogIdx = windowSource.indexOf('const watchdog = setInterval(() => {')
    const watchdogEnd = windowSource.indexOf('}, ZORDER_WATCHDOG_MS)', watchdogIdx)
    expect(windowSource.slice(watchdogIdx, watchdogEnd)).toContain('releaseStuckModifiers(childHwnd)')
  })
})

const sdlPath = path.join(root, 'resources', 'scrcpy', 'SDL3.dll')

describe.skipIf(process.platform !== 'win32' || !existsSync(sdlPath))(
  '真 SDL3.dll 实证：releaseStuckModifiers 真的清掉卡死的 LCTRL/LALT 且幂等',
  () => {
    it('卡死的 Left Ctrl + Left Alt 经 releaseStuckModifiers 后 modstate 归零，再次调用不产生多余事件', () => {
      const require = createRequire(import.meta.url)
      const koffi = require('koffi') as {
        load: (name: string) => { func: (def: string) => (...args: never[]) => unknown }
        address: (ptr: unknown) => bigint | number
      }
      const user32 = koffi.load('user32.dll')
      const sdl = koffi.load(sdlPath)
      const SendMessageW = user32.func('intptr __stdcall SendMessageW(void *hwnd, uint32_t msg, uintptr wParam, intptr lParam)') as (
        hwnd: unknown, msg: number, wParam: number, lParam: number,
      ) => number
      const SDL_Init = sdl.func('bool SDL_Init(uint32_t flags)') as (flags: number) => boolean
      const SDL_Quit = sdl.func('void SDL_Quit()') as () => void
      const SDL_CreateWindow = sdl.func('void *SDL_CreateWindow(str title, int w, int h, uint64_t flags)') as (
        title: string, w: number, h: number, flags: number,
      ) => unknown
      const SDL_DestroyWindow = sdl.func('void SDL_DestroyWindow(void *win)') as (win: unknown) => void
      const SDL_GetWindowProperties = sdl.func('uint32_t SDL_GetWindowProperties(void *win)') as (win: unknown) => number
      const SDL_GetPointerProperty = sdl.func('void *SDL_GetPointerProperty(uint32_t props, str name, void *def)') as (
        props: number, name: string, def: unknown,
      ) => unknown
      const SDL_SetWindowPosition = sdl.func('bool SDL_SetWindowPosition(void *win, int x, int y)') as (
        win: unknown, x: number, y: number,
      ) => boolean
      const SDL_ShowWindow = sdl.func('bool SDL_ShowWindow(void *win)') as (win: unknown) => boolean
      const SDL_PollEvent = sdl.func('bool SDL_PollEvent(_Out_ uint8_t *ev)') as (ev: Buffer) => boolean
      const SDL_GetModState = sdl.func('uint16_t SDL_GetModState()') as () => number

      const drainKeyEvents = (): number => {
        const ev = Buffer.alloc(128)
        let count = 0
        while (SDL_PollEvent(ev)) {
          const type = ev.readUInt32LE(0)
          if (type === 0x300 || type === 0x301) count += 1
        }
        return count
      }

      const KMOD_CTRL_ALT = 0x0040 | 0x0080 | 0x0100 | 0x0200
      expect(SDL_Init(0x20)).toBe(true)
      const win = SDL_CreateWindow('adbfm-stuck-mod-test', 120, 120, 0x10)
      try {
        SDL_SetWindowPosition(win, -32000, -32000)
        SDL_ShowWindow(win)
        drainKeyEvents()
        const hwndPtr = SDL_GetPointerProperty(SDL_GetWindowProperties(win), 'SDL.window.win32.hwnd', null)
        const hwnd = Number(koffi.address(hwndPtr))
        expect(hwnd).toBeGreaterThan(0)

        // 模拟切走焦点前按下了 Left Ctrl + Left Alt，随后焦点丢失、WM_KEYUP 没送到
        SendMessageW(hwndPtr, 0x0100, 0x11, 0x001d0001)
        SendMessageW(hwndPtr, 0x0104, 0x12, 0x20380001)
        drainKeyEvents()
        expect(SDL_GetModState() & KMOD_CTRL_ALT).toBe(0x0040 | 0x0100)

        // 调用生产函数释放卡死的修饰键
        const posted = releaseStuckModifiers(hwnd, { force: true })
        expect(posted).toBe(6)
        const clearedEvents = drainKeyEvents()
        expect(clearedEvents).toBe(2) // 只补发卡死的 LCTRL + LALT 两条 KEY_UP
        expect(SDL_GetModState() & KMOD_CTRL_ALT).toBe(0)

        // 再次调用必须完全静默（0 条 SDL 键盘事件）
        releaseStuckModifiers(hwnd, { force: true })
        expect(drainKeyEvents()).toBe(0)
      } finally {
        SDL_DestroyWindow(win)
        SDL_Quit()
      }
    })
  },
)
