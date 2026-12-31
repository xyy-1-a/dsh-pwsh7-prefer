// 本机真实集成测试（仅 Windows 运行）：
// 1) 真实探测本机 PowerShell 7（并证明系统自带的 PS 5.1 不会被误判为 PS7）。
// 2) 真实加载 DSH 官方 PwshLocalExecutor 类 + 真实 Cordis Context + 本插件 apply()，
//    让 Agent 同款 ctx.shell 真实执行 PS7 专属语法命令并校验 stdout。

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { normalizeConfig } from '../src/config.js'
import { detectPowerShell7, probeExecutable, windowsPowerShell51Paths, windowsAppsPwshPath } from '../src/detect.js'

function aliasExists(p) {
  if (!p) return false
  try {
    const st = fs.lstatSync(p)
    return st.isFile() || st.isSymbolicLink()
  } catch {
    return false
  }
}

// 自动定位 DeepSeek Harness 安装目录（其 resources/app 下才有 dsh/node_modules/@deepseek-ai/*）：
// 优先环境变量 DSH_APP_ROOT，其次尝试常见安装位置；找不到则跳过真实集成测试（不失败）。
function findDshAppRoot() {
  const candidates = [
    process.env.DSH_APP_ROOT,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'DeepSeek Harness', 'resources', 'app'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'DeepSeek Harness', 'resources', 'app.asar.unpacked'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    const probe = path.join(candidate, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-pwsh-local', 'lib', 'index.js')
    if (fs.existsSync(probe)) return candidate
  }
  return undefined
}

const DSH_APP = findDshAppRoot()
const SKIP_REAL = process.platform !== 'win32'
  ? '真实集成测试仅在 Windows 运行'
  : (DSH_APP ? false : '未找到 DeepSeek Harness 安装目录；设置 DSH_APP_ROOT=<DSH 安装目录>/resources/app 后重跑')
const PWSH_LOCAL_URL = DSH_APP
  ? pathToFileURL(path.join(DSH_APP, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-pwsh-local', 'lib', 'index.js')).href
  : undefined
const CORDIS_URL = DSH_APP
  ? pathToFileURL(path.join(DSH_APP, 'dsh', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')).href
  : undefined

function createSubprocessAdapter() {
  const makeReader = (store, maxBytes) => ({
    readFrom: (fromByte) => {
      const all = Buffer.concat(store.chunks)
      const capped = all.subarray(0, Math.min(all.length, maxBytes))
      const start = Math.max(0, Math.min(fromByte, capped.length))
      return {
        text: capped.subarray(start).toString('utf8'),
        lossy: store.truncated,
        nextOffset: capped.length,
        ...(store.spillPath ? { spillPath: store.spillPath } : {}),
      }
    },
  })

  return {
    spawn(spec) {
      const [exe, ...rest] = spec.argv
      const child = spawn(exe, rest, {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      const outStore = { chunks: [], bytes: 0, truncated: false }
      const errStore = { chunks: [], bytes: 0, truncated: false }
      const maxOut = spec.stdio?.stdout?.maxBytes ?? 65536
      const maxErr = spec.stdio?.stderr?.maxBytes ?? 65536

      child.stdout.on('data', (buf) => {
        if (outStore.bytes >= maxOut) {
          outStore.truncated = true
          return
        }
        outStore.chunks.push(buf)
        outStore.bytes += buf.length
      })
      child.stderr.on('data', (buf) => {
        if (errStore.bytes >= maxErr) {
          errStore.truncated = true
          return
        }
        errStore.chunks.push(buf)
        errStore.bytes += buf.length
      })

      if (spec.stdio?.stdin && typeof spec.stdio.stdin === 'object' && spec.stdio.stdin.data !== undefined) {
        child.stdin.end(spec.stdio.stdin.data)
      } else {
        child.stdin.end()
      }

      const done = new Promise((resolve, reject) => {
        child.once('error', (err) => reject(err))
        child.once('close', (code, signal) => resolve({ exitCode: code, signal: signal ?? null }))
      })

      if (spec.signal) {
        const onAbort = () => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
        if (spec.signal.aborted) onAbort()
        else spec.signal.addEventListener('abort', onAbort, { once: true })
      }

      return {
        collected: {
          stdout: makeReader(outStore, maxOut),
          stderr: makeReader(errStore, maxErr),
        },
        done,
        terminate() {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        },
      }
    },
  }
}

test('真实本机探测：找到可用 PS7，且 PS5.1 被正确识别为非 PS7', { skip: SKIP_REAL }, async () => {
  const settings = normalizeConfig({ probeTimeoutMs: 20000 })
  const found = await detectPowerShell7(settings, { currentExecutable: 'powershell.exe' })
  assert.ok(found.selected, `应在本机找到可用 PS7。probes=${JSON.stringify(found.probes.map((p) => ({ p: p.path, e: p.error })))}`)
  assert.equal(found.selected.isPowerShell7 !== false, true)
  assert.ok(Number(found.selected.version.split('.')[0]) >= 7)
  assert.equal(found.selected.edition, 'Core')

  // 官方安装（MSIX/Store 别名或 Program Files\PowerShell\7）存在时，必须优先选官方版而不是豆包便携版
  const alias = windowsAppsPwshPath()
  if (aliasExists(alias)) {
    assert.equal(path.resolve(found.selected.path).toLowerCase(), path.resolve(alias).toLowerCase(), '应选中官方 Store/MSIX 别名')
    assert.equal(/doubao/i.test(found.selected.path), false)
    assert.ok(['store-alias', 'PATH', 'system'].includes(found.selected.source))
  }

  const ps5Paths = windowsPowerShell51Paths()
  const ps5 = await probeExecutable(ps5Paths[0], { timeoutMs: 15000 })
  assert.equal(ps5.ran, true, 'Windows PowerShell 5.1 自身应能运行探针')
  assert.equal(ps5.isPowerShell7, false)
  assert.equal(ps5.edition, 'Desktop')

  console.log(`  [real] 选中 PS7: ${found.selected.path} (${found.selected.version}, ${found.selected.source}, 耗时 ${found.selected.durationMs}ms)`)
  console.log(`  [real] PS5.1 对照: ${ps5Paths[0]} -> version=${ps5.version}, edition=${ps5.edition}, isPowerShell7=${ps5.isPowerShell7}`)
})

test('真实 Cordis Context + 真实 PwshLocalExecutor + 插件 apply：ctx.shell 切换为 PS7 并真实执行 PS7 语法', { skip: SKIP_REAL }, async (t) => {
  const { Context } = await import(CORDIS_URL)
  const { PwshLocalExecutor } = await import(PWSH_LOCAL_URL)
  const plugin = await import(new URL('../src/index.js', import.meta.url).href)

  const root = new Context()
  const shell = Object.create(PwshLocalExecutor.prototype)
  const mkRef = (v) => {
    let cur = v
    return { get: () => cur, [Symbol.for('cosmokit.volatile.write')]: (nv) => { cur = nv } }
  }
  shell.ctx = { subprocess: createSubprocessAdapter() }
  shell.config = {
    cwd: mkRef(undefined),
    timeoutMs: mkRef(30000),
    maxTimeoutMs: mkRef(60000),
    maxOutputBytes: mkRef(65536),
    maxSpillBytes: mkRef(1024 * 1024),
    graceMs: mkRef(1000),
    pwshPath: mkRef(undefined), // 模拟本机默认：无 preferredPath 配置
  }
  shell.declaredPwshPath = undefined
  shell.resolvedPwshPath = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

  // 模拟 DSH 真实 systemPrompt.section 的注册表语义：disposer 只移除自己那一条注册项，按 name 后注册者生效
  const liveSections = new Map()
  let seq = 0
  const getActivePromptSection = (name) => {
    let found
    for (const entry of liveSections.values()) {
      if (entry.def.name === name) found = entry.def
    }
    return found
  }
  root.provide('shell', shell)
  root.provide('systemPrompt', {
    section(def) {
      const id = ++seq
      liveSections.set(id, { def })
      return () => liveSections.delete(id)
    },
  })

  // 确认未装插件前它确实落到 PS5.1（解释用户报错根因）
  assert.match(shell.program.executable.toLowerCase(), /powershell\.exe$/)

  const handle = root.plugin(plugin, { probeTimeoutMs: 20000 })
  try {
    await handle
    const ctrl = root.get('pwsh7Prefer')
    assert.ok(ctrl, '插件通过 ctx.provide 暴露了 pwsh7Prefer 控制器')
    assert.equal(ctrl.state.mode, 'powershell7', JSON.stringify(ctrl.getStatus().lastDetection.probes))

    const boundExe = shell.program.executable
    assert.ok(boundExe.toLowerCase().endsWith('pwsh.exe'), `应绑定到 pwsh.exe，实际 ${boundExe}`)
    assert.equal(path.resolve(boundExe), path.resolve(ctrl.state.activePath))
    const officialAlias = windowsAppsPwshPath()
    if (aliasExists(officialAlias)) {
      assert.equal(path.resolve(boundExe).toLowerCase(), path.resolve(officialAlias).toLowerCase(), '应绑定到已安装的官方 7 别名')
      assert.equal(/doubao/i.test(boundExe), false)
    }

    // 用真实 PwshLocalExecutor 执行 PS7 专属语法（空合并 ?? 与三元 ?: 在 PS5.1 会报解析错误）
    const command = [
      "$ErrorActionPreference='Stop'",
      "$a=$null",
      "$b=$a ?? 'PS7_NULL_COALESCE_OK'",
      "$c = if ($PSVersionTable.PSVersion.Major -ge 7) { 'MAJOR_GE_7_OK' } else { 'OLD' }",
      "Write-Output ($b + '|' + $c + '|' + $PSVersionTable.PSEdition + '|' + $PSVersionTable.PSVersion.ToString())",
    ].join('; ')

    const spec = shell.resolve({ command, workdir: process.cwd() })
    assert.equal(spec.workdir, process.cwd())
    const proc = await shell.execute(spec)
    const result = await proc.result()
    assert.equal(result.exitCode, 0, `exitCode=${result.exitCode}, stderr=${result.stderr.text}`)
    assert.match(result.stdout.text, /PS7_NULL_COALESCE_OK\|MAJOR_GE_7_OK\|Core\|7\./)
    assert.equal(result.stderr.text, '')

    const prompt = getActivePromptSection('dsh-pwsh7-prefer:shell-guidance')
    assert.ok(prompt)
    assert.equal(prompt.interpolate, false)
    assert.match(prompt.text, /PowerShell 7/)
    assert.ok(prompt.text.includes(boundExe))

    console.log(`  [real] PwshLocalExecutor 实际执行输出: ${result.stdout.text.trim()}`)
    console.log(`  [real] 绑定后 program.executable: ${shell.program.executable}`)

    await t.test('dispose 后恢复插件接管前的 pwshPath', async () => {
      await handle.dispose()
      assert.equal(shell.config.pwshPath.get(), undefined)
      assert.equal(getActivePromptSection('dsh-pwsh7-prefer:shell-guidance'), undefined)
      assert.equal(root.get('pwsh7Prefer'), undefined)
    })
  } finally {
    try {
      await handle.dispose()
    } catch {
      // ignore
    }
  }
})
