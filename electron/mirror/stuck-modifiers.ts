/**
 * 嵌入 scrcpy 子窗口的修饰键卡死清理逻辑（纯函数）。
 *
 * ===== 为什么会卡死（实机内存 + SDL3.dll 实证）=====
 * scrcpy 的 SDL_app 被 SetParent 嵌入成 WS_CHILD 后，按 Win32 规范它永远不会收到
 * WM_ACTIVATE（只发给顶层宿主窗口）。SDL3 的 WIN_WindowProc 仅在 WM_ACTIVATE
 * 失活时调用 SDL_ResetKeyboard()，对 WM_KILLFOCUS / WM_SETFOCUS 均不清空
 * modstate，也不对 Ctrl / Alt 做异步轮询自愈。
 *
 * 一旦投屏窗口有焦点时触发任何会切走焦点的快捷键（Alt+Tab、Ctrl+Alt+A 截图、
 * Ctrl+Tab、或按住 Ctrl 点到窗口外/侧边栏），WM_KEYDOWN 送给了 SDL_app，
 * 松手时的 WM_KEYUP 却落到了新窗口，SDL3 的 LCTRL / LALT 就永久卡死为按下。
 *
 * 后果：此后每次左键拖动都会被 scrcpy 识别成 Ctrl+拖动（双指捏合缩放 vfinger），
 * 在屏幕中心对称位置注入第二根反向移动的虚拟手指 —— 桌面滑不动、多出一个触点，
 * 设置页 RecyclerView 切到第二根手指后上下滑动完全相反。
 *
 * 修法：向子窗口补发 WM_KEYUP。SDL3 实测验证：
 *   - 若该键确实卡死：精确清除 keystate 与 modstate，并补发缺失的 KEY_UP；
 *   - 若该键本来未按下：SDL3 内部直接丢弃，产生 0 条 SDL_Event，完全幂等。
 */

/** Win32 松键消息号（winuser.h 原值）。不用 WM_SYSKEYUP，避免触发菜单循环。 */
export const WM_KEYUP = 0x0101

/** GetAsyncKeyState 返回值的最高位：1 表示该键此刻在物理键盘上正按着。 */
export const KEY_DOWN_MASK = 0x8000

export interface ModifierKeySpec {
  name: 'LCTRL' | 'RCTRL' | 'LALT' | 'RALT' | 'LSHIFT' | 'RSHIFT'
  /** 查物理键盘是否按着用的左右区分虚拟键码（GetAsyncKeyState）。 */
  asyncVk: number
  /** 发 WM_KEYUP 给 SDL3 用的虚拟键码（与 Win32 实际投递的 wParam 一致）。 */
  vk: number
  /** OEM 扫描码（放进 lParam 的 16..23 位）。 */
  scanCode: number
  /** 是否扩展键（右 Ctrl / 右 Alt 的 24 位必须为 1，SDL3 靠它区分左右）。 */
  extended: boolean
}

/**
 * 所有需要清理的修饰键（左右 Ctrl / Alt / Shift）。
 *
 * Ctrl 触发 scrcpy 的双指捏合缩放，Shift 触发双指垂直/水平平移，
 * Alt 是默认 --shortcut-mod（卡死后单按键会被吞成 scrcpy 快捷键）。
 */
export const MODIFIER_KEYS: readonly ModifierKeySpec[] = [
  { name: 'LCTRL', asyncVk: 0xa2, vk: 0x11, scanCode: 0x1d, extended: false },
  { name: 'RCTRL', asyncVk: 0xa3, vk: 0x11, scanCode: 0x1d, extended: true },
  { name: 'LALT', asyncVk: 0xa4, vk: 0x12, scanCode: 0x38, extended: false },
  { name: 'RALT', asyncVk: 0xa5, vk: 0x12, scanCode: 0x38, extended: true },
  { name: 'LSHIFT', asyncVk: 0xa0, vk: 0x10, scanCode: 0x2a, extended: false },
  { name: 'RSHIFT', asyncVk: 0xa1, vk: 0x10, scanCode: 0x36, extended: false },
]

/**
 * 拼装 Win32 WM_KEYUP 的 lParam（无符号 32 位）：
 *   - bits 0..15:  repeat count = 1
 *   - bits 16..23: scanCode
 *   - bit  24:     extended key flag
 *   - bits 30..31: previous key state (1) + transition state (1) = 0xC0000000
 */
export function keyUpLParam(scanCode: number, extended: boolean): number {
  return (1 | ((scanCode & 0xff) << 16) | (extended ? 0x01000000 : 0) | 0xc0000000) >>> 0
}

/** GetAsyncKeyState 返回值是否表示物理键盘此刻正按着该键。 */
export function isKeyPhysicallyDown(asyncKeyState: number): boolean {
  return (asyncKeyState & KEY_DOWN_MASK) !== 0
}

export interface ModifierKeyUpMessage {
  vk: number
  lParam: number
}

/**
 * 计算本次应该向子窗口补发的 WM_KEYUP 列表。
 *
 * - 默认（force=false）：只释放物理键盘上**未按下**的修饰键，
 *   因此不会干扰用户在投屏里正常按住 Ctrl+拖动缩放或 Ctrl+C/V；
 * - force=true（窗口刚失焦 blur 的那一刻）：无条件释放全部修饰键 ——
 *   例如 Alt+Tab 切走瞬间用户手指还按在 Alt 上，不强制放就会在另一个窗口松手时卡死。
 */
export function modifierKeyUpsToPost(
  getAsyncKeyState: (vk: number) => number,
  options: { force?: boolean } = {},
): ModifierKeyUpMessage[] {
  const force = options.force === true
  const out: ModifierKeyUpMessage[] = []
  for (const key of MODIFIER_KEYS) {
    if (!force && isKeyPhysicallyDown(getAsyncKeyState(key.asyncVk))) continue
    out.push({ vk: key.vk, lParam: keyUpLParam(key.scanCode, key.extended) })
  }
  return out
}
