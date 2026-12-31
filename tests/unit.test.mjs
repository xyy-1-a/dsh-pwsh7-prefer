import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import path from 'node:path'

import { defaultConfig, normalizeConfig } from '../src/config.js'
import {
  PROBE_MARKER,
  buildProbeArgs,
  parsePathEntries,
  parseProbeOutput,
  collectPs7Candidates,
  probeExecutable,
  detectPowerShell7,
  detectFallback,
  shouldPrependExecutableDir,
  windowsAppsPwshPath,
} from '../src/detect.js'
import { createMutableRef, ShellBinding, ProcessPathPinner, VOLATILE_WRITE } from '../src/binding.js'
import { buildPromptText, PROMPT_SECTION_NAME } from '../src/prompt.js'
import { PreferPwsh7Controller } from '../src/controller.js'

function fakeLstatFs(files = new Map()) {
  return {
    lstatSync(target) {
      const key = String(target).replace(/\//g, '\\').toLowerCase()
      for (const [k, v] of files.entries()) {
        if (k.replace(/\//g, '\\').toLowerCase() === key) {
          if (v === null || v === undefined) return null
          return {
            isDirectory: () => v === 'dir',
            isFile: () => v === 'file',
            isSymbolicLink: () => v === 'symlink',
          }
        }
      }
      const err = new Error(`ENOENT: ${target}`)
      err.code = 'ENOENT'
      throw err
    },
    statSync(target) {
      const st = this.lstatSync(target)
      if (!st) {
        const err = new Error('ENOENT')
        err.code = 'ENOENT'
        throw err
      }
      return { ...st, mtimeMs: 1000 }
    },
    readdirSync() {
      return []
    },
  }
}

function makeFakeChild({ autoClose = { code: 0, stdout: `PS7PROBE|7.6.4|Core\r\n` }, closeDelayMs = 5 } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killedWith = null
  child.kill = (sig) => {
    child.killedWith = sig ?? 'SIGTERM'
    return true
  }
  if (autoClose) {
    setTimeout(() => {
      if (autoClose.stderr) child.stderr.emit('data', Buffer.from(autoClose.stderr))
      if (autoClose.stdout) child.stdout.emit('data', Buffer.from(autoClose.stdout))
      child.emit('close', autoClose.code ?? 0, autoClose.signal ?? null)
    }, closeDelayMs)
  }
  return child
}

test('normalizeConfig 默认值、边界收敛、环境变量展开与 extraPaths 解析', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' }
  const d = normalizeConfig({}, env)
  assert.equal(d.enabled, true)
  assert.equal(d.probeTimeoutMs, 8000)
  assert.equal(d.promptOrder, 1020)
  assert.deepEqual(d.extraPaths, [])

  const c = normalizeConfig({
    enabled: false,
    preferredPath: '"%LOCALAPPDATA%\\Programs\\PowerShell\\7"',
    extraPaths: ' D:\\a\\pwsh.exe ; ;"E:\\tools" ',
    probeTimeoutMs: 50,
    recheckIntervalMs: 500,
    promptOrder: 'bad',
    fallbackPath: '  C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe  ',
  }, env)
  assert.equal(c.enabled, false)
  assert.equal(c.preferredPath, 'C:\\Users\\Test\\AppData\\Local\\Programs\\PowerShell\\7')
  assert.deepEqual(c.extraPaths, ['D:\\a\\pwsh.exe', 'E:\\tools'])
  assert.equal(c.probeTimeoutMs, 1000) // 下限收敛
  assert.equal(c.recheckIntervalMs, 10000) // 非 0 最小 10s
  assert.equal(c.promptOrder, defaultConfig.promptOrder)
  assert.equal(normalizeConfig({ recheckIntervalMs: 0 }).recheckIntervalMs, 0)
  assert.equal(c.fallbackPath, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
})

test('parsePathEntries 去引号、去空项、Windows 大小写不敏感去重', () => {
  const entries = parsePathEntries('"C:\\Tools\\A";;c:\\tools\\a ; D:\\Bin ;', 'win32')
  assert.deepEqual(entries, ['C:\\Tools\\A', 'D:\\Bin'])
})

test('buildProbeArgs 使用 -EncodedCommand 且可解码回完整探针脚本', () => {
  const args = buildProbeArgs()
  assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
  assert.equal(/[\s"]/.test(args[4]), false)
  const decoded = Buffer.from(args[4], 'base64').toString('utf16le')
  assert.match(decoded, /PS7PROBE/)
  assert.match(decoded, /PSVersionTable/)
})

test('parseProbeOutput 区分 PS7(Core) 与 PS5.1(Desktop)，忽略无关横幅', () => {
  const ps7 = parseProbeOutput(`横幅文字\r\n${PROBE_MARKER}|7.6.4|Core\r\n`)
  assert.equal(ps7.matched, true)
  assert.equal(ps7.isPowerShell7, true)
  assert.equal(ps7.major, 7)
  assert.equal(ps7.edition, 'Core')

  const ps5 = parseProbeOutput(`Windows PowerShell\r\n${PROBE_MARKER}|5.1.26100.6584|Desktop\r\n`)
  assert.equal(ps5.matched, true)
  assert.equal(ps5.isPowerShell7, false)
  assert.equal(ps5.major, 5)
  assert.equal(ps5.edition, 'Desktop')

  assert.equal(parseProbeOutput('hello').matched, false)
})

test('probeExecutable：成功、PS5.1 非 PS7、非零退出、ENOENT 与超时的完整分类', async (t) => {
  await t.test('PS7 输出 -> ok=true, ran=true', async () => {
    const spawnImpl = () => makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|7.5.0|Core` } })
    const r = await probeExecutable('C:\\ps7\\pwsh.exe', {}, { spawnImpl })
    assert.equal(r.ok, true)
    assert.equal(r.ran, true)
    assert.equal(r.isPowerShell7, true)
    assert.equal(r.version, '7.5.0')
  })

  await t.test('PS5.1 退出码 0 -> ran=true 但 isPowerShell7=false（绝不会误判）', async () => {
    const spawnImpl = () => makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|5.1.19041|Desktop` } })
    const r = await probeExecutable('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', {}, { spawnImpl })
    assert.equal(r.ok, false)
    assert.equal(r.ran, true)
    assert.equal(r.isPowerShell7, false)
    assert.equal(r.edition, 'Desktop')
  })

  await t.test('非零退出 -> ran=false，带 exit code 与 stderr 摘要', async () => {
    const spawnImpl = () => makeFakeChild({ autoClose: { code: 3, stdout: '', stderr: 'boom failure' } })
    const r = await probeExecutable('C:\\bad\\pwsh.exe', {}, { spawnImpl })
    assert.equal(r.ran, false)
    assert.match(r.error, /exit code 3/)
    assert.match(r.error, /boom failure/)
  })

  await t.test('spawn error 事件（ENOENT）-> 正常 resolve 失败而不抛异常', async () => {
    const spawnImpl = () => {
      const c = makeFakeChild({ autoClose: null })
      setTimeout(() => {
        const e = new Error('spawn ENOENT')
        e.code = 'ENOENT'
        c.emit('error', e)
      }, 1)
      return c
    }
    const r = await probeExecutable('C:\\missing\\pwsh.exe', {}, { spawnImpl })
    assert.equal(r.ran, false)
    assert.match(r.error, /ENOENT/)
  })

  await t.test('进程卡死不退出 -> 触发超时并 kill', async () => {
    let made
    const spawnImpl = () => {
      made = makeFakeChild({ autoClose: null })
      return made
    }
    const start = Date.now()
    const r = await probeExecutable('C:\\hang\\pwsh.exe', { timeoutMs: 60 }, { spawnImpl })
    assert.equal(r.timedOut, true)
    assert.equal(r.ran, false)
    assert.equal(made.killedWith, 'SIGKILL')
    assert.ok(Date.now() - start < 1000)
  })
})

test('collectPs7Candidates：优先级、目录参数展开、去重、不存在路径剔除、便携版开关', () => {
  const env = {
    ProgramFiles: 'C:\\Program Files',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\u',
    PATH: '"C:\\Bin\\";C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps',
    SystemRoot: 'C:\\Windows',
  }
  const files = new Map([
    ['C:\\Custom7', 'dir'],
    ['C:\\Extra', 'dir'],
    ['C:\\Custom7\\pwsh.exe', 'file'],
    ['C:\\Extra\\pwsh.exe', 'file'],
    ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'file'],
    ['C:\\Bin\\pwsh.exe', 'file'],
    ['C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe', 'symlink'],
    ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'file'],
    // PS5 路径即使存在也不该进入 PS7 候选
  ])
  const settings = normalizeConfig({
    preferredPath: 'C:\\Custom7',
    extraPaths: ['C:\\Extra', 'C:\\DoesNotExist\\pwsh.exe'],
    includePortablePwsh: false,
  }, env)
  const { candidates, skippedMissing } = collectPs7Candidates(
    settings,
    { currentExecutable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
    { env, fs: fakeLstatFs(files), platform: 'win32' },
  )
  assert.deepEqual(candidates.map((c) => c.path), [
    'C:\\Custom7\\pwsh.exe',
    'C:\\Extra\\pwsh.exe',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Bin\\pwsh.exe',
    'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe', // Store 别名去重只出现一次
  ])
  assert.ok(skippedMissing.some((s) => s.path.toLowerCase() === 'c:\\doesnotexist\\pwsh.exe'))
  assert.ok(!candidates.some((c) => c.path.endsWith('powershell.exe')))
  // WindowsApps 执行别名无论来自 PATH 还是显式别名候选，都应标为 store-alias 且只出现一次
  const aliasCandidates = candidates.filter((c) => c.path.toLowerCase().includes('windowsapps'))
  assert.equal(aliasCandidates.length, 1)
  assert.equal(aliasCandidates[0].source, 'store-alias')
})

test('shouldPrependExecutableDir：官方别名已在 PATH 时不重复前置 WindowsApps；普通安装目录正常前置', () => {
  const envWith = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PATH: 'C:\\Windows;C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps' }
  const envWithout = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PATH: 'C:\\Windows' }
  const alias = windowsAppsPwshPath(envWith, 'win32')
  assert.equal(shouldPrependExecutableDir(alias, envWith, 'win32'), false)
  assert.equal(shouldPrependExecutableDir(alias, envWithout, 'win32'), true)
  assert.equal(shouldPrependExecutableDir('C:\\Program Files\\PowerShell\\7\\pwsh.exe', envWith, 'win32'), true)
  assert.equal(shouldPrependExecutableDir('pwsh', envWith, 'win32'), false)
})

test('Controller：选中官方 MSIX 别名且 WindowsApps 已在 PATH 时，不把 WindowsApps 前置到 PATH', async () => {
  const aliasDir = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps'
  const alias = `${aliasDir}\\pwsh.exe`
  const { shell, ref } = makeMockShell(undefined)
  const ctx = makeFakeCtx(shell)
  const originalPath = `C:\\Windows;${aliasDir}`
  const env = { PATH: originalPath, LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', SystemRoot: 'C:\\Windows' }
  const files = new Map([[alias, 'symlink']])
  const fakeFs = {
    ...fakeLstatFs(files),
    existsSync: (p) => files.has(p),
  }
  const spawnImpl = (exe) => {
    if (String(exe).toLowerCase().includes('windowsapps')) {
      return makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|7.7.1|Core` }, closeDelayMs: 1 })
    }
    return makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|5.1.26100|Desktop` }, closeDelayMs: 1 })
  }
  const settings = normalizeConfig({ recheckIntervalMs: 0, includePortablePwsh: false }, env)
  const c = new PreferPwsh7Controller(ctx, settings, { env, fs: fakeFs, platform: 'win32', spawnImpl })
  await c.start()
  assert.equal(c.state.mode, 'powershell7')
  assert.equal(c.state.version, '7.7.1')
  assert.equal(ref.get(), alias)
  assert.equal(c.state.source, 'store-alias')
  assert.equal(c.pathPinner.appliedDir, null)
  assert.equal(env.PATH, originalPath)
  c.dispose()
  assert.equal(env.PATH, originalPath)
})

test('discoverPortablePwsh 逻辑：includePortablePwsh 控制是否纳入豆包沙箱便携 PS7', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PATH: '' }
  const basesRoot = 'C:\\Users\\u\\AppData\\Local\\Doubao\\User Data\\sandbox_runtime\\bases'
  const files = new Map([
    [`${basesRoot}\\hashA\\pwsh\\pwsh.exe`, 'file'],
    [`${basesRoot}\\hashB\\pwsh\\pwsh.exe`, 'file'],
  ])
  const fakeFs = {
    ...fakeLstatFs(files),
    readdirSync() {
      return [
        { name: 'hashA', isDirectory: () => true, isSymbolicLink: () => false },
        { name: 'hashB', isDirectory: () => true, isSymbolicLink: () => false },
      ]
    },
    statSync(target) {
      const mt = String(target).includes('hashB') ? 2000 : 1000
      return { isFile: () => true, mtimeMs: mt }
    },
  }
  const on = collectPs7Candidates(
    normalizeConfig({ includePortablePwsh: true }),
    {},
    { env, fs: fakeFs, platform: 'win32' },
  ).candidates.filter((c) => c.source === 'portable-bundled')
  assert.equal(on.length, 2)
  assert.ok(on[0].path.includes('hashB')) // mtime 新的排前面

  const off = collectPs7Candidates(
    normalizeConfig({ includePortablePwsh: false }),
    {},
    { env, fs: fakeFs, platform: 'win32' },
  ).candidates.filter((c) => c.source === 'portable-bundled')
  assert.equal(off.length, 0)
})

test('detectPowerShell7：严格按候选优先级选第一个成功者（而非跑得最快的低优先级候选）', async () => {
  const env = { ProgramFiles: 'C:\\PF', PATH: '' }
  const files = new Map([
    ['C:\\First\\pwsh.exe', 'file'],
    ['C:\\Second\\pwsh.exe', 'file'],
  ])
  const settings = normalizeConfig({
    extraPaths: ['C:\\First\\pwsh.exe', 'C:\\Second\\pwsh.exe'],
    includePortablePwsh: false,
  }, env)
  const spawnImpl = (exe) => {
    if (exe.includes('First')) {
      return makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|7.2.0|Core` }, closeDelayMs: 80 })
    }
    return makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|7.9.0|Core` }, closeDelayMs: 5 })
  }
  const r = await detectPowerShell7(settings, {}, {
    env,
    fs: fakeLstatFs(files),
    platform: 'win32',
    spawnImpl,
  })
  assert.equal(r.selected.path, 'C:\\First\\pwsh.exe')
  assert.equal(r.selected.version, '7.2.0')
})

test('detectFallback：fallbackPath 坏掉时跳过，最终回退到可运行的 PS5.1', async () => {
  const env = { SystemRoot: 'C:\\Windows', PATH: '' }
  const files = new Map([
    ['C:\\Broken\\powershell.exe', 'file'],
    ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'file'],
  ])
  const settings = normalizeConfig({ fallbackPath: 'C:\\Broken\\powershell.exe' }, env)
  const spawnImpl = (exe) => {
    if (exe.includes('Broken')) return makeFakeChild({ autoClose: { code: 1, stderr: 'cannot start' } })
    return makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|5.1.26100|Desktop` } })
  }
  const fb = await detectFallback(settings, {}, { env, fs: fakeLstatFs(files), platform: 'win32', spawnImpl })
  assert.equal(fb.selected.path, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(fb.selected.isPowerShell7, false)
  assert.equal(fb.selected.edition, 'Desktop')
})

function makeMockShell(initialDeclared = undefined) {
  const ref = createMutableRef(initialDeclared)
  let declaredCache
  let resolvedCache
  const shell = {
    config: { pwshPath: ref },
    get pwshPath() {
      const declared = ref.get()
      if (declared !== declaredCache) {
        declaredCache = declared
        if (typeof declared === 'string' && declared.length > 0) resolvedCache = declared
        else resolvedCache = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      }
      return resolvedCache
    },
    get program() {
      return { dialect: 'pwsh', executable: shell.pwshPath }
    },
  }
  return { shell, ref }
}

test('ShellBinding 与 ProcessPathPinner：volatile 读写、外部修改识别、精确恢复与 PATH 清理', () => {
  const { shell, ref } = makeMockShell(undefined)
  const b = new ShellBinding(shell)
  assert.equal(b.supported, true)
  assert.equal(b.originalDeclaredRaw, undefined)
  assert.equal(b.setPath('C:\\PS7\\pwsh.exe'), true)
  assert.equal(shell.program.executable, 'C:\\PS7\\pwsh.exe')
  assert.deepEqual(b.externalDeclaredRaw(), { changed: false, value: 'C:\\PS7\\pwsh.exe' })

  // 外部手动改配置
  ref[VOLATILE_WRITE]('C:\\Manual\\powershell.exe')
  assert.equal(b.externalDeclaredRaw().changed, true)
  assert.equal(b.externalDeclaredRaw().value, 'C:\\Manual\\powershell.exe')
  b.adoptExternalPath('C:\\Manual\\powershell.exe')
  assert.equal(b.externalDeclaredRaw().changed, false)

  // 手动清空也算外部变更
  ref[VOLATILE_WRITE]('')
  assert.equal(b.externalDeclaredRaw().changed, true)

  // 恢复原值（含 undefined 原貌）
  b.restoreOriginal()
  assert.equal(ref.get(), undefined)
  assert.equal(shell.program.executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')

  const env = { PATH: 'C:\\Bin;C:\\Windows' }
  const pinner = new ProcessPathPinner(env, 'win32')
  pinner.applyDir('C:\\PS7')
  pinner.applyDir('C:\\PS7') // 幂等
  assert.equal(env.PATH, 'C:\\PS7;C:\\Bin;C:\\Windows')
  env.PATH = 'C:\\Other;' + env.PATH // 外部也在前面插了路径
  pinner.clear()
  assert.equal(env.PATH, 'C:\\Other;C:\\Bin;C:\\Windows')
})

function makeFakeCtx(shell) {
  const sections = []
  const active = new Map()
  const listeners = new Map()
  const logs = []
  return {
    shell,
    sections,
    logs,
    activeSections: () => [...active.values()].map((s) => s.definition),
    listeners,
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
      error: (m) => logs.push(['error', m]),
    },
    systemPrompt: {
      section(def) {
        sections.push(def)
        active.set(sections.length - 1, { definition: def })
        let idx = sections.length - 1
        const d = () => {
          if (active.delete(idx)) return
        }
        return d
      },
    },
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
  }
}

test('Controller 全生命周期：PS7 接管 -> 无变化不重复改提示词 -> 文件消失回退 PS5.1 -> 调用前自愈 -> dispose 还原', async () => {
  const { shell, ref } = makeMockShell(undefined)
  const ctx = makeFakeCtx(shell)
  const env = { PATH: 'C:\\Bin;C:\\Windows', SystemRoot: 'C:\\Windows' }
  const files = new Map([
    ['C:\\PS7\\pwsh.exe', 'file'],
    ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'file'],
  ])
  const fakeFs = {
    ...fakeLstatFs(files),
    existsSync: (p) => files.has(p),
  }
  const spawnImpl = (exe) => {
    if (String(exe).toLowerCase().includes('ps7')) {
      return makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|7.6.4|Core` }, closeDelayMs: 1 })
    }
    return makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|5.1.26100|Desktop` }, closeDelayMs: 1 })
  }

  const settings = normalizeConfig({
    preferredPath: 'C:\\PS7\\pwsh.exe',
    recheckIntervalMs: 0, // 测试里关定时器，手动驱动
  }, env)
  const c = new PreferPwsh7Controller(ctx, settings, { env, fs: fakeFs, platform: 'win32', spawnImpl })
  await c.start()

  assert.equal(c.state.mode, 'powershell7')
  assert.equal(ref.get(), 'C:\\PS7\\pwsh.exe')
  assert.equal(shell.program.executable, 'C:\\PS7\\pwsh.exe')
  assert.equal(ctx.activeSections().length, 1)
  assert.equal(ctx.activeSections()[0].name, PROMPT_SECTION_NAME)
  assert.equal(ctx.activeSections()[0].interpolate, false)
  assert.match(ctx.activeSections()[0].text, /PowerShell 7/)
  assert.equal(env.PATH.startsWith('C:\\PS7;'), true)

  // 重复刷新但状态未变 -> 不重新注册提示词（避免会话内无意义提示词更新）
  const sectionCountAfterStart = ctx.sections.length
  await c.refresh()
  assert.equal(ctx.sections.length, sectionCountAfterStart)
  assert.equal(ctx.activeSections().length, 1)

  // 模拟 PS7 文件被外部清理删除，并且探测找不到其他 PS7
  files.delete('C:\\PS7\\pwsh.exe')
  const origPreferred = c.settings.preferredPath
  c.settings.preferredPath = ''
  c.settings.includePortablePwsh = false

  // 模拟模型调用 pwsh 工具触发 tools/execute 预检
  const execListener = ctx.listeners.get('tools/execute')
  assert.equal(typeof execListener, 'function')
  let nextCalls = 0
  await execListener({ name: 'pwsh' }, async () => {
    nextCalls++
    // next 被执行时，回退应该已经完成（绑定已切到 PS5.1）
    assert.equal(shell.program.executable.toLowerCase(), 'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe')
    return { ok: true }
  })
  assert.equal(nextCalls, 1)
  c.settings.preferredPath = origPreferred

  assert.equal(c.state.mode, 'fallback')
  assert.equal(c.state.edition, 'Desktop')
  const activeSections = ctx.activeSections()
  assert.equal(activeSections.length, 1)
  assert.match(activeSections[0].text, /Windows PowerShell 5\.1/)
  assert.match(activeSections[0].text, /禁止 `&&`/)
  assert.equal(env.PATH, 'C:\\Bin;C:\\Windows') // 回退后撤销了 PS7 PATH 前置

  // 卸载/停用：归还原始 ref 与提示词
  c.dispose()
  assert.equal(ref.get(), undefined)
  assert.equal(ctx.activeSections().length, 0)
  assert.equal(ctx.listeners.size, 0)
})

test('Controller：用户运行中手动改成 PS5.1 路径时被尊重并给出 5.1 语法指引；手动清空后恢复自动', async () => {
  const { shell, ref } = makeMockShell('')
  const ctx = makeFakeCtx(shell)
  const env = { PATH: '', SystemRoot: 'C:\\Windows' }
  const files = new Map([
    ['C:\\PS7\\pwsh.exe', 'file'],
    ['C:\\CustomPS5\\powershell.exe', 'file'],
    ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'file'],
  ])
  const fakeFs = {
    ...fakeLstatFs(files),
    existsSync: (p) => files.has(p),
  }
  const spawnImpl = (exe) => {
    if (String(exe).toLowerCase().endsWith('powershell.exe') && !String(exe).includes('PS7')) {
      return makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|5.1.19041|Desktop` }, closeDelayMs: 1 })
    }
    return makeFakeChild({ autoClose: { code: 0, stdout: `${PROBE_MARKER}|7.6.4|Core` }, closeDelayMs: 1 })
  }
  const settings = normalizeConfig({
    preferredPath: 'C:\\PS7\\pwsh.exe',
    recheckIntervalMs: 0,
    respectManualOverride: true,
  }, env)
  const c = new PreferPwsh7Controller(ctx, settings, { env, fs: fakeFs, platform: 'win32', spawnImpl })
  await c.start()
  assert.equal(c.state.mode, 'powershell7')

  // 模拟用户在 Shell 设置中手动写 pwshPath = powershell.exe
  ref[VOLATILE_WRITE]('C:\\CustomPS5\\powershell.exe')
  await c.refresh()
  assert.equal(c.state.mode, 'fallback')
  assert.equal(c.state.source, 'manual-override')
  assert.equal(ref.get(), 'C:\\CustomPS5\\powershell.exe')
  assert.match(ctx.activeSections()[0].text, /Windows PowerShell 5\.1/)

  // 用户清空回 '' -> 恢复插件自动 PS7 优先
  ref[VOLATILE_WRITE]('')
  await c.refresh()
  assert.equal(c.state.mode, 'powershell7')
  assert.equal(ref.get(), 'C:\\PS7\\pwsh.exe')
  c.dispose()
  assert.equal(ref.get(), '') // 插件启动前原配置就是 ''
})

test('buildPromptText：状态文本不包含时间戳且不同模式输出稳定可区分', () => {
  const a = buildPromptText({ mode: 'powershell7', activePath: 'C:\\PS7\\pwsh.exe', version: '7.6.4' })
  const b = buildPromptText({ mode: 'powershell7', activePath: 'C:\\PS7\\pwsh.exe', version: '7.6.4', updatedAt: '2026-12-31T00:00:00Z' })
  assert.equal(a, b)
  const f = buildPromptText({ mode: 'fallback', activePath: 'C:\\powershell.exe', version: '5.1.26100', edition: 'Desktop' })
  assert.notEqual(a, f)
  assert.match(f, /\$LASTEXITCODE/)
})
