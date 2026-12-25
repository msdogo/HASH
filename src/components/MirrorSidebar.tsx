import { DEVICE_POWER_ACTIONS, SIDEBAR_KEYS, type DeviceKey, type DevicePowerAction } from '@shared/device-key'
import { t } from '@shared/i18n'
import { ArrowLeft, Home, Layers, Power, PowerOff, RefreshCw, RotateCw, Volume1, Volume2 } from 'lucide-react'

const ICONS: Record<DeviceKey, typeof ArrowLeft> = {
  back: ArrowLeft,
  home: Home,
  recents: Layers,
  volumeDown: Volume1,
  volumeUp: Volume2,
  power: Power,
}

const POWER_ICONS: Record<DevicePowerAction, typeof Power> = {
  shutdown: PowerOff,
  reboot: RefreshCw,
}

const LABELS: Record<DeviceKey, string> = {
  back: 'mirror.key.back',
  home: 'mirror.key.home',
  recents: 'mirror.key.recents',
  volumeDown: 'mirror.key.volumeDown',
  volumeUp: 'mirror.key.volumeUp',
  power: 'mirror.key.power',
}

const POWER_LABELS: Record<DevicePowerAction, string> = {
  shutdown: 'mirror.power.shutdown',
  reboot: 'mirror.power.reboot',
}

export interface MirrorSidebarProps {
  onPress: (key: DeviceKey) => void
  onPower?: (action: DevicePowerAction) => void
  busyKey?: DeviceKey | null
  powerBusy?: DevicePowerAction | null
  disabled?: boolean
  onRotate?: () => void
  rotating?: boolean
}

function buttonClass(locked: boolean, active: boolean, danger = false): string {
  return (
    'flex h-9 w-9 items-center justify-center rounded-lg transition-colors duration-150 ' +
    (locked
      ? 'cursor-not-allowed text-[#A4ADB5]'
      : active
        ? 'bg-white text-[#141618] shadow-[0_1px_2px_rgba(20,22,24,0.08)]'
        : danger
          ? 'text-[#4E565E] hover:bg-red-50 hover:text-red-600 active:bg-red-100'
          : 'text-[#4E565E] hover:bg-[#DFE4E7] hover:text-[#141618] active:bg-[#D5DBDF]')
  )
}

export function MirrorSidebar(props: MirrorSidebarProps) {
  const keysLocked = props.disabled === true || props.busyKey != null || props.powerBusy != null
  const navKeys = SIDEBAR_KEYS.filter((key) => key !== 'power')
  const PowerIcon = ICONS.power
  return (
    <nav
      aria-label={t('mirror.open')}
      className="flex min-h-0 w-14 shrink-0 flex-col items-center gap-1 overflow-y-auto border-l border-[#D8DDE1] bg-[#E9ECEE] py-2.5"
    >
      {props.onRotate !== undefined && (
        <>
          <button
            type="button"
            title={t('mirror.rotate')}
            aria-label={t('mirror.rotate')}
            disabled={props.disabled === true || props.rotating === true || props.powerBusy != null}
            onClick={() => { props.onRotate?.() }}
            className={buttonClass(props.disabled === true, props.rotating === true)}
          >
            <RotateCw className="h-4 w-4" aria-hidden="true" />
          </button>
          <span className="my-1 h-px w-6 shrink-0 bg-[#D0D6DB]" aria-hidden="true" />
        </>
      )}
      {navKeys.map((key) => {
        const Icon = ICONS[key]
        const label = t(LABELS[key])
        return (
          <button
            key={key}
            type="button"
            title={label}
            aria-label={label}
            disabled={keysLocked}
            onClick={() => { props.onPress(key) }}
            className={buttonClass(props.disabled === true, props.busyKey === key)}
          >
            <Icon className="h-4 w-4" aria-hidden="true" />
          </button>
        )
      })}
      <span className="my-1 h-px w-6 shrink-0 bg-[#D5DCE6]" aria-hidden="true" />
      <button
        type="button"
        title={t(LABELS.power)}
        aria-label={t(LABELS.power)}
        disabled={keysLocked}
        onClick={() => { props.onPress('power') }}
        className={buttonClass(props.disabled === true, props.busyKey === 'power')}
      >
        <PowerIcon className="h-4 w-4" strokeWidth={2.1} aria-hidden="true" />
      </button>
      {DEVICE_POWER_ACTIONS.map((action) => {
        const Icon = POWER_ICONS[action]
        const label = t(POWER_LABELS[action])
        return (
          <button
            key={action}
            type="button"
            title={label}
            aria-label={label}
            disabled={keysLocked}
            onClick={() => { props.onPower?.(action) }}
            className={buttonClass(props.disabled === true, props.powerBusy === action, true)}
          >
            <Icon className="h-4 w-4" strokeWidth={2.1} aria-hidden="true" />
          </button>
        )
      })}
    </nav>
  )
}
