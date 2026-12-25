import { createRequire } from 'node:module'
import { hasTopmostExStyle } from '../../src/shared/mirror'
import { WM_KEYUP, modifierKeyUpsToPost } from './stuck-modifiers'

/**
 * scrcpy 窗口的 Win32 嵌入（方案 C：HWND + SetParent）。
 *
 * ===== 为什么是「原生窗口嵌进我们的窗口」，而不是把画面塞进 DOM =====
 * scrcpy 的画面由它自己的 Direct3D 渲染，要放进渲染进程只能做实时串流 + 逐帧解码，
 * 那是另一个产品的工作量（延迟、带宽、编码全部要重做）。而 Windows 允许把
 * 别人的窗口直接挂到自己窗口的客户区 —— 这正是 Escrcpy 一类工具的做法。
 *
 * ===== spike 实证的红线（见 docs/superpowers/spike/scrcpy-embed-result.md）=====
 * 只调 SetParent 会「看起来成功」而实际没有任何父子关系：窗口样式是 WS_POPUP 时，
 * SetParent 只重写坐标，GetParent 仍返回 0，宿主移动时子窗口纹丝不动。
 * 所以顺序必须是：
 *   ① SetWindowLongPtrW(GWL_STYLE, style | WS_CHILD & ~WS_POPUP ...)
 *   ② SetParent
 *   ③ MoveWindow
 * 验收断言：GetParent(child) === parent，且宿主移动后子窗口矩形跟着变。
 *
 * ===== koffi 指针的坑（实测踩过）=====
 * koffi 把 void* 交回来是一个「外部对象」，**不能**直接 Number() 或做字符串拼接 ——
 * 会抛 "Cannot convert object to primitive value"。必须用 koffi.address() 取数值，
 * 且取回来的仍要是 number 才能与 Electron 的 HWND 比较。
 * 本文件所有 HWND 一律先归一成 number 再参与运算（addr / hwndOf 两个函数）。
 */

/** 用到的 Win32 常量（winuser.h 原值）。 */
const GWL_STYLE = -16
const WS_CHILD = 0x40000000
const WS_POPUP = 0x80000000
const WS_CAPTION = 0x00c00000
const WS_THICKFRAME = 0x00040000
const SW_SHOW = 5
/** 隐藏窗口（winuser.h 的 SW_HIDE）。与 SW_SHOW 配对：拖拽期间把画面藏起来。 */
const SW_HIDE = 0
/** 窗口标题上限（Windows 标题实际不会超过这个量级；缓冲区只分配一次）。 */
const TITLE_MAX = 4096

/** 枚举兄弟窗口用（winuser.h 原值）。 */
const GW_CHILD = 5
const GW_HWNDNEXT = 2
/** SetWindowPos：插到 z 序最顶。 */
const HWND_TOP = 0
/** SetWindowPos 标志：只改 z 序，不动位置/尺寸、不抢焦点、不碰 owner 的 z 序。 */
const SWP_ONLY_ZORDER = 0x0001 | 0x0002 | 0x0010 | 0x0200
/** SetWindowPos 标志：通知窗口样式（GWL_STYLE）已变更，强制重算非客户区/客户区尺寸。 */
const SWP_FRAMECHANGED = 0x0020
/** SetWindowPos 标志：只改置顶位，不动位置/尺寸、不抢焦点、不激活。 */
const SWP_ONLY_TOPMOST = 0x0001 | 0x0002 | 0x0010
/** GWL_EXSTYLE 与它的「置顶」位。 */
const GWL_EXSTYLE = -20
/**
 * HWND_NOTOPMOST（winuser.h 的 (HWND)-2）。
 *
 * 用 32 位形式 0xFFFFFFFE 而不是 -2：koffi 的 `void *` 形参对负数会做符号扩展，
 * 实测只有这个写法真的把窗口从置顶带里摘下来（`0x200108` → `0x200100`）。
 */
const HWND_NOTOPMOST = 0xfffffffe

/* —— 拖拽冻结帧抓图用（wingdi.h / winuser.h 原值）—— */

/**
 * PrintWindow 的 PW_RENDERFULLCONTENT。
 *
 * 必须带这个标志：实测（Win32 探针）对 scrcpy 的 SDL_app 子窗口，
 * PrintWindow(hwnd, hdc, 0) 抓到的是**全黑**，只有 flags=2 才能拿到真实画面
 * —— scrcpy 用 Direct3D 渲染，内容不在 GDI 表面里，要靠这个标志让 DWM 合成一份。
 */
const PW_RENDERFULLCONTENT = 0x00000002
/** GetDIBits：按 BITMAPINFO 里的颜色表/格式取像素。 */
const DIB_RGB_COLORS = 0
/** BITMAPINFOHEADER 的 biCompression：不压缩（32 位 BGRA）。 */
const BI_RGB = 0
/** BITMAPINFOHEADER 固定 40 字节（不含颜色表时）。 */
const BITMAPINFO_SIZE = 40
/**
 * 抓帧的尺寸上限（单边）。超过就放弃抓帧（降级成「黑一下」），
 * 免得一次异常尺寸把 width*height*4 的分配搞成几百 MB。
 */
const MAX_CAPTURE_SIDE = 8192

/** 一个已嵌入的 scrcpy 窗口。 */
export interface EmbeddedWindow {
  /** scrcpy 的原生窗口句柄（number）。 */
  childHwnd: number
  /** 解嵌：把窗口从宿主上摘下来（宿主销毁前应调用）。 */
  detach: () => void
}

export interface EmbedResult {
  ok: boolean
  /** 失败原因（只进日志与错误码，不给用户看原文）。 */
  reason?: string
  window?: EmbeddedWindow
}

export interface EmbedRect {
  x: number
  y: number
  width: number
  height: number
}

/** 一次抓帧的结果（拖拽冻结帧用）。 */
export interface CapturedFrame {
  width: number
  height: number
  /**
   * 顶朝下（biHeight = -height）的 32 位 BGRA 像素，长度 width*height*4。
   *
   * 这个布局与 Electron 的 nativeImage.createFromBitmap 要求的完全一致，
   * 所以调用方可以直接把它转成图片，不需要再逐像素重排。
   */
  bitmap: Buffer
}

/** koffi 的指针表示（不能当数字用，必须过 koffi.address）。 */
type KoffiPtr = unknown

interface GuiThreadInfo {
  cbSize: number
  flags: number
  hwndActive: KoffiPtr
  hwndFocus: KoffiPtr
  hwndCapture: KoffiPtr
  hwndMenuOwner: KoffiPtr
  hwndMoveSize: KoffiPtr
  hwndCaret: KoffiPtr
  rcCaretLeft: number
  rcCaretTop: number
  rcCaretRight: number
  rcCaretBottom: number
}

interface Win32 {
  address: (ptr: KoffiPtr) => number
  guiThreadInfoSize: number
  EnumWindows: (callback: (hwnd: KoffiPtr) => boolean, lParam: number) => boolean
  GetWindowTextW: (hwnd: KoffiPtr, buffer: Buffer, maxCount: number) => number
  SetParent: (child: KoffiPtr, parent: KoffiPtr) => KoffiPtr
  GetParent: (hwnd: KoffiPtr) => KoffiPtr
  SetWindowLongPtrW: (hwnd: KoffiPtr, index: number, value: number) => number
  GetWindowLongPtrW: (hwnd: KoffiPtr, index: number) => number
  MoveWindow: (hwnd: KoffiPtr, x: number, y: number, w: number, h: number, repaint: boolean) => boolean
  ShowWindow: (hwnd: KoffiPtr, cmd: number) => boolean
  IsWindow: (hwnd: KoffiPtr) => boolean
  GetWindowRect: (hwnd: KoffiPtr, rect: Buffer) => boolean
  GetWindow: (hwnd: KoffiPtr, cmd: number) => KoffiPtr
  IsWindowVisible: (hwnd: KoffiPtr) => boolean
  SetWindowPos: (
    hwnd: KoffiPtr,
    after: KoffiPtr,
    x: number,
    y: number,
    cx: number,
    cy: number,
    flags: number,
  ) => boolean
  /* —— 键盘焦点交接用的（见 focusEmbedded） —— */
  GetWindowThreadProcessId: (hwnd: KoffiPtr, out: Buffer) => number
  GetGUIThreadInfo: (idThread: number, info: Partial<GuiThreadInfo>) => boolean
  AttachThreadInput: (attach: number, to: number, attachFlag: boolean) => boolean
  SetFocus: (hwnd: KoffiPtr) => KoffiPtr
  GetFocus: () => KoffiPtr
  GetCurrentThreadId: () => number
  /** 屏幕上这个点属于哪个窗口。用来确认采到的是投屏画面，不是盖在上面的别的窗口。 */
  WindowFromPoint: (pt: { x: number; y: number }) => KoffiPtr
  /** 读屏幕上一个像素（COLORREF）。Direct3D 画面用窗口 DC 读是黑的，必须读屏幕。 */
  GetPixel: (hdc: KoffiPtr, x: number, y: number) => number
  /* —— 抓帧（见 captureWindow）：user32 的窗口 DC / PrintWindow，gdi32 的 DIB —— */
  GetDC: (hwnd: KoffiPtr) => KoffiPtr
  ReleaseDC: (hwnd: KoffiPtr, hdc: KoffiPtr) => number
  PrintWindow: (hwnd: KoffiPtr, hdc: KoffiPtr, flags: number) => boolean
  CreateCompatibleDC: (hdc: KoffiPtr) => KoffiPtr
  CreateCompatibleBitmap: (hdc: KoffiPtr, width: number, height: number) => KoffiPtr
  SelectObject: (hdc: KoffiPtr, obj: KoffiPtr) => KoffiPtr
  DeleteObject: (obj: KoffiPtr) => boolean
  DeleteDC: (hdc: KoffiPtr) => boolean
  GetDIBits: (
    hdc: KoffiPtr,
    bitmap: KoffiPtr,
    start: number,
    lines: number,
    bits: Buffer,
    info: Buffer,
    usage: number,
  ) => number
  /** 读物理按键的实时按下状态（最高位 0x8000 = 此刻正按着）。见 releaseStuckModifiers。 */
  GetAsyncKeyState: (vKey: number) => number
  /** 异步向目标窗口队列投递消息（跨进程不阻塞）。见 releaseStuckModifiers。 */
  PostMessageW: (hwnd: KoffiPtr, msg: number, wParam: number, lParam: number) => boolean
}

let win32: Win32 | null = null
let loadError = ''

/**
 * 惰性加载 user32。
 *
 * 为什么惰性：koffi 的 .node 在打包后位于 asar.unpacked 下，
 * 加载失败必须收敛成「投屏不可用」而不是让整个应用起不来；
 * 而且只有真的投屏时才需要它。
 */
function lib(): Win32 {
  if (win32 !== null) return win32
  const require = createRequire(import.meta.url)
  const koffi = require('koffi') as {
    load: (name: string) => { func: (definition: string) => (...args: never[]) => unknown }
    proto: (definition: string) => unknown
    address: (ptr: unknown) => bigint | number
    struct: (name: string, def: Record<string, string>) => unknown
    sizeof: (type: unknown) => number
  }
  const POINT = koffi.struct('POINT', { x: 'int32', y: 'int32' })
  const GUITHREADINFO = koffi.struct('GUITHREADINFO', {
    cbSize: 'uint32',
    flags: 'uint32',
    hwndActive: 'void *',
    hwndFocus: 'void *',
    hwndCapture: 'void *',
    hwndMenuOwner: 'void *',
    hwndMoveSize: 'void *',
    hwndCaret: 'void *',
    rcCaretLeft: 'int32',
    rcCaretTop: 'int32',
    rcCaretRight: 'int32',
    rcCaretBottom: 'int32',
  })
  const user32 = koffi.load('user32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  /* 抓帧要 gdi32：CreateCompatibleDC / CreateCompatibleBitmap / GetDIBits 都在里面。 */
  const gdi32 = koffi.load('gdi32.dll')
  /* 回调原型必须先声明类型，koffi 才肯把 JS 函数传给 EnumWindows。 */
  koffi.proto('bool __stdcall enumProc(void *hwnd, intptr lParam)')

  win32 = {
    /*
     * 指针 → number。
     *
     * 两步都必须做：koffi.address 返回 bigint（或 number），
     * 而 koffi 的 pointer 参数既能收 number 也能收原生指针对象 ——
     * 统一成 number 之后，本文件里所有比较（GetParent === 宿主）才有意义。
     */
    address: (ptr) => Number(koffi.address(ptr)),
    guiThreadInfoSize: koffi.sizeof(GUITHREADINFO),
    EnumWindows: user32.func('bool __stdcall EnumWindows(enumProc *cb, intptr lParam)') as never,
    GetWindowTextW: user32.func('int __stdcall GetWindowTextW(void *hwnd, _Out_ uint16_t *buf, int max)') as never,
    SetParent: user32.func('void *__stdcall SetParent(void *child, void *parent)') as never,
    GetParent: user32.func('void *__stdcall GetParent(void *hwnd)') as never,
    SetWindowLongPtrW: user32.func('intptr __stdcall SetWindowLongPtrW(void *hwnd, int index, intptr value)') as never,
    GetWindowLongPtrW: user32.func('intptr __stdcall GetWindowLongPtrW(void *hwnd, int index)') as never,
    MoveWindow: user32.func('bool __stdcall MoveWindow(void *hwnd, int x, int y, int w, int h, bool repaint)') as never,
    ShowWindow: user32.func('bool __stdcall ShowWindow(void *hwnd, int cmd)') as never,
    IsWindow: user32.func('bool __stdcall IsWindow(void *hwnd)') as never,
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(void *hwnd, _Out_ int32_t *rect)') as never,
    GetWindow: user32.func('void *__stdcall GetWindow(void *hwnd, uint32_t cmd)') as never,
    IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(void *hwnd)') as never,
    SetWindowPos:
      user32.func('bool __stdcall SetWindowPos(void *hwnd, void *after, int x, int y, int cx, int cy, uint32_t flags)') as never,
    GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(void *hwnd, _Out_ uint32_t *pid)') as never,
    GetGUIThreadInfo: user32.func('bool __stdcall GetGUIThreadInfo(uint32_t idThread, _Inout_ GUITHREADINFO *pgui)') as never,
    AttachThreadInput: user32.func('bool __stdcall AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, bool fAttach)') as never,
    SetFocus: user32.func('void *__stdcall SetFocus(void *hwnd)') as never,
    GetFocus: user32.func('void *__stdcall GetFocus()') as never,
    GetCurrentThreadId: kernel32.func('uint32_t __stdcall GetCurrentThreadId()') as never,
    WindowFromPoint: user32.func('void *__stdcall WindowFromPoint(POINT pt)') as never,
    GetPixel: gdi32.func('uint32_t __stdcall GetPixel(void *hdc, int x, int y)') as never,
    /*
     * 抓帧用的签名照抄探针（tmp-capture-png.cjs）里跑通的那一套：
     * GetDC(0) 拿屏幕 DC 只为「创建兼容位图」，像素要从 GetDIBits 取 ——
     * koffi 的 koffi.decode 不接受数字地址（实测报
     * "TypeError: Unexpected Number value for variable, expected external or TypedArray"）。
     */
    GetDC: user32.func('void *__stdcall GetDC(void *hwnd)') as never,
    ReleaseDC: user32.func('int __stdcall ReleaseDC(void *hwnd, void *hdc)') as never,
    PrintWindow: user32.func('bool __stdcall PrintWindow(void *hwnd, void *hdc, uint32_t flags)') as never,
    CreateCompatibleDC: gdi32.func('void *__stdcall CreateCompatibleDC(void *hdc)') as never,
    CreateCompatibleBitmap: gdi32.func('void *__stdcall CreateCompatibleBitmap(void *hdc, int w, int h)') as never,
    SelectObject: gdi32.func('void *__stdcall SelectObject(void *hdc, void *obj)') as never,
    DeleteObject: gdi32.func('bool __stdcall DeleteObject(void *obj)') as never,
    DeleteDC: gdi32.func('bool __stdcall DeleteDC(void *hdc)') as never,
    GetDIBits:
      gdi32.func(
        'int __stdcall GetDIBits(void *hdc, void *bmp, uint32_t start, uint32_t lines, _Out_ uint8_t *bits, _Out_ uint8_t *info, uint32_t usage)',
      ) as never,
    GetAsyncKeyState: user32.func('int16_t __stdcall GetAsyncKeyState(int vKey)') as never,
    PostMessageW:
      user32.func('bool __stdcall PostMessageW(void *hwnd, uint32_t msg, uintptr wParam, intptr lParam)') as never,
  }
  return win32
}

/**
 * 清理嵌入的 scrcpy（SDL3）子窗口里卡死的修饰键状态。
 *
 * 详因见 electron/mirror/stuck-modifiers.ts：WS_CHILD 永远收不到 WM_ACTIVATE，
 * 切焦快捷键漏掉 WM_KEYUP 后 SDL3 的 LCTRL/LALT 会永久粘死，导致左键拖动变成
 * 双指捏合缩放（桌面滑不动、多出一个对称触点、设置页上下滑动反向）。
 *
 * 全程 try/catch、用 PostMessageW 异步投递，绝不阻塞也不抛错。
 *
 * @returns 本次投递的 WM_KEYUP 条数。
 */
export function releaseStuckModifiers(
  childHwnd: number,
  options: { force?: boolean } = {},
): number {
  if (childHwnd === 0) return 0
  try {
    const l = lib()
    if (!l.IsWindow(childHwnd)) return 0
    const messages = modifierKeyUpsToPost((vk) => l.GetAsyncKeyState(vk), options)
    let posted = 0
    for (const msg of messages) {
      if (l.PostMessageW(childHwnd, WM_KEYUP, msg.vk, msg.lParam)) posted += 1
    }
    return posted
  } catch {
    return 0
  }
}

/**
 * 嵌入的 scrcpy 子窗口当前是否真的持有 Win32 键盘焦点（纯只读事实）。
 *
 * 用 GetGUIThreadInfo 而不是 AttachThreadInput + GetFocus：纯只读、不碰输入队列、
 * 零副作用，适合放在 500ms 看门狗与 WM_PARENTNOTIFY 热路径里。
 */
export function isEmbeddedFocused(childHwnd: number): boolean {
  if (childHwnd === 0) return false
  try {
    const l = lib()
    if (!l.IsWindow(childHwnd)) return false
    const pid = Buffer.alloc(4)
    const tid = l.GetWindowThreadProcessId(childHwnd, pid)
    if (tid === 0) return false
    const info: Partial<GuiThreadInfo> = { cbSize: l.guiThreadInfoSize }
    if (!l.GetGUIThreadInfo(tid, info)) return false
    if (info.hwndFocus === null || info.hwndFocus === undefined) return false
    return l.address(info.hwndFocus) === childHwnd
  } catch {
    return false
  }
}

/** 嵌入的 scrcpy 子窗口当前是否可见。 */
export function isEmbeddedVisible(childHwnd: number): boolean {
  if (childHwnd === 0) return false
  try {
    const l = lib()
    return l.IsWindow(childHwnd) && l.IsWindowVisible(childHwnd)
  } catch {
    return false
  }
}

/**
 * 读窗口的扩展样式（GWL_EXSTYLE）。读不到返回 0。
 *
 * 为什么要单独一个函数：置顶位（WS_EX_TOPMOST）只在这里读得到，
 * 而「投屏窗口不许置顶」这条要求只能靠运行期反复核对 —— 它不在我们的代码里，
 * 是系统/框架在某些时机补上的（实测宿主窗口会在投屏后十几秒变成 0x200108）。
 */
export function exStyleOf(hwnd: number): number {
  if (hwnd === 0) return 0
  try {
    return Number(lib().GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) >>> 0
  } catch {
    return 0
  }
}

/**
 * 宿主窗口现在是不是「总在最前」。
 *
 * 判定本身在 shared/mirror.ts 的 hasTopmostExStyle（纯函数，有单测），
 * 这里只负责把 Win32 的事实读出来。
 */
export function hostIsTopmost(hostHwnd: number): boolean {
  return hasTopmostExStyle(exStyleOf(hostHwnd))
}

/**
 * 把宿主窗口从「总在最前」的带子里摘下来（幂等；本来不置顶就是空操作）。
 *
 * ===== 为什么必须做这件事 =====
 * 投屏窗口一旦置顶，用户切到浏览器/聊天工具时它照样盖在上面 ——
 * 在用户眼里就是「投屏把我要用的东西挡住了」。实测宿主窗口会在投屏后十几秒
 * 自己变成 WS_EX_TOPMOST（0x200100 → 0x200108），来源不在本工程代码里，
 * 所以只能在运行期反复核对并清掉。
 *
 * 不能只改 exstyle 位：试过 SetWindowLongPtrW(GWL_EXSTYLE, ex & ~8)，
 * 读回来立刻又是 0x200108 —— 置顶是窗口站里的一个带子，只能通过 SetWindowPos 改。
 *
 * @returns 调用后它确实不再是置顶（false = 清理失败，调用方可以下轮再试）。
 */
export function clearHostTopmost(hostHwnd: number): boolean {
  if (hostHwnd === 0) return true
  try {
    const l = lib()
    if (!l.IsWindow(hostHwnd)) return true
    if (!hostIsTopmost(hostHwnd)) return true
    l.SetWindowPos(hostHwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_ONLY_TOPMOST)
    return !hostIsTopmost(hostHwnd)
  } catch {
    return false
  }
}

/**
 * 宿主窗口里**可见**的子窗口句柄，按 z 序从上到下。
 *
 * 为什么要这个列表（实机踩到的第五个缺陷）：投屏窗口里有两个兄弟子窗口 ——
 * Chromium 的渲染窗口和我们 SetParent 进来的 scrcpy 窗口，谁在上面谁收鼠标。
 * 只要宿主 resize 一次，Chromium 就把它自己重新插回最顶，把 scrcpy 压下去，
 * 于是「画面还在、鼠标点了没反应」。
 *
 * 不可见的子窗口要过滤掉：scrcpy 自己会挂一个 0×0 的 OimeTsfNotifyWindow，
 * 它没有鼠标区域，留在列表里会让「第一个是不是我」这条判定永远为假。
 *
 * @returns 句柄列表；枚举失败返回空数组（调用方据此决定不动手）。
 */
export function visibleChildHandles(parentHwnd: number): number[] {
  if (parentHwnd === 0) return []
  try {
    const l = lib()
    const out: number[] = []
    let cursor: KoffiPtr = l.GetWindow(parentHwnd, GW_CHILD)
    // 防御性上限：正常情况下宿主只有几个子窗口，跑满说明句柄链有问题
    for (let guard = 0; guard < 32; guard++) {
      let handle = 0
      try {
        handle = l.address(cursor)
      } catch {
        // GetWindow 返回 null 时 koffi 的指针转换会抛，按链尾处理
        break
      }
      if (handle === 0) break
      if (l.IsWindowVisible(handle)) out.push(handle)
      cursor = l.GetWindow(cursor, GW_HWNDNEXT)
    }
    return out
  } catch {
    return []
  }
}

/**
 * 把已嵌入的 scrcpy 窗口提到宿主客户区 z 序的最顶层。
 *
 * 只改 z 序：SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOOWNERZORDER。
 * 前两个保证不打断 fitRect 算好的位置尺寸，NOACTIVATE 保证不把焦点从用户手上的
 * 输入框抢走，NOOWNERZORDER 保证只影响兄弟窗口的顺序。
 *
 * @returns 是否真的把它放到了顶层（false 多半意味着窗口已经没了）。
 */
export function raiseEmbedded(hostHwnd: number, childHwnd: number): boolean {
  if (hostHwnd === 0 || childHwnd === 0) return false
  try {
    const l = lib()
    if (!l.IsWindow(childHwnd)) return false
    l.SetWindowPos(childHwnd, HWND_TOP, 0, 0, 0, 0, SWP_ONLY_ZORDER | SWP_FRAMECHANGED)
    // 用「再枚举一次」验收，而不是信任 SetWindowPos 的返回值：
    // 它返回 true 只代表调用成功，不代表最终顺序（可能有别的窗口刚好插进来）。
    return isEmbeddedOnTop(hostHwnd, childHwnd)
  } catch {
    return false
  }
}

/**
 * scrcpy 子窗口是不是宿主客户区里最上层的可见子窗口（= 鼠标会落到它身上）。
 *
 * 判定逻辑放在 shared/mirror.ts 的 needsRaise 里（纯函数，有单测）；
 * 这里只负责把 Win32 的事实读出来。
 */
export function isEmbeddedOnTop(hostHwnd: number, childHwnd: number): boolean {
  const order = visibleChildHandles(hostHwnd)
  return order.length > 0 && order[0] === childHwnd
}

/** 标题缓冲区（每次枚举复用，避免每窗口一次分配）。 */
const TITLE_BUFFER = Buffer.alloc(TITLE_MAX * 2)

/** 读出窗口标题；失败返回空串。 */
function titleOf(hwnd: KoffiPtr): string {
  const n = lib().GetWindowTextW(hwnd, TITLE_BUFFER, TITLE_MAX)
  if (n <= 0) return ''
  return TITLE_BUFFER.subarray(0, n * 2).toString('utf16le')
}

/**
 * 按标题**精确**匹配查找窗口（同步一次）。
 *
 * 为什么精确而不是包含：前缀相同（`adbfm-scrcpy-`）的两个窗口必须靠后缀 token 区分，
 * 用 includes 会让两台设备的投屏互相认错 —— 表现为「B 的画面出现在 A 的窗口里」。
 *
 * @returns HWND（number）；没找到返回 0。
 */
export function findWindowOnce(title: string): number {
  try {
    const l = lib()
    let found = 0
    l.EnumWindows((hwnd) => {
      if (titleOf(hwnd) === title) {
        found = l.address(hwnd)
        return false // 找到即停
      }
      return true
    }, 0)
    return found
  } catch {
    return 0
  }
}

/**
 * 轮询查找窗口（scrcpy 要 6–8 秒才建窗口，spike 实测）。
 *
 * @returns 找到的 HWND；超时返回 0。
 */
export async function findWindowByTitle(
  title: string,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<number> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const intervalMs = options.intervalMs ?? 200
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hwnd = findWindowOnce(title)
    if (hwnd !== 0) return hwnd
    if (Date.now() >= deadline) return 0
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/**
 * 把一个 scrcpy 窗口嵌入宿主窗口的客户区。
 *
 * @param hostHwnd 宿主 HWND（number，来自 hwndOf）。
 * @param childHwnd scrcpy 的 HWND（number，来自 findWindowByTitle）。
 * @param rect 目标矩形（宿主客户区坐标，物理像素）。
 */
export function embedWindow(hostHwnd: number, childHwnd: number, rect: EmbedRect): EmbedResult {
  if (hostHwnd === 0 || childHwnd === 0) return { ok: false, reason: 'invalid hwnd' }
  try {
    const l = lib()
    if (!l.IsWindow(childHwnd)) return { ok: false, reason: 'child window gone' }

    /* ① 先改样式。顺序反了就是 spike 里那个「假成功」。 */
    const style = Number(l.GetWindowLongPtrW(childHwnd, GWL_STYLE))
    const nextStyle = (style | WS_CHILD) & ~WS_POPUP & ~WS_CAPTION & ~WS_THICKFRAME
    l.SetWindowLongPtrW(childHwnd, GWL_STYLE, nextStyle)

    /* ② 建立父子关系 */
    l.SetParent(childHwnd, hostHwnd)

    /* ③ 摆进客户区 */
    l.MoveWindow(childHwnd, rect.x, rect.y, rect.width, rect.height, true)
    l.ShowWindow(childHwnd, SW_SHOW)

    /*
     * ④ 显式把它提到 z 序最顶。
     *
     * 不依赖 ShowWindow 的副作用：它可能把窗口显示出来但排在 Chromium 渲染子窗口
     * 下面 —— 那种情况下画面能看见（原生窗口被压住也会被合成），鼠标却全被
     * WebView 吃掉，正是「投屏一会儿之后点不动」的现场。窗口一建出来就要在上面。
     */
    l.SetWindowPos(childHwnd, HWND_TOP, 0, 0, 0, 0, SWP_ONLY_ZORDER | SWP_FRAMECHANGED)

    /*
     * 验收断言：GetParent 必须真的等于宿主。
     * 不等就说明样式没生效 —— 此时不能当真嵌入继续走，
     * 否则用户看到的是「窗口飘在屏幕左上角」这种更难解释的状态。
     */
    const parent = l.address(l.GetParent(childHwnd))
    if (parent !== hostHwnd) {
      return { ok: false, reason: 'GetParent mismatch: ' + String(parent) + ' != ' + String(hostHwnd) }
    }

    return {
      ok: true,
      window: {
        childHwnd,
        detach: () => {
          try {
            l.SetParent(childHwnd, 0)
          } catch {
            // 解嵌失败无补救动作：调用方随后会直接 kill 进程
          }
        },
      },
    }
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: loadError }
  }
}

/**
 * 把键盘焦点交给嵌入的 scrcpy 子窗口。
 *
 * 为什么必须显式做：SetParent 之后子窗口只是「画在」宿主客户区里，
 * 键盘焦点仍留在 Chromium 的 Chrome_RenderWidgetHostHWND 上 ——
 * 用户按 Ctrl+V / Ctrl+C / Ctrl+A 全被渲染层吃掉，scrcpy 一个键也收不到。
 * 实测（WinForms 宿主复现）：只激活宿主 + 点画面区，GetFocus() 仍是宿主线程的窗口，
 * 粘贴无效；先 AttachThreadInput 再 SetFocus(child) 之后 Ctrl+V 才真的送进设备。
 *
 * 为什么必须 attach：SetFocus 只能设**本线程**窗口的焦点，跨线程直接调用返回 0。
 * attach 到对方输入队列之后，两个线程共享焦点状态，SetFocus 才生效。
 * 用完立刻 detach，避免把两个线程的输入队列长期绑在一起。
 *
 * 全程 try/catch：焦点交接是「锦上添花」，失败也不能影响投屏本身。
 */
export function focusEmbedded(childHwnd: number): boolean {
  if (childHwnd === 0) return false
  try {
    const l = lib()
    if (!l.IsWindow(childHwnd)) return false
    const self = l.GetCurrentThreadId()
    const pid = Buffer.alloc(4)
    const target = l.GetWindowThreadProcessId(childHwnd, pid)
    if (target === 0 || target === self) {
      // 同一线程：不需要 attach，直接设焦点即可（正常不会走到这里）
      l.SetFocus(childHwnd)
      return l.address(l.GetFocus()) === childHwnd
    }
    if (!l.AttachThreadInput(self, target, true)) return false
    try {
      l.SetFocus(childHwnd)
      // 用 GetFocus 的**事实**验收，而不是 SetFocus 的返回值（它只是「上一个焦点窗口」）
      return l.address(l.GetFocus()) === childHwnd
    } finally {
      l.AttachThreadInput(self, target, false)
    }
  } catch {
    return false
  }
}

/** 宿主窗口尺寸变化时把子窗口重新铺满客户区。 */
export function resizeEmbedded(childHwnd: number, rect: EmbedRect): boolean {
  try {
    return lib().MoveWindow(childHwnd, rect.x, rect.y, rect.width, rect.height, true)
  } catch {
    return false
  }
}

/**
 * 把已嵌入的子窗口藏起来（拖拽期间用）。
 *
 * 为什么不改成 0×0：改尺寸会让 scrcpy 收到 WM_SIZE 并重建渲染表面，
 * 松手恢复时再重建一次 —— 比隐藏贵，而且中间会闪一下。
 * SW_HIDE 只是把它从合成里摘掉，松手 ShowWindow 回来，画面还是原来那一帧。
 *
 * 验收看「事实」（IsWindowVisible）而不是 ShowWindow 的返回值：
 * 后者返回的是「调用前是否可见」，不是「这次调用成功了没有」。
 */
export function hideEmbedded(childHwnd: number): boolean {
  if (childHwnd === 0) return false
  try {
    const l = lib()
    if (!l.IsWindow(childHwnd)) return false
    l.ShowWindow(childHwnd, SW_HIDE)
    return !l.IsWindowVisible(childHwnd)
  } catch {
    return false
  }
}

/** 把 hideEmbedded 藏起来的子窗口显示回来（拖拽结束用）。 */
export function showEmbedded(childHwnd: number): boolean {
  if (childHwnd === 0) return false
  try {
    const l = lib()
    if (!l.IsWindow(childHwnd)) return false
    l.ShowWindow(childHwnd, SW_SHOW)
    return l.IsWindowVisible(childHwnd)
  } catch {
    return false
  }
}

/**
 * 竖屏窗口里，画面是不是已经缩到上半截、下半截空了。
 *
 * 转屏时 scrcpy 会先把横画面画进还没改尺寸的竖窗口，子窗口矩形这时仍是旧的，
 * 只比尺寸发现不了。下半截三个点接近纯黑、上半截明显更亮，就是这一下。
 * 采的是屏幕像素：这个子窗口是 Direct3D，读它自己的 DC 永远是黑的。
 */
export function portraitContentCollapsed(hwnd: number): boolean {
  if (hwnd === 0) return false
  try {
    const l = lib()
    if (!l.IsWindow(hwnd) || !l.IsWindowVisible(hwnd)) return false
    const rect = Buffer.alloc(16)
    if (!l.GetWindowRect(hwnd, rect)) return false
    const left = rect.readInt32LE(0)
    const top = rect.readInt32LE(4)
    const width = rect.readInt32LE(8) - left
    const height = rect.readInt32LE(12) - top
    if (width < 200 || height < 320 || height <= width) return false
    const dc = l.GetDC(null)
    if (l.address(dc) === 0) return false
    try {
      const lumaAt = (xRatio: number, yRatio: number): number => {
        const x = left + Math.round(width * xRatio)
        const y = top + Math.round(height * yRatio)
        const hitPtr = l.WindowFromPoint({ x, y })
        // 点到的经常是宿主下面的 D3D/渲染子窗口，不是调用方传入的那一个句柄。
        // 顺着父链找，找到才算采到了这块投屏。
        let cursor = hitPtr
        let owned = false
        for (let depth = 0; depth < 8; depth += 1) {
          let id = 0
          try {
            id = l.address(cursor)
          } catch {
            break
          }
          if (id === 0) break
          if (id === hwnd) {
            owned = true
            break
          }
          cursor = l.GetParent(cursor)
        }
        if (!owned) return -1
        const color = l.GetPixel(dc, x, y) >>> 0
        if (color === 0xffffffff) return -1
        const r = color & 255
        const g = (color >> 8) & 255
        const b = (color >> 16) & 255
        return (r + g + b) / 3
      }
      const upper = [0.22, 0.38, 0.52].map((x) => lumaAt(x, 0.32))
      const lower = [0.22, 0.38, 0.52].map((x) => lumaAt(x, 0.82))
      if (upper.some((v) => v < 0) || lower.some((v) => v < 0)) return false
      const upperMax = Math.max(...upper)
      const lowerMax = Math.max(...lower)
      return lowerMax < 18 && upperMax > 40 && upperMax - lowerMax > 30
    } finally {
      l.ReleaseDC(null, dc)
    }
  } catch {
    return false
  }
}

/**
 * 抓一帧子窗口的当前画面（拖拽冻结帧用）。
 *
 * ===== 为什么需要它 =====
 * 拖拽期间把视频子窗口 SW_HIDE 掉能解决卡顿（DWM 不必重合成视频），
 * 但宿主 BrowserWindow 会立刻重绘自己的 HTML —— 用户看到的是黑底 +
 * 「正在等待设备画面出现」。所以要给宿主一张「冻住的画面」，让它盖住那块黑。
 *
 * ===== 为什么这张图要交给渲染层画，而不是用 Win32 覆盖层 =====
 * 试过 STATIC + SS_BITMAP 的子窗口覆盖层：创建成功、IsWindowVisible=true、
 * EnumChildWindows 里 z 序也确实提到了 SDL_app 之前 —— **但屏幕上一片黑**。
 * 因为 Chromium 的内容由它自己的 Intermediate D3D Window（DirectComposition）合成，
 * GDI 子窗口的 z 序管不到 DComp 视觉树。所以只把像素交回给渲染层。
 *
 * ===== 为什么用 PrintWindow(flags=2) 而不是 BitBlt =====
 * 实测：BitBlt(GetDC(child)) / BitBlt(GetDC(host)) / PrintWindow(child, 0) 全部全黑，
 * 只有 PrintWindow(child, PW_RENDERFULLCONTENT) 能拿到真实画面（336 个采样点
 * black=0、distinct=244）。scrcpy 走 Direct3D，内容不在 GDI 表面里。
 *
 * 失败一律返回 null（降级成「拖拽时黑一下」，即这个改进之前的行为），
 * 绝不抛错 —— 抓帧失败不该让投屏不可用。
 */
export function captureWindow(childHwnd: number): CapturedFrame | null {
  if (childHwnd === 0) return null
  try {
    const l = lib()
    if (!l.IsWindow(childHwnd)) return null
    const rect = windowRectOf(childHwnd)
    if (rect === null) return null
    const width = rect.right - rect.left
    const height = rect.bottom - rect.top
    if (width <= 0 || height <= 0 || width > MAX_CAPTURE_SIDE || height > MAX_CAPTURE_SIDE) return null

    /* 失败路径上 koffi 交回来的可能是 null，koffi.address 对 null 会抛 —— 统一收成 0。 */
    const handleOf = (ptr: KoffiPtr): number => {
      try {
        return l.address(ptr)
      } catch {
        return 0
      }
    }
    /* 屏幕 DC 只是「兼容位图的模板」，像素并不从它读（那样只会抓到桌面）。 */
    const screenDc = l.GetDC(null)
    if (handleOf(screenDc) === 0) return null
    try {
      const memDc = l.CreateCompatibleDC(screenDc)
      if (handleOf(memDc) === 0) return null
      try {
        const bitmap = l.CreateCompatibleBitmap(screenDc, width, height)
        if (handleOf(bitmap) === 0) return null
        try {
          const previous = l.SelectObject(memDc, bitmap)
          try {
            if (!l.PrintWindow(childHwnd, memDc, PW_RENDERFULLCONTENT)) return null
            /*
             * BITMAPINFOHEADER：40 字节、32 位、BI_RGB。
             * biHeight 取**负的** —— 这样 GetDIBits 按顶朝下写，
             * 正好是 nativeImage.createFromBitmap 要的方向（正的会得到上下颠倒的画面）。
             */
            const info = Buffer.alloc(BITMAPINFO_SIZE)
            info.writeUInt32LE(BITMAPINFO_SIZE, 0)
            info.writeInt32LE(width, 4)
            info.writeInt32LE(-height, 8)
            info.writeUInt16LE(1, 12)
            info.writeUInt16LE(32, 14)
            info.writeUInt32LE(BI_RGB, 16)
            const pixels = Buffer.alloc(width * height * 4)
            const lines = l.GetDIBits(memDc, bitmap, 0, height, pixels, info, DIB_RGB_COLORS)
            if (lines !== height) return null
            /* 全黑说明这一帧没抓到（个别 GPU/驱动下 PrintWindow 会给空图），
             * 拿它当冻结帧等于把「黑一下」换成了「一直黑」，宁可降级。 */
            if (isBlankBitmap(pixels)) return null
            return { width, height, bitmap: pixels }
          } finally {
            l.SelectObject(memDc, previous)
          }
        } finally {
          l.DeleteObject(bitmap)
        }
      } finally {
        l.DeleteDC(memDc)
      }
    } finally {
      l.ReleaseDC(null, screenDc)
    }
  } catch {
    return null
  }
}

/** 位图是不是全黑（抽样判断，步长按像素对齐，避免逐像素扫 80 万个点）。 */
function isBlankBitmap(bitmap: Buffer): boolean {
  const step = Math.max(4, Math.floor(bitmap.length / 4096 / 4) * 4)
  for (let offset = 0; offset + 3 < bitmap.length; offset += step) {
    if (bitmap[offset] !== 0 || bitmap[offset + 1] !== 0 || bitmap[offset + 2] !== 0) return false
  }
  return true
}

/**
 * 子窗口当前的屏幕矩形（验收「跟随宿主」用；坐标系为屏幕坐标）。
 *
 * 为什么需要它：GetParent 相等只证明「父子关系建立了」，
 * 而 spike 里那个假成功的窗口**也**能通过 SetParent 返回非零的弱检查。
 * 真正能证明嵌入生效的是「宿主移动时子窗口跟着动」。
 */
export function windowRectOf(childHwnd: number): { left: number; top: number; right: number; bottom: number } | null {
  try {
    const buffer = Buffer.alloc(16)
    if (!lib().GetWindowRect(childHwnd, buffer)) return null
    return {
      left: buffer.readInt32LE(0),
      top: buffer.readInt32LE(4),
      right: buffer.readInt32LE(8),
      bottom: buffer.readInt32LE(12),
    }
  } catch {
    return null
  }
}

/**
 * 把 Electron 的 nativeHandle Buffer 转成 HWND（number）。
 *
 * 64 位下是 8 字节小端；HWND 实际值远小于 2^53，降成 number 不丢精度。
 */
export function hwndOf(nativeHandle: Buffer): number {
  if (nativeHandle.length >= 8) return Number(nativeHandle.readBigUInt64LE(0))
  return nativeHandle.readUInt32LE(0)
}
