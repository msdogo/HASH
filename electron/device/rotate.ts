import type { DeviceSession } from '../../src/shared/types'
import { E_ADB_NOT_FOUND, E_DEVICE_OFFLINE, E_NO_SERIAL } from '../../src/shared/errors'
import { isPortraitScreen, type ScreenSize } from '../../src/shared/mirror'

/**
 * 执行一条 adb 命令所需的最小面（AdbClient 天然满足它）。
 *
 * 与 keys.ts 里的 KeyRunner 同形：服务层只声明用到的那一个方法，
 * 测试里的假 client 不会因为真 client 加方法而莫名其妙地红。
 */
export interface RotationRunner {
  run(
    args: string[],
    opts: { adbPath: string; timeoutMs: number },
  ): Promise<{ code: number | null; stdout: string; stderr: string }>
}

export interface RotationServiceDeps {
  /** 设备会话表（只读一个 get）。 */
  devices: { get(serial: string): DeviceSession | undefined }
  /** 按 serial 造 client。 */
  clientFor: (serial: string) => RotationRunner
  /** 已解析出的 adb 绝对路径；空串表示还没定位到。 */
  adbPath: () => string
  /**
   * 探一台设备当前的屏幕尺寸。
   *
   * 注入（而不是自己 import）的理由：探测逻辑已经有唯一实现
   * （electron/mirror/orientation.ts 的 createOrientationProbe），
   * 这里再抄一份 dumpsys 解析就是两份事实源 —— 迟早会不一致。
   * 该实现**永不 reject**，失败时回退 DEFAULT_SCREEN。
   */
  screenOf: (serial: string, adbPath: string) => Promise<ScreenSize>
  /**
   * 等待若干毫秒（默认真等）。
   *
   * 只为了让测试不必真的睡：转屏命令生效后要轮询几次才知道新方向，
   * 这段等待在单测里没有意义，注入一个空实现即可瞬间走完。
   */
  sleep?: (ms: number) => Promise<void>
}

/** IPC 层引用的别名（与 KeyController / MirrorController 的读法一致）。 */
export type RotationController = RotationService

export interface RotationService {
  /**
   * 把设备切到**另一个**朝向（横⇄竖），返回切换后的屏幕尺寸。
   *
   * 失败抛带错误码的 Error（IPC 层收敛成 IpcResult）。
   */
  rotate(serial: string): Promise<ScreenSize>
}

/** 单条方向命令的超时。wm user-rotation 是设备侧的即时命令，5 秒极宽松。 */
const ROTATE_TIMEOUT_MS = 5_000

/**
 * 锁方向之后等设备真的转过来：先等 250ms 再开始问，最多问 4 次（间隔 200ms）。
 *
 * 为什么不能立刻回读：转屏有动画，cur= 在命令返回的那一瞬间往往还是旧方向
 * （实测约 400-600ms 才稳定）。不轮询就回读会让窗口按旧形状重排 ——
 * 那正是要修的「转了但没适配」。
 */
const SETTLE_DELAY_MS = 250
const SETTLE_POLL_MS = 200
const SETTLE_POLLS = 4

/**
 * settings put system user_rotation 的取值（AOSP Surface.ROTATION_*）。
 *
 * 0=自然方向（竖）/ 1=顺时针 90 度（横）/ 2=180 度 / 3=270 度。
 * 我们只用 0 与 1：目标是「横」还是「竖」由设备当前朝向反推。
 */
const ROTATION_PORTRAIT = 0
const ROTATION_LANDSCAPE = 1

/**
 * 横竖屏切换服务（投屏侧边栏顶部的按钮）。
 *
 * ===== 为什么渲染层只传 serial =====
 * 方向由主进程按**设备当前朝向**反推。渲染层若能指定角度，就等于把
 * 「任意 adb 参数」这条面又打开了一条缝；而现在这条通道的最坏情况
 * 只是「设备转了个方向」。
 *
 * ===== 两条命令，为什么 =====
 * 首选 wm user-rotation lock n：Android 9+ 的官方窗口管理器子命令，
 * 直接锁死旋转，不受「自动旋转开关」影响。
 * 回退 settings put system accelerometer_rotation 0 + user_rotation n：
 * 部分 ROM（尤其定制系统）裁掉了 wm 的子命令，但设置项一直是有的。
 * 先关自动旋转再写角度 —— 顺序反了会被系统立刻改回去。
 *
 * ===== 前置顺序 =====
 * 与 keys.ts 完全一致（adb 未定位 → 会话不存在 → 设备不可用），
 * 这样这些失败对用户是同一套文案。
 */
export function createRotationService(deps: RotationServiceDeps): RotationService {
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms)
        timer.unref?.()
      }))

  const runShell = async (serial: string, adb: string, args: string[]): Promise<boolean> => {
    const result = await deps.clientFor(serial).run(args, {
      adbPath: adb,
      timeoutMs: ROTATE_TIMEOUT_MS,
    })
    return result.code === 0
  }

  return {
    async rotate(serial: string): Promise<ScreenSize> {
      const adb = deps.adbPath()
      if (adb === '') throw new Error(E_ADB_NOT_FOUND)

      const session = deps.devices.get(serial)
      if (session === undefined) throw new Error(E_NO_SERIAL)
      if (session.status !== 'device') throw new Error(E_DEVICE_OFFLINE)

      const before = await deps.screenOf(serial, adb)
      /*
       * 目标方向 = 与当前**相反**的那个。
       *
       * 不按 0→1→2→3 递增：用户点「切换横竖屏」想要的是「横过来/竖回去」，
       * 递增会把竖屏变成倒置竖屏（180 度），看起来像什么都没发生。
       */
      const wantPortrait = !isPortraitScreen(before)
      const lockValue = wantPortrait ? ROTATION_PORTRAIT : ROTATION_LANDSCAPE

      const locked = await runShell(serial, adb, [
        'shell',
        'wm',
        'user-rotation',
        'lock',
        String(lockValue),
      ])
      if (!locked) {
        // 回退：先关自动旋转，再写角度（顺序不能反，见函数头注释）
        const off = await runShell(serial, adb, [
          'shell',
          'settings',
          'put',
          'system',
          'accelerometer_rotation',
          '0',
        ])
        const put = off
          ? await runShell(serial, adb, [
              'shell',
              'settings',
              'put',
              'system',
              'user_rotation',
              String(lockValue),
            ])
          : false
        /*
         * 两条路都失败 → E_DEVICE_OFFLINE。
         *
         * 与 keys.ts 同一判断：方向命令失败的现实成因同样是「设备侧拒绝执行」，
         * 对用户是同一件事（检查连接/授权），不必再分码。
         */
        if (!put) throw new Error(E_DEVICE_OFFLINE)
      }

      /*
       * 回读新方向。转屏有动画，所以轮询几次，一旦朝向真的翻转就立刻返回。
       *
       * 万一一直读不到变化（某些 ROM 的 cur= 不随 user-rotation 更新），
       * 返回**按当前尺寸长宽对调**的结果：那是这次命令的预期结果，
       * 比把旧尺寸返回给窗口（等于什么都没做）更接近事实。
       */
      await sleep(SETTLE_DELAY_MS)
      for (let i = 0; i < SETTLE_POLLS; i += 1) {
        const after = await deps.screenOf(serial, adb)
        if (isPortraitScreen(after) === wantPortrait) return after
        if (i < SETTLE_POLLS - 1) await sleep(SETTLE_POLL_MS)
      }
      return { width: before.height, height: before.width }
    },
  }
}
