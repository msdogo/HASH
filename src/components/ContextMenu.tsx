import { useEffect, useRef } from 'react'
import { Copy, Scissors, Pencil, Trash2, ArrowDownToLine } from 'lucide-react'
import { t } from '@shared/i18n'
import {
  clampMenuPosition,
  menuBoxSize,
  type MenuActionId,
  type MenuItem,
} from '@shared/context-menu'

export interface ContextMenuProps {
  x: number
  y: number
  items: MenuItem[]
  onAction: (id: MenuActionId) => void
  onClose: () => void
}

const ACTION_ICONS: Record<MenuActionId, React.ReactNode> = {
  copy: <Copy className="h-3.5 w-3.5" aria-hidden="true" />,
  cut: <Scissors className="h-3.5 w-3.5" aria-hidden="true" />,
  rename: <Pencil className="h-3.5 w-3.5" aria-hidden="true" />,
  download: <ArrowDownToLine className="h-3.5 w-3.5" aria-hidden="true" />,
  delete: <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />,
}

export function ContextMenu(props: ContextMenuProps) {
  const { x, y, items, onAction, onClose } = props
  const menuRef = useRef<HTMLDivElement | null>(null)

  const box = menuBoxSize(items.length)
  const point = clampMenuPosition({
    x,
    y,
    width: box.width,
    height: box.height,
    viewport: typeof window === 'undefined'
      ? { width: box.width, height: box.height }
      : { width: window.innerWidth, height: window.innerHeight },
  })

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && menuRef.current !== null && menuRef.current.contains(target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault()
        onClose()
      }
    }
    const onScroll = (): void => { onClose() }
    const onBlur = (): void => { onClose() }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [onClose])

  if (items.length === 0) return null

  return (
    <div
      ref={menuRef}
      role="menu"
      data-testid="file-context-menu"
      className="fixed z-50 overflow-hidden rounded-lg border border-[#D8DDE1] bg-white p-1 shadow-[0_12px_28px_-4px_rgba(20,22,24,0.16)]"
      style={{ left: point.x, top: point.y, width: box.width }}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          title={t(item.labelKey)}
          onClick={() => {
            onAction(item.id)
            onClose()
          }}
          className={
            'flex h-7 w-full items-center gap-2 rounded-md px-2.5 text-left text-[13px] transition-colors duration-150 disabled:opacity-40 ' +
            (item.id === 'delete'
              ? 'text-red-700 hover:bg-red-50'
              : 'text-[#141618] hover:bg-[#EFF1F3]')
          }
        >
          {ACTION_ICONS[item.id]}
          <span className="truncate">{t(item.labelKey)}</span>
        </button>
      ))}
    </div>
  )
}
