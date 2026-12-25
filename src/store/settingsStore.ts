import { create } from 'zustand'
import type { SettingsData } from '@shared/settings'
import type { MirrorMaxFps, MirrorMaxSize, MirrorWindowScale } from '@shared/mirror'
import { isAppLanguage, setLanguage as setI18nLanguage, type AppLanguage } from '@shared/i18n'

function syncLanguageFromData(data: SettingsData | null): void {
  if (data !== null && isAppLanguage(data.language)) {
    setI18nLanguage(data.language)
    if (typeof document !== 'undefined') {
      document.documentElement.lang = data.language === 'en' ? 'en' : 'zh-CN'
    }
  }
}

/**
 * 设置状态（R2-2）。
 *
 * 与其它 store 同构：数据来源只有 window.api，组件不碰 node 能力。
 * 这里多存一个字段 `error`：读取失败时界面必须说清「为什么现在没有下载路径」，
 * 而不是显示一个空白 —— 空白会让用户以为下载目录被清掉了。
 */

interface SettingsState {
  data: SettingsData | null
  /** 加载中（按钮禁用 + 「正在读取设置…」）。 */
  loading: boolean
  /** 错误码（读取/写入失败）；null 表示没有错误。 */
  error: string | null
  /** 首屏读取（幂等：已在加载中时不重复发请求）。 */
  load: () => Promise<void>
  /** 应用主进程广播的最新设置快照（跨窗口同步）。 */
  apply: (data: SettingsData) => void
  /** 更换默认下载路径（非法值会返回错误码，界面据此提示）。返回是否成功。 */
  setDownloadDir: (dir: string) => Promise<boolean>
  /** 弹出选择框挑目录并写入；取消返回 null（不是错误）。 */
  pickDownloadDir: () => Promise<string | null>
  /** 恢复默认（系统「下载」目录）。 */
  resetDownloadDir: () => Promise<boolean>
  /**
   * 写自定义 scrcpy 参数；返回是否成功。
   *
   * 语义与 setDownloadDir 完全一致：失败时把错误码落到 error、不动 data ——
   * 界面因此永远不会出现「显示已改、实际没写进去」的分叉。
   */
  setScrcpyArgs: (raw: string) => Promise<boolean>
  /**
   * 开 / 关「Ctrl 当复制粘贴快捷键」（投屏剪贴板）；返回是否成功。
   *
   * 与 setScrcpyArgs 同语义：失败时把错误码落到 error、不动 data。
   */
  setClipboardCtrlShortcuts: (enabled: boolean) => Promise<boolean>
  /**
   * 写「投屏窗口大小」档位（small / medium / large）；返回是否成功。
   *
   * 与上面几条同语义：失败时把错误码落到 error、不动 data。
   * 已开着的投屏窗口不会当场变形 —— 新档位在下一次算尺寸时生效。
   */
  setWindowScale: (scale: MirrorWindowScale) => Promise<boolean>
  setMirrorMaxSize: (maxSize: MirrorMaxSize) => Promise<boolean>
  setMirrorMaxFps: (maxFps: MirrorMaxFps) => Promise<boolean>
  setLanguage: (language: AppLanguage) => Promise<boolean>
}

/**
 * 写入/推送版本号：防止「先发出的 load() 晚回来，把期间刚收到的 onChanged 新快照覆盖成旧值」。
 */
let revision = 0

export const useSettingsStore = create<SettingsState>((set, get) => ({
  data: null,
  loading: false,
  error: null,
  apply: (data) => {
    revision += 1
    syncLanguageFromData(data)
    set({ data, error: null })
  },
  load: async () => {
    if (get().loading) return
    const startRevision = revision
    set({ loading: true })
    const result = await window.api.settings.get()
    if (revision !== startRevision) {
      // 在这次 get 飞行的期间已经收到更新的推送或写入结果，不要用旧快照盖回去
      set({ loading: false })
      return
    }
    if (!result.ok) {
      /*
       * 读取失败时**保留上一次的 data**：用户还能看到之前读到的目录，
       * 只是这次刷新失败了。把它清成 null 会让界面凭空显示「还没有读到下载路径」，
       * 而那与「从来没有设置过」是两件事。
       */
      set({ loading: false, error: result.error })
      return
    }
    syncLanguageFromData(result.data)
    set({ data: result.data, loading: false, error: null })
  },
  setDownloadDir: async (dir) => {
    const result = await window.api.settings.setDownloadDir({ downloadDir: dir })
    if (!result.ok) {
      set({ error: result.error })
      return false
    }
    revision += 1
    set({ data: result.data, error: null })
    return true
  },
  pickDownloadDir: async () => {
    const picked = await window.api.settings.pickDownloadDir()
    if (!picked.ok) {
      set({ error: picked.error })
      return null
    }
    // 取消（空串）不是错误：什么都不做，也不写盘
    if (picked.data === '') return null
    const ok = await get().setDownloadDir(picked.data)
    return ok ? picked.data : null
  },
  resetDownloadDir: async () => {
    const result = await window.api.settings.resetDownloadDir()
    if (!result.ok) {
      set({ error: result.error })
      return false
    }
    revision += 1
    set({ data: result.data, error: null })
    return true
  },
  setScrcpyArgs: async (raw) => {
    const result = await window.api.settings.setScrcpyArgs({ scrcpyArgs: raw })
    if (!result.ok) {
      set({ error: result.error })
      return false
    }
    revision += 1
    set({ data: result.data, error: null })
    return true
  },
  setClipboardCtrlShortcuts: async (enabled) => {
    const result = await window.api.settings.setClipboardCtrlShortcuts({ enabled })
    if (!result.ok) {
      set({ error: result.error })
      return false
    }
    revision += 1
    set({ data: result.data, error: null })
    return true
  },
  setWindowScale: async (scale) => {
    const result = await window.api.settings.setWindowScale({ scale })
    if (!result.ok) {
      set({ error: result.error })
      return false
    }
    revision += 1
    set({ data: result.data, error: null })
    return true
  },
  setMirrorMaxSize: async (maxSize) => {
    const result = await window.api.settings.setMirrorMaxSize({ maxSize })
    if (!result.ok) {
      set({ error: result.error })
      return false
    }
    revision += 1
    set({ data: result.data, error: null })
    return true
  },
  setMirrorMaxFps: async (maxFps) => {
    const result = await window.api.settings.setMirrorMaxFps({ maxFps })
    if (!result.ok) {
      set({ error: result.error })
      return false
    }
    revision += 1
    set({ data: result.data, error: null })
    return true
  },
  setLanguage: async (language) => {
    const result = await window.api.settings.setLanguage({ language })
    if (!result.ok) {
      set({ error: result.error })
      return false
    }
    revision += 1
    syncLanguageFromData(result.data)
    set({ data: result.data, error: null })
    return true
  },
}))

/**
 * 订阅设置变更推送并返回退订函数（在 main.tsx 挂一次，窗口卸载时退订）。
 *
 * 顺序：先订阅、再拉首屏 —— 即使首屏 get 在途时另一个窗口刚改了设置，
 * onChanged 推来的新快照也不会被晚到的 get 覆盖（由 revision 守住）。
 */
export function subscribeSettingsChanges(): () => void {
  const unsubscribe = window.api.settings.onChanged((data) => {
    useSettingsStore.getState().apply(data)
  })
  void useSettingsStore.getState().load()
  return unsubscribe
}
