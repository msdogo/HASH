import { useEffect, useRef } from 'react'
import { FolderPlus, Pencil, Trash2, Copy, Scissors, ArrowDownToLine, ArrowUpFromLine, ListChecks, Search, X } from 'lucide-react'
import { isSearchClearKey, isSearchFocusKey } from '@shared/file-view'
import { t, tf } from '@shared/i18n'

export interface FileToolbarProps {
  selectedCount: number
  ready: boolean
  onCreateFolder: () => void
  onRename: () => void
  onDelete: () => void
  onCopy: () => void
  onCut: () => void
  onDownload: () => void
  onSelectAll: () => void
  onUpload?: () => void
  onClearSelection?: () => void
  onScreenshot?: () => void
  onRecordStart?: () => void
  onRecordStop?: () => void
  onMirror?: () => void
  recording?: boolean
  query: string
  onQueryChange: (value: string) => void
  /** 路径面包屑槽位（与搜索、新建、上传合并为一条清爽操作栏）。 */
  breadcrumb?: React.ReactNode
  /** 显示隐藏文件与刷新按钮槽位。 */
  utilityButtons?: React.ReactNode
}

export function FileToolbar(props: FileToolbarProps) {
  const none = props.selectedCount === 0
  const disabled = !props.ready
  const hasSelection = props.selectedCount > 0

  return (
    <>
      <div className="flex shrink-0 items-center gap-2 border-b border-[#E5E8EB] bg-white px-5 py-2.5">
        {props.breadcrumb}

        <SearchBox query={props.query} onQueryChange={props.onQueryChange} />

        {props.utilityButtons}

        {props.breadcrumb === undefined && (
          <button
            type="button"
            disabled={disabled}
            onClick={props.onSelectAll}
            title={t('files.toolbar.selectAll')}
            aria-label={t('files.toolbar.selectAll')}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#4E565E] transition-colors duration-150 hover:bg-[#EFF1F3] hover:text-[#141618] disabled:opacity-35"
          >
            <ListChecks className="h-4 w-4" aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          disabled={disabled}
          onClick={props.onCreateFolder}
          title={t('op.toolbar.newFolder')}
          aria-label={t('op.toolbar.newFolder')}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[#D8DDE1] bg-white px-3 text-[13px] font-medium text-[#141618] transition-colors duration-150 hover:border-[#7C858E] hover:bg-[#F7F8F9] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FolderPlus className="h-3.5 w-3.5 text-[#4E565E]" aria-hidden="true" />
          <span>{t('files.newFolderShort')}</span>
        </button>

        {props.onUpload !== undefined && (
          <button
            type="button"
            disabled={disabled}
            onClick={props.onUpload}
            title={t('transfer.upload')}
            aria-label={t('transfer.upload')}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-[#141618] px-3.5 text-[13px] font-semibold text-white transition-colors duration-150 hover:bg-[#282C30] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowUpFromLine className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('files.upload')}</span>
          </button>
        )}
      </div>

      {/* 按需浮现的曜石黑多选操作条：始终固定居中，工业信号橙主操作 */}
      <div
        aria-hidden={!hasSelection}
        className={
          'absolute bottom-10 left-1/2 z-20 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-xl border border-white/10 bg-[#141618] py-1.5 pl-3.5 pr-2 text-white shadow-[0_16px_36px_-8px_rgba(20,22,24,0.34),0_2px_8px_rgba(20,22,24,0.16)] transition-[transform,opacity] duration-200 ' +
          (hasSelection ? 'pointer-events-auto translate-y-0 opacity-100' : 'pointer-events-none translate-y-4 opacity-0')
        }
      >
        <span className="mr-1 whitespace-nowrap text-xs font-semibold tabular-nums">
          {tf('files.selected', { count: props.selectedCount })}
        </span>
        <span className="mx-1 h-4 w-px bg-white/15" aria-hidden="true" />

        <button
          type="button"
          disabled={disabled || none}
          onClick={props.onDownload}
          title={t('op.toolbar.download')}
          aria-label={t('op.toolbar.download')}
          className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-[7px] bg-[#E8491D] px-2.5 text-xs font-semibold text-white transition-colors duration-150 hover:bg-[#D23C14] disabled:opacity-40"
        >
          <ArrowDownToLine className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('op.toolbar.download')}</span>
        </button>

        <FloatActionButton
          icon={<Copy className="h-3.5 w-3.5" aria-hidden="true" />}
          label={t('op.toolbar.copy')}
          onClick={props.onCopy}
          disabled={disabled || none}
        />
        <FloatActionButton
          icon={<Scissors className="h-3.5 w-3.5" aria-hidden="true" />}
          label={t('op.toolbar.cut')}
          onClick={props.onCut}
          disabled={disabled || none}
        />
        {props.selectedCount <= 1 && (
          <FloatActionButton
            icon={<Pencil className="h-3.5 w-3.5" aria-hidden="true" />}
            label={t('op.toolbar.rename')}
            onClick={props.onRename}
            disabled={disabled || none || props.selectedCount > 1}
          />
        )}
        <FloatActionButton
          icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
          label={t('op.toolbar.delete')}
          onClick={props.onDelete}
          disabled={disabled || none}
          danger
        />

        {props.onClearSelection !== undefined && (
          <>
            <span className="mx-1 h-4 w-px bg-white/15" aria-hidden="true" />
            <button
              type="button"
              onClick={props.onClearSelection}
              title={t('files.clearSelection')}
              aria-label={t('files.clearSelection')}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-white/75 transition-colors duration-150 hover:bg-white/15 hover:text-white"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </>
  )
}

function FloatActionButton(props: {
  icon: React.ReactNode
  label: string
  onClick: () => void
  disabled: boolean
  danger?: boolean
}) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      title={props.label}
      aria-label={props.label}
      onClick={props.onClick}
      className={
        'inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md px-2 text-xs font-medium transition-colors duration-150 disabled:opacity-40 ' +
        (props.danger === true
          ? 'text-white/90 hover:bg-red-600 hover:text-white'
          : 'text-white/90 hover:bg-white/15 hover:text-white')
      }
    >
      {props.icon}
      <span>{props.label}</span>
    </button>
  )
}

function SearchBox(props: { query: string; onQueryChange: (value: string) => void }) {
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isSearchFocusKey(event)) return
      event.preventDefault()
      inputRef.current?.focus()
      inputRef.current?.select()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [])

  return (
    <div className="relative ml-auto w-[196px] shrink-0">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#7C858E]" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        value={props.query}
        spellCheck={false}
        aria-label={t('files.searchPlaceholder')}
        placeholder={t('files.searchPlaceholder')}
        onChange={(event) => { props.onQueryChange(event.target.value) }}
        onKeyDown={(event) => {
          if (!isSearchClearKey(event.key)) return
          event.stopPropagation()
          props.onQueryChange('')
          event.currentTarget.blur()
        }}
        className="h-8 w-full rounded-lg border border-[#E5E8EB] bg-[#EFF1F3] pl-8 pr-7 text-[13px] text-[#141618] outline-none transition-colors duration-150 placeholder:text-[#7C858E] focus:border-[#E8491D] focus:bg-white"
      />
      {props.query !== '' && (
        <button
          type="button"
          title={t('files.searchClear')}
          aria-label={t('files.searchClear')}
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={() => { props.onQueryChange('') }}
          className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[#7C858E] hover:bg-[#E5E8EB] hover:text-[#141618]"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
