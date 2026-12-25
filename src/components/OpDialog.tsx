import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle as Warn, X } from 'lucide-react'
import { errorText, t, tf } from '@shared/i18n'
import { canConfirm, isDestructive, type OpDialog } from '@shared/op-view'
import type { OpSummary } from '@shared/fs-ops'
import { createAutoDismissTimer } from '@shared/notice-auto-dismiss'
import { useOpStore } from '@/store/opStore'

export interface OpDialogProps {
  serial: string
  cwd: string
  onRefresh: () => void
  initial?: Partial<{ dialog: OpDialog | null; lastSummary: OpSummary | null }>
}

export function pickDialogState(
  initial: OpDialogProps['initial'],
  store: { dialog: OpDialog | null; lastSummary: OpSummary | null },
): { dialog: OpDialog | null; lastSummary: OpSummary | null } {
  if (initial === undefined) return store
  return { dialog: initial.dialog ?? null, lastSummary: initial.lastSummary ?? null }
}

export function OpDialogHost(props: OpDialogProps) {
  const storeDialog = useOpStore((state) => state.dialog)
  const storeLastSummary = useOpStore((state) => state.lastSummary)
  const dismissSummary = useOpStore((state) => state.dismissSummary)
  const { dialog, lastSummary } = pickDialogState(props.initial, {
    dialog: storeDialog,
    lastSummary: storeLastSummary,
  })

  const autoDismiss = useMemo(
    () =>
      createAutoDismissTimer({
        schedule: (delayMs, run) => {
          const timer = setTimeout(run, delayMs)
          return () => { clearTimeout(timer) }
        },
        dismiss: dismissSummary,
      }),
    [dismissSummary],
  )

  useEffect(() => {
    autoDismiss.arm(lastSummary)
    return () => { autoDismiss.dispose() }
  }, [autoDismiss, lastSummary])

  if (dialog === null) {
    return lastSummary === null
      ? null
      : (
        <OpResultNotice
          summary={lastSummary}
          onDismiss={dismissSummary}
          onHoverStart={autoDismiss.pause}
          onHoverEnd={autoDismiss.resume}
        />
      )
  }
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-slate-900/35 backdrop-blur-[2px]">
      <OpDialogCard key={dialog.kind + ':' + dialog.targets.join('|')} dialog={dialog} serial={props.serial} cwd={props.cwd} onRefresh={props.onRefresh} />
    </div>
  )
}

function titleKey(dialog: OpDialog): string {
  switch (dialog.kind) {
    case 'delete': return 'op.delete.title'
    case 'newFolder': return 'op.newFolder.title'
    case 'rename': return 'op.rename.title'
    default: return 'op.delete.title'
  }
}

function OpDialogCard(props: { dialog: OpDialog; serial: string; cwd: string; onRefresh: () => void }) {
  const dialog = props.dialog
  const close = useOpStore((state) => state.close)
  const remove = useOpStore((state) => state.remove)
  const mkdir = useOpStore((state) => state.mkdir)
  const rename = useOpStore((state) => state.rename)
  const [busy, setBusy] = useState(() => useOpStore.getState().busy)
  useEffect(() => useOpStore.subscribe((next) => { setBusy(next.busy) }), [])

  const [name, setName] = useState('')

  const needsName = dialog.kind === 'newFolder' || dialog.kind === 'rename'
  const canGo = canConfirm({ dialog, busy, lastSummary: null }) && (!needsName || name.trim() !== '')

  const confirm = async (): Promise<void> => {
    if (!canGo) return
    if (dialog.kind === 'delete') {
      await remove(props.serial, dialog.targets, dialog.directories ?? [])
    } else if (dialog.kind === 'newFolder') {
      await mkdir(props.serial, props.cwd, name)
    } else if (dialog.kind === 'rename') {
      const from = dialog.targets[0]
      if (from !== undefined) await rename(props.serial, from, name)
    }
    props.onRefresh()
  }

  return (
    <div className="w-[420px] max-w-[92vw] rounded-xl border border-[#D8DDE1] bg-white p-5 shadow-[0_24px_64px_-16px_rgba(20,22,24,0.24)]">
      <div className="flex items-center gap-2">
        <h2 className={'text-[15px] font-semibold ' + (isDestructive(dialog) ? 'text-red-600' : 'text-[#141618]')}>
          {t(titleKey(dialog))}
        </h2>
        <button
          type="button"
          onClick={close}
          disabled={busy}
          title={t('op.cancel')}
          className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-[#7C858E] transition-colors duration-150 hover:bg-[#EFF1F3] hover:text-[#141618] disabled:opacity-40"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {dialog.kind === 'delete' ? <DeleteFacts facts={dialog.facts} /> : (
        <div className="mt-3.5 space-y-2.5 text-[13px] text-[#4E565E]">
          {needsName && (
            <label className="block">
              <span className="text-xs font-medium text-[#4E565E]">{t('op.field.name')}</span>
              <input
                autoFocus
                value={name}
                spellCheck={false}
                aria-label={t('op.field.name')}
                onChange={(event) => { setName(event.target.value) }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void confirm()
                  if (event.key === 'Escape') close()
                }}
                placeholder={dialog.kind === 'newFolder' ? t('op.field.folderPlaceholder') : t('op.field.namePlaceholder')}
                className="mt-1.5 h-9 w-full rounded-lg border border-[#D8DDE1] bg-white px-3 text-[13px] text-[#141618] outline-none focus:border-[#E8491D]"
              />
            </label>
          )}
          {dialog.targets.length > 0 && (
            <p className="text-xs text-[#7C858E]">{tf('files.selected', { count: dialog.targets.length })}</p>
          )}
        </div>
      )}

      <div className="mt-5 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={close}
          disabled={busy}
          title={t('op.cancel')}
          className="h-8 rounded-lg border border-[#D8DDE1] bg-white px-3.5 text-[13px] font-medium text-[#141618] transition-colors duration-150 hover:bg-[#F7F8F9] disabled:opacity-40"
        >
          {t('op.cancel')}
        </button>
        <button
          type="button"
          disabled={!canGo}
          title={t('op.confirm')}
          onClick={() => { void confirm() }}
          className={
            'h-8 rounded-lg px-3.5 text-[13px] font-medium text-white transition-colors duration-150 disabled:opacity-40 ' +
            (isDestructive(dialog) ? 'bg-red-600 hover:bg-red-700' : 'bg-[#141618] hover:bg-[#282C30]')
          }
        >
          {busy ? t('op.busy') : t('op.confirm')}
        </button>
      </div>
    </div>
  )
}

function DeleteFacts(props: { facts: OpDialog['facts'] }) {
  const facts = props.facts
  if (facts === undefined) return <p className="mt-3 text-[13px] text-red-600">{t('op.busy')}</p>
  return (
    <div className="mt-3.5 space-y-2.5 text-[13px] text-[#556070]">
      <p className="font-medium text-[#14181F]">{tf('op.delete.count', { count: facts.count })}</p>
      {facts.hasNonEmptyDir && (
        <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800">
          <Warn className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t('op.delete.nonEmpty')}</span>
        </p>
      )}
      {facts.blocked.length > 0 && (
        <p className="rounded-lg bg-[#F8FAFC] px-3 py-2 text-xs text-[#556070]">
          {tf('op.delete.blocked', { count: facts.blocked.length })}
        </p>
      )}
      <p className="text-xs text-red-700">{t('op.delete.irreversible')}</p>
    </div>
  )
}

function OpResultNotice(props: {
  summary: OpSummary
  onDismiss: () => void
  onHoverStart?: () => void
  onHoverEnd?: () => void
}) {
  const { summary, onDismiss } = props
  const allOk = summary.failed === 0
  return (
    <div
      onMouseEnter={props.onHoverStart}
      onMouseLeave={props.onHoverEnd}
      className={
        'absolute bottom-4 left-1/2 z-20 w-[440px] max-w-[92vw] -translate-x-1/2 rounded-xl border px-3.5 py-2.5 text-xs shadow-[0_12px_32px_-6px_rgba(15,23,42,0.16)] ' +
        (allOk ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-red-200 bg-red-50 text-red-700')
      }
      data-testid="op-result"
    >
      <div className="flex items-start gap-2">
        <span className="flex-1 font-medium">
          {allOk ? tf('op.result.allOk', { ok: summary.ok }) : tf('op.result.title', { ok: summary.ok, failed: summary.failed })}
        </span>
        <button type="button" onClick={onDismiss} title={t('op.result.dismiss')} className="shrink-0">
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      {!allOk && (
        <ul className="mt-1.5 max-h-28 space-y-0.5 overflow-auto text-xs">
          {summary.failures.map((item, index) => (
            <li key={item.name + '-' + index} className="truncate" title={errorText(item.code ?? 'E_UNKNOWN')}>
              {item.name === '' ? errorText(item.code ?? 'E_UNKNOWN') : item.name + ' · ' + errorText(item.code ?? 'E_UNKNOWN')}
              {item.removed !== undefined && item.remaining !== undefined && (
                <span className="ml-1 text-amber-700">
                  {'(' + tf('op.result.partial', { removed: item.removed, remaining: item.remaining }) + ')'}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
