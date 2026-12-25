import { useCallback, useMemo, useState } from 'react'
import { Camera, Download as PushIcon, Terminal, PackageOpen, Check } from 'lucide-react'
import type { DeviceSession } from '@shared/types'
import type { BatchActionKind } from '@shared/batch'
import {
  activeTaskCount,
  batchDetailKey,
  batteryPercent,
  buttonStates,
  storageView,
  summarizeBatch,
} from '@shared/batch'
import { deviceLabel, statusDot, serialTail, DOT_CLASS, DOT_LABEL_KEY } from '@shared/device-view'
import { errorText, t, tf } from '@shared/i18n'
import { buildShellSubmitter } from '@shared/batch-shell'
import { useBatchStore, resultRows } from '@/store/batchStore'
import type { BatchResultRow } from '@/store/batchStore'
import { useDeviceStore } from '@/store/deviceStore'
import { useTransferStore } from '@/store/transferStore'

export interface OverviewPageProps {
  initial?: Partial<{
    picked: string[]
    dstDir: string
    command: string
    files: string[]
    devices: DeviceSession[]
    running: boolean
  }>
}

export function OverviewPage({ initial }: OverviewPageProps = {}) {
  const storeDevices = useDeviceStore((state) => state.devices)
  const devices = initial?.devices ?? storeDevices
  const tasks = useTransferStore((state) => state.snapshot.tasks)

  const storeRunning = useBatchStore((state) => state.running)
  const running = initial?.running ?? storeRunning
  const results = useBatchStore((state) => state.results)
  const action = useBatchStore((state) => state.action)
  const error = useBatchStore((state) => state.error)
  const notice = useBatchStore((state) => state.notice)
  const run = useBatchStore((state) => state.run)
  const dismiss = useBatchStore((state) => state.dismiss)

  const [picked, setPicked] = useState<string[]>(initial?.picked ?? [])
  const [dstDir, setDstDir] = useState(initial?.dstDir ?? '/sdcard/Download')
  const [command, setCommand] = useState(initial?.command ?? '')
  const [files, setFiles] = useState<string[]>(initial?.files ?? [])
  const [configTab, setConfigTab] = useState<'push' | 'shell' | null>(null)

  const toggle = useCallback((serial: string) => {
    setPicked((current) =>
      current.includes(serial) ? current.filter((item) => item !== serial) : [...current, serial],
    )
  }, [])

  const visibleSerials = devices.filter((device) => device.status === 'device').map((device) => device.serial)
  const allPicked = visibleSerials.length > 0 && visibleSerials.every((serial) => picked.includes(serial))
  const toggleAll = useCallback(() => {
    setPicked((current) => (current.length === visibleSerials.length ? [] : visibleSerials))
  }, [visibleSerials])

  const serials = useMemo(() => {
    const alive = new Set(devices.map((device) => device.serial))
    return picked.filter((serial) => alive.has(serial))
  }, [picked, devices])

  const buttons = buttonStates({
    running,
    pickedCount: serials.length,
    fileCount: files.length,
    dstDir,
    command,
  })

  const handleScreenshot = useCallback(async () => {
    const picked_ = await window.api.batch.pickDirectory()
    if (!picked_.ok) return
    if (picked_.data === '') return
    void run({ action: 'screenshot', serials, dstDir: picked_.data })
  }, [run, serials])

  const handleInstall = useCallback(async () => {
    const picked_ = await window.api.batch.pickApk()
    if (!picked_.ok) return
    if (picked_.data === '') return
    void run({ action: 'install', serials, apkPath: picked_.data })
  }, [run, serials])

  const handlePickFiles = useCallback(async () => {
    const picked_ = await window.api.transfer.pickFiles()
    if (!picked_.ok) return
    setFiles(picked_.data)
  }, [])

  const handlePush = useCallback(() => {
    if (files.length === 0 || dstDir.trim() === '') return
    void run({ action: 'push', serials, files, dstDir: dstDir.trim() })
  }, [run, serials, files, dstDir])

  const handleShell = useCallback(() => {
    const affected = serials
      .map((serial) => devices.find((device) => device.serial === serial))
      .filter((device): device is DeviceSession => device !== undefined)
    buildShellSubmitter({
      confirm: (plan) =>
        window.confirm(
          tf('batch.confirmDangerousBody', {
            count: plan.count,
            kind: plan.kind,
            command: plan.command,
            devices: plan.devices,
          }),
        ),
      run: (payload) => { void run(payload) },
    })({ serials, command, devices: affected })
  }, [run, serials, command, devices])

  const rows = resultRows(results)
  const summary = summarizeBatch(results ?? [])

  return (
    <section className="flex h-full min-h-0 flex-col bg-white">
      <header className="flex h-[56px] shrink-0 items-center gap-3 border-b border-[#E5E8EB] px-5">
        <div className="flex items-baseline gap-2.5">
          <h2 className="text-[15px] font-bold tracking-[-0.02em] text-[#141618]">{t('batch.title')}</h2>
          <span className="text-xs tabular-nums text-[#7C858E]">
            {tf('batch.selected', { count: serials.length })}
          </span>
          {running && <span className="text-xs font-medium text-[#E8491D]">{t('batch.running')}</span>}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => { void handleScreenshot() }}
            data-batch-action="screenshot"
            disabled={buttons.screenshot}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#D8DDE1] bg-white px-3 text-[13px] font-medium text-[#141618] transition-colors duration-150 hover:border-[#7C858E] hover:bg-[#F7F8F9] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Camera className="h-3.5 w-3.5 text-[#4E565E]" aria-hidden="true" />
            {t('batch.screenshot')}
          </button>
          <button
            type="button"
            onClick={() => { void handleInstall() }}
            data-batch-action="install"
            disabled={buttons.install}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#D8DDE1] bg-white px-3 text-[13px] font-medium text-[#141618] transition-colors duration-150 hover:border-[#7C858E] hover:bg-[#F7F8F9] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <PackageOpen className="h-3.5 w-3.5 text-[#4E565E]" aria-hidden="true" />
            {t('batch.install')}
          </button>
          <button
            type="button"
            onClick={handlePush}
            data-batch-action="push"
            disabled={buttons.push}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#141618] px-3 text-[13px] font-semibold text-white transition-colors duration-150 hover:bg-[#282C30] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <PushIcon className="h-3.5 w-3.5" aria-hidden="true" />
            {t('batch.push')}
          </button>
          <button
            type="button"
            onClick={handleShell}
            data-batch-action="shell"
            disabled={buttons.shell}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#141618] px-3 text-[13px] font-semibold text-white transition-colors duration-150 hover:bg-[#282C30] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            {t('batch.shell')}
          </button>
        </div>
      </header>

      {/* 渐进式参数配置区：按需展开「推送文件」或「执行命令」，平时零表单堆积 */}
      <div className="shrink-0 border-b border-[#E5E8EB] bg-[#F7F8F9] px-5 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg bg-[#E9ECEE] p-[2px]">
            <button
              type="button"
              onClick={() => { setConfigTab((cur) => (cur === 'push' ? null : 'push')) }}
              className={
                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 ' +
                (configTab === 'push'
                  ? 'bg-white text-[#141618] shadow-sm'
                  : 'text-[#4E565E] hover:text-[#141618]')
              }
            >
              {t('batch.configurePush')}
              {files.length > 0 && ' (' + String(files.length) + ')'}
            </button>
            <button
              type="button"
              onClick={() => { setConfigTab((cur) => (cur === 'shell' ? null : 'shell')) }}
              className={
                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 ' +
                (configTab === 'shell'
                  ? 'bg-white text-[#141618] shadow-sm'
                  : 'text-[#4E565E] hover:text-[#141618]')
              }
            >
              {t('batch.configureShell')}
            </button>
          </div>

          {configTab === 'push' && (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => { void handlePickFiles() }}
                className="h-7 shrink-0 rounded-md border border-[#D8DDE1] bg-white px-2.5 text-xs font-medium text-[#141618] transition-colors duration-150 hover:bg-[#F7F8F9]"
              >
                {files.length > 0 ? tf('batch.filesPicked', { count: files.length }) : t('batch.pickFiles')}
              </button>
              <label className="flex min-w-[200px] flex-1 items-center gap-1.5 text-xs text-[#4E565E]">
                <span className="shrink-0">{t('batch.dstDir')}</span>
                <input
                  value={dstDir}
                  onChange={(event) => { setDstDir(event.target.value) }}
                  placeholder={t('batch.dstDirPlaceholder')}
                  className="h-7 min-w-0 flex-1 rounded-md border border-[#D8DDE1] bg-white px-2 font-mono text-xs text-[#141618] outline-none focus:border-[#E8491D]"
                />
              </label>
            </div>
          )}

          {configTab === 'shell' && (
            <label className="flex min-w-[220px] flex-1 items-center gap-1.5 text-xs text-[#4E565E]">
              <input
                value={command}
                onChange={(event) => { setCommand(event.target.value) }}
                placeholder={t('batch.shellPlaceholder')}
                className="h-7 min-w-0 flex-1 rounded-md border border-[#D8DDE1] bg-white px-2 font-mono text-xs text-[#141618] outline-none focus:border-[#E8491D]"
              />
            </label>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="flex shrink-0 items-center gap-3 border-b border-[#E5E8EB] bg-[#F7F8F9] px-5 py-2 text-xs font-medium text-[#7C858E]">
          <div className="flex w-5 shrink-0 items-center justify-center">
            <input
              type="checkbox"
              checked={allPicked}
              onChange={toggleAll}
              title={t('batch.selectAll')}
              className="h-3.5 w-3.5 accent-[#E8491D]"
            />
          </div>
          <span className="min-w-0 flex-1">{t('batch.column.device')}</span>
          <span className="w-20 shrink-0">{t('batch.column.status')}</span>
          <span className="w-24 shrink-0">{t('batch.column.android')}</span>
          <span className="w-16 shrink-0">{t('batch.column.battery')}</span>
          <span className="w-40 shrink-0">{t('batch.column.storage')}</span>
          <span className="w-20 shrink-0 text-right">{t('batch.column.tasks')}</span>
        </div>

        <div className="flex-1 px-2.5 py-1">
          {devices.length === 0 && (
            <p className="py-16 text-center text-[13px] text-[#8490A0]">{t('devices.empty')}</p>
          )}
          {devices.map((device) => (
            <DeviceRow
              key={device.serial}
              device={device}
              checked={serials.includes(device.serial)}
              taskCount={activeTaskCount(tasks, device.serial)}
              onToggle={toggle}
            />
          ))}

          {(rows.length > 0 || error !== null || notice !== null) && (
            <div className="mx-2.5 my-3 overflow-hidden rounded-lg border border-[#E5E8EB] bg-white">
              <div className="flex items-center justify-between border-b border-[#E5E8EB] bg-[#F7F8F9] px-3.5 py-2 text-xs">
                <span className="font-semibold text-[#141618]">
                  {error !== null
                    ? errorText(error)
                    : notice !== null
                      ? t(notice)
                      : tf('batch.result.title', { ok: summary.ok, failed: summary.failed })}
                </span>
                <button
                  type="button"
                  onClick={dismiss}
                  className="rounded-md px-2 py-0.5 text-xs text-[#4E565E] hover:bg-[#EFF1F3] hover:text-[#141618]"
                >
                  {t('batch.result.dismiss')}
                </button>
              </div>
              <div className="divide-y divide-[#EFF1F3]">
                {rows.map((row, index) => (
                  <div key={row.serial + '#' + index} className="flex items-center gap-2.5 px-3.5 py-2 text-[13px]">
                    <span className={row.ok ? 'font-semibold text-[#15803D]' : 'font-semibold text-red-600'}>
                      {row.ok ? '✓' : '✕'}
                    </span>
                    <span className="w-44 shrink-0 truncate font-medium text-[#141618]">{row.serial}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-[#4E565E]">
                      {row.ok ? detailText(action, row) : errorText(row.code ?? 'E_UNKNOWN')}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <p className="shrink-0 border-t border-[#E5E8EB] bg-white px-5 py-1.5 text-xs text-[#7C858E]">
        {t('batch.storageMissing')}
      </p>
    </section>
  )
}

function detailText(action: BatchActionKind | null, row: BatchResultRow): string {
  if (row.truncated) return t('batch.result.truncated')
  if (action === null) return t('batch.idle')
  const mapped = batchDetailKey(action, {
    serial: row.serial,
    ok: row.ok,
    ...(row.code === undefined ? {} : { code: row.code }),
    ...(row.detail === undefined ? {} : { detail: row.detail }),
    ...(row.truncated ? { truncated: true } : {}),
  })
  if (mapped === null) return t('batch.idle')
  return tf(mapped.key, mapped.params)
}

function DeviceRow(props: {
  device: DeviceSession
  checked: boolean
  taskCount: number
  onToggle: (serial: string) => void
}) {
  const { device, checked, taskCount, onToggle } = props
  const dot = statusDot({ status: device.status, transport: device.transport })
  const battery = batteryPercent(device.battery)
  const storage = storageView(device.storage)
  const selectable = device.status === 'device'

  return (
    <div
      onClick={() => { if (selectable) onToggle(device.serial) }}
      className={
        'flex items-center gap-3 rounded-lg px-2.5 py-2.5 text-[13px] transition-colors duration-150 ' +
        (!selectable
          ? 'cursor-not-allowed opacity-55'
          : checked
            ? 'cursor-pointer bg-[#FFF4F0] text-[#141618]'
            : 'cursor-pointer text-[#141618] hover:bg-[#F7F8F9]')
      }
    >
      <div className="flex w-5 shrink-0 items-center justify-center">
        <span
          className={
            'flex h-[15px] w-[15px] items-center justify-center rounded border transition-colors duration-150 ' +
            (checked
              ? 'border-[#E8491D] bg-[#E8491D] text-white'
              : 'border-[#D8DDE1] bg-white')
          }
        >
          {checked && <Check className="h-2.5 w-2.5" strokeWidth={3} aria-hidden="true" />}
        </span>
      </div>
      <span className="flex min-w-0 flex-1 items-center gap-2 truncate">
        <span className={'h-2 w-2 shrink-0 rounded-full ' + DOT_CLASS[dot]} />
        <span className="truncate font-medium">{deviceLabel(device)}</span>
        <span className="shrink-0 text-xs tabular-nums text-[#7C858E]">{serialTail(device.serial)}</span>
      </span>
      <span className="w-20 shrink-0 text-xs text-[#4E565E]">{t(DOT_LABEL_KEY[dot])}</span>
      <span className="w-24 shrink-0 text-xs text-[#4E565E]">
        {device.android === undefined ? t('batch.unknown') : 'Android ' + device.android}
      </span>
      <span className="w-16 shrink-0 text-xs tabular-nums text-[#4E565E]">
        {battery === null ? t('batch.unknown') : battery + '%'}
      </span>
      <span className="flex w-40 shrink-0 items-center gap-1.5">
        {storage === null ? (
          <span className="text-xs text-[#7C858E]">{t('batch.unknown')}</span>
        ) : (
          <>
            <span className="h-1.5 w-20 overflow-hidden rounded-full bg-[#D8DDE1]">
              <span
                className="block h-full rounded-full bg-[#141618]"
                style={{ width: storage.percent + '%' }}
              />
            </span>
            <span className="text-xs tabular-nums text-[#4E565E]">{storage.label}</span>
          </>
        )}
      </span>
      <span className="w-20 shrink-0 text-right text-xs text-[#7C858E]">
        {taskCount === 0 ? t('batch.idle') : tf('batch.tasks', { count: taskCount })}
      </span>
    </div>
  )
}
