import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Eye, EyeOff, Info, RefreshCw, Smartphone, WifiOff, X, AlertTriangle as Warn } from 'lucide-react'
import type { DeviceSession, FileEntry } from '@shared/types'
import {
  DOT_LABEL_KEY,
  deviceLabel,
  deviceWorkspaceState,
  firstOnlineDevice,
  onlineDeviceSerials,
  statusDot,
} from '@shared/device-view'
import {
  emptyReason,
  isHiddenName,
  keyToSelectionAction,
  makeSelectAllHandler,
  navKeyCommand,
  openTarget,
  searchSummary,
  summarizeEntries,
  viewFromPartial,
  visibleEntries,
  type SelectMode,
} from '@shared/file-view'
import { errorText, t, tf } from '@shared/i18n'
import { createCwdMemo, createCwdRestore, openedAt } from '@shared/cwd-memo'
import { makeDownloadHandler } from '@shared/download-flow'
import { makeSingleFileDownload, openFile } from '@shared/double-click'
import { downloadDirForDownload } from '@shared/settings'
import { INTERNAL_DRAG_MIME, canMoveInto, decodeInternalDrag, dragOutTargets, dropNotice, encodeInternalDrag, enqueueDroppedFiles, folderDropDir, prepareDropTarget, readDroppedFiles } from '@shared/drag'
import { createTerminalRefreshWatcher, type RefreshContext } from '@shared/upload-refresh'
import {
  contextSelectionFor,
  menuItemsFor,
  selectedCountAfterContext,
  type MenuActionId,
} from '@shared/context-menu'
import {
  createClipboard,
  cutNamesInDir,
  keyToClipboardAction,
  pasteGuard,
  type ClipboardMode,
} from '@shared/clipboard'
import type { Page } from '@shared/nav'
import { Breadcrumb } from '@/components/Breadcrumb'
import { ClipboardBar } from '@/components/ClipboardBar'
import { ContextMenu } from '@/components/ContextMenu'
import { DeviceHeader } from '@/components/DeviceHeader'
import { FileTable } from '@/components/FileTable'
import { FileToolbar } from '@/components/FileToolbar'
import { OpDialogHost } from '@/components/OpDialog'
import { useDeviceStore } from '@/store/deviceStore'
import { useFileStore } from '@/store/fileStore'
import { useOpStore } from '@/store/opStore'
import { useSettingsStore } from '@/store/settingsStore'
import { useTransferStore } from '@/store/transferStore'
import { useDragStore } from '@/store/dragStore'
import { subscribeTauriFileDrop } from '@/bridge/tauri-api'
import { joinEntryPath } from '@shared/file-view'
import type { DeletePick } from '@shared/delete-flow'

export interface FilesPageProps {
  page?: Page
  onSelectPage?: (page: Page) => void
  /** 渲染期注入（供无 jsdom 的 SSR 用例直接验证离线默认页等形态）。 */
  initial?: Partial<{
    serial: string | null
    devices: DeviceSession[]
  }>
}

export function FilesPage(props: FilesPageProps = {}) {
  const storeSerial = useDeviceStore((state) => state.activeSerial)
  const storeDevices = useDeviceStore((state) => state.devices)
  const setActiveDevice = useDeviceStore((state) => state.setActive)
  const serial = props.initial !== undefined && 'serial' in props.initial
    ? (props.initial.serial ?? null)
    : storeSerial
  const devices = props.initial?.devices ?? storeDevices
  const activeDevice = devices.find((device) => device.serial === serial)
  const workspaceState = deviceWorkspaceState(activeDevice)

  const view = useFileStore(
    useShallow((state) =>
      serial === null
        ? null
        : {
            cwd: state.views[serial]?.cwd,
            sort: state.views[serial]?.sort,
            sortDir: state.views[serial]?.sortDir,
            showHidden: state.views[serial]?.showHidden,
            query: state.views[serial]?.query,
            entries: state.views[serial]?.entries,
            status: state.views[serial]?.status,
            error: state.views[serial]?.error,
            addressError: state.views[serial]?.addressError,
            notice: state.views[serial]?.notice,
            noticeDismissed: state.views[serial]?.noticeDismissed,
            tzOffsetMinutes: state.views[serial]?.tzOffsetMinutes,
            selected: state.views[serial]?.selected,
            loadedOnce: state.views[serial]?.loadedOnce,
          },
    ),
  )
  const ensure = useFileStore((state) => state.ensure)
  const dispatch = useFileStore((state) => state.dispatch)
  const openDir = useFileStore((state) => state.openDir)
  const refresh = useFileStore((state) => state.refresh)
  const syncDevices = useFileStore((state) => state.syncDevices)

  const selectAll = useMemo(() => makeSelectAllHandler({ dispatch }), [dispatch])

  const openOp = useOpStore((state) => state.open)
  const closeOp = useOpStore((state) => state.close)
  const prepareDelete = useOpStore((state) => state.prepareDelete)
  const download = useOpStore((state) => state.download)
  const moveEntries = useOpStore((state) => state.move)
  const clipboard = useOpStore((state) => state.clipboard)
  const opBusy = useOpStore((state) => state.busy)
  const setClipboard = useOpStore((state) => state.setClipboard)
  const clearClipboard = useOpStore((state) => state.clearClipboard)
  const pasteClipboard = useOpStore((state) => state.paste)

  const dragPreparing = useDragStore((state) => state.preparing)
  const dragNotice = useDragStore((state) => state.notice)
  const dismissDragNotice = useDragStore((state) => state.dismissNotice)

  const loadSettings = useSettingsStore((state) => state.load)
  useEffect(() => { void loadSettings() }, [loadSettings])

  const setQueueNotice = useTransferStore((state) => state.setNotice)
  const enqueueTransfer = useTransferStore((state) => state.enqueue)

  const [menu, setMenu] = useState<{ x: number; y: number; name: string } | null>(null)
  const lastOnlineSerialRef = useRef<string | null>(null)

  const onlineSerials = useMemo(() => onlineDeviceSerials(devices), [devices])
  useEffect(() => { syncDevices(onlineSerials) }, [onlineSerials, syncDevices])

  const cwdMemo = useMemo(
    () => createCwdMemo({
      write: (targetSerial, cwd) => window.api.settings.setDeviceCwd({ serial: targetSerial, cwd }),
    }),
    [],
  )

  const cwdRestore = useMemo(
    () => createCwdRestore({
      readStored: async (targetSerial) => {
        const result = await window.api.settings.getDeviceCwd({ serial: targetSerial })
        return result.ok && result.data !== '' ? result.data : undefined
      },
      seed: (targetSerial, cwd) => { dispatch(targetSerial, { type: 'seedCwd', cwd }) },
      openDir: async (targetSerial, dir) => {
        await openDir(targetSerial, dir)
        const state = useFileStore.getState().views[targetSerial]
        return openedAt(state, dir)
      },
      markFallback: (targetSerial) => { dispatch(targetSerial, { type: 'cwdFallback' }) },
      isLoaded: (targetSerial) => useFileStore.getState().views[targetSerial]?.loadedOnce ?? false,
      reload: (targetSerial) => { void refresh(targetSerial) },
    }),
    [dispatch, openDir, refresh],
  )

  useEffect(() => {
    if (serial === null || workspaceState !== 'online') return
    ensure(serial)
    void cwdRestore.restore(serial)
  }, [serial, workspaceState, ensure, cwdRestore])

  useEffect(() => {
    if (serial !== null && workspaceState === 'online') {
      lastOnlineSerialRef.current = serial
      return
    }
    setMenu(null)
    closeOp()
    if (serial !== null) {
      const clip = useOpStore.getState().clipboard
      if (clip !== null && clip.serial === serial) clearClipboard()
    }
    if (serial !== null && workspaceState === 'offline' && activeDevice !== undefined && lastOnlineSerialRef.current === serial) {
      setQueueNotice(tf('devices.offlineNotice', { name: deviceLabel(activeDevice) }))
    }
    lastOnlineSerialRef.current = null
  }, [serial, workspaceState, activeDevice, clearClipboard, closeOp, setQueueNotice])

  const current = viewFromPartial(view ?? undefined)

  useEffect(() => {
    if (serial === null || workspaceState !== 'online') return
    if (current.status !== 'ready') return
    cwdMemo.remember(serial, current.cwd)
  }, [serial, workspaceState, current.status, current.cwd, cwdMemo])

  const entries = useMemo(
    () =>
      visibleEntries(current.entries, {
        showHidden: current.showHidden,
        query: current.query,
        sort: current.sort,
        sortDir: current.sortDir,
      }),
    [current.entries, current.showHidden, current.query, current.sort, current.sortDir],
  )

  const hiddenFiltered = useMemo(
    () => !current.showHidden && current.entries.some((entry) => isHiddenName(entry.name)),
    [current.entries, current.showHidden],
  )

  const summary = useMemo(() => summarizeEntries(entries), [entries])

  const cutNames = useMemo(
    () => cutNamesInDir(clipboard, serial, current.cwd),
    [clipboard, serial, current.cwd],
  )

  const matchLine = useMemo(
    () => searchSummary(current.entries, { showHidden: current.showHidden, query: current.query }),
    [current.entries, current.showHidden, current.query],
  )

  const empty = emptyReason({
    status: current.status,
    total: current.entries.length,
    hiddenFiltered,
    query: current.query,
  })

  const readLinkState = useCallback(() => {
    const view = serial === null ? undefined : useFileStore.getState().views[serial]
    return { trail: view?.linkTrail ?? [], hops: view?.linkHops ?? 0 }
  }, [serial])

  const reportLinkError = useCallback(
    (code: string) => {
      if (serial === null) return
      dispatch(serial, { type: 'addressError', code })
    },
    [serial, dispatch],
  )

  const handleOpen = useCallback(
    (entry: FileEntry) => {
      if (serial === null) return
      const { trail, hops } = readLinkState()
      const target = openTarget(entry, current.cwd, trail, hops)
      if (target.kind === 'enter') {
        void openDir(serial, target.path, target.followedLink ? target.path : undefined)
        return
      }
      if (target.kind === 'error') {
        reportLinkError(target.code)
        return
      }
      void openFile(
        {
          serial,
          cwd: current.cwd,
          localDir: () => downloadDirForDownload(useSettingsStore.getState().data),
          precheck: (input) => window.api.local.fileStat(input),
          downloadOne: makeSingleFileDownload({
            serial,
            run: download,
            localDir: () => downloadDirForDownload(useSettingsStore.getState().data),
            notify: setQueueNotice,
          }),
          notify: setQueueNotice,
        },
        entry,
      )
    },
    [serial, openDir, current.cwd, readLinkState, reportLinkError, dispatch, download, setQueueNotice],
  )

  const handleSelect = useCallback(
    (entry: FileEntry, mode: SelectMode) => {
      if (serial === null) return
      dispatch(serial, { type: 'select', name: entry.name, mode })
    },
    [serial, dispatch],
  )

  const handleClearSelection = useCallback(() => {
    if (serial === null) return
    dispatch(serial, { type: 'clearSelection' })
  }, [serial, dispatch])

  const handleJump = useCallback(
    (path: string) => {
      if (serial === null) return
      void openDir(serial, path)
    },
    [serial, openDir],
  )

  const getRestoreScrollTop = useCallback(
    () => (serial === null ? 0 : useFileStore.getState().views[serial]?.scrollTop ?? 0),
    [serial],
  )
  const onScrollTop = useCallback(
    (value: number) => {
      if (serial === null) return
      dispatch(serial, { type: 'setScrollTop', value })
    },
    [serial, dispatch],
  )

  const onListKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return
      if (serial === null) return
      const selection = keyToSelectionAction(event)
      if (selection.kind === 'selectAll') {
        event.preventDefault()
        selectAll(serial, entries)
        return
      }
      if (selection.kind === 'clear') {
        event.preventDefault()
        if (current.selected.length > 0) {
          dispatch(serial, { type: 'clearSelection' })
        } else {
          const clip = useOpStore.getState().clipboard
          if (clip !== null && clip.serial === serial) clearClipboard()
        }
        return
      }
      const command = navKeyCommand(event.key, current.cwd)
      if (command.kind === 'up') {
        event.preventDefault()
        handleJump(command.path)
        return
      }
      if (command.kind === 'refresh') {
        event.preventDefault()
        void refresh(serial)
      }
    },
    [serial, current.cwd, current.selected.length, handleJump, refresh, dispatch, entries, selectAll, clearClipboard],
  )

  const selectedPicks = useCallback((): DeletePick[] => {
    if (serial === null) return []
    const view = useFileStore.getState().views[serial]
    const names = view?.selected ?? []
    const base = view?.cwd ?? current.cwd
    const byName = new Map((view?.entries ?? []).map((entry) => [entry.name, entry]))
    return names.map((name) => ({
      path: joinEntryPath(base, name),
      isDir: byName.get(name)?.isDir === true,
    }))
  }, [serial, current.cwd])

  const selectedTargets = useCallback((): string[] => {
    return selectedPicks().map((item) => item.path)
  }, [selectedPicks])

  const handleDownload = useCallback(
    () =>
      makeDownloadHandler({
        serial,
        run: download,
        selectedTargets,
        localDir: () => downloadDirForDownload(useSettingsStore.getState().data),
        notify: setQueueNotice,
      })(),
    [serial, selectedTargets, download, setQueueNotice],
  )

  const handleUpload = useCallback(async () => {
    if (serial === null) return
    const picked = await window.api.transfer.pickFiles()
    if (!picked.ok) {
      setQueueNotice(errorText(picked.error))
      return
    }
    if (picked.data.length === 0) return
    for (const localPath of picked.data) {
      const code = await enqueueTransfer({ serial, direction: 'push', src: localPath, dstDir: current.cwd })
      if (code !== null) {
        setQueueNotice(errorText(code))
        return
      }
    }
  }, [serial, current.cwd, enqueueTransfer, setQueueNotice])

  useEffect(() => {
    const readContext = (): RefreshContext => {
      const active = useDeviceStore.getState().activeSerial
      return {
        serial: active,
        cwd: active === null ? '' : (useFileStore.getState().views[active]?.cwd ?? ''),
      }
    }
    const watcher = createTerminalRefreshWatcher(
      {
        readContext,
        refresh: (target) => { void refresh(target) },
        schedule: (delayMs, run) => {
          const timer = setTimeout(run, delayMs)
          return () => { clearTimeout(timer) }
        },
      },
      useTransferStore.getState().snapshot.tasks,
    )
    const unsubscribe = useTransferStore.subscribe((state, previous) => {
      if (state.snapshot === previous.snapshot) return
      watcher.onSnapshot(state.snapshot.tasks)
    })
    return () => {
      unsubscribe()
      watcher.dispose()
    }
  }, [refresh])

  const handleDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes(INTERNAL_DRAG_MIME)) return
    prepareDropTarget(event)
  }, [])

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault()
      if (serial === null) return
      if (event.dataTransfer.types.includes(INTERNAL_DRAG_MIME)) return
      const files = readDroppedFiles(event)
      if (files.length === 0) return
      void enqueueDroppedFiles(
        { getPath: (file) => window.api.transfer.getPathForFile(file), enqueue: window.api.transfer.enqueue },
        serial,
        files,
        current.cwd,
      ).then((result) => {
        setQueueNotice(dropNotice(result))
        if (result.queued > 0) void refresh(serial)
      })
    },
    [serial, current.cwd, refresh, setQueueNotice],
  )

  useEffect(() => {
    if (serial === null) return
    return subscribeTauriFileDrop((paths) => {
      void enqueueDroppedFiles(
        { getPath: (item) => (typeof item === 'string' ? item : ''), enqueue: window.api.transfer.enqueue },
        serial,
        paths,
        current.cwd,
      ).then((result) => {
        setQueueNotice(dropNotice(result))
        if (result.queued > 0) void refresh(serial)
      })
    })
  }, [serial, current.cwd, refresh, setQueueNotice])

  const handleDragStartRow = useCallback(
    (entry: FileEntry, event: React.DragEvent<HTMLDivElement>) => {
      if (serial === null) return
      const targets = dragOutTargets(entry, current.selected, current.cwd)
      if (targets.selectFirst) dispatch(serial, { type: 'select', name: entry.name, mode: 'replace' })
      event.dataTransfer.effectAllowed = 'move'
      const payload = encodeInternalDrag(targets.paths)
      event.dataTransfer.setData(INTERNAL_DRAG_MIME, payload)
      event.dataTransfer.setData('text/plain', payload)
    },
    [serial, current.selected, current.cwd, dispatch],
  )

  const handleDropOnFolder = useCallback(
    (entry: FileEntry, event: React.DragEvent<HTMLDivElement>) => {
      if (serial === null) return
      const dest = folderDropDir(entry, current.cwd)
      if (dest === null) return
      const sources = decodeInternalDrag(event.dataTransfer.getData(INTERNAL_DRAG_MIME))
      if (sources.length === 0 || !canMoveInto(sources, dest)) return
      void moveEntries(serial, sources, dest).then(() => { void refresh(serial) })
    },
    [serial, current.cwd, moveEntries, refresh],
  )

  const handleNewFolder = useCallback(() => {
    openOp({ type: 'openConfirm', kind: 'newFolder', targets: [] })
  }, [openOp])

  const handleRename = useCallback(() => {
    if (serial === null) return
    const targets = selectedTargets()
    if (targets.length !== 1) { setQueueNotice(t('op.noSelection')); return }
    openOp({ type: 'openConfirm', kind: 'rename', targets })
  }, [serial, selectedTargets, openOp, setQueueNotice])

  const handleDelete = useCallback(() => {
    if (serial === null) return
    const picks = selectedPicks()
    if (picks.length === 0) { setQueueNotice(t('op.noSelection')); return }
    prepareDelete(picks)
  }, [serial, selectedPicks, prepareDelete, setQueueNotice])

  const handleSelectAll = useCallback(() => {
    selectAll(serial, entries)
  }, [serial, entries, selectAll])

  const stageClipboard = useCallback((mode: ClipboardMode) => {
    if (serial === null) return
    const targets = selectedTargets()
    if (targets.length === 0) { setQueueNotice(t('op.noSelection')); return }
    setClipboard(createClipboard({ mode, serial, sourceDir: current.cwd, targets }))
  }, [serial, current.cwd, selectedTargets, setClipboard, setQueueNotice])

  const handleCopy = useCallback(() => { stageClipboard('copy') }, [stageClipboard])
  const handleCut = useCallback(() => { stageClipboard('cut') }, [stageClipboard])

  const handlePaste = useCallback(async () => {
    if (serial === null) return
    const ran = await pasteClipboard(serial, current.cwd)
    if (ran) void refresh(serial)
  }, [serial, current.cwd, pasteClipboard, refresh])

  useEffect(() => {
    if (serial === null) return
    const onKeyDown = (event: KeyboardEvent): void => {
      const cmd = keyToClipboardAction(event)
      if (cmd.kind === 'none') return
      if (useOpStore.getState().dialog !== null) return
      if (cmd.kind === 'copy') {
        const selectedText = typeof window.getSelection === 'function' ? window.getSelection()?.toString() ?? '' : ''
        if (selectedText !== '') return
        if (selectedTargets().length === 0) return
        event.preventDefault()
        handleCopy()
        return
      }
      if (cmd.kind === 'cut') {
        if (selectedTargets().length === 0) return
        event.preventDefault()
        handleCut()
        return
      }
      if (cmd.kind === 'paste') {
        const state = useOpStore.getState()
        if (!pasteGuard(state.clipboard, { serial, dstDir: current.cwd, busy: state.busy }).allowed) return
        event.preventDefault()
        void handlePaste()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [serial, current.cwd, selectedTargets, handleCopy, handleCut, handlePaste])

  const handleContextMenuRow = useCallback(
    (entry: FileEntry, event: React.MouseEvent<HTMLDivElement>) => {
      if (serial === null) return
      if (contextSelectionFor(entry.name, current.selected) === 'replace') {
        dispatch(serial, { type: 'select', name: entry.name, mode: 'replace' })
      }
      setMenu({ x: event.clientX, y: event.clientY, name: entry.name })
    },
    [serial, current.selected, dispatch],
  )

  const closeMenu = useCallback(() => { setMenu(null) }, [])

  const handleMenuAction = useCallback(
    (id: MenuActionId) => {
      if (id === 'copy') { handleCopy(); return }
      if (id === 'cut') { handleCut(); return }
      if (id === 'rename') { handleRename(); return }
      if (id === 'delete') { void handleDelete(); return }
      void handleDownload()
    },
    [handleCopy, handleCut, handleRename, handleDelete, handleDownload],
  )

  const menuItems = useMemo(
    () => (menu === null ? [] : menuItemsFor(selectedCountAfterContext(menu.name, current.selected))),
    [menu, current.selected],
  )

  if (serial === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
          <Smartphone className="h-5 w-5" aria-hidden="true" />
        </div>
        <p className="text-[13px] text-[#4E565E]">{t('devices.selectHint')}</p>
      </div>
    )
  }

  const notice = current.notice !== null && !current.noticeDismissed ? current.notice : null
  const restoreKey = serial + '\u0001' + current.cwd + '\u0001' + current.status
  const fallbackOnline = firstOnlineDevice(devices)

  return (
    <div className="flex h-full min-h-0 w-full">
      <section className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-white">
        <DeviceHeader
          device={activeDevice}
          page={props.page ?? 'files'}
          onSelectPage={props.onSelectPage}
        />

        {workspaceState === 'unauthorized' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-8 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
              <Smartphone className="h-5 w-5" aria-hidden="true" />
            </div>
            <h3 className="text-[15px] font-bold text-[#141618]">{t('devices.unauthorizedWaitTitle')}</h3>
            <p className="max-w-sm text-[13px] leading-relaxed text-[#4E565E]">{t('devices.unauthorizedHint')}</p>
          </div>
        ) : workspaceState === 'offline' && activeDevice !== undefined ? (
          <div
            data-testid="files-offline-state"
            className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
              <WifiOff className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <h3 className="text-[15px] font-bold text-[#141618]">{t('devices.offlineTitle')}</h3>
              <p className="max-w-md text-[13px] leading-relaxed text-[#4E565E]">
                {tf('devices.offlineHint', { name: deviceLabel(activeDevice) })}
              </p>
            </div>
            {fallbackOnline !== undefined && (
              <button
                type="button"
                onClick={() => { setActiveDevice(fallbackOnline.serial) }}
                className="mt-1 inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#D8DDE1] bg-white px-3.5 text-[13px] font-medium text-[#141618] transition-colors duration-150 hover:border-[#7C858E] hover:bg-[#F7F8F9]"
              >
                <Smartphone className="h-3.5 w-3.5 text-[#E8491D]" aria-hidden="true" />
                <span>{tf('devices.switchOnline', { name: deviceLabel(fallbackOnline) })}</span>
              </button>
            )}
          </div>
        ) : workspaceState === 'unavailable' && activeDevice !== undefined ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-8 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#D8DDE1] bg-[#EFF1F3] text-[#7C858E]">
              <Smartphone className="h-5 w-5" aria-hidden="true" />
            </div>
            <h3 className="text-[15px] font-bold text-[#141618]">{t('devices.unavailableTitle')}</h3>
            <p className="max-w-md text-[13px] leading-relaxed text-[#4E565E]">
              {tf('devices.unavailableHint', {
                name: deviceLabel(activeDevice),
                status: t(DOT_LABEL_KEY[statusDot({ status: activeDevice.status, transport: activeDevice.transport })]),
              })}
            </p>
          </div>
        ) : (
          <>
            <FileToolbar
              selectedCount={current.selected.length}
              ready
              onCreateFolder={handleNewFolder}
              onRename={handleRename}
              onDelete={handleDelete}
              onCopy={handleCopy}
              onCut={handleCut}
              onDownload={() => { void handleDownload() }}
              onSelectAll={handleSelectAll}
              onUpload={() => { void handleUpload() }}
              onClearSelection={handleClearSelection}
              query={current.query}
              onQueryChange={(value) => { dispatch(serial, { type: 'setQuery', value }) }}
              breadcrumb={(
                <Breadcrumb
                  path={current.cwd}
                  onJump={handleJump}
                  addressError={current.addressError}
                  onAddressError={(code) => { dispatch(serial, { type: 'addressError', code }) }}
                />
              )}
              utilityButtons={(
                <>
                  <button
                    type="button"
                    onClick={() => { dispatch(serial, { type: 'setShowHidden', value: !current.showHidden }) }}
                    title={current.showHidden ? t('files.hideHidden') : t('files.showHidden')}
                    aria-label={current.showHidden ? t('files.hideHidden') : t('files.showHidden')}
                    className={
                      'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors duration-150 ' +
                      (current.showHidden
                        ? 'bg-[#E2E6E9] text-[#141618]'
                        : 'text-[#4E565E] hover:bg-[#EFF1F3] hover:text-[#141618]')
                    }
                  >
                    {current.showHidden
                      ? <Eye className="h-4 w-4" aria-hidden="true" />
                      : <EyeOff className="h-4 w-4" aria-hidden="true" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => { void refresh(serial) }}
                    title={t('files.refresh')}
                    aria-label={t('files.refresh')}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#4E565E] transition-colors duration-150 hover:bg-[#EFF1F3] hover:text-[#141618]"
                  >
                    <RefreshCw className={'h-4 w-4 ' + (current.status === 'loading' ? 'animate-spin' : '')} aria-hidden="true" />
                  </button>
                </>
              )}
            />

            <ClipboardBar
              clipboard={clipboard}
              serial={serial}
              cwd={current.cwd}
              busy={opBusy}
              onPaste={() => { void handlePaste() }}
              onCancel={clearClipboard}
            />

            {dragPreparing !== null && (
              <div className="flex items-center gap-2 border-b border-[#F2CFC2] bg-[#FFF4F0] px-5 py-1.5 text-xs text-[#9A3412]">
                <span className="flex-1">
                  {tf('files.dragPreparing', { done: dragPreparing.done, total: dragPreparing.total })}
                  {' '}
                  {t('files.dragPreparingHint')}
                </span>
              </div>
            )}

            {dragNotice !== null && (
              <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-5 py-1.5 text-xs text-amber-800">
                <Warn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="flex-1">{dragNotice}</span>
                <button
                  type="button"
                  onClick={dismissDragNotice}
                  className="shrink-0 rounded p-0.5 text-amber-700 hover:bg-amber-100"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            {current.cwdFallback && (
              <div className="flex items-center gap-2 border-b border-[#E5E8EB] bg-[#F7F8F9] px-5 py-1.5 text-xs text-[#4E565E]">
                <Info className="h-3.5 w-3.5 shrink-0 text-[#7C858E]" aria-hidden="true" />
                <span className="flex-1">{t('files.cwdFallback')}</span>
                <button
                  type="button"
                  onClick={() => { dispatch(serial, { type: 'dismissCwdFallback' }) }}
                  title={t('files.cwdFallbackDismiss')}
                  className="shrink-0 rounded p-0.5 text-[#7C858E] hover:bg-[#EFF1F3] hover:text-[#141618]"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            {notice !== null && (
              <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-5 py-1.5 text-xs text-amber-800">
                <Warn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="flex-1">
                  {notice.degraded
                    ? tf('files.notice.degraded', { count: notice.unparsed })
                    : t('files.notice.exitCode')}
                </span>
                <button
                  type="button"
                  onClick={() => { dispatch(serial, { type: 'dismissNotice' }) }}
                  title={t('files.notice.dismiss')}
                  className="shrink-0 rounded p-0.5 text-amber-700 hover:bg-amber-100"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            {current.error !== null && current.entries.length > 0 && (
              <div className="border-b border-red-200 bg-red-50 px-5 py-1.5 text-xs text-red-600">
                {errorText(current.error)}
              </div>
            )}

            <div className="flex min-h-0 flex-1 flex-col outline-none">
              <FileTable
                entries={entries}
                selected={current.selected}
                cutNames={cutNames}
                tzOffsetMinutes={current.tzOffsetMinutes}
                status={current.status}
                error={current.error}
                emptyReason={empty}
                restoreKey={restoreKey}
                getRestoreScrollTop={getRestoreScrollTop}
                onScrollTop={onScrollTop}
                onOpen={handleOpen}
                onSelect={handleSelect}
                onSelectAll={handleSelectAll}
                onClearSelection={handleClearSelection}
                onRetry={() => { void refresh(serial) }}
                sort={current.sort}
                sortDir={current.sortDir}
                onSort={(sort) => { dispatch(serial, { type: 'setSort', sort }) }}
                onKeyNav={onListKeyDown}
                onDragOver={handleDragOver}
                onDrop={handleDrop}
                onDragStartRow={handleDragStartRow}
                onDropOnFolder={handleDropOnFolder}
                onContextMenuRow={handleContextMenuRow}
              />
            </div>

            <div className="flex shrink-0 items-center gap-3 border-t border-[#E5E8EB] bg-white px-5 py-1.5 text-xs tabular-nums text-[#7C858E]">
              <span>{tf('files.summary', { dirs: summary.dirs, files: summary.files })}</span>
              {matchLine !== null && (
                <span className="font-medium text-[#E8491D]">
                  {tf('files.summaryMatch', { matched: matchLine.matched, total: matchLine.total })}
                </span>
              )}
              {current.selected.length > 0 && (
                <span className="font-semibold text-[#141618]">{tf('files.selected', { count: current.selected.length })}</span>
              )}
            </div>
          </>
        )}

        {menu !== null && menuItems.length > 0 && (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            items={menuItems}
            onAction={handleMenuAction}
            onClose={closeMenu}
          />
        )}

        <OpDialogHost
          serial={serial}
          cwd={current.cwd}
          onRefresh={() => { void refresh(serial) }}
        />
      </section>
    </div>
  )
}
