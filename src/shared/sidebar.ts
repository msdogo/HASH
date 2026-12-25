/**
 * 左侧「全部设备 + 传输队列」侧栏宽度的纯逻辑。
 *
 * 与 transfer-drawer.ts / device-view.ts 同构：无 node/DOM 依赖，便于单元测试。
 * 红线：本文件同时被渲染层与主进程编译，不得 import 任何 node 内置模块。
 */

export const SIDEBAR_DEFAULT_WIDTH = 240
export const SIDEBAR_MIN_WIDTH = 200
export const SIDEBAR_MAX_WIDTH = 440
export const SIDEBAR_STORAGE_KEY = 'hash.sidebar.width'

/** 将侧栏宽度钳制到合法像素范围，非法输入回退默认值。 */
export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH
  const rounded = Math.round(width)
  if (rounded < SIDEBAR_MIN_WIDTH) return SIDEBAR_MIN_WIDTH
  if (rounded > SIDEBAR_MAX_WIDTH) return SIDEBAR_MAX_WIDTH
  return rounded
}

/** 从存储中读取上次拖拽保存的侧栏宽度（环境不支持或值损坏时安全回退默认）。 */
export function readStoredSidebarWidth(
  storage?: Pick<Storage, 'getItem'> | null,
): number {
  const target = storage === undefined
    ? (typeof localStorage === 'undefined' ? null : localStorage)
    : storage
  if (target === null) return SIDEBAR_DEFAULT_WIDTH
  try {
    const raw = target.getItem(SIDEBAR_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return SIDEBAR_DEFAULT_WIDTH
    return clampSidebarWidth(Number(raw))
  } catch {
    return SIDEBAR_DEFAULT_WIDTH
  }
}

/** 持久化侧栏宽度（写入前自动钳制，存储不可用时静默忽略）。 */
export function writeStoredSidebarWidth(
  width: number,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const target = storage === undefined
    ? (typeof localStorage === 'undefined' ? null : localStorage)
    : storage
  if (target === null) return
  try {
    target.setItem(SIDEBAR_STORAGE_KEY, String(clampSidebarWidth(width)))
  } catch {
    // 隐私模式或存储受限时不影响拖动交互
  }
}
