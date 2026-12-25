import type { KeyService } from '../../electron/device/keys'
import type { RotationService } from '../../electron/device/rotate'
import type { MirrorService } from '../../electron/mirror/service'
import type { DeviceKey } from '../../src/shared/device-key'
import { DEFAULT_SCREEN, type MirrorSession, type ScreenSize } from '../../src/shared/mirror'

/**
 * HandlerDeps 里「按键 + 投屏」三项的测试替身。
 *
 * ===== 为什么单独抽成一个 spread =====
 * registerHandlers 的依赖是**必填**的：这样生产代码（electron/main.ts）漏接一个
 * 就编译失败 —— 这正是我们要的护栏。代价是每个只关心别的通道的 IPC 测试
 * 都要补三项。把这三项收成一次 `...stubMirrorDeps()`，那些测试的正文就不会
 * 被无关的样板淹没，同时仍然是一份显式依赖（不是靠「可选属性」悄悄放行）。
 */
export function stubMirrorDeps(): {
  keys: KeyService
  rotate: RotationService
  mirror: MirrorService
  emitMirror: () => void
  resetMirrorSize: (event: unknown, serial: string) => void
  prepareRotation: (event: unknown, serial: string) => Promise<void> | void
  cancelRotation: (event: unknown, serial: string) => void
} {
  const keys: KeyService = {
    press: async (_serial: string, _key: DeviceKey): Promise<void> => undefined,
    powerAction: async (): Promise<void> => undefined,
  }
  const mirror: MirrorService = {
    start: async (serial: string): Promise<MirrorSession> => ({
      serial,
      pid: undefined,
      startedAt: 0,
      token: 'stub',
      source: 'bundled',
      version: '0.0.0',
      title: 'stub',
      screen: DEFAULT_SCREEN,
    }),
    stop: async (): Promise<void> => undefined,
    list: (): MirrorSession[] => [],
    onDeviceChanged: async (): Promise<void> => undefined,
    dispose: async (): Promise<void> => undefined,
  }
  /*
   * 横竖屏切换的替身：直接把传入尺寸按长宽对调返回（真实现会去问设备）。
   *
   * 用「对调」而不是固定值：只关心别的通道的 IPC 测试不该因为这一项写死
   * 而拿到一个与设备无关的假尺寸；对调至少保持「转一下就换了朝向」这条语义。
   */
  const rotate: RotationService = {
    rotate: async (): Promise<ScreenSize> => ({
      width: DEFAULT_SCREEN.height,
      height: DEFAULT_SCREEN.width,
    }),
  }
  return {
    keys,
    rotate,
    mirror,
    emitMirror: (): void => undefined,
    /*
     * 重置投屏窗口尺寸的替身。
     *
     * 与 keys/mirror 一起放在这里，理由相同：HandlerDeps 是必填的，
     * 每加一项就让所有只关心别的通道的 IPC 测试编译失败 —— 收成一处，
     * 那些测试的正文才不会被无关样板淹没，同时仍然是一份显式依赖。
     */
    resetMirrorSize: (): void => undefined,
    prepareRotation: async (): Promise<void> => undefined,
    cancelRotation: (): void => undefined,
  }
}
