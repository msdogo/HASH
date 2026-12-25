import { SettingsPage } from '@/pages/SettingsPage'
import { WindowControls } from './WindowControls'
import appIcon from '@/assets/app-icon.png'
import { t } from '@shared/i18n'

export interface SettingsWindowProps {
  initial?: { maximized?: boolean }
}

export function SettingsWindow(props: SettingsWindowProps = {}) {
  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#E9ECEE] text-[#141618]">
      <header
        data-tauri-drag-region
        className="flex h-[44px] shrink-0 items-stretch bg-[#E9ECEE] pl-3.5"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <div data-tauri-drag-region className="flex items-center gap-2">
          <img src={appIcon} alt="" aria-hidden="true" className="pointer-events-none h-5 w-5 rounded-[5px]" />
          <span data-tauri-drag-region className="text-[13px] font-bold tracking-[-0.02em] text-[#141618]">{t('app.name')}</span>
          <span data-tauri-drag-region className="text-xs text-[#7C858E]" aria-hidden="true">/</span>
          <span data-tauri-drag-region className="text-[13px] font-semibold text-[#4E565E]">{t('settings.title')}</span>
        </div>
        <span
          className="ml-auto flex items-stretch"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <WindowControls allowMaximize={false} initial={props.initial} />
        </span>
      </header>
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <SettingsPage />
      </div>
    </div>
  )
}
