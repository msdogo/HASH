import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/*
 * 「拖动投屏窗口顶栏卡顿」的修复门禁 —— 用户原话：
 * 「拖动投屏窗口顶栏的时候很卡」。
 *
 * ===== 根因（实测，不是猜的）=====
 * 拖拽走 Windows 原生 modal move loop，期间 Electron 根本不派发 'resize'，
 * 所以 onResize / 看门狗 / focusEmbedded 都不在拖拽路径上。Win32 探针实测：
 * 拖动时宿主消息循环 p50 0.9ms、窗口与光标偏移恒为 156,16（零滞后）、
 * MoveWindow 只要 1.5ms。真正慢的是 DWM：宿主每移动 1px 都要把
 * 「宿主窗口 + 持续刷新的视频子窗口」重新合成一遍。
 *
 * 修法：WM_ENTERSIZEMOVE 时 SW_HIDE 掉视频子窗口，WM_EXITSIZEMOVE 时再显示回来
 * —— 拖动期间移动的只是一个空壳窗口。
 *
 * ===== 为什么是源码门禁而不是行为测试 =====
 * 真正的接线全挂在主进程的 BrowserWindow 上（hookWindowMessage），本工程
 * environment: node、没有 electron mock（同 tests/mirror-window-title.test.ts 的说明）。
 * 而这几行恰好是「后续重构最容易改回去」的地方：改成 200ms 去抖、把 SW_HIDE 换成
 * 改尺寸、忘了 cleanup 里的兜底显示 —— 每一条都会把卡顿或黑屏带回来，且都不报错。
 */

const root = path.resolve(import.meta.dirname, '..')
const windowSource = readFileSync(path.join(root, 'electron/mirror/window.ts'), 'utf8')
const embedSource = readFileSync(path.join(root, 'electron/mirror/embed.ts'), 'utf8')

describe('消息号：必须是 winuser.h 的原值（写错就是静默不生效）', () => {
  it('WM_ENTERSIZEMOVE = 0x0231 / WM_EXITSIZEMOVE = 0x0232', () => {
    expect(windowSource).toContain('const WM_ENTERSIZEMOVE = 0x0231')
    expect(windowSource).toContain('const WM_EXITSIZEMOVE = 0x0232')
  })

  it('两个消息都真的挂到窗口上了（只定义不算接线）', () => {
    expect(windowSource).toContain('win.hookWindowMessage(WM_ENTERSIZEMOVE, onEnterSizeMove)')
    expect(windowSource).toContain('win.hookWindowMessage(WM_EXITSIZEMOVE, onExitSizeMove)')
  })
})

describe('拖拽期间：进入即藏、退出即显', () => {
  it('进入时 SW_HIDE，退出时 SW_SHOW，且顺序不能反', () => {
    const enterStart = windowSource.indexOf('const onEnterSizeMove = (): void => {')
    const exitStart = windowSource.indexOf('const onExitSizeMove = (): void => {')
    expect(enterStart).toBeGreaterThan(-1)
    expect(exitStart).toBeGreaterThan(enterStart)

    const enterBody = windowSource.slice(enterStart, exitStart)
    const exitBody = windowSource.slice(exitStart, windowSource.indexOf('win.hookWindowMessage(WM_ENTERSIZEMOVE'))

    expect(enterBody).toContain('dragFrozen = true')
    expect(enterBody).toContain('hideEmbedded(childHwnd)')
    expect(enterBody).not.toContain('resizeEmbedded')

    // 松手必须先显示回来，再摆几何 —— 反过来的话那一帧是藏在旧尺寸上的
    expect(exitBody).toContain('dragFrozen = false')
    const showAt = exitBody.indexOf('showEmbedded(childHwnd)')
    const resizeAt = exitBody.indexOf('resizeEmbedded(childHwnd')
    expect(showAt).toBeGreaterThan(-1)
    expect(resizeAt).toBeGreaterThan(showAt)
    expect(exitBody).toContain('raiseEmbedded(hostHwnd, childHwnd)')
    expect(exitBody).toContain('clearHostTopmost(hostHwnd)')
  })

  it('两个处理函数都先判 dragFrozen，重复消息不会重入', () => {
    const enterStart = windowSource.indexOf('const onEnterSizeMove = (): void => {')
    const enterBody = windowSource.slice(enterStart, windowSource.indexOf('const onExitSizeMove'))
    expect(enterBody).toContain('if (win.isDestroyed() || dragFrozen) return')

    const exitStart = windowSource.indexOf('const onExitSizeMove = (): void => {')
    const exitBody = windowSource.slice(exitStart, windowSource.indexOf('win.hookWindowMessage(WM_ENTERSIZEMOVE'))
    // 没进入过拖拽就收到 EXITSIZEMOVE（例如别的窗口发来的）不该白做一次重摆
    expect(exitBody).toContain('if (!dragFrozen) return')
  })
})

describe('看门狗：拖拽期间不许按「应有矩形」去摆一个看不见的窗口', () => {
  it('watchdog 里 animating 之后紧跟 dragFrozen 短路', () => {
    const watchdogStart = windowSource.indexOf('const watchdog = setInterval(')
    expect(watchdogStart).toBeGreaterThan(-1)
    const watchdogBody = windowSource.slice(watchdogStart, windowSource.indexOf('watchdog.unref?.()'))
    const animatingAt = watchdogBody.indexOf('if (animating) return')
    const frozenAt = watchdogBody.indexOf('if (dragFrozen) return')
    expect(animatingAt).toBeGreaterThan(-1)
    expect(frozenAt).toBeGreaterThan(animatingAt)
  })
})

describe('cleanup：SW_HIDE 是粘住的，关窗/解嵌必须能还回来', () => {
  it('解挂 hook，且 dragFrozen 为真时显式 showEmbedded', () => {
    const cleanupStart = windowSource.indexOf('win.hookWindowMessage(WM_ENTERSIZEMOVE, onEnterSizeMove)')
    const cleanupBody = windowSource.slice(cleanupStart, cleanupStart + 900)
    expect(cleanupBody).toContain('win.unhookWindowMessage(WM_ENTERSIZEMOVE)')
    expect(cleanupBody).toContain('win.unhookWindowMessage(WM_EXITSIZEMOVE)')
    expect(cleanupBody).toContain('if (dragFrozen) showEmbedded(childHwnd)')
    // 兜底之后必须复位，否则残留的 true 会让后续看门狗永远短路
    expect(cleanupBody).toContain('dragFrozen = false')
  })
})

describe('embed.ts：两个开关必须用 Win32 的「事实」验收', () => {
  it('SW_HIDE = 0，与既有的 SW_SHOW = 5 成对', () => {
    expect(embedSource).toContain('const SW_HIDE = 0')
    expect(embedSource).toContain('const SW_SHOW = 5')
  })

  it('hideEmbedded 用 !IsWindowVisible 验收（ShowWindow 的返回值是「调用前是否可见」）', () => {
    const start = embedSource.indexOf('export function hideEmbedded(')
    expect(start).toBeGreaterThan(-1)
    const body = embedSource.slice(start, embedSource.indexOf('export function showEmbedded('))
    expect(body).toContain('if (!l.IsWindow(childHwnd)) return false')
    expect(body).toContain('l.ShowWindow(childHwnd, SW_HIDE)')
    expect(body).toContain('return !l.IsWindowVisible(childHwnd)')
    // 不许改成改尺寸：那会触发 scrcpy 的 WM_SIZE 与渲染表面重建（更贵且会闪）
    expect(body).not.toContain('MoveWindow')
  })

  it('showEmbedded 对称，同样判活再显示', () => {
    const start = embedSource.indexOf('export function showEmbedded(')
    const body = embedSource.slice(start, start + 700)
    expect(body).toContain('if (!l.IsWindow(childHwnd)) return false')
    expect(body).toContain('l.ShowWindow(childHwnd, SW_SHOW)')
    expect(body).toContain('return l.IsWindowVisible(childHwnd)')
  })

  it('两者都 try/catch 兜住（koffi 绑定失败不能让投屏整体挂掉）', () => {
    const start = embedSource.indexOf('export function hideEmbedded(')
    const end = embedSource.indexOf('export function showEmbedded(') + 700
    const body = embedSource.slice(start, end)
    expect(body.match(/catch/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
  })
})
