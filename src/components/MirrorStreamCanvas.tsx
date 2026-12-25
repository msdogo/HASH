import { useEffect, useRef, useState } from 'react'

export interface MirrorStreamCanvasProps {
  streamUrl: string
  initialWidth?: number
  initialHeight?: number
  rotating?: boolean
  onFirstFrame?: () => void
  onError?: (message: string) => void
}

const FLAG_CONFIG = 0x01
const FLAG_KEYFRAME = 0x02

// Android MotionEvent actions
const AMOTION_EVENT_ACTION_DOWN = 0
const AMOTION_EVENT_ACTION_UP = 1
const AMOTION_EVENT_ACTION_MOVE = 2
const AMOTION_EVENT_BUTTON_PRIMARY = 1

// scrcpy POINTER_ID_GENERIC_FINGER = -2 (0xFFFFFFFFFFFFFFFE)
const POINTER_ID_FINGER = BigInt('0xfffffffffffffffe')

// scrcpy control message types
const MSG_INJECT_KEYCODE = 0
const MSG_INJECT_TEXT = 1
const MSG_INJECT_TOUCH_EVENT = 2
const MSG_INJECT_SCROLL_EVENT = 3
const MSG_BACK_OR_SCREEN_ON = 4
const MSG_SET_CLIPBOARD = 9

// Android KeyEvent keycodes for common navigation & editing keys
const KEYCODE_MAP: Record<string, number> = {
  Enter: 66,
  Backspace: 67,
  Tab: 61,
  Escape: 111,
  Delete: 112,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
  ' ': 62,
}

const AMETA_SHIFT_ON = 0x01
const AMETA_ALT_ON = 0x02
const AMETA_CTRL_ON = 0x1000
const AKEYCODE_A = 29
const AKEYCODE_C = 31
const AKEYCODE_V = 50
const AKEYCODE_X = 52
const AKEYCODE_Z = 54

function hex2(byte: number): string {
  return byte.toString(16).padStart(2, '0')
}

/** 拆分 Annex-B 字节流中的所有 NAL 单元（去掉 00 00 01 / 00 00 00 01 起始码）。 */
function splitAnnexBNalus(data: Uint8Array): Uint8Array[] {
  const starts: Array<{ startCodePos: number; naluPos: number }> = []
  let i = 0
  while (i + 2 < data.length) {
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) {
        starts.push({ startCodePos: i, naluPos: i + 3 })
        i += 3
        continue
      }
      if (i + 3 < data.length && data[i + 2] === 0 && data[i + 3] === 1) {
        starts.push({ startCodePos: i, naluPos: i + 4 })
        i += 4
        continue
      }
    }
    i += 1
  }
  const nalus: Uint8Array[] = []
  for (let idx = 0; idx < starts.length; idx++) {
    const start = starts[idx].naluPos
    const end = idx + 1 < starts.length ? starts[idx + 1].startCodePos : data.length
    if (end > start) {
      nalus.push(data.subarray(start, end))
    }
  }
  return nalus
}

/** 从 SPS/PPS 构造标准 AVCDecoderConfigurationRecord (avcC)，兼容 macOS VideoToolbox (WKWebView) 与 Chromium。 */
function buildAvcConfig(annexBConfig: Uint8Array): { codec: string; description: Uint8Array } | null {
  const nalus = splitAnnexBNalus(annexBConfig)
  const spsList: Uint8Array[] = []
  const ppsList: Uint8Array[] = []
  for (const nalu of nalus) {
    const nalType = nalu[0] & 0x1f
    if (nalType === 7 && nalu.length >= 4) spsList.push(nalu)
    else if (nalType === 8 && nalu.length >= 1) ppsList.push(nalu)
  }
  if (spsList.length === 0 || ppsList.length === 0) return null
  const sps0 = spsList[0]
  const codec = `avc1.${hex2(sps0[1])}${hex2(sps0[2])}${hex2(sps0[3])}`

  let totalLen = 6 + 1
  for (const s of spsList) totalLen += 2 + s.length
  for (const p of ppsList) totalLen += 2 + p.length

  const avcC = new Uint8Array(totalLen)
  let off = 0
  avcC[off++] = 1 // configurationVersion
  avcC[off++] = sps0[1] // AVCProfileIndication
  avcC[off++] = sps0[2] // profile_compatibility
  avcC[off++] = sps0[3] // AVCLevelIndication
  avcC[off++] = 0xff // 4-byte NALU length prefix (lengthSizeMinusOne = 3)
  avcC[off++] = 0xe0 | (spsList.length & 0x1f)
  for (const s of spsList) {
    avcC[off++] = (s.length >> 8) & 0xff
    avcC[off++] = s.length & 0xff
    avcC.set(s, off)
    off += s.length
  }
  avcC[off++] = ppsList.length & 0xff
  for (const p of ppsList) {
    avcC[off++] = (p.length >> 8) & 0xff
    avcC[off++] = p.length & 0xff
    avcC.set(p, off)
    off += p.length
  }
  return { codec, description: avcC }
}

/** 将 Annex-B 视频帧转换为 4 字节大端长度前缀的 AVCC 格式（供 VideoDecoder 使用）。 */
function annexBToAvcc(data: Uint8Array): Uint8Array {
  const nalus = splitAnnexBNalus(data)
  let total = 0
  for (const n of nalus) total += 4 + n.length
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  let off = 0
  for (const n of nalus) {
    view.setUint32(off, n.length, false)
    off += 4
    out.set(n, off)
    off += n.length
  }
  return out
}

function encodeTouchEvent(
  action: number,
  x: number,
  y: number,
  screenW: number,
  screenH: number,
  pressed: boolean,
): Uint8Array {
  const buf = new ArrayBuffer(32)
  const view = new DataView(buf)
  view.setUint8(0, MSG_INJECT_TOUCH_EVENT)
  view.setUint8(1, action)
  view.setBigUint64(2, POINTER_ID_FINGER, false)
  view.setInt32(10, Math.max(0, Math.min(screenW - 1, Math.round(x))), false)
  view.setInt32(14, Math.max(0, Math.min(screenH - 1, Math.round(y))), false)
  view.setUint16(18, screenW, false)
  view.setUint16(20, screenH, false)
  view.setUint16(22, pressed ? 0xffff : 0x0000, false)
  view.setUint32(24, AMOTION_EVENT_BUTTON_PRIMARY, false)
  view.setUint32(28, pressed ? AMOTION_EVENT_BUTTON_PRIMARY : 0, false)
  return new Uint8Array(buf)
}

function encodeScrollEvent(
  x: number,
  y: number,
  screenW: number,
  screenH: number,
  hscroll: number,
  vscroll: number,
): Uint8Array {
  const buf = new ArrayBuffer(21)
  const view = new DataView(buf)
  const clampI16 = (v: number): number => {
    const clamped = Math.max(-1, Math.min(1, v))
    return Math.round(clamped * 0x7fff)
  }
  view.setUint8(0, MSG_INJECT_SCROLL_EVENT)
  view.setInt32(1, Math.max(0, Math.min(screenW - 1, Math.round(x))), false)
  view.setInt32(5, Math.max(0, Math.min(screenH - 1, Math.round(y))), false)
  view.setUint16(9, screenW, false)
  view.setUint16(11, screenH, false)
  view.setInt16(13, clampI16(hscroll), false)
  view.setInt16(15, clampI16(vscroll), false)
  view.setInt32(17, 0, false)
  return new Uint8Array(buf)
}

function encodeKeycodeEvent(action: number, keycode: number, metastate = 0): Uint8Array {
  const buf = new ArrayBuffer(14)
  const view = new DataView(buf)
  view.setUint8(0, MSG_INJECT_KEYCODE)
  view.setUint8(1, action)
  view.setUint32(2, keycode, false)
  view.setUint32(6, 0, false)
  view.setUint32(10, metastate, false)
  return new Uint8Array(buf)
}

function encodeTextEvent(text: string): Uint8Array {
  const encoded = new TextEncoder().encode(text)
  const buf = new ArrayBuffer(5 + encoded.length)
  const view = new DataView(buf)
  view.setUint8(0, MSG_INJECT_TEXT)
  view.setUint32(1, encoded.length, false)
  new Uint8Array(buf, 5).set(encoded)
  return new Uint8Array(buf)
}

function encodeSetClipboard(text: string, paste: boolean, seq: bigint): Uint8Array {
  const encoded = new TextEncoder().encode(text)
  const buf = new ArrayBuffer(14 + encoded.length)
  const view = new DataView(buf)
  view.setUint8(0, MSG_SET_CLIPBOARD)
  view.setBigUint64(1, seq, false)
  view.setUint8(9, paste ? 1 : 0)
  view.setUint32(10, encoded.length, false)
  new Uint8Array(buf, 14).set(encoded)
  return new Uint8Array(buf)
}

export function MirrorStreamCanvas({
  streamUrl,
  initialWidth = 0,
  initialHeight = 0,
  rotating = false,
  onFirstFrame,
  onError,
}: MirrorStreamCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const imeInputRef = useRef<HTMLInputElement | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const videoSizeRef = useRef<{ width: number; height: number }>({
    width: initialWidth,
    height: initialHeight,
  })
  const [videoSize, setVideoSize] = useState<{ width: number; height: number }>({
    width: initialWidth,
    height: initialHeight,
  })
  const [boxSize, setBoxSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [imePos, setImePos] = useState<{ x: number; y: number }>({ x: 24, y: 24 })
  const [transitioning, setTransitioning] = useState(false)
  const transitionTimerRef = useRef<number | null>(null)
  const pendingOrientationRef = useRef<'portrait' | 'landscape' | null>(null)
  const pointerDownRef = useRef(false)
  const composingRef = useRef(false)
  const clipboardSeqRef = useRef(1n)
  const firstFrameFiredRef = useRef(false)
  const onFirstFrameRef = useRef(onFirstFrame)
  const onErrorRef = useRef(onError)
  onFirstFrameRef.current = onFirstFrame
  onErrorRef.current = onError

  const endTransition = () => {
    if (transitionTimerRef.current !== null) {
      window.clearTimeout(transitionTimerRef.current)
      transitionTimerRef.current = null
    }
    pendingOrientationRef.current = null
    setTransitioning(false)
  }

  const startTransition = (maxMs: number, expectedOrientation?: 'portrait' | 'landscape') => {
    if (expectedOrientation !== undefined) {
      pendingOrientationRef.current = expectedOrientation
    }
    setTransitioning(true)
    if (transitionTimerRef.current !== null) {
      window.clearTimeout(transitionTimerRef.current)
    }
    transitionTimerRef.current = window.setTimeout(() => {
      transitionTimerRef.current = null
      pendingOrientationRef.current = null
      setTransitioning(false)
    }, maxMs)
  }

  useEffect(() => {
    if (rotating) {
      startTransition(550)
    }
  }, [rotating])

  useEffect(() => {
    return () => {
      if (transitionTimerRef.current !== null) {
        window.clearTimeout(transitionTimerRef.current)
        transitionTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    imeInputRef.current?.focus({ preventScroll: true })
    const onWinFocus = () => {
      const active = document.activeElement
      if (active === null || active === document.body) {
        imeInputRef.current?.focus({ preventScroll: true })
      }
    }
    window.addEventListener('focus', onWinFocus)
    return () => window.removeEventListener('focus', onWinFocus)
  }, [])

  useEffect(() => {
    const el = containerRef.current
    if (el === null) return
    const update = () => {
      setBoxSize({ width: el.clientWidth, height: el.clientHeight })
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (typeof VideoDecoder === 'undefined') {
      onErrorRef.current?.('当前 WebView 不支持 WebCodecs VideoDecoder')
      return
    }

    let closed = false
    let ws: WebSocket | null = null
    let decoder: VideoDecoder | null = null
    let latestAvcConfig: { codec: string; description: Uint8Array } | null = null
    let needKeyframe = true
    let reconnectTimer: number | null = null

    const configureDecoder = (cfg: { codec: string; description: Uint8Array }) => {
      if (decoder !== null && decoder.state !== 'closed') {
        try {
          decoder.close()
        } catch {
          // ignore
        }
      }
      decoder = new VideoDecoder({
        output: (frame: VideoFrame) => {
          if (closed) {
            frame.close()
            return
          }
          const w = frame.displayWidth || frame.codedWidth
          const h = frame.displayHeight || frame.codedHeight
          const canvas = canvasRef.current
          if (canvas !== null && w > 0 && h > 0) {
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w
              canvas.height = h
            }
            const frameOrientation: 'portrait' | 'landscape' = h >= w ? 'portrait' : 'landscape'
            if (videoSizeRef.current.width !== w || videoSizeRef.current.height !== h) {
              videoSizeRef.current = { width: w, height: h }
              setVideoSize({ width: w, height: h })
            }
            if (
              pendingOrientationRef.current !== null &&
              pendingOrientationRef.current === frameOrientation
            ) {
              // 新朝向首帧已解码：等 280ms 窗口平滑形变落定后再柔和淡入新画面，杜绝中途拉扯定格感
              pendingOrientationRef.current = null
              if (transitionTimerRef.current !== null) {
                window.clearTimeout(transitionTimerRef.current)
              }
              transitionTimerRef.current = window.setTimeout(() => {
                endTransition()
              }, 290)
            }
            const ctx = canvas.getContext('2d')
            if (ctx !== null) {
              ctx.drawImage(frame, 0, 0, w, h)
            }
            if (!firstFrameFiredRef.current) {
              firstFrameFiredRef.current = true
              onFirstFrameRef.current?.()
            }
          }
          frame.close()
        },
        error: (err: DOMException) => {
          needKeyframe = true
          if (!closed) {
            console.warn('[mirror-stream] VideoDecoder error:', err.message)
          }
        },
      })
      decoder.configure({
        codec: cfg.codec,
        description: cfg.description as Uint8Array<ArrayBuffer>,
        optimizeForLatency: true,
      })
      needKeyframe = true
    }

    const connect = () => {
      if (closed) return
      ws = new WebSocket(streamUrl)
      ws.binaryType = 'arraybuffer'
      wsRef.current = ws

      ws.onmessage = (event: MessageEvent) => {
        if (closed) return
        if (typeof event.data === 'string') {
          try {
            const msg = JSON.parse(event.data) as { type?: string; width?: number; height?: number }
            if (msg.type === 'meta' && msg.width && msg.height) {
              const prev = videoSizeRef.current
              const flipped =
                prev.width > 0 &&
                prev.height > 0 &&
                (prev.height >= prev.width) !== (msg.height >= msg.width)
              if (flipped) {
                const nextOrient: 'portrait' | 'landscape' =
                  msg.height >= msg.width ? 'portrait' : 'landscape'
                startTransition(480, nextOrient)
              }
              videoSizeRef.current = { width: msg.width, height: msg.height }
              setVideoSize({ width: msg.width, height: msg.height })
            }
          } catch {
            // ignore malformed json
          }
          return
        }

        const buf = new Uint8Array(event.data as ArrayBuffer)
        if (buf.length <= 9) return
        const flags = buf[0]
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
        const ptsUs = Number(view.getBigUint64(1, false))
        const payload = buf.subarray(9)

        const isConfig = (flags & FLAG_CONFIG) !== 0
        const isKey = (flags & FLAG_KEYFRAME) !== 0

        if (isConfig) {
          const parsed = buildAvcConfig(payload)
          if (parsed !== null) {
            latestAvcConfig = parsed
            configureDecoder(parsed)
          }
          return
        }

        if (decoder === null || decoder.state !== 'configured') {
          if (latestAvcConfig !== null) {
            configureDecoder(latestAvcConfig)
          } else {
            return
          }
        }

        if (needKeyframe && !isKey) {
          return
        }

        // 避免解码队列积压导致延迟攀升：仅在积压严重时丢弃非关键帧
        if (decoder !== null && decoder.decodeQueueSize > 8 && !isKey) {
          return
        }

        const avcc = annexBToAvcc(payload)
        if (avcc.length === 0) return

        try {
          decoder?.decode(
            new EncodedVideoChunk({
              type: isKey ? 'key' : 'delta',
              timestamp: ptsUs,
              data: avcc as Uint8Array<ArrayBuffer>,
            }),
          )
          if (isKey) {
            needKeyframe = false
          }
        } catch {
          needKeyframe = true
        }
      }

      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 300)
        }
      }

      ws.onerror = () => {
        ws?.close()
      }
    }

    connect()

    return () => {
      closed = true
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer)
      if (ws !== null) {
        ws.onclose = null
        ws.onerror = null
        ws.onmessage = null
        ws.close()
      }
      wsRef.current = null
      if (decoder !== null && decoder.state !== 'closed') {
        try {
          decoder.close()
        } catch {
          // ignore
        }
      }
    }
  }, [streamUrl])

  const sendControl = (bytes: Uint8Array) => {
    const ws = wsRef.current
    if (ws !== null && ws.readyState === WebSocket.OPEN) {
      ws.send(bytes as Uint8Array<ArrayBuffer>)
    }
  }

  /**
   * 文本注入：纯可见 ASCII 走低开销的 INJECT_TEXT；
   * 含中文 / 全角标点 / Emoji 等非 ASCII 字符时走 SET_CLIPBOARD(paste=true)
   * （Android KeyCharacterMap 不支持直接注入 CJK 字符，剪贴板粘贴是全机型兼容方案）。
   */
  const sendTextOrClipboard = (text: string) => {
    if (text === '') return
    if (/^[\x20-\x7e]+$/.test(text)) {
      sendControl(encodeTextEvent(text))
    } else {
      const seq = clipboardSeqRef.current++
      sendControl(encodeSetClipboard(text, true, seq))
    }
  }

  const focusImeAt = (clientX?: number, clientY?: number) => {
    const box = containerRef.current?.getBoundingClientRect()
    if (box !== undefined && clientX !== undefined && clientY !== undefined) {
      const x = Math.max(8, Math.min(box.width - 8, clientX - box.left))
      const y = Math.max(8, Math.min(box.height - 8, clientY - box.top))
      setImePos({ x, y })
    }
    imeInputRef.current?.focus({ preventScroll: true })
  }

  const mapPoint = (clientX: number, clientY: number): { x: number; y: number; w: number; h: number } | null => {
    const canvas = canvasRef.current
    const { width: w, height: h } = videoSizeRef.current
    if (canvas === null || w <= 0 || h <= 0) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const x = ((clientX - rect.left) / rect.width) * w
    const y = ((clientY - rect.top) / rect.height) * h
    return { x, y, w, h }
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    focusImeAt(e.clientX, e.clientY)
    if (e.button === 2) {
      e.preventDefault()
      sendControl(new Uint8Array([MSG_BACK_OR_SCREEN_ON, 0]))
      return
    }
    if (e.button !== 0) return
    const pt = mapPoint(e.clientX, e.clientY)
    if (pt === null) return
    e.currentTarget.setPointerCapture(e.pointerId)
    pointerDownRef.current = true
    sendControl(encodeTouchEvent(AMOTION_EVENT_ACTION_DOWN, pt.x, pt.y, pt.w, pt.h, true))
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pointerDownRef.current) return
    const pt = mapPoint(e.clientX, e.clientY)
    if (pt === null) return
    sendControl(encodeTouchEvent(AMOTION_EVENT_ACTION_MOVE, pt.x, pt.y, pt.w, pt.h, true))
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button === 2) {
      e.preventDefault()
      sendControl(new Uint8Array([MSG_BACK_OR_SCREEN_ON, 1]))
      return
    }
    if (!pointerDownRef.current) return
    pointerDownRef.current = false
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const pt = mapPoint(e.clientX, e.clientY)
    if (pt === null) return
    sendControl(encodeTouchEvent(AMOTION_EVENT_ACTION_UP, pt.x, pt.y, pt.w, pt.h, false))
  }

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const pt = mapPoint(e.clientX, e.clientY)
    if (pt === null) return
    const hscroll = -e.deltaX / 120
    const vscroll = -e.deltaY / 120
    sendControl(encodeScrollEvent(pt.x, pt.y, pt.w, pt.h, hscroll, vscroll))
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // 中文/日文等 IME 组字期间把键盘事件完全让给系统输入法（含退格/回车/方向键选词）
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return

    const mod = e.metaKey || e.ctrlKey
    if (mod) {
      const lower = e.key.toLowerCase()
      if (lower === 'v') {
        // 交由 onPaste 读取系统剪贴板并同步粘贴
        return
      }
      const shortcutMap: Record<string, number> = {
        a: AKEYCODE_A,
        c: AKEYCODE_C,
        x: AKEYCODE_X,
        z: AKEYCODE_Z,
      }
      const code = shortcutMap[lower]
      if (code !== undefined) {
        e.preventDefault()
        sendControl(encodeKeycodeEvent(0, code, AMETA_CTRL_ON))
        sendControl(encodeKeycodeEvent(1, code, AMETA_CTRL_ON))
        return
      }
    }

    const mapped = KEYCODE_MAP[e.key]
    if (mapped !== undefined) {
      e.preventDefault()
      let meta = 0
      if (e.shiftKey) meta |= AMETA_SHIFT_ON
      if (e.altKey) meta |= AMETA_ALT_ON
      if (e.ctrlKey) meta |= AMETA_CTRL_ON
      sendControl(encodeKeycodeEvent(0, mapped, meta))
      sendControl(encodeKeycodeEvent(1, mapped, meta))
    }
  }

  const handleInput = (e: React.FormEvent<HTMLInputElement>) => {
    if (composingRef.current) return
    const input = e.currentTarget
    const val = input.value
    if (val !== '') {
      input.value = ''
      sendTextOrClipboard(val)
    }
  }

  const handleCompositionStart = () => {
    composingRef.current = true
  }

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false
    const input = e.currentTarget
    const committed = e.data !== '' ? e.data : input.value
    input.value = ''
    if (committed !== '') {
      sendTextOrClipboard(committed)
    }
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text/plain')
    if (text !== '') {
      e.preventDefault()
      e.currentTarget.value = ''
      const seq = clipboardSeqRef.current++
      sendControl(encodeSetClipboard(text, true, seq))
    }
  }

  // 仅在受限时长的 transitioning 期间隐藏实景画布，绝不因朝向不匹配永久遮挡画面
  const hideLiveCanvas = transitioning

  const canvasStyle: React.CSSProperties | undefined = (() => {
    if (videoSize.width <= 0 || videoSize.height <= 0 || boxSize.width <= 0 || boxSize.height <= 0) {
      return undefined
    }
    const scale = Math.min(boxSize.width / videoSize.width, boxSize.height / videoSize.height)
    const w = Math.max(1, Math.round(videoSize.width * scale))
    const h = Math.max(1, Math.round(videoSize.height * scale))
    // 窗口已被锁比例到误差 ≤ 2px 内时直接铺满，杜绝 1px 取整黑边
    if (Math.abs(boxSize.width - w) <= 2 && Math.abs(boxSize.height - h) <= 2) {
      return { width: '100%', height: '100%' }
    }
    return {
      width: `${w}px`,
      height: `${h}px`,
    }
  })()

  return (
    <div
      ref={containerRef}
      onClick={() => focusImeAt()}
      className="relative flex h-full w-full items-center justify-center overflow-hidden bg-neutral-950 outline-none select-none"
    >
      {/* 透明 IME 代理输入框：让 macOS 原生拼音/五笔/双拼输入法正常激活并把候选框定位在点击处 */}
      <input
        ref={imeInputRef}
        type="text"
        aria-label="设备键盘输入"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onKeyDown={handleKeyDown}
        onInput={handleInput}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onPaste={handlePaste}
        style={{ left: `${imePos.x}px`, top: `${imePos.y}px` }}
        className="pointer-events-none absolute h-px w-px border-0 bg-transparent p-0 text-transparent opacity-0 caret-transparent outline-none"
      />
      {/* 固定深空灰磨砂玻璃过渡蒙版（不截取应用画面，纯净统一质感） */}
      <div
        aria-hidden="true"
        className={
          'pointer-events-none absolute inset-0 z-20 transition-opacity duration-300 ease-out ' +
          (hideLiveCanvas ? 'opacity-100' : 'opacity-0')
        }
        style={{
          background:
            'radial-gradient(120% 90% at 20% 10%, rgba(255,255,255,0.11) 0%, rgba(255,255,255,0.03) 42%, rgba(16,19,24,0.92) 100%), linear-gradient(145deg, rgba(32,37,45,0.94), rgba(18,21,26,0.96))',
          backdropFilter: 'blur(20px) saturate(140%)',
          WebkitBackdropFilter: 'blur(20px) saturate(140%)',
          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.10)',
        }}
      />
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onWheel={handleWheel}
        onContextMenu={(e) => e.preventDefault()}
        style={canvasStyle}
        className={
          'relative z-10 block cursor-pointer touch-none bg-black transition-opacity duration-300 ease-out ' +
          (hideLiveCanvas ? 'opacity-0' : 'opacity-100')
        }
      />
    </div>
  )
}
