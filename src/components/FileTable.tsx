import { useEffect, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Folder, FileText, Image, Package, Link2, ArrowUp, ArrowDown, Check, ChevronRight, Upload } from 'lucide-react'
import type { FileEntry } from '@shared/types'
import { ROW_HEIGHT, formatMtime, formatSize, isOpenKey, selectModeOf, shiftWheelVerticalDelta, type EmptyReason, type SelectMode, type SortDir, type SortKey } from '@shared/file-view'
import { rowClassName } from '@shared/file-row'
import { INTERNAL_DRAG_MIME } from '@shared/drag'
import { isPrimaryPointerButton } from '@shared/context-menu'
import { errorText, t, tf } from '@shared/i18n'

export interface FileTableProps {
  entries: FileEntry[]
  selected: readonly string[]
  cutNames?: ReadonlySet<string>
  tzOffsetMinutes: number
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
  emptyReason: EmptyReason
  restoreKey: string
  getRestoreScrollTop: () => number
  onScrollTop: (value: number) => void
  onOpen: (entry: FileEntry) => void
  onSelect: (entry: FileEntry, mode: SelectMode) => void
  onSelectAll?: () => void
  onClearSelection?: () => void
  onContextMenuRow: (entry: FileEntry, event: React.MouseEvent<HTMLDivElement>) => void
  onRetry: () => void
  sort: SortKey
  sortDir: SortDir
  onSort: (sort: SortKey) => void
  onKeyNav: (event: React.KeyboardEvent<HTMLDivElement>) => void
  onDragOver: (event: React.DragEvent<HTMLDivElement>) => void
  onDrop: (event: React.DragEvent<HTMLDivElement>) => void
  onDragStartRow: (entry: FileEntry, event: React.DragEvent<HTMLDivElement>) => void
  onDropOnFolder: (entry: FileEntry, event: React.DragEvent<HTMLDivElement>) => void
}

function fileIcon(entry: FileEntry): React.ReactNode {
  if (entry.isDir) {
    return <Folder className="h-[17px] w-[17px] shrink-0 fill-[#141618]/10 text-[#141618]" aria-hidden="true" />
  }
  const dot = entry.name.lastIndexOf('.')
  const ext = dot >= 0 ? entry.name.slice(dot + 1).toLowerCase() : ''
  if (ext === 'jpg' || ext === 'jpeg' || ext === 'png' || ext === 'webp' || ext === 'gif') {
    return <Image className="h-4 w-4 shrink-0 text-[#15803D]" aria-hidden="true" />
  }
  if (ext === 'apk') {
    return <Package className="h-4 w-4 shrink-0 text-[#E8491D]" aria-hidden="true" />
  }
  return <FileText className="h-4 w-4 shrink-0 text-[#7C858E]" aria-hidden="true" />
}

export function FileTable(props: FileTableProps) {
  const parentRef = useRef<HTMLDivElement | null>(null)
  const [dropName, setDropName] = useState<string | null>(null)
  const [externalDragOver, setExternalDragOver] = useState(false)
  const pendingClick = useRef<string | null>(null)
  const dragged = useRef(false)

  const virtualizer = useVirtualizer({
    count: props.entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  })

  const latestScrollTop = useRef(props.getRestoreScrollTop())
  latestScrollTop.current = props.getRestoreScrollTop()
  useEffect(() => {
    const element = parentRef.current
    if (element === null) return
    element.scrollTop = latestScrollTop.current
  }, [props.restoreKey])

  const frameRef = useRef(0)
  const pendingRef = useRef(0)
  const latestOnScrollTop = useRef(props.onScrollTop)
  latestOnScrollTop.current = props.onScrollTop
  const cancelFrame = (): void => {
    if (frameRef.current !== 0) cancelAnimationFrame(frameRef.current)
    frameRef.current = 0
  }
  const handleScroll = (value: number): void => {
    pendingRef.current = value
    if (frameRef.current !== 0) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      latestOnScrollTop.current(pendingRef.current)
    })
  }
  useEffect(() => { cancelFrame() }, [props.restoreKey])
  useEffect(() => cancelFrame, [])

  useEffect(() => {
    const element = parentRef.current
    if (element === null) return
    const onWheel = (event: WheelEvent): void => {
      const delta = shiftWheelVerticalDelta(event, element.clientHeight)
      if (delta === 0) return
      event.preventDefault()
      element.scrollTop += delta
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => { element.removeEventListener('wheel', onWheel) }
  }, [])

  const items = virtualizer.getVirtualItems()
  const hasAnySelected = props.selected.length > 0
  const allSelected = props.entries.length > 0 && props.selected.length >= props.entries.length

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-white" onKeyDown={props.onKeyNav}>
      <div className="flex shrink-0 items-center gap-3 border-b border-[#E5E8EB] bg-[#F7F8F9] px-5 py-2 text-xs font-medium text-[#7C858E]">
        <div className="flex w-5 shrink-0 items-center justify-center">
          {props.onSelectAll !== undefined && (
            <button
              type="button"
              onClick={() => {
                if (allSelected) props.onClearSelection?.()
                else props.onSelectAll?.()
              }}
              title={t('files.toolbar.selectAll')}
              aria-label={t('files.toolbar.selectAll')}
              className={
                'flex h-[15px] w-[15px] items-center justify-center rounded border transition-colors duration-150 ' +
                (allSelected
                  ? 'border-[#E8491D] bg-[#E8491D] text-white'
                  : 'border-[#D8DDE1] bg-white hover:border-[#E8491D]')
              }
            >
              {allSelected && <Check className="h-2.5 w-2.5" strokeWidth={3} aria-hidden="true" />}
            </button>
          )}
        </div>
        <SortHeader label={t('files.column.name')} sortKey="name" current={props.sort} dir={props.sortDir} onSort={props.onSort} className="flex-1 text-left" />
        <SortHeader label={t('files.column.size')} sortKey="size" current={props.sort} dir={props.sortDir} onSort={props.onSort} className="w-24 shrink-0 justify-end" />
        <SortHeader label={t('files.column.mtime')} sortKey="time" current={props.sort} dir={props.sortDir} onSort={props.onSort} className="w-36 shrink-0 justify-end" />
      </div>

      <div
        ref={parentRef}
        onScroll={(event) => { handleScroll(event.currentTarget.scrollTop) }}
        onDragOver={(event) => {
          props.onDragOver(event)
          if (!event.dataTransfer.types.includes(INTERNAL_DRAG_MIME)) setExternalDragOver(true)
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setExternalDragOver(false)
          }
        }}
        onDrop={(event) => {
          setExternalDragOver(false)
          props.onDrop(event)
        }}
        className="min-h-0 flex-1 overflow-auto px-2 pb-16 pt-1"
        data-testid="file-table-scroll"
      >
        {
          props.entries.length === 0
            ? <EmptyState reason={props.emptyReason} error={props.error} onRetry={props.onRetry} />
            : (
              <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                {items.map((item) => {
                  const entry = props.entries[item.index]
                  if (entry === undefined) return null
                  const active = props.selected.includes(entry.name)
                  return (
                    <div
                      key={item.key}
                      data-index={item.index}
                      tabIndex={0}
                      role="row"
                      aria-selected={active}
                      draggable
                      onDragStart={(event) => {
                        dragged.current = true
                        props.onDragStartRow(entry, event)
                      }}
                      onDragOver={(event) => {
                        if (!entry.isDir) return
                        if (!event.dataTransfer.types.includes(INTERNAL_DRAG_MIME)) return
                        event.preventDefault()
                        event.stopPropagation()
                        event.dataTransfer.dropEffect = 'move'
                        if (dropName !== entry.name) setDropName(entry.name)
                      }}
                      onDrop={(event) => {
                        if (!entry.isDir) return
                        if (!event.dataTransfer.types.includes(INTERNAL_DRAG_MIME)) return
                        event.preventDefault()
                        event.stopPropagation()
                        setDropName(null)
                        props.onDropOnFolder(entry, event)
                      }}
                      onDragEnd={() => { setDropName(null) }}
                      onMouseDown={(event) => {
                        if (!isPrimaryPointerButton(event.button)) return
                        const mode = selectModeOf(event)
                        if (mode === 'replace' && active) {
                          pendingClick.current = entry.name
                          return
                        }
                        pendingClick.current = null
                        props.onSelect(entry, mode)
                      }}
                      onMouseUp={() => {
                        if (dragged.current) {
                          dragged.current = false
                          pendingClick.current = null
                          return
                        }
                        if (pendingClick.current !== entry.name) return
                        pendingClick.current = null
                        props.onSelect(entry, 'replace')
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        props.onContextMenuRow(entry, event)
                      }}
                      onDoubleClick={() => { props.onOpen(entry) }}
                      onKeyDown={(event) => {
                        if (isOpenKey(event.key)) {
                          event.preventDefault()
                          props.onOpen(entry)
                        }
                      }}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        right: 0,
                        height: ROW_HEIGHT,
                        transform: 'translateY(' + item.start + 'px)',
                      }}
                      className={rowClassName(active, dropName === entry.name, props.cutNames?.has(entry.name) === true)}
                    >
                      <div className="flex w-5 shrink-0 items-center justify-center">
                        <button
                          type="button"
                          tabIndex={-1}
                          onMouseDown={(event) => { event.stopPropagation() }}
                          onClick={(event) => {
                            event.stopPropagation()
                            props.onSelect(entry, 'toggle')
                          }}
                          aria-label={entry.name}
                          className={
                            'flex h-[15px] w-[15px] items-center justify-center rounded border transition-[opacity,background-color,border-color] duration-150 ' +
                            (active
                              ? 'border-[#E8491D] bg-[#E8491D] text-white opacity-100'
                              : (hasAnySelected ? 'opacity-100 ' : 'opacity-0 group-hover:opacity-100 ') +
                                'border-[#D8DDE1] bg-white hover:border-[#E8491D]')
                          }
                        >
                          {active && <Check className="h-2.5 w-2.5" strokeWidth={3} aria-hidden="true" />}
                        </button>
                      </div>

                      {fileIcon(entry)}

                      <span className={'min-w-0 flex-1 truncate ' + (entry.isDir ? 'font-medium text-[#141618]' : 'text-[#141618]')} title={entry.name}>
                        {entry.name}
                      </span>

                      {entry.isLink && (
                        <span
                          className="flex shrink-0 items-center gap-1 text-xs text-[#7C858E]"
                          title={tf('files.linkTo', { target: entry.linkTarget ?? '' })}
                        >
                          <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </span>
                      )}

                      {entry.isDir && (
                        <button
                          type="button"
                          tabIndex={-1}
                          onClick={(event) => { event.stopPropagation(); props.onOpen(entry) }}
                          onMouseDown={(event) => { event.stopPropagation() }}
                          title={t('files.open')}
                          className="shrink-0 rounded p-0.5 text-[#7C858E] opacity-0 transition-opacity duration-150 hover:bg-[#EFF1F3] hover:text-[#141618] group-hover:opacity-100"
                        >
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}

                      <span className="w-24 shrink-0 text-right text-xs tabular-nums text-[#7C858E]">
                        {entry.isDir ? t('files.dirSize') : formatSize(entry) ?? t('files.unknownMeta')}
                      </span>
                      <span className="w-36 shrink-0 text-right text-xs tabular-nums text-[#7C858E]">
                        {formatMtime(entry, props.tzOffsetMinutes) ?? t('files.unknownMeta')}
                      </span>
                    </div>
                  )
                })}
              </div>
            )
        }
      </div>

      {externalDragOver && (
        <div className="pointer-events-none absolute inset-3 z-20 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-[#E8491D] bg-[#FFF4F0]/95 text-[#E8491D]">
          <Upload className="h-7 w-7" aria-hidden="true" />
          <span className="text-[13px] font-semibold">{t('files.dropToUpload')}</span>
        </div>
      )}
    </div>
  )
}

function EmptyState(props: {
  reason: EmptyReason
  error: string | null
  onRetry: () => void
}) {
  if (props.reason === 'error') {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-16 text-center text-[13px]">
        <p className="max-w-md text-red-600">{props.error === null ? '' : errorText(props.error)}</p>
        <button
          type="button"
          onClick={props.onRetry}
          className="rounded-lg border border-[#D8DDE1] bg-white px-3.5 py-1.5 text-xs font-medium text-[#141618] transition-colors duration-150 hover:bg-[#F7F8F9]"
        >
          {t('files.retry')}
        </button>
      </div>
    )
  }
  if (props.reason === 'loading') {
    return <p className="py-16 text-center text-[13px] text-[#7C858E]">{t('files.loading')}</p>
  }
  if (props.reason === 'query') {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
          <Folder className="h-5 w-5" aria-hidden="true" />
        </div>
        <p className="text-[13px] font-medium text-[#141618]">{t('files.emptyQuery')}</p>
      </div>
    )
  }
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
        <Folder className="h-5 w-5" aria-hidden="true" />
      </div>
      <p className="text-[13px] text-[#4E565E]">
        {props.reason === 'hidden' ? t('files.emptyHidden') : t('files.empty')}
      </p>
    </div>
  )
}

export const FILE_ROW_HEIGHT = ROW_HEIGHT

function SortHeader(props: {
  label: string
  sortKey: SortKey
  current: SortKey
  dir: SortDir
  onSort: (sort: SortKey) => void
  className: string
}) {
  const active = props.current === props.sortKey
  return (
    <button
      type="button"
      onClick={() => { props.onSort(props.sortKey) }}
      title={t('files.sortHint')}
      className={'flex items-center gap-1 transition-colors duration-150 hover:text-[#141618] ' + props.className + (active ? ' text-[#141618]' : '')}
    >
      <span>{props.label}</span>
      {active && (props.dir === 'asc'
        ? <ArrowUp className="h-3 w-3" aria-hidden="true" />
        : <ArrowDown className="h-3 w-3" aria-hidden="true" />)}
    </button>
  )
}
