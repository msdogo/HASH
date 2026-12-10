import type { ChildProcess } from 'node:child_process'
import { spawnTracked, killTree, untrackChild } from '../adb/children'

/**
 * scrcpy 进程的真实实现。
 *
 * ===== 为什么单独一层 =====
 * service.ts 只负责「会话表与生命周期编排」，它需要能在纯 node 测试里跑（假 spawn）；
 * 真正碰 child_process 的部分收在这里，与 capture/recorder.ts 同一分层手法。
 */

/**
 * 跑一次 `scrcpy --version` 取版本号。
 *
 * 用 spawnTracked 而不是裸 spawn：这条命令同样会拉起一个子进程，
 * 而退出瞬间冒出来的子进程正是 children.ts 的闸门要消灭的东西。
 *
 * @returns 成功给出解析后的版本号；起不来或认不出都算失败。
 */
export async function probeScrcpyVersion(
  exePath: string,
  timeoutMs = 5_000,
): Promise<{ ok: true; version: string } | { ok: false }> {
  const child = spawnTracked(exePath, ['--version'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (child === null) return { ok: false }
  return await new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (result: { ok: true; version: string } | { ok: false }): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      // 超时按失败处理，并把进程收掉（否则一个卡住的 scrcpy 会陪到下个版本）
      void killTree(child as ChildProcess)
      finish({ ok: false })
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
    child.on('error', () => { finish({ ok: false }) })
    child.on('close', (code) => {
      if (code !== 0) return finish({ ok: false })
      const version = parseVersion(out)
      finish(version === null ? { ok: false } : { ok: true, version })
    })
  })
}

/** 从 `scrcpy --version` 的输出里取版本号；认不出返回 null。 */
function parseVersion(output: string): string | null {
  const m = /scrcpy\s+(\d+\.\d+(?:\.\d+)?)/i.exec(output)
  return m === null ? null : m[1]
}

/**
 * scrcpy 子进程的环境变量。
 *
 * Windows 上一次鼠标点击还会被 SDL 再模拟成一次触摸。scrcpy 两条都注入，
 * 点一个图标时另一个位置也会被点到。只关这一条。
 *
 * 不能同时关 SDL_TOUCH_MOUSE_EVENTS：很多点击在 Windows 上只以触摸消息进来，
 * 靠它才变成鼠标事件并更新窗口焦点。关掉之后焦点不再跟着光标，点哪里都不稳。
 */
export function scrcpyProcessEnv(
  adbPath: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...base,
    ADB: adbPath,
    SDL_MOUSE_TOUCH_EVENTS: '0',
  }
}

export interface StartScrcpyDeps {
  /** scrcpy.exe 绝对路径。 */
  scrcpyPath: string
  /**
   * 内置 adb 的**绝对路径**（Windows 原生形式）。
   *
   * spike 实测（docs/superpowers/spike/scrcpy-embed-result.md 第六节）：
   * 传给 scrcpy 的 ADB 必须是 `C:\\...\\adb.exe` 这种形式，
   * MSYS 风格（`/e/AI/...`）会让它报 CreateProcessW() error 2 ——
   * 它直接交给 Win32 API，不做任何路径转换。
   */
  adbPath: string
  args: readonly string[]
}

/** 子进程句柄（service 只需要这三件事）。 */
export interface ScrcpyHandle {
  pid: number | undefined
  /** 进程退出或起不来时回调；只会触发一次。 */
  onExit: (callback: (code: number | null) => void) => void
  /** 终结整棵进程树并**等到真死**。 */
  kill: () => Promise<void>
  /** 拿到的 stderr 片段（用于 classifyScrcpyFailure）。 */
  stderrSoFar: () => string
}

/**
 * 起一个 scrcpy 进程。
 *
 * @returns 句柄；子进程闸门已关闭（应用正在退出）时返回 null。
 */
export function startScrcpy(deps: StartScrcpyDeps): ScrcpyHandle | null {
  const env = scrcpyProcessEnv(deps.adbPath)
  const child = spawnTracked(deps.scrcpyPath, deps.args, {
    env,
    windowsHide: true,
    /*
     * 独立进程组：超时/取消时能整组终结。
     * Windows 上 detached 无意义（走 taskkill /T），POSIX 上必须有。
     */
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  if (child === null) return null

  let settled = false
  let stderr = ''
  const callbacks: Array<(code: number | null) => void> = []

  /*
   * stderr **必须消费**。
   *
   * 不读会让管道填满，scrcpy 反而卡死 —— 与 capture/recorder.ts 同一条教训。
   * 同时把片段留下：启动失败时 classifyScrcpyFailure 靠它区分
   * 「认不出设备」与「adb 起不来」，两种给用户的修法完全不同。
   */
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
    // 只留尾巴：启动期的错误在头几 KB 内，剩下的没有诊断价值
    if (stderr.length > 8192) stderr = stderr.slice(-8192)
  })

  const settle = (code: number | null): void => {
    if (settled) return
    settled = true
    /*
     * 从全局跟踪集合里摘掉。
     *
     * children.ts 的约定是「谁 spawn 谁负责在唯一出口摘登记」——
     * 不摘的话这个已死的 child 会永远留在 live 集合里：
     * 退出时 shutdownChildren 还会对它调一次 taskkill（无害但多余），
     * 更实际的问题是 adbChildCount 只增不减，任何用计数断言
     * 「没有残留子进程」的测试都会逐渐失真。
     */
    untrackChild(child as ChildProcess)
    for (const cb of callbacks) {
      try {
        cb(code)
      } catch {
        // 回调失败不能影响进程收尾
      }
    }
  }

  child.on('close', (code) => { settle(code) })
  child.on('error', () => { settle(null) })

  return {
    pid: child.pid,
    onExit(callback) {
      // 已经退出的进程不能再注册等待（否则调用方会永远等下去）
      if (settled) {
        callback(child.exitCode)
        return
      }
      callbacks.push(callback)
    },
    async kill() {
      await killTree(child as ChildProcess)
    },
    stderrSoFar: () => stderr,
  }
}
