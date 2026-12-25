import { useEffect, useRef, useState } from 'react'
import { ChevronRight, ArrowUp } from 'lucide-react'
import { parentOf, parseTypedPath, segmentsOf, type PathSegment } from '@shared/file-view'
import { E_INVALID_PATH } from '@shared/errors'
import { errorText, t } from '@shared/i18n'

export interface BreadcrumbProps {
  path: string
  onJump: (path: string) => void
  addressError: string | null
  onAddressError: (code: string) => void
  disabled?: boolean
}

export function Breadcrumb(props: BreadcrumbProps) {
  const segments: PathSegment[] = segmentsOf(props.path)
  const parent = parentOf(props.path)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(props.path)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!editing) setDraft(props.path)
  }, [props.path, editing])

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editing])

  const submit = (): void => {
    const parsed = parseTypedPath(draft)
    if (!parsed.ok) {
      props.onAddressError(parsed.code)
      return
    }
    setEditing(false)
    props.onJump(parsed.path)
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          disabled={parent === null || props.disabled === true}
          onClick={() => { if (parent !== null) props.onJump(parent) }}
          title={t('files.up')}
          aria-label={t('files.up')}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#4E565E] transition-colors duration-150 hover:bg-[#EFF1F3] hover:text-[#141618] disabled:opacity-35 disabled:hover:bg-transparent"
        >
          <ArrowUp className="h-4 w-4" aria-hidden="true" />
        </button>

        {editing ? (
          <input
            ref={inputRef}
            value={draft}
            spellCheck={false}
            aria-label={t('files.addressEdit')}
            onChange={(event) => { setDraft(event.target.value) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submit()
              if (event.key === 'Escape') { setEditing(false); setDraft(props.path) }
            }}
            onBlur={() => { if (draft === props.path) setEditing(false) }}
            placeholder={t('files.addressPlaceholder')}
            className={
              'h-8 min-w-0 flex-1 rounded-lg border bg-white px-2.5 font-mono text-xs outline-none ' +
              (props.addressError === null
                ? 'border-[#E8491D] text-[#141618]'
                : 'border-red-500 text-red-700')
            }
          />
        ) : (
          <div
            role="button"
            tabIndex={0}
            onClick={() => { setEditing(true) }}
            onKeyDown={(event) => { if (event.key === 'Enter') setEditing(true) }}
            title={t('files.addressEdit')}
            className="flex h-8 min-w-0 flex-1 cursor-text items-center gap-0.5 overflow-hidden rounded-lg bg-[#EFF1F3] px-2 transition-colors duration-150 hover:bg-[#E7EBEE]"
          >
            {segments.map((segment, index) => (
              <span key={segment.path} className="flex min-w-0 shrink-0 items-center gap-0.5">
                {index > 0 && <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#7C858E]" aria-hidden="true" />}
                <button
                  type="button"
                  onClick={(event) => { event.stopPropagation(); props.onJump(segment.path) }}
                  className={
                    'max-w-[180px] truncate rounded-[5px] px-1.5 py-0.5 text-[13px] transition-colors duration-150 ' +
                    (index === segments.length - 1
                      ? 'font-semibold text-[#141618]'
                      : 'text-[#4E565E] hover:bg-white hover:text-[#141618]')
                  }
                >
                  {segment.name}
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {props.addressError !== null && (
        <p className="pl-10 text-xs text-red-600">
          {props.addressError === E_INVALID_PATH ? t('files.addressInvalid') : errorText(props.addressError)}
        </p>
      )}
    </div>
  )
}
