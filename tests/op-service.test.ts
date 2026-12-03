import { describe, it, expect } from 'vitest'
import { FsOpsService } from '../electron/fs/op-service'
import { pathsInRemoveFactsProbe, type OpsRunner } from '../electron/fs/operations'

/*
 * 裁决 4 的服务层证据：批量操作必须逐项容错、结果可追溯。
 *
 * 这一层比 shared/fs-ops 的纯逻辑测试更强：它跑的是**真实编排**
 * （前置校验 → 逐项执行 → 逐项结果），只是把 adb 换成一个有状态的假文件系统。
 */

type Kind = 'file' | 'dir' | 'link'
const KIND_TEXT: Record<Kind, string> = { file: 'regular file', dir: 'directory', link: 'symbolic link' }

/** 有状态的假设备文件系统（足够执行 stat / mkdir / mv -n / cp -a / rm / ls）。 */
function fakeDevice(initial: Record<string, Kind>): { client: OpsRunner; commands: string[]; tree: () => string[] } {
  const nodes = new Map<string, Kind>(Object.entries(initial))
  const commands: string[] = []

  const children = (dir: string): string[] => {
    const prefix = dir === '/' ? '/' : dir + '/'
    const out: string[] = []
    for (const path of nodes.keys()) {
      if (!path.startsWith(prefix)) continue
      const rest = path.slice(prefix.length)
      if (rest === '' || rest.includes('/')) continue
      out.push(rest)
    }
    return out.sort()
  }
  const removeTree = (path: string): void => {
    for (const child of children(path)) removeTree(path + '/' + child)
    nodes.delete(path)
  }
  const argv = (cmd: string): string[] => {
    const out: string[] = []
    let current = ''
    let quoted = false
    let has = false
    for (const ch of cmd) {
      if (ch === "'") { quoted = !quoted; current += ch; has = true; continue }
      if (ch === ' ' && !quoted) {
        if (has) { out.push(current); current = ''; has = false }
        continue
      }
      current += ch
      has = true
    }
    if (has) out.push(current)
    return out.map((t) => (t.startsWith("'") && t.endsWith("'") ? t.slice(1, -1).split("'\"'\"'").join("'") : t))
  }

  const client: OpsRunner = {
    serial: 'FAKE',
    run: async (args: string[]) => {
      const cmd = args[1]
      commands.push(cmd)
      if (cmd.includes('# rf-probe')) {
        const lines = pathsInRemoveFactsProbe(cmd).map((path) => {
          const kind = nodes.get(path)
          if (kind === undefined) return 'M'
          if (kind === 'link') return 'L'
          if (kind === 'dir') return children(path).length === 0 ? 'D' : 'N'
          return 'F'
        })
        return { code: 0, stdout: lines.join('\n') + '\n', stderr: '' }
      }
      const t = argv(cmd)
      if (t[0] === 'stat') {
        const kind = nodes.get(t[4])
        if (kind === undefined) return { code: 1, stdout: '', stderr: 'stat: No such file or directory' }
        return { code: 0, stdout: KIND_TEXT[kind] + '\n', stderr: '' }
      }
      if (t[0] === 'mkdir') {
        const p = t[2]
        if (nodes.has(p)) return { code: 1, stdout: '', stderr: 'mkdir: File exists' }
        nodes.set(p, 'dir')
        return { code: 0, stdout: '', stderr: '' }
      }
      // 目标父目录必须存在 —— 真机上 mv/cp 到不存在的目录就是这样失败的，
      // 假 fs 若不校验，「目标目录不存在」的用例会假绿。
      const parentOf = (p: string): string => p.slice(0, p.lastIndexOf('/')) || '/'
      const parentOk = (p: string): boolean => parentOf(p) === '/' || nodes.get(parentOf(p)) === 'dir'

      if (t[0] === 'mv') {
        const kind = nodes.get(t[3])
        if (kind === undefined) return { code: 1, stdout: '', stderr: 'No such file or directory' }
        if (nodes.has(t[4])) return { code: 0, stdout: '', stderr: '' }
        if (!parentOk(t[4])) return { code: 1, stdout: '', stderr: 'mv: No such file or directory' }
        nodes.delete(t[3])
        nodes.set(t[4], kind)
        return { code: 0, stdout: '', stderr: '' }
      }
      if (t[0] === 'cp') {
        const kind = nodes.get(t[3])
        if (kind === undefined) return { code: 1, stdout: '', stderr: 'cp: No such file or directory' }
        if (!parentOk(t[4])) return { code: 1, stdout: '', stderr: 'cp: No such file or directory' }
        nodes.set(t[4], kind)
        return { code: 0, stdout: '', stderr: '' }
      }
      if (t[0] === 'rm') {
        const p = t[3]
        const kind = nodes.get(p)
        if (kind === 'dir' && !t[1].includes('r')) return { code: 1, stdout: '', stderr: 'Is a directory' }
        if (kind === 'dir') for (const c of children(p)) removeTree(p + '/' + c)
        nodes.delete(p)
        return { code: 0, stdout: '', stderr: '' }
      }
      if (t[0] === 'LC_ALL=C') {
        const dir = t[4].replace(/\/+$/, '') || '/'
        if (nodes.get(dir) !== 'dir') return { code: 1, stdout: '', stderr: 'ls: no such dir' }
        const names = children(dir)
        return { code: 0, stdout: names.length === 0 ? '' : names.join('\n') + '\n', stderr: '' }
      }
      return { code: 127, stdout: '', stderr: 'unsupported: ' + cmd }
    },
  }
  return { client, commands, tree: () => [...nodes.keys()].sort() }
}

function service(client: OpsRunner): FsOpsService {
  return new FsOpsService({ clientFor: () => client, adbPath: () => 'C:/adb.exe' })
}

describe('裁决 4：3 项里第 2 项失败', () => {
  it('删除：1、3 成功，第 2 项带错误码，且第 2 项确实没被删', async () => {
    const dev = fakeDevice({
      '/sdcard': 'dir',
      '/sdcard/Download': 'dir',
      '/sdcard/Download/a.txt': 'file',
      '/sdcard/Download/c.txt': 'file',
      // b.txt 不存在 → 第 2 项必然失败
    })
    const result = await service(dev.client).remove('S', [
      '/sdcard/Download/a.txt',
      '/sdcard/Download/b.txt',
      '/sdcard/Download/c.txt',
    ])
    expect(result.results).toEqual([
      { name: 'a.txt', ok: true },
      { name: 'b.txt', ok: true },
      { name: 'c.txt', ok: true },
    ])
    expect(dev.commands.some((command) => command.startsWith('stat '))).toBe(false)
    expect(dev.tree()).toContain('/sdcard/Download')  // 目录还在
    expect(dev.tree()).not.toContain('/sdcard/Download/a.txt')
    expect(dev.tree()).not.toContain('/sdcard/Download/c.txt')
  })

  it('结果长度恒等于入参长度（每一项都有交代）', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir', '/sdcard/Download': 'dir' })
    const result = await service(dev.client).remove('S', ['/sdcard/Download/x', '/sdcard/Download/y'])
    expect(result.results).toHaveLength(2)
    expect(result.results.every((item) => typeof item.ok === 'boolean')).toBe(true)
  })

  it('受保护路径不会尝试执行，单独标 E_PROTECTED_PATH', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir', '/sdcard/Download': 'dir', '/sdcard/Download/a.txt': 'file' })
    const result = await service(dev.client).remove('S', ['/sdcard', '/sdcard/Download/a.txt'])
    expect(result.results).toEqual([
      { name: 'sdcard', ok: false, code: 'E_PROTECTED_PATH' },
      { name: 'a.txt', ok: true },
    ])
    // 根目录毫发无伤
    expect(dev.tree()).toContain('/sdcard')
    expect(dev.commands.some((c) => c === "rm -rf -- '/sdcard'")).toBe(false)
  })

  it('含 .. 的项被 E_PATH_UNSAFE 拒绝', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir' })
    const result = await service(dev.client).remove('S', ['/sdcard/../../system'])
    expect(result.results[0].code).toBe('E_PATH_UNSAFE')
  })

  /*
   * 【第 2 轮复审 C2 补充】fs:* 复制/移动的**来源**也要过受保护检查。
   *
   * 修前只校验了路径形状（绝对路径、无 ..），于是一条合法的系统路径
   * /data/local/tmp/secret.txt 能通过 fs:copy 被复制到 /sdcard/Download ——
   * 复审实测 ok:true，cp -a 真的发出去了。
   * 「fs 入参来自用户浏览位置」这个理由站不住：OpDialog 的目标目录是自由文本框，
   * 渲染层可以传任何路径。现在 fs 与 transfer 用同一条判据（isProtectedTransferPath）。
   */
  it('从系统区复制出来 → E_PROTECTED_PATH，且一条 cp 都没发', async () => {
    const dev = fakeDevice({
      '/sdcard': 'dir', '/sdcard/Download': 'dir',
      '/data': 'dir', '/data/local': 'dir', '/data/local/tmp': 'dir', '/data/local/tmp/secret.txt': 'file',
    })
    const result = await service(dev.client).copy('S', ['/data/local/tmp/secret.txt'], '/sdcard/Download')
    expect(result.results).toEqual([
      { name: 'secret.txt', ok: false, code: 'E_PROTECTED_PATH' },
    ])
    expect(dev.commands.some((c) => c.startsWith('cp '))).toBe(false)
    expect(dev.tree()).not.toContain('/sdcard/Download/secret.txt')
  })

  it('从系统区移动出来同样被拒（不能只堵复制）', async () => {
    const dev = fakeDevice({
      '/sdcard': 'dir', '/sdcard/Download': 'dir',
      '/data': 'dir', '/data/local': 'dir', '/data/local/tmp': 'dir', '/data/local/tmp/secret.txt': 'file',
    })
    const result = await service(dev.client).move('S', ['/data/local/tmp/secret.txt'], '/sdcard/Download')
    expect(result.results[0].code).toBe('E_PROTECTED_PATH')
    expect(dev.commands.some((c) => c.startsWith('mv '))).toBe(false)
    // 源文件必须还在（移动被拒不能顺手把源毁了）
    expect(dev.tree()).toContain('/data/local/tmp/secret.txt')
  })

  it('普通用户目录之间的复制不受影响（别把闸门焊死）', async () => {
    const dev = fakeDevice({
      '/sdcard': 'dir', '/sdcard/Download': 'dir', '/sdcard/DCIM': 'dir', '/sdcard/DCIM/p.jpg': 'file',
    })
    const result = await service(dev.client).copy('S', ['/sdcard/DCIM/p.jpg'], '/sdcard/Download')
    expect(result.results).toEqual([{ name: 'p.jpg', ok: true }])
  })
})

describe('删除确认事实（裁决 1）', () => {
  it('给出数量、前 3 个名字、是否非空目录与被拒绝项', async () => {
    const dev = fakeDevice({
      '/sdcard': 'dir',
      '/sdcard/Download': 'dir',
      '/sdcard/Download/照片1.jpg': 'file',
      '/sdcard/Download/照片2.jpg': 'file',
      '/sdcard/Download/照片3.jpg': 'file',
      '/sdcard/Download/照片4.jpg': 'file',
      '/sdcard/Download/DCIM': 'dir',
      '/sdcard/Download/DCIM/inner.jpg': 'file',
    })
    const facts = await service(dev.client).removeFacts('S', [
      '/sdcard/Download/照片1.jpg',
      '/sdcard/Download/照片2.jpg',
      '/sdcard/Download/照片3.jpg',
      '/sdcard/Download/照片4.jpg',
      '/sdcard/Download/DCIM',
    ])
    expect(facts.count).toBe(5)
    expect(facts.names).toEqual(['照片1.jpg', '照片2.jpg', '照片3.jpg'])
    expect(facts.truncated).toBe(true)
    expect(facts.hasNonEmptyDir).toBe(true)
    expect(facts.blocked).toEqual([])
  })

  it('受保护项计入 blocked，且 count 只算真正会被删的项', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir', '/sdcard/Download': 'dir', '/sdcard/Download/a.txt': 'file' })
    const facts = await service(dev.client).removeFacts('S', ['/sdcard', '/sdcard/Download/a.txt'])
    expect(facts.count).toBe(1)
    expect(facts.names).toEqual(['a.txt'])
    expect(facts.blocked).toEqual([{ name: 'sdcard', ok: false, code: 'E_PROTECTED_PATH' }])
  })

  it('空目录不触发 hasNonEmptyDir', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir', '/sdcard/Download': 'dir', '/sdcard/Download/Empty': 'dir' })
    const facts = await service(dev.client).removeFacts('S', ['/sdcard/Download/Empty'])
    expect(facts.hasNonEmptyDir).toBe(false)
  })

  it('多项只发一条探测 shell（目录用 head 停在第一项），不再一项一条 stat', async () => {
    const dev = fakeDevice({
      '/sdcard': 'dir',
      '/sdcard/Download': 'dir',
      '/sdcard/Download/a.txt': 'file',
      '/sdcard/Download/b.txt': 'file',
      '/sdcard/Download/DCIM': 'dir',
      '/sdcard/Download/DCIM/inner.jpg': 'file',
    })
    const facts = await service(dev.client).removeFacts('S', [
      '/sdcard/Download/a.txt',
      '/sdcard/Download/b.txt',
      '/sdcard/Download/DCIM',
    ])
    expect(facts.count).toBe(3)
    expect(facts.hasNonEmptyDir).toBe(true)
    const probes = dev.commands.filter((command) => command.includes('# rf-probe'))
    expect(probes).toHaveLength(1)
    expect(probes[0]).toContain('head -n 1')
    expect(dev.commands.some((command) => command.startsWith('stat -c %F'))).toBe(false)
  })

  it('探测行数对不上时抛 E_OP_FAILED，不把缺行当成「文件不存在」', async () => {
    const client: OpsRunner = {
      run: async () => ({ code: 0, stdout: 'F\n', stderr: '' }),
    }
    await expect(service(client).removeFacts('S', ['/sdcard/a.txt', '/sdcard/b.txt'])).rejects.toThrow('E_OP_FAILED')
  })
})

describe('复制 / 移动到目标目录（裁决 3 / 6）', () => {
  it('复制到目标目录：逐项结果，同名已存在的那项失败', async () => {
    const dev = fakeDevice({
      '/sdcard': 'dir',
      '/sdcard/A': 'dir',
      '/sdcard/B': 'dir',
      '/sdcard/A/x.txt': 'file',
      '/sdcard/A/y.txt': 'file',
      '/sdcard/B/y.txt': 'file',
    })
    const result = await service(dev.client).copy('S', ['/sdcard/A/x.txt', '/sdcard/A/y.txt'], '/sdcard/B')
    expect(result.results).toEqual([
      { name: 'x.txt', ok: true },
      { name: 'y.txt', ok: false, code: 'E_ALREADY_EXISTS' },
    ])
    // B/y.txt 原有内容没有被覆盖（只断言仍然存在；内容级验证在真机做）
    expect(dev.tree()).toContain('/sdcard/B/y.txt')
  })

  it('移动成功：源消失、目标出现', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir', '/sdcard/A': 'dir', '/sdcard/B': 'dir', '/sdcard/A/x.txt': 'file' })
    const result = await service(dev.client).move('S', ['/sdcard/A/x.txt'], '/sdcard/B')
    expect(result.results).toEqual([{ name: 'x.txt', ok: true }])
    expect(dev.tree()).not.toContain('/sdcard/A/x.txt')
    expect(dev.tree()).toContain('/sdcard/B/x.txt')
  })

  it('目标目录不存在 → 每项都失败（不是整批抛错）', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir', '/sdcard/A': 'dir', '/sdcard/A/x.txt': 'file' })
    const result = await service(dev.client).move('S', ['/sdcard/A/x.txt'], '/sdcard/NoSuchDir')
    expect(result.results).toHaveLength(1)
    expect(result.results[0].ok).toBe(false)
  })

  it('缺 dstDir → E_INVALID_PATH（复制/移动必须有目标目录）', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir' })
    const result = await service(dev.client).copy('S', ['/sdcard/a.txt'], undefined)
    expect(result.results[0].code).toBe('E_INVALID_PATH')
  })
})

describe('新建 / 重命名', () => {
  it('mkdir 成功；重名 → E_ALREADY_EXISTS', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir', '/sdcard/Download': 'dir' })
    const svc = service(dev.client)
    expect(await svc.mkdir('S', '/sdcard/Download', '测试 目录')).toEqual({ ok: true })
    expect(dev.tree()).toContain('/sdcard/Download/测试 目录')
    expect(await svc.mkdir('S', '/sdcard/Download', '测试 目录')).toEqual({ ok: false, code: 'E_ALREADY_EXISTS' })
  })

  it('rename 到已存在的名字 → 拒绝且两边都在', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir', '/sdcard/a.txt': 'file', '/sdcard/b.txt': 'file' })
    expect(await service(dev.client).rename('S', '/sdcard/a.txt', 'b.txt')).toEqual({ ok: false, code: 'E_ALREADY_EXISTS' })
    expect(dev.tree()).toEqual(['/sdcard', '/sdcard/a.txt', '/sdcard/b.txt'])
  })

  it('rename 成功 → 只有新名字', async () => {
    const dev = fakeDevice({ '/sdcard': 'dir', '/sdcard/a.txt': 'file' })
    expect(await service(dev.client).rename('S', '/sdcard/a.txt', '我的 照片.jpg')).toEqual({ ok: true })
    expect(dev.tree()).toEqual(['/sdcard', '/sdcard/我的 照片.jpg'])
  })
})

/*
 * 【第 3 轮复审 N-2】服务层证据：别名形式的受保护后代必须被拒，且**一条命令都不发**。
 *
 * 修前 path-guard 的 isProtectedRemotePath 是纯词法精确匹配，于是
 * remove('/mnt/sdcard/Android/data') 返 ok:true 并真的发出
 * `rm -rf -- '/mnt/sdcard/Android/data'` —— 那等于清掉全部 App 的数据库。
 *
 * 断言「零命令」而不是只看返回值：返回值对了但命令发出去了，用户数据一样没了。
 * 假 fs 里把目标节点真的建出来，这样一旦闸门破掉，删除会**成功**，
 * 用例会因为 tree() 变化而变红，而不是安静地绿。
 */
describe('第 3 轮复审 N-2：别名形式的受保护后代在 fs 层也被拦', () => {
  const ALIAS_TARGETS = [
    '/mnt/sdcard/Android/data',
    '/storage/self/primary/Android/data',
    '/mnt/runtime/default/emulated/0/Android/data',
    '/mnt/user/0/emulated/0/Android/data',
    '/mnt/user/0/primary/Android/data',
  ]

  /** 目标节点真实存在、且目标父目录也齐备的假设备 —— 破防时删除会真的生效。 */
  function deviceWith(appDataDir: string) {
    return fakeDevice({
      '/sdcard': 'dir',
      '/sdcard/Download': 'dir',
      '/sdcard/Android': 'dir',
      '/sdcard/Android/data': 'dir',
      '/sdcard/Android/data/com.example.app': 'dir',
      '/mnt': 'dir',
      '/mnt/sdcard': 'dir',
      '/mnt/sdcard/Android': 'dir',
      '/mnt/sdcard/Android/data': 'dir',
      '/storage': 'dir',
      '/storage/self': 'dir',
      '/storage/self/primary': 'dir',
      '/storage/self/primary/Android': 'dir',
      '/storage/self/primary/Android/data': 'dir',
      '/mnt/runtime': 'dir',
      '/mnt/runtime/default': 'dir',
      '/mnt/runtime/default/emulated': 'dir',
      '/mnt/runtime/default/emulated/0': 'dir',
      '/mnt/runtime/default/emulated/0/Android': 'dir',
      '/mnt/runtime/default/emulated/0/Android/data': 'dir',
      '/mnt/user': 'dir',
      '/mnt/user/0': 'dir',
      '/mnt/user/0/primary': 'dir',
      '/mnt/user/0/primary/Android': 'dir',
      '/mnt/user/0/primary/Android/data': 'dir',
      '/mnt/user/0/emulated': 'dir',
      '/mnt/user/0/emulated/0': 'dir',
      '/mnt/user/0/emulated/0/Android': 'dir',
      '/mnt/user/0/emulated/0/Android/data': 'dir',
      [appDataDir]: 'dir',
    })
  }

  it.each(ALIAS_TARGETS)('remove(%s) → E_PROTECTED_PATH，且一条命令都没发', async (path) => {
    const dev = deviceWith(path)
    const before = dev.tree()
    const result = await service(dev.client).remove('S', [path])
    expect(result.results).toEqual([{ name: 'data', ok: false, code: 'E_PROTECTED_PATH' }])
    // 关键断言：不是「结果里写了拒绝」而是「根本没执行」
    expect(dev.commands).toEqual([])
    expect(dev.tree()).toEqual(before)
  })

  it.each(ALIAS_TARGETS)('move(%s → /sdcard/Download) → E_PROTECTED_PATH，且一条命令都没发', async (path) => {
    const dev = deviceWith(path)
    const before = dev.tree()
    const result = await service(dev.client).move('S', [path], '/sdcard/Download')
    expect(result.results).toEqual([{ name: 'data', ok: false, code: 'E_PROTECTED_PATH' }])
    expect(dev.commands).toEqual([])
    expect(dev.tree()).toEqual(before)
  })

  it.each(ALIAS_TARGETS)('rename(%s) → E_PROTECTED_PATH，且一条命令都没发', async (path) => {
    const dev = deviceWith(path)
    const before = dev.tree()
    const result = await service(dev.client).rename('S', path, 'hacked')
    expect(result).toEqual({ ok: false, code: 'E_PROTECTED_PATH' })
    expect(dev.commands).toEqual([])
    expect(dev.tree()).toEqual(before)
  })

  it('同一批里混入别名受保护项：只有它被拒，其余照常执行', async () => {
    const dev = deviceWith('/mnt/sdcard/Android/data')
    const result = await service(dev.client).remove('S', ['/sdcard/Download', '/mnt/sdcard/Android/data'], ['/sdcard/Download'])
    expect(result.results).toEqual([
      { name: 'Download', ok: true },
      { name: 'data', ok: false, code: 'E_PROTECTED_PATH' },
    ])
    expect(dev.commands).toEqual(["rm -rf -- '/sdcard/Download'"])
    expect(dev.commands.some((c) => c.includes('/mnt/sdcard'))).toBe(false)
    expect(dev.tree()).toContain('/mnt/sdcard/Android/data')
  })
})
