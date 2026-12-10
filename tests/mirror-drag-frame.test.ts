import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { CH, EVENT_CHANNELS, INVOKE_CHANNELS } from '../electron/ipc/channels'
import { captureWindow } from '../electron/mirror/embed'

/*
 * 「拖拽时黑一下」的回归门禁 —— 用户原话：
 * 「窗口的拖动的时候 会显示 这个黑色背景以及提示」。
 *
 * 背景：拖动顶栏卡顿的修法是「拖拽期间把视频子窗口 SW_HIDE 掉」（DWM 不必
 * 每移动 1px 就重合成一遍持续刷新的视频）。但藏起来之后露出的是宿主自己的 HTML：
 * 一块 bg-neutral-900 的空画布，外加一行「正在等待设备画面出现…」。
 *
 * 修法：进拖拽前先用 PrintWindow 抓一帧真实画面交给渲染层盖住那块，松手撤掉。
 *
 * ===== 为什么分成两半 =====
 * 1. **真单元测试**：captureWindow 的入参护栏（句柄 0 / 非法）。
 *    这条错了会在拖拽起始那一刻抛异常 —— 而在 modal move loop 里抛异常，
 *    用户看到的是「拖一下就崩」。
 * 2. **源码门禁**：真正的接线全在主进程的 BrowserWindow 与渲染层的组件上，
 *    本工程 environment: node、没有给 electron 做 mock（同
 *    tests/mirror-remember-size.test.ts 的说明），所以沿用 readFileSync 断言，
 *    锁住「后续重构最容易改回去」的几行：抓帧必须用 flags=2、必须先抓帧再隐藏、
 *    解冻必须先恢复窗口再撤图。
 */

const root = path.resolve(import.meta.dirname, '..')
const embedSource = readFileSync(path.join(root, 'electron/mirror/embed.ts'), 'utf8')
const windowSource = readFileSync(path.join(root, 'electron/mirror/window.ts'), 'utf8')
const viewSource = readFileSync(path.join(root, 'src/components/MirrorWindow.tsx'), 'utf8')

describe('captureWindow：入参护栏（拖拽起始那一刻不能抛）', () => {
  it('句柄 0 直接返回 null，不加载 koffi', () => {
    expect(captureWindow(0)).toBeNull()
  })

  it('不存在的句柄返回 null 而不是抛错', () => {
    // 0x7ff0 之后的号段不会有真实窗口；关键是「不抛」。
    expect(captureWindow(0x7ffffff0)).toBeNull()
  })
})

describe('抓帧方式：必须用 PrintWindow(PW_RENDERFULLCONTENT)', () => {
  it('常量是 0x2（winuser.h 原值）', () => {
    expect(embedSource).toContain('const PW_RENDERFULLCONTENT = 0x00000002')
  })

  it('用 PrintWindow 且带该标志调用', () => {
    expect(embedSource).toContain('PrintWindow(childHwnd, memDc, PW_RENDERFULLCONTENT)')
  })

  it('不用 BitBlt 抓屏幕（实测对 scrcpy 的 Direct3D 画面全黑）', () => {
    // 注释里解释「为什么不用 BitBlt」是允许的，所以只禁**绑定**（真正能抓图的那一步）。
    expect(embedSource).not.toContain('__stdcall BitBlt')
  })

  it('位图高度取负值（顶朝下），否则冻结帧上下颠倒', () => {
    expect(embedSource).toContain('info.writeInt32LE(-height, 8)')
  })

  it('全黑的抓帧结果按失败处理（宁可黑一下，也不要一直黑）', () => {
    expect(embedSource).toContain('if (isBlankBitmap(pixels)) return null')
  })
})

describe('主进程接线：先抓帧、再隐藏；先显示、再撤帧', () => {
  it('通道值逐字一致，且登记为事件通道而不是 invoke 通道', () => {
    expect(CH.MIRROR_DRAG_FRAME).toBe('mirror:drag-frame')
    expect(EVENT_CHANNELS as readonly string[]).toContain(CH.MIRROR_DRAG_FRAME)
    expect(INVOKE_CHANNELS as readonly string[]).not.toContain(CH.MIRROR_DRAG_FRAME)
  })

  it('拖动开始：sendDragFrame 在 hideEmbedded 之前（否则抓到的是隐藏后的空窗口）', () => {
    const enter = windowSource.indexOf('const onEnterSizeMove = (): void => {')
    expect(enter).toBeGreaterThan(-1)
    const enterBody = windowSource.slice(enter, windowSource.indexOf('const onExitSizeMove', enter))
    const sendAt = enterBody.indexOf('sendDragFrame()')
    const hideAt = enterBody.indexOf('hideEmbedded(childHwnd)')
    expect(sendAt).toBeGreaterThan(-1)
    expect(hideAt).toBeGreaterThan(-1)
    expect(sendAt).toBeLessThan(hideAt)
  })

  it('拖动结束：showEmbedded 在发送「解冻」之前', () => {
    const exit = windowSource.indexOf('const onExitSizeMove = (): void => {')
    expect(exit).toBeGreaterThan(-1)
    const exitBody = windowSource.slice(exit, windowSource.indexOf('win.hookWindowMessage', exit))
    const showAt = exitBody.indexOf('showEmbedded(childHwnd)')
    const clearAt = exitBody.indexOf("dataUrl: ''")
    expect(showAt).toBeGreaterThan(-1)
    expect(clearAt).toBeGreaterThan(-1)
    expect(showAt).toBeLessThan(clearAt)
  })

  it('解冻载荷是空串（渲染层据此撤图）', () => {
    expect(windowSource).toContain("win.webContents.send(CH.MIRROR_DRAG_FRAME, { dataUrl: '' })")
  })

  it('cleanup 也要撤帧：拖拽中途解嵌时不能把静态图留在界面上', () => {
    const cleanupAt = windowSource.indexOf('win.unhookWindowMessage(WM_ENTERSIZEMOVE)')
    expect(cleanupAt).toBeGreaterThan(-1)
    const tail = windowSource.slice(cleanupAt, cleanupAt + 1200)
    expect(tail).toContain("dataUrl: ''")
  })

  it('冻结帧走 JPEG（PNG 一帧几 MB，走 IPC 会明显卡顿）', () => {
    expect(windowSource).toContain('image.toJPEG(80)')
    expect(windowSource).toContain("'data:image/jpeg;base64,'")
  })

  it('转屏遮罩带 motion，拖顶栏不带（拖动仍按比例居中）', () => {
    const cover = windowSource.indexOf('const spinPayload = (')
    expect(cover).toBeGreaterThan(-1)
    const coverBody = windowSource.slice(cover, windowSource.indexOf('const onEnterSizeMove', cover))
    expect(coverBody).toContain("motion: 'still'")
    expect(coverBody).toContain("motion: 'spin'")
    const enter = windowSource.indexOf('const onEnterSizeMove = (): void => {')
    const enterBody = windowSource.slice(enter, windowSource.indexOf('const onExitSizeMove', enter))
    expect(enterBody).toContain('sendDragFrame()')
    expect(enterBody).not.toContain('motion:')
  })
})

describe('渲染层：冻结时显示这一帧、并藏掉占位提示', () => {
  it('订阅了 onDragFrame，并用 flushSync 立刻提交冻帧（否则 SW_HIDE 会先露出等待文案）', () => {
    expect(viewSource).toContain('window.api.mirror.onDragFrame')
    expect(viewSource).toContain('flushSync')
  })

  it('画面区渲染解冻帧的 img（object-contain，与 fitRect 留黑边口径一致）', () => {
    expect(viewSource).toContain('object-contain')
    expect(viewSource).toContain("dragFrame !== ''")
  })

  it('转屏清晰帧不用 object-cover，模糊底才铺满', () => {
    expect(viewSource).toContain('mirror-frame-blur')
    expect(viewSource).toContain('object-cover')
    expect(viewSource).toContain('object-contain')
    const sharp = viewSource.indexOf('mirror-frame-sharp pointer-events-none absolute inset-0')
    expect(sharp).toBeGreaterThan(-1)
    expect(viewSource.slice(sharp, sharp + 180)).toContain('object-contain')
    expect(viewSource.slice(sharp, sharp + 180)).not.toContain('object-cover')
    expect(viewSource).not.toContain('frame.fill')
  })

  it('冻结期间不显示「正在等待设备画面出现」那行提示', () => {
    // 提示文字必须在 dragFrame === '' 的分支里 —— 否则它会从 object-contain
    // 的留黑边区域透出来，用户依然能看到「黑色背景以及提示」。
    const waitingAt = viewSource.indexOf("t('mirror.waiting')")
    expect(waitingAt).toBeGreaterThan(-1)
    const guardAt = viewSource.lastIndexOf("dragFrame === ''", waitingAt)
    expect(guardAt).toBeGreaterThan(-1)
    expect(waitingAt - guardAt).toBeLessThan(400)
  })
})
