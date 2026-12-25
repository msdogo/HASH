import { useCallback, useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { MirrorSidebar } from './MirrorSidebar'
import { MirrorStreamCanvas } from './MirrorStreamCanvas'
import { errorText, t, tf } from '@shared/i18n'
import { isDeviceKey, isDevicePowerAction, type DeviceKey, type DevicePowerAction } from '@shared/device-key'
import type { MirrorDragFrame, MirrorEvent, MirrorSpinMotion } from '@shared/mirror'
import { WindowControls } from './WindowControls'
import { useDeviceStore } from '@/store/deviceStore'
import { deviceLabel } from '@shared/device-view'
import { RotateCcw } from 'lucide-react'

export interface MirrorWindowProps {
  initial?: { serial?: string; model?: string }
}

export function serialFromHash(hash: string): string {
  const prefix = '#/mirror/'
  if (!hash.startsWith(prefix)) return ''
  try {
    return decodeURIComponent(hash.slice(prefix.length))
  } catch {
    return ''
  }
}

export function MirrorWindow(props: MirrorWindowProps = {}) {
  const windowRoute = (): string => {
    if (typeof window !== 'undefined') {
      const injected = (window as unknown as { __HASH_WINDOW_ROUTE__?: string }).__HASH_WINDOW_ROUTE__
      if (typeof injected === 'string' && injected !== '') return injected
    }
    return typeof location === 'undefined' ? '' : location.hash
  }
  const serial = props.initial?.serial ?? serialFromHash(windowRoute())
  const storeModel = useDeviceStore(
    (state) => state.devices.find((device) => device.serial === serial)?.model,
  )
  const model = props.initial?.model ?? storeModel
  const [inflight, setInflight] = useState<DeviceKey | DevicePowerAction | null>(null)
  const [rotating, setRotating] = useState(false)
  const [notice, setNotice] = useState('')
  const [ready, setReady] = useState(false)
  const [streamUrl, setStreamUrl] = useState('')
  const [streamSize, setStreamSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [streamHasFrame, setStreamHasFrame] = useState(false)
  const [dragFrame, setDragFrame] = useState('')
  const [frameMotion, setFrameMotion] = useState<MirrorDragFrame['motion']>()
  const [spin, setSpin] = useState<MirrorSpinMotion>()

  useEffect(() => {
    if (!window.api?.mirror) return
    const off = window.api.mirror.onChanged((event: MirrorEvent) => {
      if (event.kind === 'failed' && event.serial === serial) {
        setNotice(errorText(event.code))
      }
      if (event.kind === 'started' && event.session.serial === serial) {
        setReady(true)
        if (event.session.streamUrl) {
          setStreamUrl(event.session.streamUrl)
          setStreamSize(event.session.screen)
        }
      }
    })
    return off
  }, [serial])

  useEffect(() => {
    const active = document.activeElement
    if (active instanceof HTMLButtonElement) active.blur()
  }, [])

  useEffect(() => {
    if (!window.api?.mirror) return
    const off = window.api.mirror.onDragFrame((frame: MirrorDragFrame) => {
      flushSync(() => {
        setDragFrame(frame.dataUrl)
        setFrameMotion(frame.dataUrl === '' ? undefined : frame.motion)
        setSpin(frame.dataUrl !== '' && frame.motion === 'spin' ? frame.spin : undefined)
      })
    })
    return off
  }, [])

  useEffect(() => {
    if (serial === '' || !window.api?.mirror) return
    let alive = true
    void (async () => {
      try {
        const listed = await window.api.mirror.list()
        if (!alive) return
        const found = listed.ok ? listed.data.find((item) => item.serial === serial) : undefined
        if (found) {
          setReady(true)
          if (found.streamUrl) {
            setStreamUrl(found.streamUrl)
            setStreamSize(found.screen)
          }
        }
      } catch {
        // Ignore session list read failure
      }
    })()
    return () => {
      alive = false
    }
  }, [serial])

  const resetSize = useCallback(async () => {
    if (serial === '') return
    await window.api.mirror.resetSize({ serial })
  }, [serial])

  const rotate = useCallback(async () => {
    if (serial === '' || rotating) return
    setRotating(true)
    try {
      const armed = await window.api.mirror.prepareRotation({ serial })
      const result = await window.api.device.rotate({ serial })
      if (!result.ok) {
        if (armed.ok) await window.api.mirror.cancelRotation({ serial })
        setNotice(errorText(result.error))
      } else {
        setNotice('')
      }
    } finally {
      setRotating(false)
    }
  }, [serial, rotating])

  const press = useCallback(async (key: DeviceKey) => {
    if (serial === '' || inflight !== null) return
    setInflight(key)
    try {
      const result = await window.api.device.pressKey({ serial, key })
      if (!result.ok) setNotice(errorText(result.error))
    } finally {
      setInflight(null)
    }
  }, [serial, inflight])

  const power = useCallback(async (action: DevicePowerAction) => {
    if (serial === '' || inflight !== null) return
    const confirmed = window.confirm(t(
      action === 'shutdown' ? 'mirror.power.shutdown.confirm' : 'mirror.power.reboot.confirm',
    ))
    if (!confirmed) return
    setInflight(action)
    try {
      const result = await window.api.device.power({ serial, action })
      if (!result.ok) setNotice(errorText(result.error))
    } finally {
      setInflight(null)
    }
  }, [serial, inflight])

  return (
    <div className="flex h-screen flex-col bg-[#E9ECEE]">
      <header
        data-tauri-drag-region
        className="flex h-10 shrink-0 items-stretch gap-2 border-b border-[#D8DDE1] bg-[#E9ECEE] pl-3.5"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <span data-tauri-drag-region className="flex min-w-0 items-center gap-2">
          <span className="pointer-events-none h-2 w-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
          {serial !== '' && (
            <span data-tauri-drag-region className="truncate text-[13px] font-semibold text-[#141618]" title={serial}>
              {deviceLabel({ serial, model })}
            </span>
          )}
          <span data-tauri-drag-region className="truncate text-xs text-[#7C858E]">{t('mirror.running')}</span>
        </span>
        <span
          className="ml-auto flex items-stretch"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <button
            type="button"
            tabIndex={-1}
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            onClick={() => { void resetSize() }}
            disabled={serial === ''}
            title={t('mirror.resetSize')}
            aria-label={t('mirror.resetSize')}
            className={
              'flex w-10 items-center justify-center border-r border-[#D8DDE1] text-[#4E565E] transition-colors duration-150 hover:bg-[#DFE4E7] hover:text-[#141618]' +
              (serial === '' ? ' cursor-not-allowed opacity-40' : '')
            }
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <WindowControls />
        </span>
      </header>

      <div className="flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1 overflow-hidden bg-neutral-900">
          {streamUrl !== '' && (
            <MirrorStreamCanvas
              streamUrl={streamUrl}
              initialWidth={streamSize.width}
              initialHeight={streamSize.height}
              rotating={rotating}
              onFirstFrame={() => setStreamHasFrame(true)}
              onError={(msg) => setNotice(msg)}
            />
          )}
          {/* Windows 原生子窗口模式下的固定深空灰磨砂玻璃旋转过渡蒙版（与 macOS 保持一致） */}
          {streamUrl === '' && (
            <div
              aria-hidden="true"
              className={
                'pointer-events-none absolute inset-0 z-20 transition-opacity duration-300 ease-out ' +
                (rotating ? 'opacity-100' : 'opacity-0')
              }
              style={{
                background:
                  'radial-gradient(120% 90% at 20% 10%, rgba(255,255,255,0.11) 0%, rgba(255,255,255,0.03) 42%, rgba(16,19,24,0.92) 100%), linear-gradient(145deg, rgba(32,37,45,0.94), rgba(18,21,26,0.96))',
                backdropFilter: 'blur(20px) saturate(140%)',
                WebkitBackdropFilter: 'blur(20px) saturate(140%)',
                boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.10)',
              }}
            />
          )}
          {dragFrame !== '' && (frameMotion === 'still' || frameMotion === 'spin') && (
            <img
              src={dragFrame}
              alt=""
              aria-hidden="true"
              className="mirror-frame-blur pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-50 blur-2xl"
            />
          )}
          {dragFrame !== '' && frameMotion === 'spin' && spin !== undefined && (
            <img
              src={dragFrame}
              alt=""
              aria-hidden="true"
              className="mirror-frame-sharp pointer-events-none absolute will-change-transform"
              style={{
                left: spin.from.x,
                top: spin.from.y,
                width: spin.from.width,
                height: spin.from.height,
                transformOrigin: 'center center',
                ['--mirror-spin' as string]: `translate(${spin.dx}px, ${spin.dy}px) rotate(${spin.degrees}deg) scale(${spin.scale})`,
                animation: `mirror-spin ${spin.durationMs}ms cubic-bezier(0.16, 1, 0.3, 1) both`,
              }}
            />
          )}
          {dragFrame !== '' && frameMotion !== 'spin' && (
            <img
              src={dragFrame}
              alt=""
              aria-hidden="true"
              className="mirror-frame-sharp pointer-events-none absolute inset-0 h-full w-full object-contain"
            />
          )}
          {dragFrame === '' && !streamHasFrame && !rotating && (
            <p className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 px-6 text-center text-xs leading-relaxed text-neutral-400">
              {notice !== '' ? notice : ready ? t('mirror.waiting') : t('mirror.opening')}
            </p>
          )}
        </div>
        <MirrorSidebar
          onPress={(key) => { void press(key) }}
          onPower={(action) => { void power(action) }}
          busyKey={inflight !== null && isDeviceKey(inflight) ? inflight : null}
          powerBusy={inflight !== null && isDevicePowerAction(inflight) ? inflight : null}
          disabled={serial === ''}
          onRotate={() => { void rotate() }}
          rotating={rotating}
        />
      </div>
      {notice !== '' && (
        <div className="shrink-0 border-t border-amber-700 bg-amber-900/40 px-3 py-1.5 text-xs leading-snug text-amber-200">
          {tf('mirror.embedFailed', { reason: notice })}
        </div>
      )}
    </div>
  )
}
