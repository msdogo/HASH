import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/*
 * 「重置窗口大小」= 按**当前画面**判断黑块在哪一对方向，只收那一边（另一维不动）。
 *
 * 历史：① 最初恢复「投屏成功那一刻实测到」的尺寸 —— 画面比例变过时记录值就是旧比例，
 * 用户看到「点了重置，黑块还在」。② 中途改成整体按比例重算 —— 宽度收了，高度也被
 * 改掉，用户明确拒绝：「另外两个贴合的高度固定不动」。所以现在是单轴修正。
 *
 * ===== 为什么是源码静态门禁 =====
 * 缺陷现场：竖屏 MI 6 打开投屏，窗口实测 539×900；点重置后变成 523×900，
 * 少的 16px 被 fitRect 摊成上下各 17px 黑边（用户看到的「重置后上下多两条黑边」）。
 * 成因是 resetSize 用会话探测值重算，而 open() 用的是 measureStableVideoRect
 * 量到的实测值 —— 两套口径差 16px。
 *
 * 要观测的行为全都发生在主进程的 BrowserWindow 上（getContentSize / setContentSize），
 * 而本工程 environment: node、没有给 electron 做 mock（见 tests/mirror-window-title.test.ts
 * 的同类说明），所以沿用 readFileSync 断言，锁住「容易在后续重构里被改回去」的几行。
 *
 * 算法本身（windowFitSize 的回退路径）仍有真单元测试，见 tests/mirror-reset-size.test.ts。
 */

const root = path.resolve(import.meta.dirname, '..')
const source = readFileSync(path.join(root, 'electron/mirror/window.ts'), 'utf8')

/** resetSize 的源码块（到方法结束）。 */
const resetStart = source.indexOf('resetSize(serial: string): void {')
const resetBlock = resetStart < 0 ? '' : source.slice(resetStart, source.indexOf('\n  },\n}', resetStart))

describe('重置窗口大小恢复投屏成功时的尺寸', () => {
  it('成功路径记录 getContentSize() 的结果', () => {
    expect(source).toContain('const [defaultWidth, defaultHeight] = win.getContentSize()')
    expect(source).toContain(
      'entry.defaultSize = autoDefaultSize ?? { width: defaultWidth, height: defaultHeight }',
    )
  })

  it('有记忆时记录的是自动算式尺寸，不是记忆尺寸', () => {
    /*
     * 0.11.18 的缺陷：开窗用了记忆值 → getContentSize() 返回的就是记忆值 →
     * 重置把它设回同一个数，记忆清了窗口没动，看着像「重置失效」。
     * 守两件事：自动尺寸被单独算出来、且优先被记进 defaultSize。
     */
    expect(source).toContain('let autoDefaultSize: { width: number; height: number } | null = null')
    expect(source).toContain('if (remembered !== null) {')
    // 实际落地一次（而不是估算）：差几像素会被 fitRect 摊成黑边
    expect(source).toContain('autoDefaultSize = fitContentIntoWorkArea(win, autoWanted)')
    // 转屏那两处同理：fitted 可能是记忆值，必须存 autoSize。
    // 断言要带 'entry.defaultSize = ' 前缀：target 那一行也含 { width: fitted.width, ... }，
    // 裸子串会误判成「还在存 fitted」。
    expect(source).not.toContain(
      'entry.defaultSize = { width: fitted.width, height: fitted.height }',
    )
    expect(source).toContain('entry.defaultSize = { width: autoSize.width, height: autoSize.height }')
  })

  it('记录发生在按实测视频尺寸 setContentSize 之后', () => {
    /*
     * :262 那次 setContentSize(fitted.width, fitted.height) 才是窗口的最终尺寸
     * （它用 measureStableVideoRect 的实测值）。记在它之前 = 记到建窗时的推算值
     * = 523 而不是 539，缺陷原样复发。
     */
    /*
     * 那次「按实测视频尺寸夹进屏幕可用区域」的操作现在收在 fitContentIntoWorkArea 里
     * （它内部要两趟量边框才能把窗口真正塞进屏幕，见该函数注释），
     * 所以这里断言辅助函数被调用、且记录发生在它之后。
     */
    /*
     * 这里只锚到函数名，不锚完整的一行调用：那次调用因为是「档位比例」的第 5 个
     * 位置参数而被拆成了多行（读起来更清楚），行程式的字面量锚点会随着换行失效，
     * 而它想守的是「先按实测尺寸定尺寸、后记录」这个顺序。
     */
    const setFitted = source.indexOf('fitContentIntoWorkArea(')
    const record = source.indexOf('win.getContentSize()')
    expect(setFitted).toBeGreaterThan(-1)
    expect(record).toBeGreaterThan(-1)
    expect(record).toBeGreaterThan(setFitted)
  })

  it('resetSize 按当前画面重算（记录值只作量不到画面时的回退）', () => {
    expect(resetBlock).not.toBe('')
    /*
     * 主路径必须是「取当前画面 → 重算」，不能再直接 setContentSize(记录值)：
     * 那条路径正是用户报的黑块来源（记录值是转屏前/记忆值时的旧比例）。
     */
    expect(resetBlock).toContain('const video = currentVideo()')
    expect(resetBlock).toContain('fitToVideo(video)')
    expect(resetBlock).toContain('resetContentSize(')
    /*
     * 「当前尺寸」必须现读 getContentSize()：用户正是靠拖拽改它，缓存下来的值一定比
     * 真实值旧，判出来的黑块方向就是错的。axis 判定也要真的被用上 ——
     * axis 为 none 时不动尺寸，否则每点一次窗口都会微抖。
     */
    expect(resetBlock).toContain('entry.win.getContentSize()')
    expect(resetBlock).toContain("if (size.axis !== 'none') entry.win.setContentSize(size.width, size.height)")
    // 记录值只剩下「连画面都量不到」的那条兜底分支
    expect(resetBlock).toContain('setContentSize(entry.defaultSize.width, entry.defaultSize.height)')
    /*
     * 回退函数只能有**一个**调用点，且在 defaultSize === null 的分支里。
     * 「两处都调」或「先算再判断」都会让记录值被覆盖 —— 缺陷原样复发。
     */
    const fallbackCalls = resetBlock.split('fallbackSize()').length - 1
    expect(fallbackCalls).toBe(1) // 只有 defaultSize === null 那一处调用
    expect(resetBlock).toContain('if (entry.defaultSize === null) fallbackSize()')
  })

  it('重算优先用 entry.video（与 liveVideo 同源），其次子窗口实测，最后会话屏参', () => {
    /*
     * 三级回退的顺序是行为的一部分：反过来（先量子窗口）在转屏那一瞬间会拿到
     * 旧的子窗口尺寸，重置又把画面按旧比例摆回去 —— 黑块复发。
     */
    const order = [
      resetBlock.indexOf('entry.video !== null'),
      resetBlock.indexOf('windowRectOf(entry.embedded.childHwnd)'),
      resetBlock.indexOf('videoSizeFor(entry.session.screen'),
    ]
    expect(order[0]).toBeGreaterThan(-1)
    expect(order[1]).toBeGreaterThan(order[0])
    expect(order[2]).toBeGreaterThan(order[1])
  })

  it('重算后把窗口挪回屏幕内（否则缩小的窗口可能整块落在屏幕外）', () => {
    expect(resetBlock).toContain('clampWindowPosition(')
    expect(resetBlock).toContain('setPosition(')
    // 位置夹取必须在 setContentSize 之后，否则夹的是旧尺寸的位置
    expect(resetBlock.indexOf('clampWindowPosition(')).toBeGreaterThan(
      resetBlock.indexOf('setContentSize(size.width, size.height)'),
    )
  })

  it('最大化/全屏状态下先还原（否则 setContentSize 是空操作）', () => {
    expect(resetBlock).toContain('unmaximize()')
    expect(resetBlock).toContain('setFullScreen(false)')
    // 必须先还原再设尺寸
    expect(resetBlock.indexOf('unmaximize()')).toBeLessThan(
      resetBlock.indexOf('setContentSize(entry.defaultSize.width'),
    )
  })

  it('子窗口宽高比用实测尺寸（设备转屏后按 session.screen 推算会拉扁画面）', () => {
    expect(resetBlock).toContain('windowRectOf(entry.embedded.childHwnd)')
  })

  it('Entry 里 defaultSize 初始为 null（open 尚未走完时重置是安全空操作）', () => {
    expect(source).toContain('defaultSize: null')
    expect(source).toContain('defaultSize: { width: number; height: number } | null')
    // 回退分支必须存在，否则 null 时会什么都不做
    expect(resetBlock).toContain('if (entry.defaultSize === null) fallbackSize()')
  })
})
