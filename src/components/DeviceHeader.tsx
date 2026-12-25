import { useCallback, useEffect, useState } from 'react'
import { Camera, CircleDot, Folder, PackageOpen, Smartphone, Square } from 'lucide-react'
import { DOT_LABEL_KEY, deviceLabel, statusDot } from '@shared/device-view'
import { errorText, t, tf } from '@shared/i18n'
import { pageAfterAppsClick, type Page } from '@shared/nav'
import type { DeviceSession } from '@shared/types'
import { useTransferStore } from '@/store/transferStore'

export interface DeviceHeaderProps {
  device: DeviceSession | undefined
  page: Page
  onSelectPage?: (page: Page) => void
}

export function DeviceHeader(props: DeviceHeaderProps) {
  const { device, page, onSelectPage } = props
  const setQueueNotice = useTransferStore((state) => state.setNotice)
  const [recording, setRecording] = useState(false)
  const [captureBusy, setCaptureBusy] = useState(false)
  const serial = device?.serial ?? null
  const online = device !== undefined && device.status === 'device'

  useEffect(() => {
    setRecording(false)
    setCaptureBusy(false)
  }, [serial])

  const copyPath = useCallback(async (target: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(target)
    } catch {
      // Clipboard unavailable should not turn a saved capture into a failure
    }
  }, [])

  const handleScreenshot = useCallback(async () => {
    if (serial === null || captureBusy) return
    setCaptureBusy(true)
    try {
      const result = await window.api.capture.screenshot({ serial, dstDir: '' })
      if (!result.ok) {
        setQueueNotice(errorText(result.error))
        return
      }
      await copyPath(result.data.localPath)
      setQueueNotice(tf('capture.screenshot.saved', { path: result.data.localPath }))
    } finally {
      setCaptureBusy(false)
    }
  }, [serial, captureBusy, copyPath, setQueueNotice])

  const handleRecordStart = useCallback(async () => {
    if (serial === null || captureBusy) return
    setCaptureBusy(true)
    try {
      const result = await window.api.capture.recordStart({ serial, dstDir: '' })
      if (!result.ok) {
        setQueueNotice(errorText(result.error))
        return
      }
      setRecording(true)
      setQueueNotice(tf('capture.record.started', { seconds: String(result.data.maxSeconds) }))
    } finally {
      setCaptureBusy(false)
    }
  }, [serial, captureBusy, setQueueNotice])

  const handleRecordStop = useCallback(async () => {
    if (serial === null || captureBusy) return
    setCaptureBusy(true)
    try {
      const result = await window.api.capture.recordStop({ serial })
      setRecording(false)
      if (!result.ok) {
        setQueueNotice(errorText(result.error))
        return
      }
      await copyPath(result.data.localPath)
      setQueueNotice(tf('capture.record.stopped', { path: result.data.localPath }))
    } finally {
      setCaptureBusy(false)
    }
  }, [serial, captureBusy, copyPath, setQueueNotice])

  const handleMirror = useCallback(async () => {
    if (serial === null) return
    const result = await window.api.mirror.start({ serial })
    if (!result.ok) setQueueNotice(errorText(result.error))
  }, [serial, setQueueNotice])

  if (device === undefined) return null

  return (
    <div className="flex h-[56px] shrink-0 items-center gap-4 border-b border-[#E5E8EB] bg-white px-5">
      <div className="flex min-w-0 items-baseline gap-2">
        <h2 className="truncate text-[15px] font-bold tracking-[-0.02em] text-[#141618]">
          {deviceLabel(device)}
        </h2>
        {device.status !== 'device' ? (
          <span className="shrink-0 rounded-md bg-[#EFF1F3] px-1.5 py-0.5 text-[11px] font-medium text-[#4E565E]">
            {t(DOT_LABEL_KEY[statusDot({ status: device.status, transport: device.transport })])}
          </span>
        ) : device.android !== undefined ? (
          <span className="shrink-0 text-xs text-[#7C858E]">
            {'Android ' + device.android}
          </span>
        ) : null}
      </div>

      {onSelectPage !== undefined && (
        <div
          role="tablist"
          className="inline-flex shrink-0 items-center rounded-[9px] bg-[#EFF1F3] p-[3px]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={page === 'files'}
            onClick={() => { onSelectPage('files') }}
            className={
              'flex items-center gap-1.5 rounded-[7px] px-3.5 py-1 text-[13px] transition-colors duration-150 ' +
              (page === 'files'
                ? 'bg-white font-semibold text-[#141618] shadow-[0_1px_3px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.06)]'
                : 'font-medium text-[#4E565E] hover:text-[#141618]')
            }
          >
            <Folder className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('nav.filesShort')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={page === 'apps'}
            onClick={() => { onSelectPage(pageAfterAppsClick(page)) }}
            className={
              'flex items-center gap-1.5 rounded-[7px] px-3.5 py-1 text-[13px] transition-colors duration-150 ' +
              (page === 'apps'
                ? 'bg-white font-semibold text-[#141618] shadow-[0_1px_3px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.06)]'
                : 'font-medium text-[#4E565E] hover:text-[#141618]')
            }
          >
            <PackageOpen className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('nav.apps')}</span>
          </button>
        </div>
      )}

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          disabled={!online}
          onClick={() => { void handleMirror() }}
          title={t('mirror.open')}
          aria-label={t('mirror.open')}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#D8DDE1] bg-white px-3 text-[13px] font-medium text-[#141618] transition-colors duration-150 hover:border-[#7C858E] hover:bg-[#F7F8F9] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Smartphone className="h-3.5 w-3.5 text-[#4E565E]" aria-hidden="true" />
          <span>{t('mirror.open')}</span>
        </button>
        <button
          type="button"
          disabled={!online || captureBusy}
          onClick={() => { void handleScreenshot() }}
          title={t('capture.screenshot')}
          aria-label={t('capture.screenshot')}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-[#4E565E] transition-colors duration-150 hover:bg-[#EFF1F3] hover:text-[#141618] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Camera className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('capture.screenshot')}</span>
        </button>
        <button
          type="button"
          disabled={!online || captureBusy}
          onClick={() => { void (recording ? handleRecordStop() : handleRecordStart()) }}
          title={recording ? t('capture.record.stop') : t('capture.record.start')}
          aria-label={recording ? t('capture.record.stop') : t('capture.record.start')}
          className={
            'inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40 ' +
            (recording
              ? 'border border-red-200 bg-red-50 text-red-600 hover:bg-red-100'
              : 'text-[#4E565E] hover:bg-[#EFF1F3] hover:text-[#141618]')
          }
        >
          {recording
            ? <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
            : <CircleDot className="h-3.5 w-3.5" aria-hidden="true" />}
          <span>{recording ? t('capture.record.stop') : t('capture.record.start')}</span>
        </button>
      </div>
    </div>
  )
}
