import { useEffect, useRef, useState } from 'react'
import { Cpu, FolderDown, FolderOpen, Globe, RotateCcw, Smartphone } from 'lucide-react'
import type { AdbSource } from '@shared/types'
import { APP_LANGUAGES, DEFAULT_APP_LANGUAGE, errorText, t, tf, type AppLanguage } from '@shared/i18n'
import { useSettingsStore } from '@/store/settingsStore'
import {
  DEFAULT_MIRROR_MAX_FPS,
  DEFAULT_MIRROR_MAX_SIZE,
  MIRROR_MAX_FPS_OPTIONS,
  MIRROR_MAX_SIZE_OPTIONS,
  MIRROR_WINDOW_SCALES,
  SCRCPY_RESERVED_DISPLAY,
  type MirrorMaxFps,
  type MirrorMaxSize,
  type MirrorWindowScale,
} from '@shared/mirror'

function sourceLabel(source: AdbSource): string {
  switch (source) {
    case 'custom': return t('settings.adb.source.custom')
    case 'env': return t('settings.adb.source.env')
    case 'bundled': return t('settings.adb.source.bundled')
    case 'path': return t('settings.adb.source.path')
    default: return t('settings.adb.source.unknown')
  }
}

type SettingsSection = 'general' | 'download' | 'mirror' | 'env'

export interface SettingsPageProps {
  initial?: {
    data?: ReturnType<typeof useSettingsStore.getState>['data']
    loading?: boolean
    error?: string | null
  }
}

export function SettingsPage(props: SettingsPageProps) {
  const storeData = useSettingsStore((state) => state.data)
  const storeLoading = useSettingsStore((state) => state.loading)
  const storeError = useSettingsStore((state) => state.error)
  const load = useSettingsStore((state) => state.load)
  const pickDownloadDir = useSettingsStore((state) => state.pickDownloadDir)
  const resetDownloadDir = useSettingsStore((state) => state.resetDownloadDir)
  const setScrcpyArgs = useSettingsStore((state) => state.setScrcpyArgs)
  const setClipboardCtrlShortcuts = useSettingsStore((state) => state.setClipboardCtrlShortcuts)
  const setWindowScale = useSettingsStore((state) => state.setWindowScale)
  const setMirrorMaxSize = useSettingsStore((state) => state.setMirrorMaxSize)
  const setMirrorMaxFps = useSettingsStore((state) => state.setMirrorMaxFps)
  const setLanguage = useSettingsStore((state) => state.setLanguage)

  const data = props.initial?.data === undefined ? storeData : props.initial.data
  const loading = props.initial?.loading === undefined ? storeLoading : props.initial.loading
  const error = props.initial?.error === undefined ? storeError : props.initial.error

  const [activeSection, setActiveSection] = useState<SettingsSection>('general')
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const generalRef = useRef<HTMLDivElement | null>(null)
  const downloadRef = useRef<HTMLDivElement | null>(null)
  const mirrorRef = useRef<HTMLDivElement | null>(null)
  const envRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => { void load() }, [load])

  const [saving, setSaving] = useState(false)
  const saveScrcpyArgs = async (raw: string): Promise<boolean> => {
    setSaving(true)
    try {
      return await setScrcpyArgs(raw)
    } finally {
      setSaving(false)
    }
  }

  const [clipboardSaving, setClipboardSaving] = useState(false)
  const clipboardCtrlShortcuts = data?.clipboardCtrlShortcuts ?? true
  const toggleClipboardCtrlShortcuts = async (enabled: boolean): Promise<boolean> => {
    setClipboardSaving(true)
    try {
      return await setClipboardCtrlShortcuts(enabled)
    } finally {
      setClipboardSaving(false)
    }
  }

  const [windowScaleSaving, setWindowScaleSaving] = useState(false)
  const windowScale = data?.windowScale ?? 'medium'
  const chooseWindowScale = async (scale: MirrorWindowScale): Promise<boolean> => {
    setWindowScaleSaving(true)
    try {
      return await setWindowScale(scale)
    } finally {
      setWindowScaleSaving(false)
    }
  }

  const [resolutionSaving, setResolutionSaving] = useState(false)
  const mirrorMaxSize = (data?.mirrorMaxSize ?? DEFAULT_MIRROR_MAX_SIZE) as MirrorMaxSize
  const chooseMirrorMaxSize = async (maxSize: MirrorMaxSize): Promise<boolean> => {
    setResolutionSaving(true)
    try {
      return await setMirrorMaxSize(maxSize)
    } finally {
      setResolutionSaving(false)
    }
  }

  const [fpsSaving, setFpsSaving] = useState(false)
  const mirrorMaxFps = (data?.mirrorMaxFps ?? DEFAULT_MIRROR_MAX_FPS) as MirrorMaxFps
  const chooseMirrorMaxFps = async (maxFps: MirrorMaxFps): Promise<boolean> => {
    setFpsSaving(true)
    try {
      return await setMirrorMaxFps(maxFps)
    } finally {
      setFpsSaving(false)
    }
  }

  const [languageSaving, setLanguageSaving] = useState(false)
  const language: AppLanguage = data?.language ?? DEFAULT_APP_LANGUAGE
  const chooseLanguage = async (lang: AppLanguage): Promise<boolean> => {
    setLanguageSaving(true)
    try {
      return await setLanguage(lang)
    } finally {
      setLanguageSaving(false)
    }
  }

  const jumpTo = (section: SettingsSection): void => {
    setActiveSection(section)
    const container = scrollContainerRef.current
    const target =
      section === 'general'
        ? generalRef.current
        : section === 'download'
          ? downloadRef.current
          : section === 'mirror'
            ? mirrorRef.current
            : envRef.current
    if (container !== null && target !== null) {
      const containerTop = container.getBoundingClientRect().top
      const targetTop = target.getBoundingClientRect().top
      const nextTop = container.scrollTop + (targetTop - containerTop) - 20
      container.scrollTo({ top: Math.max(0, nextTop), behavior: 'smooth' })
    }
  }

  const downloadDir = data?.downloadDir ?? ''
  const isDefault = data !== null && downloadDir === data.defaultDownloadDir
  const adb = data?.adb
  const appVersion = data?.appVersion ?? ''

  const navItems: Array<{ id: SettingsSection; label: string; icon: React.ReactNode }> = [
    { id: 'general', label: t('settings.group.general'), icon: <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> },
    { id: 'download', label: t('settings.group.download'), icon: <FolderDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> },
    { id: 'mirror', label: t('settings.group.mirror'), icon: <Smartphone className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> },
    { id: 'env', label: t('settings.group.env'), icon: <Cpu className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> },
  ]

  return (
    <section
      className="flex min-h-0 flex-1 bg-[#E9ECEE] pb-2.5 pl-2.5 pr-2.5 pt-0.5 text-[#141618]"
      data-testid="settings-page"
    >
      <h2 className="sr-only">{t('settings.title')}</h2>

      {/* 左侧钛银机能导航轨（宽窗下显示，窄窗自动收起给右侧画布让出空间） */}
      <aside className="mr-2.5 hidden w-[156px] shrink-0 flex-col justify-between pb-1 pt-0.5 sm:flex">
        <div role="tablist" aria-orientation="vertical" className="flex flex-col gap-1" aria-label={t('settings.title')}>
          {navItems.map((item) => {
            const active = activeSection === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => { jumpTo(item.id) }}
                className={
                  'relative flex w-full items-center gap-2.5 rounded-[9px] py-2 pl-3 pr-2.5 text-left text-[13px] transition-colors duration-150 ' +
                  (active
                    ? 'bg-white font-semibold text-[#141618] shadow-[0_2px_6px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.08)]'
                    : 'font-medium text-[#4E565E] hover:bg-[#DFE4E7]/70 hover:text-[#141618]')
                }
              >
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-2 left-0 top-2 w-[3px] rounded-r bg-[#E8491D]"
                  />
                )}
                <span className={active ? 'text-[#E8491D]' : 'text-[#7C858E]'}>{item.icon}</span>
                <span className="truncate">{item.label}</span>
              </button>
            )
          })}
        </div>

        <div className="border-t border-[#D8DDE1] px-2 pt-2.5 text-xs tabular-nums text-[#7C858E]">
          {t('app.name')}
          {appVersion !== '' ? ' · v' + appVersion : ''}
        </div>
      </aside>

      {/* 右侧内嵌圆角纯白画布（与主窗口 workspace-deck 同一硬件语言） */}
      <div
        ref={scrollContainerRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-[12px] border border-[#D8DDE1] bg-white px-6 py-5 shadow-[-1px_-1px_0_rgba(255,255,255,0.85),0_2px_10px_rgba(20,22,24,0.04)]"
      >
        {error !== null && (
          <div className="mb-5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-600">
            {errorText(error)}
          </div>
        )}

        <div className="space-y-7">
          {/* 分组零：通用（界面语言） */}
          <div ref={generalRef} className="scroll-mt-5">
            <SectionHeading title={t('settings.group.general')} />
            <div className="mt-1">
              <LanguageRow
                disabled={loading}
                value={language}
                saving={languageSaving}
                onChoose={chooseLanguage}
              />
            </div>
          </div>

          <div className="h-px bg-[#E5E8EB]" />

          {/* 分组一：文件下载 */}
          <div ref={downloadRef} className="scroll-mt-5">
            <SectionHeading title={t('settings.group.download')} />
            <div className="mt-3.5" data-testid="settings-download-dir">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold text-[#141618]">{t('settings.downloadDir.title')}</div>
                  <p className="mt-1 text-xs leading-relaxed text-[#4E565E]">{t('settings.downloadDir.desc')}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => { void pickDownloadDir() }}
                    className="h-8 rounded-lg bg-[#141618] px-3.5 text-xs font-semibold text-white transition-colors duration-150 hover:bg-[#282C30] disabled:opacity-40"
                  >
                    {t('settings.downloadDir.change')}
                  </button>
                  <button
                    type="button"
                    disabled={loading || isDefault}
                    onClick={() => { void resetDownloadDir() }}
                    title={t('settings.downloadDir.reset')}
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#D8DDE1] bg-white px-2.5 text-xs font-medium text-[#4E565E] transition-colors duration-150 hover:border-[#7C858E] hover:bg-[#F7F8F9] hover:text-[#141618] disabled:opacity-40"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    {t('settings.downloadDir.reset')}
                  </button>
                </div>
              </div>
              <div className="mt-3 flex items-center gap-2 rounded-lg bg-[#EFF1F3] px-3 py-2.5">
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[#4E565E]" aria-hidden="true" />
                <span
                  className="min-w-0 flex-1 truncate font-mono text-xs text-[#141618]"
                  title={downloadDir}
                >
                  {downloadDir === ''
                    ? (loading ? t('settings.downloadDir.loading') : t('settings.downloadDir.empty'))
                    : tf('settings.downloadDir.current', { dir: downloadDir })}
                </span>
                {data !== null && (
                  <span className="shrink-0 text-xs text-[#7C858E]">
                    {isDefault ? t('settings.downloadDir.defaultHint') : t('settings.downloadDir.customHint')}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="h-px bg-[#E5E8EB]" />

          {/* 分组二：投屏体验 */}
          <div ref={mirrorRef} className="scroll-mt-5">
            <SectionHeading title={t('settings.group.mirror')} />
            <div className="mt-1 divide-y divide-[#E5E8EB]">
              <WindowScaleRow
                disabled={loading}
                value={windowScale}
                saving={windowScaleSaving}
                onChoose={chooseWindowScale}
              />
              <MirrorResolutionRow
                disabled={loading}
                value={mirrorMaxSize}
                saving={resolutionSaving}
                onChoose={chooseMirrorMaxSize}
              />
              <MirrorFpsRow
                disabled={loading}
                value={mirrorMaxFps}
                saving={fpsSaving}
                onChoose={chooseMirrorMaxFps}
              />
              <ClipboardRow
                disabled={loading}
                enabled={clipboardCtrlShortcuts}
                saving={clipboardSaving}
                onToggle={toggleClipboardCtrlShortcuts}
              />
              <ScrcpyArgsRow
                disabled={loading}
                value={data?.scrcpyArgs ?? ''}
                defaultArgs={data?.defaultScrcpyArgs ?? ''}
                saving={saving}
                onSave={saveScrcpyArgs}
              />
            </div>
          </div>

          <div className="h-px bg-[#E5E8EB]" />

          {/* 分组三：运行环境与关于 */}
          <div ref={envRef} className="scroll-mt-5">
            <SectionHeading title={t('settings.group.env')} />
            <div className="mt-3.5 space-y-3">
              <div
                className="overflow-hidden rounded-[10px] border border-[#E5E8EB] bg-[#F7F8F9]"
                data-testid="settings-adb"
              >
                <div className="flex items-center justify-between border-b border-[#E5E8EB] px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <span
                      className={
                        'h-2 w-2 rounded-full ' +
                        (adb?.state === 'ok'
                          ? 'bg-[#16A34A]'
                          : adb?.state === 'error'
                            ? 'bg-red-500'
                            : 'bg-[#7C858E]')
                      }
                      aria-hidden="true"
                    />
                    <span className="text-[13px] font-semibold text-[#141618]">{t('settings.adb.title')}</span>
                  </div>
                  <span className="text-xs text-[#7C858E]">{t('settings.adb.readonly')}</span>
                </div>
                <div className="divide-y divide-[#E5E8EB] bg-white px-3.5">
                  {adb === undefined || adb.state === 'checking' ? (
                    <div className="py-2.5 text-xs text-[#4E565E]">{t('settings.adb.checking')}</div>
                  ) : adb.state === 'error' ? (
                    <div className="py-2.5 text-xs text-red-600">{tf('settings.adb.error', { text: errorText(adb.code) })}</div>
                  ) : (
                    <>
                      <SpecRow label={t('settings.adb.source')} value={sourceLabel(adb.source)} />
                      <SpecRow label={t('settings.adb.path')} value={adb.path} mono />
                      <SpecRow label={t('settings.adb.version')} value={adb.version} mono />
                    </>
                  )}
                </div>
              </div>

              <div
                className="overflow-hidden rounded-[10px] border border-[#E5E8EB] bg-white px-3.5"
                data-testid="settings-about"
              >
                <div className="flex items-center justify-between py-2.5">
                  <span className="text-[13px] font-semibold text-[#141618]">{t('settings.about.title')}</span>
                  <div className="flex items-baseline gap-2 text-xs">
                    <span className="text-[#7C858E]">{t('settings.about.version')}</span>
                    <span className="font-mono font-medium text-[#141618]">
                      {appVersion === '' ? t('settings.about.unknown') : appVersion}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

function SectionHeading(props: { title: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="h-3.5 w-[3px] rounded-full bg-[#E8491D]" aria-hidden="true" />
      <h3 className="text-[13px] font-bold tracking-[-0.01em] text-[#141618]">{props.title}</h3>
    </div>
  )
}

function ScrcpyArgsRow(props: {
  disabled: boolean
  value: string
  defaultArgs: string
  saving: boolean
  onSave: (raw: string) => Promise<boolean>
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? props.value
  const dirty = draft !== null && draft !== props.value

  return (
    <div className="py-4" data-testid="settings-scrcpy-args">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-[#141618]">{t('settings.scrcpyArgs.title')}</span>
        <span className="text-xs text-[#7C858E]">
          {props.value === '' ? t('settings.scrcpyArgs.empty') : ''}
        </span>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-[#4E565E]">{t('settings.scrcpyArgs.desc')}</p>
      <div className="mt-3 flex items-center gap-2">
        <input
          type="text"
          value={shown}
          disabled={props.disabled}
          placeholder={t('settings.scrcpyArgs.placeholder')}
          onChange={(event) => { setDraft(event.target.value) }}
          className="h-8 min-w-0 flex-1 rounded-lg border border-[#E5E8EB] bg-[#EFF1F3] px-3 font-mono text-xs text-[#141618] outline-none transition-colors duration-150 placeholder:text-[#7C858E] focus:border-[#E8491D] focus:bg-white disabled:opacity-40"
          data-testid="settings-scrcpy-args-input"
        />
        <button
          type="button"
          disabled={props.disabled || props.saving || !dirty}
          onClick={() => {
            void props.onSave(shown).then((ok) => { if (ok) setDraft(null) })
          }}
          className="h-8 shrink-0 rounded-lg bg-[#141618] px-3.5 text-xs font-semibold text-white transition-colors duration-150 hover:bg-[#282C30] disabled:opacity-35"
        >
          {t('settings.scrcpyArgs.save')}
        </button>
        <button
          type="button"
          disabled={props.disabled || props.saving || props.value === props.defaultArgs}
          onClick={() => { void props.onSave(props.defaultArgs).then((ok) => { if (ok) setDraft(null) }) }}
          className="h-8 shrink-0 rounded-lg border border-[#D8DDE1] bg-white px-2.5 text-xs font-medium text-[#4E565E] transition-colors duration-150 hover:border-[#7C858E] hover:bg-[#F7F8F9] hover:text-[#141618] disabled:opacity-40"
        >
          {t('settings.scrcpyArgs.reset')}
        </button>
      </div>
      <p className="mt-2.5 rounded-lg bg-[#F7F8F9] px-3 py-2 text-xs leading-relaxed text-[#7C858E]">
        {t('settings.scrcpyArgs.reserved')}
        <span className="font-mono text-[#4E565E]">{SCRCPY_RESERVED_DISPLAY.join('、')}</span>
      </p>
    </div>
  )
}

function ClipboardRow(props: {
  disabled: boolean
  enabled: boolean
  saving: boolean
  onToggle: (enabled: boolean) => Promise<boolean>
}) {
  const busy = props.disabled || props.saving
  return (
    <div className="py-4" data-testid="settings-clipboard">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[#141618]">{t('settings.clipboard.title')}</div>
          <div className="mt-0.5 text-xs font-medium text-[#4E565E]">{t('settings.clipboard.ctrl')}</div>
          <p className="mt-1 text-xs leading-relaxed text-[#7C858E]">{t('settings.clipboard.desc')}</p>
        </div>

        {/* 硬件拨动开关：保留真实 checkbox 输入以保证键盘焦点与测试契约 */}
        <label
          className={
            'relative mt-0.5 inline-flex h-[22px] w-10 shrink-0 items-center rounded-full p-0.5 transition-colors duration-150 ' +
            (props.enabled ? 'bg-[#E8491D]' : 'bg-[#CDD3D8]') +
            (busy ? ' cursor-not-allowed opacity-45' : ' cursor-pointer')
          }
          title={t('settings.clipboard.ctrl')}
        >
          <input
            type="checkbox"
            checked={props.enabled}
            disabled={busy}
            onChange={(event) => {
              void props.onToggle(event.target.checked)
            }}
            className="sr-only"
            data-testid="settings-clipboard-input"
          />
          <span
            aria-hidden="true"
            className={
              'h-[18px] w-[18px] rounded-full bg-white shadow-[0_1px_3px_rgba(20,22,24,0.22)] transition-transform duration-150 ' +
              (props.enabled ? 'translate-x-[18px]' : 'translate-x-0')
            }
          />
        </label>
      </div>

      {!props.enabled && (
        <p className="mt-2.5 rounded-lg border border-[#F2CFC2] bg-[#FFF4F0] px-3 py-2 text-xs leading-relaxed text-[#7A230D]" data-testid="settings-clipboard-off">
          {t('settings.clipboard.offHint')}
        </p>
      )}
    </div>
  )
}

function WindowScaleRow(props: {
  disabled: boolean
  value: MirrorWindowScale
  saving: boolean
  onChoose: (scale: MirrorWindowScale) => Promise<boolean>
}) {
  const busy = props.disabled || props.saving
  return (
    <div className="py-4" data-testid="settings-window-scale">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[#141618]">{t('settings.windowScale.title')}</div>
          <p className="mt-1 text-xs leading-relaxed text-[#4E565E]">{t('settings.windowScale.desc')}</p>
        </div>
        <div className="inline-flex shrink-0 items-center rounded-[9px] bg-[#EFF1F3] p-[3px]">
          {MIRROR_WINDOW_SCALES.map((scale) => {
            const active = props.value === scale
            return (
              <label
                key={scale}
                className={
                  'cursor-pointer rounded-[7px] px-2.5 py-1 text-xs transition-colors duration-150 ' +
                  (active
                    ? 'bg-white font-semibold text-[#141618] shadow-[0_1px_3px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.06)]'
                    : 'font-medium text-[#4E565E] hover:text-[#141618]') +
                  (busy ? ' cursor-not-allowed opacity-50' : '')
                }
              >
                <input
                  type="radio"
                  name="mirror-window-scale"
                  checked={active}
                  disabled={busy}
                  onChange={() => {
                    void props.onChoose(scale)
                  }}
                  className="sr-only"
                  data-testid={'settings-window-scale-input-' + scale}
                />
                <span>{t('settings.windowScale.' + scale)}</span>
              </label>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function MirrorResolutionRow(props: {
  disabled: boolean
  value: MirrorMaxSize
  saving: boolean
  onChoose: (size: MirrorMaxSize) => Promise<boolean>
}) {
  const busy = props.disabled || props.saving
  return (
    <div className="py-4" data-testid="settings-mirror-resolution">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[#141618]">{t('settings.mirrorResolution.title')}</div>
          <p className="mt-1 text-xs leading-relaxed text-[#4E565E]">{t('settings.mirrorResolution.desc')}</p>
        </div>
        <div className="inline-flex shrink-0 items-center rounded-[9px] bg-[#EFF1F3] p-[3px]">
          {MIRROR_MAX_SIZE_OPTIONS.map((size) => {
            const active = props.value === size
            return (
              <label
                key={size}
                className={
                  'cursor-pointer rounded-[7px] px-2.5 py-1 text-xs transition-colors duration-150 ' +
                  (active
                    ? 'bg-white font-semibold text-[#141618] shadow-[0_1px_3px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.06)]'
                    : 'font-medium text-[#4E565E] hover:text-[#141618]') +
                  (busy ? ' cursor-not-allowed opacity-50' : '')
                }
              >
                <input
                  type="radio"
                  name="mirror-max-size"
                  checked={active}
                  disabled={busy}
                  onChange={() => {
                    void props.onChoose(size)
                  }}
                  className="sr-only"
                  data-testid={'settings-mirror-resolution-input-' + String(size)}
                />
                <span>{t('settings.mirrorResolution.' + String(size))}</span>
              </label>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function MirrorFpsRow(props: {
  disabled: boolean
  value: MirrorMaxFps
  saving: boolean
  onChoose: (fps: MirrorMaxFps) => Promise<boolean>
}) {
  const busy = props.disabled || props.saving
  return (
    <div className="py-4" data-testid="settings-mirror-fps">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[#141618]">{t('settings.mirrorFps.title')}</div>
          <p className="mt-1 text-xs leading-relaxed text-[#4E565E]">{t('settings.mirrorFps.desc')}</p>
        </div>
        <div className="inline-flex shrink-0 items-center rounded-[9px] bg-[#EFF1F3] p-[3px]">
          {MIRROR_MAX_FPS_OPTIONS.map((fps) => {
            const active = props.value === fps
            return (
              <label
                key={fps}
                className={
                  'cursor-pointer rounded-[7px] px-2.5 py-1 text-xs transition-colors duration-150 ' +
                  (active
                    ? 'bg-white font-semibold text-[#141618] shadow-[0_1px_3px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.06)]'
                    : 'font-medium text-[#4E565E] hover:text-[#141618]') +
                  (busy ? ' cursor-not-allowed opacity-50' : '')
                }
              >
                <input
                  type="radio"
                  name="mirror-max-fps"
                  checked={active}
                  disabled={busy}
                  onChange={() => {
                    void props.onChoose(fps)
                  }}
                  className="sr-only"
                  data-testid={'settings-mirror-fps-input-' + String(fps)}
                />
                <span>{t('settings.mirrorFps.' + String(fps))}</span>
              </label>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function LanguageRow(props: {
  disabled: boolean
  value: AppLanguage
  saving: boolean
  onChoose: (lang: AppLanguage) => Promise<boolean>
}) {
  const busy = props.disabled || props.saving
  return (
    <div className="py-4" data-testid="settings-language">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[#141618]">{t('settings.language.title')}</div>
          <p className="mt-1 text-xs leading-relaxed text-[#4E565E]">{t('settings.language.desc')}</p>
        </div>
        <div className="inline-flex shrink-0 items-center rounded-[9px] bg-[#EFF1F3] p-[3px]">
          {APP_LANGUAGES.map((lang) => {
            const active = props.value === lang
            return (
              <label
                key={lang}
                className={
                  'cursor-pointer rounded-[7px] px-3 py-1 text-xs transition-colors duration-150 ' +
                  (active
                    ? 'bg-white font-semibold text-[#141618] shadow-[0_1px_3px_rgba(20,22,24,0.08),0_0_0_1px_rgba(20,22,24,0.06)]'
                    : 'font-medium text-[#4E565E] hover:text-[#141618]') +
                  (busy ? ' cursor-not-allowed opacity-50' : '')
                }
              >
                <input
                  type="radio"
                  name="app-language"
                  checked={active}
                  disabled={busy}
                  onChange={() => {
                    void props.onChoose(lang)
                  }}
                  className="sr-only"
                  data-testid={'settings-language-input-' + lang}
                />
                <span>{t('settings.language.' + lang)}</span>
              </label>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function SpecRow(props: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline gap-4 py-2 text-xs">
      <span className="w-12 shrink-0 text-[#7C858E]">{props.label}</span>
      <span
        className={'min-w-0 flex-1 truncate text-[#141618]' + (props.mono === true ? ' font-mono' : '')}
        title={props.value}
      >
        {props.value}
      </span>
    </div>
  )
}
