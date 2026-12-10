import { useCallback, useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { MirrorSidebar } from './MirrorSidebar'
import { errorText, t, tf } from '@shared/i18n'
import type { DeviceKey } from '@shared/device-key'
import type { MirrorDragFrame, MirrorEvent, MirrorSpinMotion } from '@shared/mirror'
import { WindowControls } from './WindowControls'
import { useDeviceStore } from '@/store/deviceStore'
import { deviceLabel } from '@shared/device-view'
import { RotateCcw } from 'lucide-react'

/**
 * 投屏窗口（每台设备一个）。
 *
 * ===== 布局 =====
 * 顶栏（拖动区 + 关闭按钮）+ 主体：左侧 56px 侧边栏，右侧**故意留空**。
 *
 * 右侧那块空白由主进程用 SetParent 把 scrcpy 的原生窗口嵌进去
 * （见 electron/mirror/window.ts）。所以这里绝不能在那块区域画任何东西 ——
 * 原生子窗口永远画在渲染层之上，画了也看不见，只会让人误以为「那里该有内容」。
 *
 * ===== serial 从哪来 =====
 * 主进程用 loadView(win, '#/mirror/<serial>') 打开，
 * 这里读 location.hash 解析。与设置窗口同一手法（不打第二个 HTML 入口）。
 */
export interface MirrorWindowProps {
  /**
   * 渲染期注入（本工程没有 jsdom，SSR 只跑一次 render）。
   *
   * 生产不传 → 从 location.hash 解析。
   */
  initial?: { serial?: string; model?: string }
}

/** 从 hash 里解析设备序列号；不是投屏窗口时返回空串。 */
export function serialFromHash(hash: string): string {
  const prefix = '#/mirror/'
  if (!hash.startsWith(prefix)) return ''
  try {
    return decodeURIComponent(hash.slice(prefix.length))
  } catch {
    // 非法百分号编码：当成没有 serial（窗口会显示「未指定设备」而不是白屏崩掉）
    return ''
  }
}

export function MirrorWindow(props: MirrorWindowProps = {}) {
  const serial = props.initial?.serial ?? (
    typeof location === 'undefined' ? '' : serialFromHash(location.hash)
  )
  /*
   * 设备型号从设备表里取。
   *
   * 为什么不从主进程的会话里取：会话里也有 title（型号 + 尾号），
   * 但它在 scrcpy 起来之后才通过 started 事件到达 —— 那之前顶栏是空的。
   * 设备表在应用启动时就已经有了，从它取能让顶栏从第一帧就显示名字。
   *
   * initial.model 是**测试注入口**（与 DeviceRail 的 initial 同一手法）：
   * zustand 在 SSR 下用的是 getInitialState（不是 getState），
   * 所以 renderToStaticMarkup 里读不到 setState 之后的设备表 ——
   * 只能靠注入把「有型号」这条路径变成真渲染门禁。生产不传。
   */
  const storeModel = useDeviceStore(
    (state) => state.devices.find((device) => device.serial === serial)?.model,
  )
  const model = props.initial?.model ?? storeModel
  const [busyKey, setBusyKey] = useState<DeviceKey | null>(null)
  const [rotating, setRotating] = useState(false)
  const [notice, setNotice] = useState('')
  const [ready, setReady] = useState(false)
  /**
   * 拖拽冻结帧（data URL；空串 = 没有冻结）。
   *
   * 拖动顶栏时主进程会把视频子窗口藏起来（否则 DWM 每移动 1px 都要重合成
   * 一遍持续刷新的视频，那就是「拖顶栏卡顿」）。藏起来之后露出的是这块
   * bg-neutral-900 的空画布 + 下面那行「正在等待设备画面出现」——
   * 用户看到的就是拖一下黑一下。主进程在隐藏前抓一帧发过来，这里画上去盖住。
   *
   * 注意它**不是**状态机的一部分：来一帧就换一帧，解冻（空串）就撤掉，
   * 不需要跟 ready/notice 联动。
   */
  const [dragFrame, setDragFrame] = useState('')
  const [frameMotion, setFrameMotion] = useState<MirrorDragFrame['motion']>()
  const [spin, setSpin] = useState<MirrorSpinMotion>()

  /*
   * 会话状态：主进程推 started/exited/failed。
   *
   * 这里只关心「这台设备的会话是不是还活着」——
   * 会话结束后窗口由主进程关闭，所以正常情况下不会看到 exited；
   * 但失败时要给出一条能看懂的原因，而不是一个静默的黑窗口。
   */
  useEffect(() => {
    if (!window.api?.mirror) return
    const off = window.api.mirror.onChanged((event: MirrorEvent) => {
      if (event.kind === 'failed' && event.serial === serial) {
        setNotice(errorText(event.code))
      }
      // started 事件带的是整个会话（不是单个 serial 字段），判定要读 session.serial
      if (event.kind === 'started' && event.session.serial === serial) {
        setReady(true)
      }
    })
    return off
  }, [serial])

  useEffect(() => {
    const active = document.activeElement
    if (active instanceof HTMLButtonElement) active.blur()
  }, [])

  /*
   * 拖拽冻结帧：主进程推、这里只负责显示与撤销。
   *
   * 与 onChanged 分开两条订阅是刻意的 —— 那条是会话生死事件（低频、语义稳定），
   * 这条是画面数据（每次拖拽两帧：进一帧、出一帧空串）。混在一条通道里
   * 会让会话表的处理逻辑莫名其妙地收到几百 KB 的字符串。
   */
  useEffect(() => {
    if (!window.api?.mirror) return
    const off = window.api.mirror.onDragFrame((frame: MirrorDragFrame) => {
      flushSync(() => {
        setDragFrame(frame.dataUrl)
        setFrameMotion(frame.dataUrl === '' ? undefined : frame.motion)
        setSpin(frame.dataUrl !== '' && frame.motion === 'spin' ? frame.spin : undefined)
      })
    })
    return off
  }, [])

  /*
   * 补一次「会话已经开起来了」的事实核对。
   *
   * 为什么必需：主进程是**先** open(会话) 建出这个窗口、**紧接着**才把 started
   * 广播给所有窗口 —— 而本窗口那一刻才刚创建，上面那个 useEffect 的订阅晚于广播，
   * 于是 started 永远收不到，ready 恒为 false。正常情况看不出来（提示文字被原生
   * 子窗口整个盖住），但子窗口一没铺满，用户看到的就是「大半黑屏 + 一行
   * 正在启动投屏…」。所以挂载时直接问一次会话列表：里面还有这台设备，会话就是活的。
   */
  useEffect(() => {
    if (serial === '' || !window.api?.mirror) return
    let alive = true
    void (async () => {
      try {
        const listed = await window.api.mirror.list()
        if (!alive) return
        if (listed.ok && listed.data.some((item) => item.serial === serial)) setReady(true)
      } catch {
        // 列不出会话不该影响投屏：窗口的生命周期本来由主进程管
      }
    })()
    return () => {
      alive = false
    }
  }, [serial])

  /*
   * 重置窗口大小。
   *
   * 失败静默：这个动作没有"失败态"可言 —— 窗口不在时主进程那边是空操作。
   * 给用户弹一条错误反而会让他以为投屏坏了。
   */
  const resetSize = useCallback(async () => {
    if (serial === '') return
    await window.api.mirror.resetSize({ serial })
  }, [serial])

  /*
   * 切换横竖屏。
   *
   * 失败要**说出来**（与 resetSize 相反）：resetSize 失败时窗口什么都不变，
   * 用户自己就能看出来；而转屏失败的表现是「点了没反应」，不给原因的话
   * 用户只会以为是按钮坏了。错误文案沿用既有错误码（设备掉线 / 没 adb）。
   */
  const rotate = useCallback(async () => {
    if (serial === '' || rotating) return
    setRotating(true)
    try {
      /*
       * 先通知投屏窗口盖上冻帧并藏起画面，再发 adb。
       * 顺序反了的话，scrcpy 会先把画面缩成半截，用户看到的是缩一下再切窗。
       */
      const armed = await window.api.mirror.prepareRotation({ serial })
      const result = await window.api.device.rotate({ serial })
      if (!result.ok) {
        if (armed.ok) await window.api.mirror.cancelRotation({ serial })
        setNotice(errorText(result.error))
      } else {
        setNotice('')
      }
    } finally {
      setRotating(false)
    }
  }, [serial, rotating])

  const press = useCallback(async (key: DeviceKey) => {
    if (serial === '' || busyKey !== null) return
    setBusyKey(key)
    try {
      const result = await window.api.device.pressKey({ serial, key })
      if (!result.ok) setNotice(errorText(result.error))
    } finally {
      setBusyKey(null)
    }
  }, [serial, busyKey])

  return (
    <div className="flex h-screen flex-col bg-[#F7F8FA]">
      {/*
        顶栏：拖动区 + 关闭按钮。
        窗口是 frame:false —— 没有系统标题栏，用户唯一的「拖走/关掉」入口就在这里。
        双击最大化由系统接管（app-region: drag 区域）。
      */}
      <header
        className="flex h-9 shrink-0 items-stretch gap-2 border-b border-neutral-300 bg-[#F7F8FA] pl-3"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        {/*
          * items-stretch 而不是 items-center —— 这一条同时解决两件事：
          *
          * ① 右上角三个按钮必须撑满顶栏高度。用 items-center 时，那个
          *    「ml-auto」的容器高度由内容决定，里面的 WindowControls 虽然写了
          *    h-full，100% 也只是撑到内容高度 —— 三个按钮于是变成顶栏中间
          *    一撮悬空的小方块。主应用顶栏用的就是 items-stretch（见 App.tsx），
          *    这里照抄，两处观感才一致。
          * ② 颜色与主应用一致（浅底 + neutral-300 分隔线），不再是深色条。
          *
          * 文字另包一层 items-center：拉伸是给按钮容器的，文字本身仍要垂直居中。
          */}
        <span className="flex min-w-0 items-center gap-2">
        <span className="truncate text-xs text-neutral-900">{t('mirror.running')}</span>
        {serial !== '' && (
          /*
           * 显示**设备名**而不是完整序列号。
           *
           * 序列号对用户没有意义（9N9CN2G0012A3P 这种谁也记不住），
           * 而型号（DJI RC PLUS 2）一眼就知道是哪台机器 —— 与设备栏、
           * 日志行用的是同一套 deviceLabel 口径，三处显示的永远是同一个名字。
           *
           * 完整序列号放进 title：需要区分两台同型号设备时，悬停就能看到；
           * 而主界面上不再被一串十六进制噪声占掉。
           */
          <span className="truncate text-[11px] text-neutral-500" title={serial}>
            {deviceLabel({ serial, model })}
          </span>
        )}
        </span>
        <span
          className="ml-auto flex items-stretch"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {/*
            * 重置窗口大小。
            *
            * 用户拉大/缩小窗口后，画面按宽高比居中并留黑边（那是他自己的选择）；
            * 拉乱了想恢复时，没有这个按钮就只能关掉重开 —— 而重开要等 6~8 秒
            * scrcpy 重建窗口，代价明显。
            *
            * 放在三个窗口按钮**左侧**并留一条分隔线：它们是不同性质的操作
            * （重置内容布局 vs 控制系统窗口），混在一排会让误点变成"把窗口弄没了"。
            */}
          <button
            type="button"
            tabIndex={-1}
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            onClick={() => { void resetSize() }}
            disabled={serial === ''}
            title={t('mirror.resetSize')}
            aria-label={t('mirror.resetSize')}
            className={
              'flex w-10 items-center justify-center border-r border-neutral-300 text-neutral-600 hover:bg-neutral-200 hover:text-neutral-900' +
              (serial === '' ? ' cursor-not-allowed opacity-40' : '')
            }
          >
            {/*
              * 与三个窗口按钮同尺寸（w-10 + h-3.5 图标）。
              * 第一版用了更小的图标，在 1455 宽的窗口里几乎看不见 ——
              * 一排按钮里"有一个明显比别的小"本身就是缺陷。
              */}
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <WindowControls />
        </span>
      </header>

      {/*
        主体：左画面、右按键。
        顺序必须与 electron/mirror/window.ts 的 contentRect 一致（那边算的是
        「画面矩形 = 整个客户区减去右侧 SIDEBAR_WIDTH」）；两边各写一份却不一致时，
        表现是「画面压住了按键」或「按键与画面之间一条黑缝」，很难一眼看出原因。
      */}
      <div className="flex min-h-0 flex-1">
        {/*
          画面区：**空容器**。
          主进程会把 scrcpy 的原生窗口 SetParent 到这块矩形的上方。
          这里只放「还没就绪」的提示 —— 提示文字在嵌入完成前可见，
          嵌入完成后会被原生窗口完全盖住（所以不需要额外隐藏逻辑）。
        */}
        {/*
          * 画面区保持深色：它是一块**视频画布**，scrcpy 按宽高比居中后
          * 上下/左右会留出真正的留白（letterbox）。浅色留白会让画面像
          * 「贴在一张白纸上」，深色才是视频播放器该有的样子。
          * 顶栏与侧栏跟主应用统一，这一块刻意不跟 —— 理由是用途不同，不是遗漏。
          */}
        <div className="relative min-w-0 flex-1 overflow-hidden bg-neutral-900">
          {/*
            * 冻结帧：拖拽期间视频子窗口被隐藏，这块地方会露出黑底 + 下面那行提示。
            * 主进程在隐藏**之前**抓了一帧真实画面，这里铺上去。
            *
             * 拖顶栏用 object-contain：与 fitRect 留黑边一致。
             * 转屏另加一层模糊底；清晰帧保持原比例，或在全屏时按 CSS 旋到新 fitRect。
             */}
          {dragFrame !== '' && (frameMotion === 'still' || frameMotion === 'spin') && (
            /*
             * 模糊底只作气氛，不承担形状。清晰帧不再用 object-cover
             * 把竖图硬撑满横屏。
             */
            <img
              src={dragFrame}
              alt=""
              aria-hidden="true"
              className="mirror-frame-blur pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-50 blur-2xl"
            />
          )}
          {dragFrame !== '' && frameMotion === 'spin' && spin !== undefined && (
            <img
              src={dragFrame}
              alt=""
              aria-hidden="true"
              className="mirror-frame-sharp pointer-events-none absolute will-change-transform"
              style={{
                left: spin.from.x,
                top: spin.from.y,
                width: spin.from.width,
                height: spin.from.height,
                transformOrigin: 'center center',
                ['--mirror-spin' as string]: `translate(${spin.dx}px, ${spin.dy}px) rotate(${spin.degrees}deg) scale(${spin.scale})`,
                animation: `mirror-spin ${spin.durationMs}ms cubic-bezier(0.16, 1, 0.3, 1) both`,
              }}
            />
          )}
          {dragFrame !== '' && frameMotion !== 'spin' && (
            <img
              src={dragFrame}
              alt=""
              aria-hidden="true"
              className="mirror-frame-sharp pointer-events-none absolute inset-0 h-full w-full object-contain"
            />
          )}
          {/*
            * 提示文字只在没冻结时显示：冻结帧已经把这块地方盖住了，但
            * object-contain 的留黑边区域盖不严 —— 文字会从黑边里透出来。
            */}
          {dragFrame === '' && (
            <p className="absolute inset-x-0 top-1/2 -translate-y-1/2 px-6 text-center text-xs leading-relaxed text-neutral-500">
              {notice !== '' ? notice : ready ? t('mirror.waiting') : t('mirror.opening')}
            </p>
          )}
        </div>
        <MirrorSidebar
          onPress={(key) => { void press(key) }}
          busyKey={busyKey}
          disabled={serial === ''}
          onRotate={() => { void rotate() }}
          rotating={rotating}
        />
      </div>
      {notice !== '' && (
        <div className="shrink-0 border-t border-amber-700 bg-amber-900/40 px-3 py-1.5 text-[11px] leading-snug text-amber-200">
          {tf('mirror.embedFailed', { reason: notice })}
        </div>
      )}
    </div>
  )
}
