import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { installTauriApiIfNeeded } from './bridge/tauri-api'
import { App } from './App'
import { subscribeDeviceChanges } from './store/deviceStore'
import { subscribeTransferChanges } from './store/transferStore'
import { subscribeInstallLog } from './store/logStore'
import { subscribeMirrorChanges } from './store/mirrorStore'
import { subscribeSettingsChanges } from './store/settingsStore'
import { exposeStoresForDebug } from './devtools'
import './index.css'

// Tauri v2 环境下在任何 store 订阅前先挂载 window.api 桥接层；Electron 模式下是安全空操作。
installTauriApiIfNeeded()

// 先挂订阅（内部会先拉首屏再订阅增量），再渲染 —— 顺序反了会丢掉启动瞬间的变化。
// 仅 dev：把真实 store 单例挂到 window，方便 DevTools 与手工验证脚本驱动（生产构建里被常量折叠掉）
exposeStoresForDebug()

const unsubscribe = subscribeDeviceChanges()
const unsubscribeTransfers = subscribeTransferChanges()
/*
 * 安装日志的订阅必须挂在**这里**而不是应用页里：
 * 切页会卸载应用页（见 App.tsx 的三页互斥渲染注释），
 * 而安装一个包要几十秒 —— 挂页面里就意味着切走之后进度与结果全丢，
 * 日志栏恰恰在最需要它的时候是空的。
 */
const unsubscribeInstallLog = subscribeInstallLog()
/*
 * 投屏会话的订阅同样挂在这里：设备栏右键菜单要知道「这台是不是已经在投屏」，
 * 而设备栏在每个页面都在 —— 挂在某个页面里等于切页就丢状态。
 */
const unsubscribeMirror = subscribeMirrorChanges()
/*
 * 设置变更的订阅挂在这里：设置页在独立子窗口里运行，与主窗口不共享 Zustand 内存。
 * 挂在窗口生命周期上，主窗口里的文件页就能在改完默认下载路径后立刻拿到新值。
 */
const unsubscribeSettings = subscribeSettingsChanges()
window.addEventListener('beforeunload', () => {
  unsubscribe()
  unsubscribeTransfers()
  unsubscribeInstallLog()
  unsubscribeMirror()
  unsubscribeSettings()
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
