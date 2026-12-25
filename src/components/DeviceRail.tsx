import { useState, type ReactNode } from 'react'
import { LayoutGrid, Smartphone } from 'lucide-react'
import { DOT_CLASS, DOT_LABEL_KEY, deviceLabel, hasUnauthorized, serialTail, statusDot, summarize } from '@shared/device-view'
import { deviceMenuItemsFor, type DeviceMenuAction } from '@shared/device-menu'
import { errorText, t, tf } from '@shared/i18n'
import { SIDEBAR_DEFAULT_WIDTH } from '@shared/sidebar'
import type { AdbState, DeviceSession } from '@shared/types'
import { useDeviceStore } from '@/store/deviceStore'
import { useMirrorStore } from '@/store/mirrorStore'

export interface DeviceRailProps {
  onSelectDevice?: (serial: string) => void
  onSelectOverview?: () => void
  overviewActive?: boolean
  /** 侧栏宽度（像素），由 App 支持手动拖拽调整。 */
  width?: number
  /** 侧栏底部扩展区（用于放置宽度与设备列表一致的「传输队列」面板）。 */
  bottomPanel?: ReactNode
  initial?: Partial<{ devices: DeviceSession[]; adb: AdbState | null; activeSerial: string | null; loaded: boolean }>
}

interface RailData {
  devices: DeviceSession[]
  adb: AdbState | null
  activeSerial: string | null
  loaded: boolean
}

export function pickRailData(
  initial: DeviceRailProps['initial'],
  store: RailData,
): RailData {
  return {
    devices: initial?.devices ?? store.devices,
    adb: initial?.adb ?? store.adb,
    activeSerial: initial?.activeSerial ?? store.activeSerial,
    loaded: initial?.loaded ?? store.loaded,
  }
}

export function DeviceRail(props: DeviceRailProps) {
  const store = useDeviceStore()
  const { devices, adb, activeSerial, loaded } = pickRailData(props.initial, {
    devices: store.devices,
    adb: store.adb,
    activeSerial: store.activeSerial,
    loaded: store.loaded,
  })
  const setActive = store.setActive
  const mirroring = useMirrorStore((state) => state.sessions)
  const [menu, setMenu] = useState<{ serial: string; x: number; y: number } | null>(null)

  const runMenuAction = (serial: string, action: DeviceMenuAction): void => {
    setMenu(null)
    if (action === 'mirrorStop') {
      void window.api.mirror.stop({ serial })
      return
    }
    void window.api.mirror.start({ serial }).then((result) => {
      if (!result.ok) console.warn('[mirror] start failed: ' + result.error)
    })
  }

  const adbBroken = adb !== null && adb.state === 'error'
  const adbChecking = adb === null || adb.state === 'checking'
  const summary = summarize(devices)
  const showUnauthorizedHint = hasUnauthorized(devices)
  const adbCode = adb !== null && adb.state === 'error' ? adb.code : ''
  const overviewActive = props.overviewActive === true
  const railWidth = props.width ?? SIDEBAR_DEFAULT_WIDTH

  return (
    <aside
      className="flex min-h-0 shrink-0 flex-col bg-[#E9ECEE] px-2.5 pb-2 pt-0.5"
      style={{ width: String(railWidth) + 'px' }}
    >
      {props.onSelectOverview !== undefined && (
        <>
          <button
            type="button"
            onClick={props.onSelectOverview}
            className={
              'flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-left text-[13px] transition-colors duration-150 ' +
              (overviewActive
                ? 'bg-white font-semibold text-[#141618] shadow-[0_2px_6px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.08)]'
                : 'font-medium text-[#4E565E] hover:bg-[#DFE4E7]/70 hover:text-[#141618]')
            }
          >
            <LayoutGrid className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('nav.overview')}</span>
            <span className="ml-auto text-xs tabular-nums text-[#7C858E]">{summary.total}</span>
          </button>
          <div className="mx-1 my-2.5 h-px bg-[#D8DDE1]" />
        </>
      )}

      <div className="flex items-baseline justify-between px-2 pb-1.5 pt-0.5">
        <h2 className="text-xs font-medium text-[#7C858E]">{t('devices.title')}</h2>
        <span className="text-[11px] text-[#7C858E]">{t('devices.rightClickHint')}</span>
      </div>

      {adbBroken && (
        <div className="mx-1 mb-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs leading-snug text-amber-800">
          <div className="font-medium">{t('devices.adbUnusable')}</div>
          <div className="mt-0.5 text-amber-700/90">{errorText(adbCode)}</div>
        </div>
      )}

      <nav className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
        {devices.map((device) => {
          const dot = statusDot({ status: device.status, transport: device.transport })
          const active = !overviewActive && device.serial === activeSerial
          const isMirrored = mirroring[device.serial] !== undefined
          const subLabel =
            device.status !== 'device'
              ? t(DOT_LABEL_KEY[dot])
              : (device.transport === 'wireless' ? t('devices.transport.wireless') : t('devices.transport.usb')) +
                ' · ' +
                serialTail(device.serial)

          return (
            <button
              key={device.serial}
              type="button"
              onClick={() => {
                setActive(device.serial)
                props.onSelectDevice?.(device.serial)
              }}
              title={device.serial + ' · ' + t(DOT_LABEL_KEY[dot])}
              onContextMenu={(event) => {
                event.preventDefault()
                setMenu({ serial: device.serial, x: event.clientX, y: event.clientY })
              }}
              className={
                'relative flex w-full items-center gap-2.5 rounded-[10px] py-2 pl-3 pr-2.5 text-left transition-colors duration-150 ' +
                (active
                  ? 'bg-white text-[#141618] shadow-[0_2px_6px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.08)]'
                  : 'text-[#4E565E] hover:bg-[#DFE4E7]/70 hover:text-[#141618]')
              }
            >
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-2 left-0 top-2 w-[3px] rounded-r bg-[#E8491D]"
                />
              )}
              <span className={'h-2 w-2 shrink-0 rounded-full ' + DOT_CLASS[dot]} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={'truncate text-[13px] leading-tight ' + (active ? 'font-semibold text-[#141618]' : 'font-medium text-[#141618]')}>
                  {deviceLabel(device)}
                </span>
                <span className="mt-0.5 truncate text-xs tabular-nums text-[#7C858E]">
                  {subLabel}
                </span>
              </span>
              {isMirrored && (
                <span className="shrink-0 text-[#E8491D]" title={t('mirror.running')}>
                  <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              )}
            </button>
          )
        })}

        {loaded && devices.length === 0 && !adbBroken && (
          <p className="px-2 py-4 text-xs leading-relaxed text-[#7C858E]">{t('devices.empty')}</p>
        )}
        {adbChecking && (
          <p className="px-2 py-4 text-xs text-[#7C858E]">{t('devices.adbChecking')}</p>
        )}
      </nav>

      {showUnauthorizedHint && (
        <div className="mx-1 mt-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs leading-relaxed text-amber-800">
          {t('devices.unauthorizedHint')}
        </div>
      )}

      {props.bottomPanel}

      {menu !== null && (() => {
        const target = devices.find((device) => device.serial === menu.serial)
        const items = deviceMenuItemsFor(
          target !== undefined && target.status === 'device',
          mirroring[menu.serial] !== undefined,
        )
        if (items.length === 0) return null
        return (
          <div
            role="menu"
            className="fixed z-50 min-w-[140px] rounded-lg border border-[#D8DDE1] bg-white p-1 shadow-[0_10px_24px_-4px_rgba(20,22,24,0.16)]"
            style={{ left: String(menu.x) + 'px', top: String(menu.y) + 'px' }}
            onMouseLeave={() => { setMenu(null) }}
          >
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                onClick={() => { runMenuAction(menu.serial, item.id) }}
                className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[13px] text-[#141618] transition-colors duration-150 hover:bg-[#EFF1F3]"
              >
                {t(item.labelKey)}
              </button>
            ))}
          </div>
        )
      })()}

      <div className="mt-2 border-t border-[#D8DDE1] px-2 pb-0.5 pt-2 text-xs tabular-nums text-[#7C858E]">
        {tf('devices.summary', { total: summary.total, online: summary.online })}
      </div>
    </aside>
  )
}
