import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, PackageOpen, Play, RefreshCw, Search, Smartphone, Square, Trash2, WifiOff, X } from 'lucide-react'
import type { AppAction, AppDetail, AppEntry, InstallProgress } from '@shared/apps'
import { deviceLabel, firstOnlineDevice } from '@shared/device-view'
import {
  logApkInstalled,
  logApkPulled,
  logAppAction,
  logAppFailed,
} from '@/store/logStore'
import { versionLabel } from '@shared/apps'
import { errorText, t, tf } from '@shared/i18n'
import type { Page } from '@shared/nav'
import { DeviceHeader } from '@/components/DeviceHeader'
import { useDeviceStore } from '@/store/deviceStore'

export interface AppsPageProps {
  page?: Page
  onSelectPage?: (page: Page) => void
  initial?: Partial<{
    serial: string | null
    apps: AppEntry[]
    detail: AppDetail | null
    notice: string | null
    error: string | null
    installing: InstallProgress | null
    loading: boolean
  }>
}

export function AppsPage(props: AppsPageProps = {}) {
  const activeSerial = useDeviceStore((state) => state.activeSerial)
  const devices = useDeviceStore((state) => state.devices)
  const setActiveDevice = useDeviceStore((state) => state.setActive)
  const serial = props.initial !== undefined && 'serial' in props.initial
    ? (props.initial.serial ?? null)
    : activeSerial
  const activeDevice = devices.find((device) => device.serial === serial)
  const isOffline = activeDevice !== undefined && activeDevice.status === 'offline'
  const isUnauthorized = activeDevice !== undefined && activeDevice.status === 'unauthorized'
  const isDeviceUnavailable = activeDevice !== undefined && activeDevice.status !== 'device'

  const [apps, setApps] = useState<AppEntry[]>(props.initial?.apps ?? [])
  const [detail, setDetail] = useState<AppDetail | null>(props.initial?.detail ?? null)
  const [loading, setLoading] = useState(props.initial?.loading ?? false)
  const [notice, setNotice] = useState<string | null>(props.initial?.notice ?? null)
  const [error, setError] = useState<string | null>(props.initial?.error ?? null)
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<{ action: AppAction; packageName: string } | null>(null)
  const [installing, setInstalling] = useState<InstallProgress | null>(props.initial?.installing ?? null)

  const load = useCallback(async () => {
    if (serial === null || isDeviceUnavailable) return
    setLoading(true)
    setError(null)
    try {
      const result = await window.api.apps.list({ serial })
      if (!result.ok) { setError(errorText(result.error)); return }
      setApps(result.data)
    } finally {
      setLoading(false)
    }
  }, [serial, isDeviceUnavailable])

  useEffect(() => {
    if (isDeviceUnavailable) {
      setApps([])
      setDetail(null)
      setError(null)
      setNotice(null)
      setQuery('')
      setPending(null)
      return
    }
    void load()
  }, [load, isDeviceUnavailable])

  useEffect(() => {
    return window.api.apps.onInstallProgress((payload) => {
      setInstalling(payload.phase === 'done' ? null : payload)
    })
  }, [])

  const openDetail = useCallback(async (packageName: string) => {
    if (serial === null) return
    if (detail !== null && detail.packageName === packageName) { setDetail(null); return }
    const result = await window.api.apps.detail({ serial, packageName })
    if (!result.ok) { setError(errorText(result.error)); logAppFailed(serial, result.error); return }
    setDetail(result.data)
  }, [serial, detail])

  const run = useCallback(async (action: AppAction, packageName: string) => {
    if (serial === null) return
    setError(null)
    if (action === 'pullApk') {
      const result = await window.api.apps.pullApk({ serial, packageName, dstDir: '' })
      if (!result.ok) { setError(errorText(result.error)); logAppFailed(serial, result.error); return }
      setNotice(tf('apps.pullQueued', { count: String(result.data.files.length) }))
      logApkPulled(serial, packageName, result.data.files.length)
      return
    }
    if (action === 'launch') {
      const result = await window.api.apps.launch({ serial, packageName })
      if (!result.ok) { setError(errorText(result.error)); logAppFailed(serial, result.error); return }
      setNotice(t('apps.launched'))
      logAppAction('launched', serial, packageName)
      return
    }
    if (action === 'forceStop') {
      const result = await window.api.apps.forceStop({ serial, packageName })
      if (!result.ok) { setError(errorText(result.error)); logAppFailed(serial, result.error); return }
      setNotice(t('apps.forceStopped'))
      logAppAction('forceStopped', serial, packageName)
    }
  }, [serial])

  const installApk = useCallback(async () => {
    if (serial === null) return
    setError(null)
    const picked = await window.api.apps.pickApk()
    if (!picked.ok) { setError(errorText(picked.error)); logAppFailed(serial, picked.error); return }
    if (picked.data === '') return
    setInstalling({ serial, phase: 'preparing', apkName: '', doneBytes: 0, totalBytes: 0, percent: 0 })
    try {
      const result = await window.api.apps.install({ serial, apkPath: picked.data })
      if (!result.ok) {
        setError(errorText(result.error))
        logAppFailed(serial, result.error)
        return
      }
      setNotice(t('apps.installed'))
      logApkInstalled(serial, picked.data)
      await load()
    } finally {
      setInstalling(null)
    }
  }, [serial, load])

  const confirm = useCallback(async () => {
    if (pending === null || serial === null) return
    const { action, packageName } = pending
    setPending(null)
    const result = action === 'clearData'
      ? await window.api.apps.clearData({ serial, packageName })
      : await window.api.apps.uninstall({ serial, packageName })
    if (!result.ok) { setError(errorText(result.error)); logAppFailed(serial, result.error); return }
    const text = action === 'clearData' ? t('apps.cleared') : t('apps.uninstalled')
    setNotice(text)
    logAppAction(action === 'clearData' ? 'cleared' : 'uninstalled', serial, packageName)
    if (action === 'uninstall') await load()
  }, [pending, serial, load])

  const filtered = useMemo(() => {
    const trimmed = query.trim().toLowerCase()
    if (trimmed === '') return apps
    return apps.filter((app) => app.packageName.toLowerCase().includes(trimmed))
  }, [apps, query])

  if (serial === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
          <PackageOpen className="h-5 w-5" aria-hidden="true" />
        </div>
        <p className="text-[13px] text-[#4E565E]">{t('apps.noDevice')}</p>
      </div>
    )
  }

  const fallbackOnline = firstOnlineDevice(devices)

  return (
    <section className="flex h-full min-h-0 flex-col bg-white">
      <DeviceHeader
        device={activeDevice}
        page={props.page ?? 'apps'}
        onSelectPage={props.onSelectPage}
      />

      {isOffline && activeDevice !== undefined ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
            <WifiOff className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="space-y-1">
            <h3 className="text-[15px] font-bold text-[#141618]">{t('devices.offlineTitle')}</h3>
            <p className="max-w-md text-[13px] leading-relaxed text-[#4E565E]">
              {tf('devices.offlineHint', { name: deviceLabel(activeDevice) })}
            </p>
          </div>
          {fallbackOnline !== undefined && (
            <button
              type="button"
              onClick={() => { setActiveDevice(fallbackOnline.serial) }}
              className="mt-1 inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#D8DDE1] bg-white px-3.5 text-[13px] font-medium text-[#141618] transition-colors duration-150 hover:border-[#7C858E] hover:bg-[#F7F8F9]"
            >
              <Smartphone className="h-3.5 w-3.5 text-[#E8491D]" aria-hidden="true" />
              <span>{tf('devices.switchOnline', { name: deviceLabel(fallbackOnline) })}</span>
            </button>
          )}
        </div>
      ) : isUnauthorized ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-8 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
            <Smartphone className="h-5 w-5" aria-hidden="true" />
          </div>
          <h3 className="text-[15px] font-bold text-[#141618]">{t('devices.unauthorizedWaitTitle')}</h3>
          <p className="max-w-sm text-[13px] leading-relaxed text-[#4E565E]">{t('devices.unauthorizedHint')}</p>
        </div>
      ) : (
        <>
      <div className="flex shrink-0 items-center gap-3 border-b border-[#E5E8EB] bg-white px-5 py-2.5">
        <div className="relative w-[260px] shrink-0">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#7C858E]" aria-hidden="true" />
          <input
            type="text"
            value={query}
            spellCheck={false}
            aria-label={t('apps.searchPlaceholder')}
            placeholder={t('apps.searchPlaceholder')}
            onChange={(event) => { setQuery(event.target.value) }}
            className="h-8 w-full rounded-lg border border-[#E5E8EB] bg-[#EFF1F3] pl-8 pr-7 text-[13px] text-[#141618] outline-none transition-colors duration-150 placeholder:text-[#7C858E] focus:border-[#E8491D] focus:bg-white"
          />
          {query !== '' && (
            <button
              type="button"
              onClick={() => { setQuery('') }}
              title={t('files.searchClear')}
              aria-label={t('files.searchClear')}
              className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[#7C858E] hover:bg-[#E5E8EB] hover:text-[#141618]"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          )}
        </div>

        <span className="text-xs tabular-nums text-[#7C858E]">
          {tf('apps.count', { count: apps.length })}
        </span>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => { void load() }}
            title={t('apps.reload')}
            aria-label={t('apps.reload')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#4E565E] transition-colors duration-150 hover:bg-[#EFF1F3] hover:text-[#141618]"
          >
            <RefreshCw className={'h-4 w-4 ' + (loading ? 'animate-spin' : '')} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => { void installApk() }}
            disabled={installing !== null}
            title={t('apps.action.installApk')}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#141618] px-3.5 text-[13px] font-semibold text-white transition-colors duration-150 hover:bg-[#282C30] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <PackageOpen className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('apps.action.installApk')}</span>
          </button>
        </div>
      </div>

      {notice !== null && (
        <div className="flex items-center gap-2 border-b border-[#E5E8EB] bg-[#F7F8F9] px-5 py-1.5 text-xs text-[#4E565E]">
          <span className="flex-1">{notice}</span>
          <button
            type="button"
            onClick={() => { setNotice(null) }}
            title={t('batch.result.dismiss')}
            className="rounded p-0.5 text-[#7C858E] hover:bg-[#EFF1F3] hover:text-[#141618]"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {error !== null && (
        <div className="flex items-center gap-2 border-b border-red-200 bg-red-50 px-5 py-1.5 text-xs text-red-600">
          <span className="flex-1">{error}</span>
          <button
            type="button"
            onClick={() => { setError(null) }}
            title={t('batch.result.dismiss')}
            className="rounded p-0.5 text-red-500 hover:bg-red-100"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-2.5 py-1.5">
        {loading && apps.length === 0 && (
          <p className="py-16 text-center text-[13px] text-[#7C858E]">{t('apps.loading')}</p>
        )}
        {!loading && apps.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
              <PackageOpen className="h-5 w-5" aria-hidden="true" />
            </div>
            <p className="text-[13px] text-[#4E565E]">{t('apps.empty')}</p>
          </div>
        )}
        {!loading && apps.length > 0 && filtered.length === 0 && (
          <p className="py-16 text-center text-[13px] text-[#7C858E]">{t('apps.emptySearch')}</p>
        )}
        {filtered.length > 0 && (
          <div className="divide-y divide-[#EFF1F3]">
            {filtered.map((app) => {
              const expanded = detail !== null && detail.packageName === app.packageName
              return (
                <div
                  key={app.packageName}
                  className="flex items-center gap-3 rounded-lg px-2.5 py-2.5 transition-colors duration-150 hover:bg-[#F7F8F9]"
                >
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#E5E8EB] bg-[#F7F8F9] text-[#E8491D]">
                    <PackageOpen className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => { void openDetail(app.packageName) }}
                      title={app.packageName}
                      className="block max-w-full truncate text-left text-[13px] font-medium text-[#141618] hover:text-[#E8491D]"
                    >
                      {app.packageName}
                    </button>
                    <div className="mt-0.5 text-xs tabular-nums text-[#7C858E]">
                      {expanded ? versionLabel(detail ?? undefined) : String(app.versionCode)}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <ActionButton
                      icon={<Play className="h-3.5 w-3.5" aria-hidden="true" />}
                      label={t('apps.action.launch')}
                      onClick={() => { void run('launch', app.packageName) }}
                    />
                    <ActionButton
                      icon={<Download className="h-3.5 w-3.5" aria-hidden="true" />}
                      label={t('apps.action.pullApk')}
                      onClick={() => { void run('pullApk', app.packageName) }}
                    />
                    <ActionButton
                      icon={<Square className="h-3.5 w-3.5" aria-hidden="true" />}
                      label={t('apps.action.forceStop')}
                      onClick={() => { void run('forceStop', app.packageName) }}
                    />
                    <ActionButton
                      icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                      label={t('apps.action.clearData')}
                      danger
                      onClick={() => { setPending({ action: 'clearData', packageName: app.packageName }) }}
                    />
                    <ActionButton
                      icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                      label={t('apps.action.uninstall')}
                      danger
                      onClick={() => { setPending({ action: 'uninstall', packageName: app.packageName }) }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {pending !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 backdrop-blur-[2px]">
          <div className="w-[420px] max-w-[92vw] rounded-xl border border-[#D8DDE1] bg-white p-5 shadow-[0_24px_64px_-16px_rgba(20,22,24,0.24)]">
            <h3 className="text-[15px] font-semibold text-red-600">
              {pending.action === 'clearData' ? t('apps.confirm.clearData.title') : t('apps.confirm.uninstall.title')}
            </h3>
            <p className="mt-2.5 text-[13px] leading-relaxed text-[#4E565E]">
              {tf(
                pending.action === 'clearData' ? 'apps.confirm.clearData.body' : 'apps.confirm.uninstall.body',
                { packageName: pending.packageName },
              )}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { setPending(null) }}
                className="h-8 rounded-lg border border-[#D8DDE1] bg-white px-3.5 text-[13px] font-medium text-[#141618] transition-colors duration-150 hover:bg-[#F7F8F9]"
              >
                {t('apps.confirm.cancel')}
              </button>
              <button
                type="button"
                onClick={() => { void confirm() }}
                className="h-8 rounded-lg bg-red-600 px-3.5 text-[13px] font-medium text-white transition-colors duration-150 hover:bg-red-700"
              >
                {t('apps.confirm.ok')}
              </button>
            </div>
          </div>
        </div>
      )}
        </>
      )}
    </section>
  )
}

function ActionButton(props: { icon: React.ReactNode; label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      title={props.label}
      aria-label={props.label}
      className={
        'inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors duration-150 ' +
        (props.danger === true
          ? 'text-red-600 hover:bg-red-50'
          : 'text-[#4E565E] hover:bg-[#EFF1F3] hover:text-[#141618]')
      }
    >
      {props.icon}
      <span className="hidden lg:inline">{props.label}</span>
    </button>
  )
}
