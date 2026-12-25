#!/usr/bin/env node
/**
 * 跨平台启动 Tauri 模式的前端 Vite（dev / build）。
 *
 * 直接用当前 node 进程（process.execPath）运行 node_modules 里的 bin 脚本，
 * 不依赖 cmd/npx.cmd 或 POSIX env 语法，保证 Windows 与 macOS 行为完全一致。
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mode = process.argv[2] ?? 'dev'
const env = { ...process.env, HASH_RUNTIME: 'tauri' }

function runNodeBin(relBin, args) {
  const result = spawnSync(process.execPath, [path.join(root, relBin), ...args], {
    cwd: root,
    stdio: 'inherit',
    env,
  })
  if (result.error) {
    console.error(result.error)
    process.exit(1)
  }
  if ((result.status ?? 1) !== 0) {
    process.exit(result.status ?? 1)
  }
}

if (mode === 'build') {
  runNodeBin('node_modules/typescript/bin/tsc', ['-b'])
  runNodeBin('node_modules/vite/bin/vite.js', ['build'])
} else {
  runNodeBin('node_modules/vite/bin/vite.js', [])
}
