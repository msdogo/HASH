import { useMemo } from 'react'
import { ChevronDown, ChevronRight, ScrollText, Trash2, X } from 'lucide-react'
import { formatLogTime } from '@shared/log'
import { installPhaseKey } from '@shared/apps'
import { t } from '@shared/i18n'
import { formatBytes } from '@shared/transfer'
import { useLogStore } from '@/store/logStore'

export interface LogBarProps {
  /** 悬浮抽屉模式（主窗口使用）：点击状态栏「日志」后浮出，不挤占主列表高度。 */
  floating?: boolean
  open?: boolean
  onClose?: () => void
  /** 渲染期注入（本工程没有 jsdom，SSR 只能靠注入断言形态）。 */
  initial?: {
    entries?: import('@shared/log').LogEntry[]
    collapsed?: boolean
    installing?: import('@shared/apps').InstallProgress | null
  }
}

export function LogBar(props: LogBarProps = {}) {
  const entriesFromStore = useLogStore((state) => state.entries)
  const collapsedFromStore = useLogStore((state) => state.collapsed)
  const installingFromStore = useLogStore((state) => state.installing)
  const clear = useLogStore((state) => state.clear)
  const setCollapsed = useLogStore((state) => state.setCollapsed)

  const entries = props.initial?.entries ?? entriesFromStore
  const collapsed = props.initial?.collapsed ?? collapsedFromStore
  const installing = 'installing' in (props.initial ?? {})
    ? (props.initial?.installing ?? null)
    : installingFromStore

  const latest = useMemo(() => entries[entries.length - 1], [entries])

  if (props.floating === true) {
    if (props.open !== true) return null
    return (
      <section
        role="region"
        aria-label={t('log.title')}
        className="absolute bottom-11 right-3.5 z-30 flex max-h-[300px] w-[340px] max-w-[calc(100%-28px)] flex-col overflow-hidden rounded-[10px] border border-[#D5DCE6] bg-white shadow-[0_12px_32px_-6px_rgba(15,23,42,0.16),0_2px_8px_-2px_rgba(15,23,42,0.08)]"
      >
        <div className="flex items-center justify-between border-b border-[#E5E9F0] px-3.5 py-2.5">
          <div className="flex items-center gap-2 text-[13px] font-semibold text-[#14181F]">
            <ScrollText className="h-3.5 w-3.5 text-[#556070]" aria-hidden="true" />
            <span>{t('log.title')}</span>
            <span className="text-xs font-normal tabular-nums text-[#8490A0]">{entries.length}</span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={entries.length === 0}
              onClick={() => { clear() }}
              title={t('log.clear')}
              aria-label={t('log.clear')}
              className="rounded-md px-2 py-1 text-xs text-[#556070] transition-colors duration-150 hover:bg-[#EEF2F6] hover:text-[#14181F] disabled:opacity-40"
            >
              {t('log.clear')}
            </button>
            <button
              type="button"
              onClick={props.onClose}
              title={t('window.close')}
              aria-label={t('window.close')}
              className="flex h-6 w-6 items-center justify-center rounded-md text-[#556070] transition-colors duration-150 hover:bg-[#EEF2F6] hover:text-[#14181F]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {installing !== null && (
          <div className="flex items-center gap-2 border-b border-[#E5E9F0] bg-[#EFF6FF] px-3.5 py-2 text-xs text-[#1E40AF]">
            <span className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-blue-200">
              <span
                className="block h-full rounded-full bg-[#2563EB] transition-[width] duration-200"
                style={{ width: String(installing.percent) + '%' }}
              />
            </span>
            <span className="shrink-0 tabular-nums">
              {installing.phase === 'installing'
                ? t('apps.installingPhase')
                : formatBytes(installing.doneBytes) + ' / ' + formatBytes(installing.totalBytes)}
            </span>
            <span className="ml-auto shrink-0 text-[#2563EB]">{t(installPhaseKey(installing.phase))}</span>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2">
          {entries.length === 0
            ? <p className="py-6 text-center text-xs text-[#8490A0]">{t('log.empty')}</p>
            : (
              <ul className="space-y-1">
                {[...entries].reverse().map((entry) => (
                  <li
                    key={entry.id}
                    className={'flex items-baseline gap-2 rounded px-1.5 py-1 text-xs leading-relaxed ' + (entry.level === 'error' ? 'text-red-600' : 'text-[#14181F]')}
                  >
                    <span className="shrink-0 tabular-nums text-[#8490A0]">{formatLogTime(entry.at)}</span>
                    <span className="min-w-0 flex-1 break-words">{entry.text}</span>
                  </li>
                ))}
              </ul>
            )}
        </div>
      </section>
    )
  }

  return (
    <section className="border-t border-[#E5E9F0] bg-[#F5F7FA] text-xs text-[#556070]">
      <div className="flex items-center gap-2 px-3 py-1.5">
        <ScrollText className="h-3.5 w-3.5 shrink-0 text-[#8490A0]" aria-hidden="true" />
        <span className="shrink-0 font-medium text-[#14181F]">{t('log.title')}</span>
        <span className="shrink-0 tabular-nums text-[#8490A0]">{entries.length}</span>

        {installing !== null && (
          <span className="flex min-w-0 items-center gap-1.5" title={t('apps.installing')}>
            <span className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-blue-100">
              <span
                className="block h-full rounded-full bg-[#2563EB] transition-[width] duration-200"
                style={{ width: String(installing.percent) + '%' }}
              />
            </span>
            <span className="shrink-0 tabular-nums text-[#556070]">
              {installing.phase === 'installing'
                ? t('apps.installingPhase')
                : formatBytes(installing.doneBytes) + ' / ' + formatBytes(installing.totalBytes)}
            </span>
            <span className="shrink-0 text-[#8490A0]">{t(installPhaseKey(installing.phase))}</span>
          </span>
        )}

        <button
          type="button"
          onClick={() => { setCollapsed(!collapsed) }}
          title={collapsed ? t('log.expand') : t('log.collapse')}
          aria-label={collapsed ? t('log.expand') : t('log.collapse')}
          className="ml-auto shrink-0 rounded p-0.5 text-[#556070] hover:bg-[#EEF2F6] hover:text-[#14181F]"
        >
          {collapsed
            ? <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
        </button>
        <button
          type="button"
          disabled={entries.length === 0}
          onClick={() => { clear() }}
          title={t('log.clear')}
          aria-label={t('log.clear')}
          className="shrink-0 rounded p-0.5 text-[#556070] hover:bg-[#EEF2F6] hover:text-[#14181F] disabled:opacity-40"
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {collapsed
        ? (
          latest !== undefined && (
            <p className="truncate px-3 pb-1.5 text-[#556070]">
              <span className="tabular-nums text-[#8490A0]">{formatLogTime(latest.at)}</span>
              {' '}
              {latest.text}
            </p>
          )
        )
        : (
          <div className="max-h-32 overflow-auto px-3 pb-1.5">
            {entries.length === 0
              ? <p className="text-[#8490A0]">{t('log.empty')}</p>
              : (
                <ul className="space-y-0.5">
                  {entries.map((entry) => (
                    <li
                      key={entry.id}
                      className={'flex gap-2 ' + (entry.level === 'error' ? 'text-red-600' : '')}
                    >
                      <span className="shrink-0 tabular-nums text-[#8490A0]">{formatLogTime(entry.at)}</span>
                      <span className="min-w-0 flex-1 break-words">{entry.text}</span>
                    </li>
                  ))}
                </ul>
              )}
          </div>
        )}
    </section>
  )
}
