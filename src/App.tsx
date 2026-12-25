import { useCallback, useEffect, useRef, useState } from 'react'
import { DeviceRail } from './components/DeviceRail'
import { TransferDock, TransferQueuePanel } from './components/TransferDock'
import { WindowControls } from './components/WindowControls'
import { SettingsWindow } from './components/SettingsWindow'
import { MirrorWindow, serialFromHash } from './components/MirrorWindow'
import { FilesPage } from '@/pages/FilesPage'
import { OverviewPage } from '@/pages/OverviewPage'
import { AppsPage } from '@/pages/AppsPage'
import { useTransferStore } from '@/store/transferStore'
import { useSettingsStore } from '@/store/settingsStore'
import { Settings } from 'lucide-react'
import appIcon from '@/assets/app-icon.png'
import { t } from '@shared/i18n'
import { pageAfterSelectDevice, settingsClickOpensWindow, type Page } from '@shared/nav'
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  readStoredSidebarWidth,
  writeStoredSidebarWidth,
} from '@shared/sidebar'
import { createTransferDrawerController, type TransferDrawerController } from '@shared/transfer-drawer'

export interface AppProps {
  initial?: { page?: Page; settingsWindow?: boolean; mirrorSerial?: string }
}

function windowRoute(): string {
  if (typeof window !== 'undefined') {
    const injected = (window as unknown as { __HASH_WINDOW_ROUTE__?: string }).__HASH_WINDOW_ROUTE__
    if (typeof injected === 'string' && injected !== '') return injected
  }
  return typeof location === 'undefined' ? '' : location.hash
}

function mirrorSerialOf(props: AppProps): string {
  if (props.initial?.mirrorSerial !== undefined) return props.initial.mirrorSerial
  if (props.initial?.settingsWindow === true || props.initial?.page !== undefined) return ''
  return serialFromHash(windowRoute())
}

function isSettingsWindow(props: AppProps): boolean {
  if (props.initial !== undefined && props.initial.settingsWindow !== undefined) {
    return props.initial.settingsWindow
  }
  return windowRoute() === '#/settings'
}

export function App(props: AppProps = {}) {
  // 订阅语言设置，保证主窗口、设置窗口和投屏窗口在切换中英文时全部即时重绘
  const _language = useSettingsStore((state) => state.data?.language ?? 'zh')
  void _language
  const [page, setPage] = useState<Page>(props.initial?.page ?? 'files')
  const [transferOpen, setTransferOpen] = useState(false)
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readStoredSidebarWidth())
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const transferDrawerRef = useRef<TransferDrawerController | null>(null)
  const sidebarWidthRef = useRef<number>(sidebarWidth)
  sidebarWidthRef.current = sidebarWidth

  const settingsWindow = isSettingsWindow(props)
  const mirrorSerial = settingsWindow ? '' : mirrorSerialOf(props)
  const isMainWindow = !settingsWindow && mirrorSerial === ''

  useEffect(() => {
    if (!isMainWindow) return
    const initial = useTransferStore.getState()
    const controller = createTransferDrawerController(
      {
        openTransfer: () => { setTransferOpen(true) },
        closeTransfer: () => { setTransferOpen(false) },
        schedule: (delayMs, run) => {
          const timer = setTimeout(run, delayMs)
          return () => { clearTimeout(timer) }
        },
      },
      { tasks: initial.snapshot.tasks, loaded: initial.loaded },
    )
    transferDrawerRef.current = controller
    const unsubscribe = useTransferStore.subscribe((state, previous) => {
      if (state.snapshot === previous.snapshot && state.loaded === previous.loaded) return
      controller.onSnapshot(state.snapshot.tasks, state.loaded)
    })
    return () => {
      unsubscribe()
      controller.dispose()
      if (transferDrawerRef.current === controller) {
        transferDrawerRef.current = null
      }
    }
  }, [isMainWindow])

  useEffect(() => {
    if (!transferOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      transferDrawerRef.current?.close()
      setTransferOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [transferOpen])

  const commitSidebarWidth = useCallback((nextWidth: number) => {
    const clamped = clampSidebarWidth(nextWidth)
    setSidebarWidth(clamped)
    writeStoredSidebarWidth(clamped)
  }, [])

  const handleResizeStart = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarWidthRef.current
    setResizingSidebar(true)
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMouseMove = (moveEvent: MouseEvent): void => {
      const next = clampSidebarWidth(startWidth + (moveEvent.clientX - startX))
      sidebarWidthRef.current = next
      setSidebarWidth(next)
    }
    const onMouseUp = (): void => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
      setResizingSidebar(false)
      writeStoredSidebarWidth(sidebarWidthRef.current)
    }

    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
  }, [])

  const handleResizeKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      commitSidebarWidth(sidebarWidthRef.current - 16)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      commitSidebarWidth(sidebarWidthRef.current + 16)
    } else if (event.key === 'Home') {
      event.preventDefault()
      commitSidebarWidth(SIDEBAR_DEFAULT_WIDTH)
    }
  }, [commitSidebarWidth])

  if (settingsWindow) {
    return <SettingsWindow />
  }

  if (mirrorSerial !== '') {
    return <MirrorWindow initial={{ serial: mirrorSerial }} />
  }

  const handleToggleTransfer = (): void => {
    const controller = transferDrawerRef.current
    if (controller !== null) {
      controller.toggleManual(transferOpen)
      return
    }
    setTransferOpen((current) => !current)
  }

  const handleCloseTransfer = (): void => {
    transferDrawerRef.current?.close()
    setTransferOpen(false)
  }

  return (
    <div className="relative flex h-screen flex-col bg-[#E9ECEE] text-[#141618]">
      <header
        data-tauri-drag-region
        className="flex h-[44px] shrink-0 items-stretch justify-between bg-[#E9ECEE] pl-3.5"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <h1
          data-tauri-drag-region
          className="flex items-center gap-2 text-sm font-bold tracking-[-0.025em] text-[#141618]"
        >
          <img src={appIcon} alt="" aria-hidden="true" className="pointer-events-none h-[22px] w-[22px] rounded-[6px]" />
          {t('app.name')}
        </h1>

        <span
          className="ml-auto flex items-stretch"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <button
            type="button"
            onClick={() => {
              setPage(settingsClickOpensWindow(page).page)
              void window.api.window.openSettings()
            }}
            title={t('nav.settings')}
            aria-label={t('nav.settings')}
            className="flex items-center gap-1.5 px-3 text-xs text-[#4E565E] transition-colors duration-150 hover:bg-[#DFE4E7] hover:text-[#141618]"
          >
            <Settings className="h-3.5 w-3.5" aria-hidden="true" />
            {t('nav.settings')}
          </button>
          <span className="mx-0.5 my-auto h-4 w-px bg-[#D0D6DB]" aria-hidden="true" />
          <WindowControls />
        </span>
      </header>

      <div className="flex min-h-0 flex-1 pr-2">
        <DeviceRail
          width={sidebarWidth}
          overviewActive={page === 'overview'}
          onSelectOverview={() => { setPage('overview') }}
          onSelectDevice={() => { setPage(pageAfterSelectDevice(page)) }}
          bottomPanel={
            transferOpen ? (
              <TransferQueuePanel
                embedded
                onClose={handleCloseTransfer}
                onMouseEnter={() => { transferDrawerRef.current?.onHoverStart() }}
                onMouseLeave={() => { transferDrawerRef.current?.onHoverEnd() }}
              />
            ) : undefined
          }
        />
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t('sidebar.resize')}
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={SIDEBAR_MAX_WIDTH}
          aria-valuenow={sidebarWidth}
          title={t('sidebar.resizeHint')}
          onMouseDown={handleResizeStart}
          onDoubleClick={() => { commitSidebarWidth(SIDEBAR_DEFAULT_WIDTH) }}
          onKeyDown={handleResizeKeyDown}
          className={
            'group relative z-10 -mx-[2px] w-[8px] shrink-0 cursor-col-resize select-none outline-none ' +
            (resizingSidebar ? 'bg-[#E8491D]/15' : 'hover:bg-[#E8491D]/10 focus-visible:bg-[#E8491D]/15')
          }
        >
          <span
            aria-hidden="true"
            className={
              'pointer-events-none absolute inset-y-4 left-1/2 w-[2px] -translate-x-1/2 rounded-full transition-colors duration-150 ' +
              (resizingSidebar ? 'bg-[#E8491D]' : 'bg-transparent group-hover:bg-[#E8491D]/70')
            }
          />
        </div>
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[12px] border border-[#D8DDE1] bg-white shadow-[-1px_-1px_0_rgba(255,255,255,0.85),0_2px_10px_rgba(20,22,24,0.04)]">
          {page === 'files'
            ? <FilesPage page={page} onSelectPage={setPage} />
            : page === 'overview'
              ? <OverviewPage />
              : <AppsPage page={page} onSelectPage={setPage} />}
        </main>
      </div>

      <TransferDock
        hideDrawer
        drawerOpen={transferOpen}
        onToggleTransfer={handleToggleTransfer}
        onCloseTransfer={handleCloseTransfer}
      />
    </div>
  )
}

export default App
