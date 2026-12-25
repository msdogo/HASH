import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  TRANSFER_AUTO_HIDE_MS,
  TRANSFER_HOVER_RESUME_MIN_MS,
  createTransferDrawerController,
  hasNewTransferActivity,
} from '../src/shared/transfer-drawer'
import type { TransferStatus, TransferTask } from '../src/shared/transfer'
import { FileToolbar } from '../src/components/FileToolbar'
import { DeviceRail } from '../src/components/DeviceRail'
import { TransferQueuePanel } from '../src/components/TransferDock'
import { FilesPage } from '../src/pages/FilesPage'
import { App } from '../src/App'
import { t, tf } from '../src/shared/i18n'
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_STORAGE_KEY,
  clampSidebarWidth,
  readStoredSidebarWidth,
  writeStoredSidebarWidth,
} from '../src/shared/sidebar'
import {
  deviceWorkspaceState,
  firstOnlineDevice,
  onlineDeviceSerials,
} from '../src/shared/device-view'
import type { DeviceSession } from '../src/shared/types'

function makeTask(id: string, status: TransferStatus, overrides: Partial<TransferTask> = {}): TransferTask {
  return {
    id,
    serial: '9N9CN2G0012A3P',
    direction: 'pull',
    src: '/sdcard/DCIM/' + id + '.jpg',
    dst: 'D:/Downloads/' + id + '.jpg',
    totalBytes: 1024,
    doneBytes: status === 'done' ? 1024 : 256,
    status,
    attempt: 0,
    createdAt: 1000,
    ...overrides,
  }
}

interface ScheduledTimer {
  dueAt: number
  run: () => void
  canceled: boolean
}

function createFakeClock() {
  let time = 0
  const timers: ScheduledTimer[] = []

  const schedule = (delayMs: number, run: () => void): (() => void) => {
    const entry: ScheduledTimer = { dueAt: time + delayMs, run, canceled: false }
    timers.push(entry)
    return () => { entry.canceled = true }
  }

  const advance = (ms: number): void => {
    time += ms
    let fired = true
    while (fired) {
      fired = false
      const next = timers.find((t) => !t.canceled && t.dueAt <= time)
      if (next !== undefined) {
        next.canceled = true
        next.run()
        fired = true
      }
    }
  }

  return {
    now: () => time,
    schedule,
    advance,
    activeCount: () => timers.filter((t) => !t.canceled).length,
  }
}

describe('hasNewTransferActivity', () => {
  it('首屏基线未建立时，历史已完成/失败任务不触发自动弹窗', () => {
    const oldDone = makeTask('t1', 'done')
    const oldFailed = makeTask('t2', 'failed')
    expect(hasNewTransferActivity([], [oldDone, oldFailed], false)).toBe(false)
  })

  it('首屏基线未建立但出现活跃传输任务时触发自动弹窗', () => {
    expect(hasNewTransferActivity([], [makeTask('t1', 'running')], false)).toBe(true)
    expect(hasNewTransferActivity([], [makeTask('t1', 'queued')], false)).toBe(true)
  })

  it('基线建立后，新入队任务（包含秒完成的极小文件）触发自动弹窗', () => {
    expect(hasNewTransferActivity([], [makeTask('t1', 'queued')], true)).toBe(true)
    expect(hasNewTransferActivity([], [makeTask('t2', 'done')], true)).toBe(true)
  })

  it('已知任务的进度更新、自然完成与清除已完成不重复触发', () => {
    const running1 = makeTask('t1', 'running', { doneBytes: 100 })
    const running2 = makeTask('t1', 'running', { doneBytes: 800 })
    const finished = makeTask('t1', 'done', { doneBytes: 1024 })
    expect(hasNewTransferActivity([running1], [running2], true)).toBe(false)
    expect(hasNewTransferActivity([running2], [finished], true)).toBe(false)
    expect(hasNewTransferActivity([finished], [], true)).toBe(false)
  })

  it('失败或取消任务被重试回到排队/运行态时触发自动弹窗', () => {
    const failed = makeTask('t1', 'failed')
    const retried = makeTask('t1', 'queued', { attempt: 1 })
    const canceled = makeTask('t2', 'canceled')
    const retried2 = makeTask('t2', 'running', { attempt: 1 })
    expect(hasNewTransferActivity([failed], [retried], true)).toBe(true)
    expect(hasNewTransferActivity([canceled], [retried2], true)).toBe(true)
  })
})

describe('createTransferDrawerController', () => {
  it('传输开始自动弹出，默认 10 秒后自动收起', () => {
    const clock = createFakeClock()
    let open = false
    const controller = createTransferDrawerController(
      {
        openTransfer: () => { open = true },
        closeTransfer: () => { open = false },
        schedule: clock.schedule,
        now: clock.now,
      },
      { tasks: [], loaded: true },
    )

    controller.onSnapshot([makeTask('t1', 'running')], true)
    expect(open).toBe(true)
    expect(TRANSFER_AUTO_HIDE_MS).toBe(10_000)

    clock.advance(9_999)
    expect(open).toBe(true)

    clock.advance(1)
    expect(open).toBe(false)
    controller.dispose()
  })

  it('倒计时内又有新传输时重置 10 秒计时；进度推送不重置计时', () => {
    const clock = createFakeClock()
    let open = false
    const controller = createTransferDrawerController(
      {
        openTransfer: () => { open = true },
        closeTransfer: () => { open = false },
        schedule: clock.schedule,
        now: clock.now,
      },
      { tasks: [], loaded: true },
    )

    const t1 = makeTask('t1', 'running', { doneBytes: 100 })
    controller.onSnapshot([t1], true)
    clock.advance(5_000)

    // 同一任务的进度更新不应重置倒计时
    controller.onSnapshot([makeTask('t1', 'running', { doneBytes: 500 })], true)
    clock.advance(2_000)
    expect(open).toBe(true)

    // 第 7 秒来了一个新任务，重置为完整 10 秒（第 17 秒才消失）
    const t2 = makeTask('t2', 'queued')
    controller.onSnapshot([makeTask('t1', 'running', { doneBytes: 600 }), t2], true)
    clock.advance(9_999)
    expect(open).toBe(true)
    clock.advance(1)
    expect(open).toBe(false)
    controller.dispose()
  })

  it('鼠标悬停在自动弹窗上会暂停倒计时，移出后继续并保留最小缓冲时间', () => {
    const clock = createFakeClock()
    let open = false
    const controller = createTransferDrawerController(
      {
        openTransfer: () => { open = true },
        closeTransfer: () => { open = false },
        schedule: clock.schedule,
        now: clock.now,
      },
      { tasks: [], loaded: true },
    )

    controller.onSnapshot([makeTask('t1', 'running')], true)
    clock.advance(9_500)
    controller.onHoverStart()

    // 悬停期间不管多久都不会自动关闭
    clock.advance(30_000)
    expect(open).toBe(true)

    // 移出后原剩余仅 500ms，触发 2000ms 保底缓冲
    controller.onHoverEnd()
    clock.advance(TRANSFER_HOVER_RESUME_MIN_MS - 1)
    expect(open).toBe(true)
    clock.advance(1)
    expect(open).toBe(false)
    controller.dispose()
  })

  it('用户手动点开「传输队列」时保持常驻不自动消失，即使期间有新传输', () => {
    const clock = createFakeClock()
    let open = false
    const controller = createTransferDrawerController(
      {
        openTransfer: () => { open = true },
        closeTransfer: () => { open = false },
        schedule: clock.schedule,
        now: clock.now,
      },
      { tasks: [], loaded: true },
    )

    controller.toggleManual(false)
    expect(open).toBe(true)

    controller.onSnapshot([makeTask('t1', 'running')], true)
    clock.advance(60_000)
    expect(open).toBe(true)

    controller.toggleManual(true)
    expect(open).toBe(false)
    controller.dispose()
  })

  it('用户在 10 秒内手动关闭或切换日志后取消定时器，且后续进度推送不重新弹出', () => {
    const clock = createFakeClock()
    let open = false
    let closeCalls = 0
    const controller = createTransferDrawerController(
      {
        openTransfer: () => { open = true },
        closeTransfer: () => {
          open = false
          closeCalls += 1
        },
        schedule: clock.schedule,
        now: clock.now,
      },
      { tasks: [], loaded: true },
    )

    controller.onSnapshot([makeTask('t1', 'running', { doneBytes: 100 })], true)
    expect(open).toBe(true)

    // 外部关闭（如点 × / Esc / 切去日志）
    open = false
    controller.close()
    expect(clock.activeCount()).toBe(0)

    // 进度继续推送不重新弹出
    controller.onSnapshot([makeTask('t1', 'running', { doneBytes: 700 })], true)
    expect(open).toBe(false)

    clock.advance(20_000)
    expect(closeCalls).toBe(0)
    controller.dispose()
  })
})

describe('FileToolbar 多选操作条位置稳定（不随弹窗左右挪动）', () => {
  it('选中文件时操作条始终居中定位，不含移向左侧的 left-5 偏移', () => {
    const noop = (): void => {}
    const html = renderToStaticMarkup(
      React.createElement(FileToolbar, {
        selectedCount: 1,
        ready: true,
        onCreateFolder: noop,
        onRename: noop,
        onDelete: noop,
        onCopy: noop,
        onCut: noop,
        onDownload: noop,
        onSelectAll: noop,
        onClearSelection: noop,
        query: '',
        onQueryChange: noop,
      }),
    )
    expect(html).toContain('left-1/2')
    expect(html).toContain('-translate-x-1/2')
    expect(html).not.toContain('left-5')
  })
})

describe('左侧设备栏可调宽度与内嵌传输队列', () => {
  it('clampSidebarWidth 正确钳制边界与非法值', () => {
    expect(clampSidebarWidth(100)).toBe(SIDEBAR_MIN_WIDTH)
    expect(clampSidebarWidth(800)).toBe(SIDEBAR_MAX_WIDTH)
    expect(clampSidebarWidth(312.6)).toBe(313)
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH)
    expect(clampSidebarWidth(Number.POSITIVE_INFINITY)).toBe(SIDEBAR_DEFAULT_WIDTH)
  })

  it('侧栏宽度支持安全持久化与损坏回退', () => {
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
    }
    expect(readStoredSidebarWidth(fakeStorage)).toBe(SIDEBAR_DEFAULT_WIDTH)
    writeStoredSidebarWidth(330, fakeStorage)
    expect(store.get(SIDEBAR_STORAGE_KEY)).toBe('330')
    expect(readStoredSidebarWidth(fakeStorage)).toBe(330)
    store.set(SIDEBAR_STORAGE_KEY, 'not-a-number')
    expect(readStoredSidebarWidth(fakeStorage)).toBe(SIDEBAR_DEFAULT_WIDTH)
  })

  it('App 渲染可拖拽的侧栏分隔条，移除日志入口，且底栏左下为传输、右下为信息提示', () => {
    const html = renderToStaticMarkup(React.createElement(App))
    expect(html).toContain('role="separator"')
    expect(html).toContain('aria-orientation="vertical"')
    expect(html).toContain('cursor-col-resize')
    // 右下角不再渲染日志入口
    expect(html).not.toContain(t('log.title'))
    // 底栏左侧为传输开关，右侧为信息展示
    const transferPos = html.indexOf('data-testid="footer-transfer-slot"')
    const noticePos = html.indexOf('data-testid="footer-notice-slot"')
    expect(transferPos).toBeGreaterThan(-1)
    expect(noticePos).toBeGreaterThan(transferPos)
  })

  it('DeviceRail 在侧栏内部渲染与侧栏等宽的传输队列面板', () => {
    const html = renderToStaticMarkup(
      <DeviceRail
        width={310}
        bottomPanel={<TransferQueuePanel embedded />}
      />,
    )
    expect(html).toContain('width:310px')
    expect(html).toContain('aria-label="' + t('transfer.drawerTitle') + '"')
    // 面板落在 <aside> 内部，宽度随侧栏同步，不走右下角绝对定位
    const aside = html.slice(html.indexOf('<aside'), html.indexOf('</aside>'))
    expect(aside).toContain(t('transfer.drawerTitle'))
    expect(aside).not.toContain('right-3.5')
  })
})

describe('离线设备重置右侧文件管理栏并展示默认提示页', () => {
  const onlineDev: DeviceSession = {
    serial: 'A5F5',
    status: 'device',
    transport: 'usb',
    model: 'Redmi K30 Pro',
    android: '12',
    lastSeenAt: 1,
  }
  const offlineDev: DeviceSession = {
    serial: 'JAD50',
    status: 'offline',
    transport: 'usb',
    model: 'JAD AL50',
    lastSeenAt: 1,
  }

  it('deviceWorkspaceState 与 onlineDeviceSerials 准确区分在线与离线设备', () => {
    expect(deviceWorkspaceState(undefined)).toBe('none')
    expect(deviceWorkspaceState(onlineDev)).toBe('online')
    expect(deviceWorkspaceState(offlineDev)).toBe('offline')
    expect(deviceWorkspaceState({ status: 'unauthorized' })).toBe('unauthorized')
    expect(deviceWorkspaceState({ status: 'recovery' })).toBe('unavailable')
    expect(onlineDeviceSerials([onlineDev, offlineDev])).toEqual(['A5F5'])
    expect(firstOnlineDevice([offlineDev, onlineDev])?.serial).toBe('A5F5')
  })

  it('选中离线设备时展示默认离线提示页与一键切换入口，不渲染文件工具栏与列表', () => {
    const html = renderToStaticMarkup(
      <FilesPage initial={{ serial: 'JAD50', devices: [onlineDev, offlineDev] }} />,
    )
    expect(html).toContain('data-testid="files-offline-state"')
    expect(html).toContain(t('devices.offlineTitle'))
    expect(html).toContain(tf('devices.offlineHint', { name: 'JAD AL50' }))
    expect(html).toContain(tf('devices.switchOnline', { name: 'Redmi K30 Pro' }))
    // 不应渲染文件页的搜索框或新建按钮
    expect(html).not.toContain(t('files.searchPlaceholder'))
    expect(html).not.toContain(t('op.toolbar.newFolder'))
  })
})
