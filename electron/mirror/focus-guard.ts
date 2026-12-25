import type { Rect } from '../../src/shared/mirror'

/**
 * 嵌入 scrcpy 子窗口的键盘焦点恢复与点击判定（纯函数）。
 *
 * ===== 为什么「鼠标能点、键盘无法输入」=====
 * 嵌入的 SDL_app 是跨进程 WS_CHILD 子窗口：
 *   1. 拖动窗口 / 转屏期间 SW_HIDE 会让 Windows 立即把键盘焦点从子窗口剥离回宿主，
 *      松手 SW_SHOW 回来时焦点不会自动恢复；
 *   2. 点击右侧边栏按钮或顶栏后，Chromium 把焦点切到 Chrome_RenderWidgetHostHWND；
 *      再点回手机画面时宿主已是前台（Electron 不再触发 win.on('focus')），而 SDL3 对
 *      WM_LBUTTONDOWN 不会调 SetFocus —— 焦点从此永远停在渲染层，打字全被吃掉。
 *
 * 所以既要在点击画面区时借 WM_PARENTNOTIFY 零延迟交回焦点，也要在所有 SW_SHOW
 * 恢复与 500ms 看门狗里基于真实焦点状态（GetGUIThreadInfo）自愈。
 */

/** Win32 父窗口子事件通知消息号（winuser.h 原值）。 */
export const WM_PARENTNOTIFY = 0x0210

/** 会触发「用户正在点画面」的子窗口鼠标/指针按下事件（LOWORD(wParam)）。 */
const PARENT_NOTIFY_POINTER_DOWN = new Set<number>([
  0x0201, // WM_LBUTTONDOWN
  0x0204, // WM_RBUTTONDOWN
  0x0207, // WM_MBUTTONDOWN
  0x020b, // WM_XBUTTONDOWN
  0x0246, // WM_POINTERDOWN
])

/**
 * 解析 Electron hookWindowMessage(WM_PARENTNOTIFY) 收到的 wParam / lParam。
 *
 * 仅当 LOWORD(wParam) 是鼠标/指针按下时返回宿主客户区坐标（物理像素）；
 * WM_CREATE / WM_DESTROY 或截断缓冲一律返回 null。
 */
export function parseParentNotifyClick(
  wParam: Buffer,
  lParam: Buffer,
): { x: number; y: number } | null {
  if (wParam.length < 2 || lParam.length < 4) return null
  const event = wParam.readUInt16LE(0)
  if (!PARENT_NOTIFY_POINTER_DOWN.has(event)) return null
  return {
    x: lParam.readInt16LE(0),
    y: lParam.readInt16LE(2),
  }
}

/** 点是否落在矩形内部（左闭右开、上闭下开，与 Win32 Rect 习惯一致）。 */
export function pointInRect(pt: { x: number; y: number }, rect: Rect): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false
  return (
    pt.x >= rect.x
    && pt.y >= rect.y
    && pt.x < rect.x + rect.width
    && pt.y < rect.y + rect.height
  )
}

export interface RefocusCheck {
  /** 宿主 BrowserWindow 当前是否激活（绝不能在用户在别的软件打字时抢焦点）。 */
  hostFocused: boolean
  /** 嵌入的 scrcpy 子窗口当前是否可见。 */
  embeddedVisible: boolean
  /** GetGUIThreadInfo 实测键盘焦点当前是否已在子窗口上。 */
  embeddedFocused: boolean
  /** 是否正处于拖拽冻结 / 转屏隐藏 / 补间动画期间。 */
  hiddenByTransition: boolean
}

/** 看门狗这一拍是否需要把键盘焦点补交回嵌入子窗口。 */
export function shouldRefocusEmbedded(input: RefocusCheck): boolean {
  return (
    input.hostFocused
    && input.embeddedVisible
    && !input.embeddedFocused
    && !input.hiddenByTransition
  )
}
