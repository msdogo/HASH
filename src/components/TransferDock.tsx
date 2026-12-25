import { useMemo, useState } from 'react'
import { ArrowDownToLine, ArrowUpFromLine, Ban, Info, RefreshCw, X, AlertTriangle as Warn } from 'lucide-react'
import { dockRows, hasFinishedTransfer } from '@shared/transfer-view'
import { errorText, t, tf } from '@shared/i18n'
import { useDeviceStore } from '@/store/deviceStore'
import { useTransferStore } from '@/store/transferStore'
import { useFileStore } from '@/store/fileStore'

export interface TransferDockProps {
  /** 抽屉开关状态（由父级 App 协调）。 */
  drawerOpen?: boolean
  /** 当传输队列嵌入左侧设备栏时，底栏不再重复渲染悬浮窗。 */
  hideDrawer?: boolean
  onToggleTransfer?: () => void
  onCloseTransfer?: () => void
  onDrawerMouseEnter?: () => void
  onDrawerMouseLeave?: () => void
  initial?: { notice?: string | null }
}

export interface TransferQueuePanelProps {
  onClose?: () => void
  onMouseEnter?: () => void
  onMouseLeave?: () => void
  /** 侧栏内嵌模式：宽度完全跟随左侧设备栏，不浮在右侧文件区上。 */
  embedded?: boolean
}

export function TransferQueuePanel(props: TransferQueuePanelProps = {}) {
  const snapshot = useTransferStore((state) => state.snapshot)
  const enqueue = useTransferStore((state) => state.enqueue)
  const cancel = useTransferStore((state) => state.cancel)
  const retry = useTransferStore((state) => state.retry)
  const clearFinished = useTransferStore((state) => state.clearFinished)
  const setNotice = useTransferStore((state) => state.setNotice)

  const serial = useDeviceStore((state) => state.activeSerial)
  const devices = useDeviceStore((state) => state.devices)
  const activeOnline = devices.some((d) => d.serial === serial && d.status === 'device')

  const [error, setError] = useState<string | null>(null)

  const offlineSerials = useMemo(
    () => devices.filter((d) => d.status !== 'device').map((d) => d.serial),
    [devices],
  )
  const rows = useMemo(() => dockRows(snapshot, offlineSerials), [snapshot, offlineSerials])

  const currentDir = useFileStore((state) =>
    serial === null ? undefined : state.views[serial]?.cwd,
  )

  const handleUpload = async (): Promise<void> => {
    if (serial === null || !activeOnline || currentDir === undefined) {
      setError(t('transfer.noDevice'))
      return
    }
    const picked = await window.api.transfer.pickFiles()
    if (!picked.ok) {
      setError(errorText(picked.error))
      return
    }
    if (picked.data.length === 0) return
    setError(null)
    setNotice(null)
    for (const localPath of picked.data) {
      const code = await enqueue({ serial, direction: 'push', src: localPath, dstDir: currentDir })
      if (code !== null) { setError(errorText(code)); return }
    }
  }

  const handleRowAction = async (action: Promise<string | null>): Promise<void> => {
    const code = await action
    setError(code === null ? null : errorText(code))
  }

  const embedded = props.embedded === true

  return (
    <div
      role="region"
      aria-label={t('transfer.drawerTitle')}
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
      className={
        embedded
          ? 'mt-2 flex max-h-[280px] min-h-0 w-full shrink-0 flex-col overflow-hidden rounded-[10px] bg-white shadow-[0_2px_6px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.08)]'
          : 'absolute bottom-11 left-3.5 z-30 flex max-h-[300px] w-[340px] max-w-[calc(100%-28px)] flex-col overflow-hidden rounded-[10px] border border-[#D8DDE1] bg-white shadow-[0_12px_32px_-6px_rgba(20,22,24,0.18),0_2px_8px_-2px_rgba(20,22,24,0.08)]'
      }
    >
      <div className="flex items-center justify-between gap-1 border-b border-[#E5E8EB] px-2.5 py-2">
        <span className="min-w-0 truncate text-xs font-semibold text-[#141618]">
          {t('transfer.drawerTitle')}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            disabled={serial === null || !activeOnline}
            onClick={() => { void handleUpload() }}
            title={t('transfer.upload')}
            className="whitespace-nowrap rounded-md px-1.5 py-1 text-[11px] text-[#4E565E] transition-colors duration-150 hover:bg-[#EFF1F3] hover:text-[#141618] disabled:opacity-40"
          >
            {t('files.upload')}
          </button>
          <button
            type="button"
            disabled={!hasFinishedTransfer(snapshot)}
            onClick={() => { void handleRowAction(clearFinished()) }}
            title={t('transfer.clearFinished')}
            className="whitespace-nowrap rounded-md px-1.5 py-1 text-[11px] text-[#4E565E] transition-colors duration-150 hover:bg-[#EFF1F3] hover:text-[#141618] disabled:opacity-40"
          >
            {t('transfer.clearFinished')}
          </button>
          {props.onClose !== undefined && (
            <button
              type="button"
              onClick={props.onClose}
              title={t('window.close')}
              aria-label={t('window.close')}
              className="flex h-6 w-6 items-center justify-center rounded-md text-[#4E565E] transition-colors duration-150 hover:bg-[#EFF1F3] hover:text-[#141618]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {error !== null && (
        <div className="flex items-center gap-1.5 border-b border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-600">
          <Warn className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{error}</span>
          <button
            type="button"
            onClick={() => { setError(null) }}
            title={t('files.notice.dismiss')}
            className="shrink-0 rounded p-0.5 hover:bg-red-100"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {rows.length === 0 ? (
          <p className="py-5 text-center text-xs text-[#7C858E]">{t('transfer.emptyHint')}</p>
        ) : (
          <ul className="space-y-1.5">
            {rows.map((row) => (
              <TransferRow
                key={row.id}
                row={row}
                compact={embedded}
                onCancel={() => { void handleRowAction(cancel(row.id)) }}
                onRetry={() => { void handleRowAction(retry(row.id)) }}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

export function TransferDock(props: TransferDockProps = {}) {
  const snapshot = useTransferStore((state) => state.snapshot)
  const noticeFromStore = useTransferStore((state) => state.notice)
  const setNotice = useTransferStore((state) => state.setNotice)
  const notice = props.initial?.notice ?? noticeFromStore

  const devices = useDeviceStore((state) => state.devices)

  const [localOpen, setLocalOpen] = useState(false)

  const drawerOpen = props.drawerOpen ?? localOpen
  const toggleTransfer = props.onToggleTransfer ?? (() => { setLocalOpen((prev) => !prev) })
  const closeTransfer = props.onCloseTransfer ?? (() => {
    if (props.onToggleTransfer !== undefined) {
      if (drawerOpen) props.onToggleTransfer()
    } else {
      setLocalOpen(false)
    }
  })

  const offlineSerials = useMemo(
    () => devices.filter((d) => d.status !== 'device').map((d) => d.serial),
    [devices],
  )
  const rows = useMemo(() => dockRows(snapshot, offlineSerials), [snapshot, offlineSerials])

  const activeJobs = snapshot.running + snapshot.queued
  const activePercent = useMemo(() => {
    const det = rows.filter((row) => row.status === 'running' && row.progress.kind === 'determinate')
    if (det.length === 0) return null
    const sum = det.reduce((acc, row) => acc + (row.progress.kind === 'determinate' ? row.progress.percent : 0), 0)
    return Math.round(sum / det.length)
  }, [rows])

  return (
    <>
      {drawerOpen && props.hideDrawer !== true && (
        <TransferQueuePanel
          onClose={closeTransfer}
          onMouseEnter={props.onDrawerMouseEnter}
          onMouseLeave={props.onDrawerMouseLeave}
        />
      )}

      <footer className="relative z-20 flex min-h-[36px] shrink-0 items-center justify-between gap-3 bg-[#E9ECEE] px-3 py-1 text-xs text-[#4E565E]">
        {/* 左下角：传输队列 / 传输中入口（正对上方左侧设备栏内的传输队列面板） */}
        <div className="flex shrink-0 items-center gap-1.5" data-testid="footer-transfer-slot">
          <span className="sr-only">{t('transfer.title')}</span>
          <button
            type="button"
            onClick={toggleTransfer}
            className={
              'inline-flex h-[26px] items-center gap-1.5 rounded-[7px] px-2.5 text-xs transition-colors duration-150 ' +
              (activeJobs > 0
                ? 'bg-[#FFF1EC] font-semibold text-[#D23C14] hover:bg-[#FFE6DC]'
                : drawerOpen
                  ? 'bg-white font-medium text-[#141618] shadow-[0_0_0_1px_#D8DDE1]'
                  : 'font-medium text-[#4E565E] hover:bg-[#DFE4E7]/80 hover:text-[#141618]')
            }
          >
            <ArrowDownToLine className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="tabular-nums">
              {activeJobs > 0
                ? tf('transfer.summary', { running: snapshot.running, queued: snapshot.queued })
                : rows.length > 0
                  ? tf('transfer.queueCount', { count: rows.length })
                  : t('transfer.drawerTitle')}
            </span>
            {activePercent !== null && (
              <span className="h-1 w-12 overflow-hidden rounded-full bg-[#F5CFC3]">
                <span
                  className="block h-full rounded-full bg-[#E8491D] transition-[width] duration-200"
                  style={{ width: String(activePercent) + '%' }}
                />
              </span>
            )}
          </button>
        </div>

        {/* 右下角：状态与操作提示信息区 */}
        <div className="flex min-w-0 flex-1 items-center justify-end gap-2" data-testid="footer-notice-slot">
          {notice !== null ? (
            <div className="flex min-w-0 items-center gap-1.5 text-[#4E565E]">
              <Info className="h-3.5 w-3.5 shrink-0 text-[#7C858E]" aria-hidden="true" />
              <span className="truncate">{notice}</span>
              <button
                type="button"
                onClick={() => { setNotice(null) }}
                title={t('files.notice.dismiss')}
                className="shrink-0 rounded p-0.5 text-[#7C858E] hover:bg-[#DFE4E7] hover:text-[#141618]"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </div>
          ) : (
            <span className="truncate text-[#7C858E]">
              {activeJobs === 0
                ? t('transfer.idle')
                : tf('transfer.summary', { running: snapshot.running, queued: snapshot.queued })}
            </span>
          )}
        </div>
      </footer>
    </>
  )
}

function TransferRow(props: {
  row: ReturnType<typeof dockRows>[number]
  compact?: boolean
  onCancel: () => void
  onRetry: () => void
}) {
  const { row, compact, onCancel, onRetry } = props
  const percent = row.progress.kind === 'determinate' ? row.progress.percent : null
  const isDone = row.status === 'done'
  return (
    <li className="flex flex-col gap-1.5 rounded-lg bg-[#F7F8F9] px-2.5 py-2 text-xs">
      <div className="flex items-center gap-1.5">
        {row.direction === 'push'
          ? <ArrowUpFromLine className="h-3.5 w-3.5 shrink-0 text-[#E8491D]" aria-hidden="true" />
          : <ArrowDownToLine className="h-3.5 w-3.5 shrink-0 text-[#15803D]" aria-hidden="true" />}
        <span className="min-w-0 flex-1 truncate font-medium text-[#141618]" title={row.fileName}>
          {row.fileName}
        </span>
        {compact !== true && (
          <span className="shrink-0 tabular-nums text-[#7C858E]">{row.progressText}</span>
        )}
        {row.canCancel && (
          <button
            type="button"
            onClick={onCancel}
            title={t('transfer.cancel')}
            className="shrink-0 rounded p-0.5 text-[#4E565E] hover:bg-[#EFF1F3] hover:text-[#141618]"
          >
            <Ban className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
        {row.canRetry && (
          <button
            type="button"
            onClick={onRetry}
            title={t('transfer.retry')}
            className="shrink-0 rounded p-0.5 text-[#4E565E] hover:bg-[#EFF1F3] hover:text-[#141618]"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      {percent !== null && (
        <div className="h-1 w-full overflow-hidden rounded-full bg-[#D8DDE1]">
          <div
            className={'h-full rounded-full transition-[width] duration-200 ' + (isDone ? 'bg-[#16A34A]' : 'bg-[#E8491D]')}
            style={{ width: String(percent) + '%' }}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[#7C858E]">
        <span className="tabular-nums">{row.serialTail}</span>
        <span>{t('transfer.status.' + row.status)}</span>
        {compact === true && (
          <span className="ml-auto shrink-0 tabular-nums">{row.progressText}</span>
        )}
        {percent === null && <span>{t('transfer.unknownTotal')}</span>}
        {row.overwrote && <span className="text-amber-700">{t('transfer.overwrote')}</span>}
        {row.pausedOffline && <span className="text-amber-700">{t('transfer.queuedOnOffline')}</span>}
        {row.error !== undefined && (
          <span className="w-full truncate text-red-600" title={errorText(row.error)}>
            {errorText(row.error)}
          </span>
        )}
      </div>
    </li>
  )
}
