import { Copy, Scissors, X } from 'lucide-react'
import { pasteGuard, type FileClipboard, type PasteBlockReason } from '@shared/clipboard'
import { t, tf } from '@shared/i18n'

export interface ClipboardBarProps {
  clipboard: FileClipboard | null
  serial: string
  cwd: string
  busy: boolean
  onPaste: () => void
  onCancel: () => void
}

function summaryText(clipboard: FileClipboard): string {
  const first = clipboard.names[0] ?? ''
  const count = clipboard.targets.length
  if (clipboard.mode === 'copy') {
    return count === 1
      ? tf('op.clipboard.copyOne', { name: first })
      : tf('op.clipboard.copyMany', { count, name: first })
  }
  return count === 1
    ? tf('op.clipboard.cutOne', { name: first })
    : tf('op.clipboard.cutMany', { count, name: first })
}

function hintText(reason: PasteBlockReason | null): string {
  if (reason === 'sameDir') return t('op.clipboard.hintSameDir')
  if (reason === 'intoSelf') return t('op.clipboard.hintIntoSelf')
  return t('op.clipboard.hintReady')
}

export function ClipboardBar(props: ClipboardBarProps) {
  const { clipboard, serial, cwd, busy, onPaste, onCancel } = props
  if (clipboard === null || clipboard.serial !== serial || clipboard.targets.length === 0) {
    return null
  }

  const guard = pasteGuard(clipboard, { serial, dstDir: cwd, busy })
  const isCut = clipboard.mode === 'cut'
  const actionLabel = busy
    ? t('op.busy')
    : isCut
      ? t('op.clipboard.moveHere')
      : t('op.clipboard.pasteHere')
  const reason = guard.allowed ? null : guard.reason

  return (
    <div
      data-testid="clipboard-bar"
      className={
        'flex shrink-0 items-center gap-2.5 border-b px-5 py-2 text-[13px] ' +
        (isCut
          ? 'border-amber-200 bg-amber-50 text-amber-900'
          : 'border-[#F2CFC2] bg-[#FFF4F0] text-[#7A230D]')
      }
    >
      {isCut
        ? <Scissors className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        : <Copy className="h-3.5 w-3.5 shrink-0 text-[#E8491D]" aria-hidden="true" />}

      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="truncate font-medium">{summaryText(clipboard)}</span>
        <span className={'shrink-0 text-xs ' + (isCut ? 'text-amber-700' : 'text-[#A4381A]')}>
          {hintText(reason)}
        </span>
      </div>

      <button
        type="button"
        disabled={!guard.allowed}
        title={actionLabel}
        onClick={onPaste}
        className={
          'shrink-0 rounded-md px-3 py-1 text-xs font-medium text-white transition-colors duration-150 disabled:opacity-40 ' +
          (isCut ? 'bg-amber-600 hover:bg-amber-500' : 'bg-[#141618] hover:bg-[#282C30]')
        }
      >
        {actionLabel}
      </button>

      <button
        type="button"
        disabled={busy}
        title={t('op.cancel')}
        aria-label={t('op.cancel')}
        onClick={onCancel}
        className={
          'flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors duration-150 disabled:opacity-40 ' +
          (isCut
            ? 'text-amber-800/80 hover:bg-amber-100 hover:text-amber-900'
            : 'text-[#9A3412] hover:bg-[#FFE6DC] hover:text-[#7A230D]')
        }
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}
