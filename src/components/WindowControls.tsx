import { useEffect, useState } from 'react'
import { Minus, Square, Copy, X } from 'lucide-react'
import { t } from '@shared/i18n'

const CHROME_BUTTON = {
  tabIndex: -1 as const,
  style: { WebkitAppRegion: 'no-drag' } as React.CSSProperties,
}

export interface WindowControlsProps {
  initial?: { maximized?: boolean }
  allowMaximize?: boolean
}

export function WindowControls(props: WindowControlsProps = {}) {
  const allowMaximize = props.allowMaximize ?? true
  const [maximized, setMaximized] = useState(props.initial?.maximized ?? false)
  const [hot, setHot] = useState<'min' | 'max' | 'close' | null>(null)

  useEffect(() => {
    const clear = (): void => { setHot(null) }
    window.addEventListener('blur', clear)
    return () => { window.removeEventListener('blur', clear) }
  }, [])

  useEffect(() => {
    void window.api.window.isMaximized().then((result) => {
      if (result.ok) setMaximized(result.data)
    })
    return window.api.window.onMaximizedChanged((next) => { setMaximized(next) })
  }, [])

  return (
    <div className="flex h-full items-stretch">
      <button
        type="button"
        {...CHROME_BUTTON}
        onClick={() => { void window.api.window.minimize() }}
        title={t('window.minimize')}
        aria-label={t('window.minimize')}
        className={
          'flex w-[42px] items-center justify-center bg-transparent text-[#4E565E] outline-none transition-colors duration-150 focus:bg-transparent ' +
          (hot === 'min' ? 'bg-[#DFE4E7] text-[#141618]' : '')
        }
        onMouseEnter={() => { setHot('min') }}
        onMouseLeave={() => { setHot((cur) => (cur === 'min' ? null : cur)) }}
      >
        <Minus className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {allowMaximize && (
        <button
          type="button"
          {...CHROME_BUTTON}
          onClick={() => {
            void window.api.window.toggleMaximize().then((result) => {
              if (result.ok) setMaximized(result.data)
            })
          }}
          title={maximized ? t('window.restore') : t('window.maximize')}
          aria-label={maximized ? t('window.restore') : t('window.maximize')}
          className={
            'flex w-[42px] items-center justify-center bg-transparent text-[#4E565E] outline-none transition-colors duration-150 focus:bg-transparent ' +
            (hot === 'max' ? 'bg-[#DFE4E7] text-[#141618]' : '')
          }
          onMouseEnter={() => { setHot('max') }}
          onMouseLeave={() => { setHot((cur) => (cur === 'max' ? null : cur)) }}
        >
          {maximized
            ? <Copy className="h-3 w-3" aria-hidden="true" />
            : <Square className="h-3 w-3" aria-hidden="true" />}
        </button>
      )}
      <button
        type="button"
        {...CHROME_BUTTON}
        onClick={() => { void window.api.window.close() }}
        title={t('window.close')}
        aria-label={t('window.close')}
        className={
          'flex w-[42px] items-center justify-center bg-transparent text-[#4E565E] outline-none transition-colors duration-150 hover:bg-red-500 hover:text-white focus:bg-transparent ' +
          (hot === 'close' ? 'bg-red-500 text-white' : '')
        }
        onMouseEnter={() => { setHot('close') }}
        onMouseLeave={() => { setHot((cur) => (cur === 'close' ? null : cur)) }}
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}
