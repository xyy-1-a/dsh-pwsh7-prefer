// PowerShell 7 候选收集、真实进程探针与多级回退候选解析。
// 探针通过 Node child_process.spawn 直接启动候选可执行文件（不经过 bash / powershell 工具），
// 用 -EncodedCommand 传 UTF-16LE base64 脚本，彻底规避 Windows 命令行引号转义问题。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { expandEnvVars } from './config.js'

export const PROBE_MARKER = 'PS7PROBE'
export const PROBE_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  '$v=$PSVersionTable.PSVersion',
  `$s='${PROBE_MARKER}|' + $v.ToString() + '|' + $PSVersionTable.PSEdition.ToString()`,
  '[Console]::Out.WriteLine($s)',
].join(';')

export function buildProbeArgs(script = PROBE_SCRIPT) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
}

export function envValue(env, name, platform = process.platform) {
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name]
  if (platform === 'win32') {
    const lower = name.toLowerCase()
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === lower) return env[key]
    }
  }
  return undefined
}

export function parsePathEntries(pathEnv, platform = process.platform) {
  const delimiter = platform === 'win32' ? ';' : ':'
  const seen = new Set()
  const out = []
  for (const raw of String(pathEnv ?? '').split(delimiter)) {
    const trimmed = raw.trim().replace(/^"|"$/g, '')
    if (!trimmed) continue
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

export function isBareCommand(value) {
  return typeof value === 'string' && value.length > 0 && !/[\\/]/.test(value)
}

function lstatSafe(target, fsImpl = fs) {
  try {
    return fsImpl.lstatSync(target)
  } catch {
    return null
  }
}

// 与 DSH 官方 pwsh-local 一致：用 lstat 判断存在，兼容 Microsoft Store 的 pwsh.exe 执行别名（reparse point）。
export function isSpawnableEntry(target, fsImpl = fs) {
  const st = lstatSafe(target, fsImpl)
  return Boolean(st && (st.isFile() || st.isSymbolicLink()))
}

export function resolveOnPath(command, env = process.env, fsImpl = fs, platform = process.platform) {
  if (typeof command !== 'string' || !command.trim()) return undefined
  const trimmed = command.trim().replace(/^"|"$/g, '')
  const pathEnv = envValue(env, 'PATH', platform) ?? envValue(env, 'Path', platform) ?? ''
  const names = platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(trimmed)
    ? [`${trimmed}.exe`, trimmed]
    : [trimmed]
  for (const dir of parsePathEntries(pathEnv, platform)) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (isSpawnableEntry(candidate, fsImpl)) return candidate
    }
  }
  return undefined
}

function formatExeInput(raw, settingsEnv, fsImpl, platform, dirDefaultName) {
  const expanded = expandEnvVars(String(raw ?? ''), settingsEnv).trim().replace(/^"|"$/g, '')
  if (!expanded) return undefined
  if (isBareCommand(expanded)) {
    const found = resolveOnPath(expanded, settingsEnv, fsImpl, platform)
    return found ?? expanded
  }
  const full = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(expanded)
  const st = lstatSafe(full, fsImpl)
  if (st?.isDirectory()) return path.join(full, dirDefaultName)
  if (!st && platform === 'win32' && path.basename(full).toLowerCase() === 'pwsh' && !full.toLowerCase().endsWith('.exe')) {
    return `${full}.exe`
  }
  return full
}

export function systemPowerShell7Paths(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return []
  const pf = envValue(env, 'ProgramFiles', platform) || 'C:\\Program Files'
  const pf86 = envValue(env, 'ProgramFiles(x86)', platform)
  const localAppData = envValue(env, 'LOCALAPPDATA', platform)
  const userProfile = envValue(env, 'USERPROFILE', platform)
  const programData = envValue(env, 'ProgramData', platform) || 'C:\\ProgramData'

  const list = [
    path.join(pf, 'PowerShell', '7', 'pwsh.exe'),
    ...(pf86 ? [path.join(pf86, 'PowerShell', '7', 'pwsh.exe')] : []),
    ...(localAppData ? [path.join(localAppData, 'Programs', 'PowerShell', '7', 'pwsh.exe')] : []),
    ...(userProfile
      ? [
          path.join(userProfile, 'scoop', 'apps', 'pwsh', 'current', 'pwsh.exe'),
          path.join(userProfile, 'scoop', 'shims', 'pwsh.exe'),
        ]
      : []),
    path.join(programData, 'chocolatey', 'bin', 'pwsh.exe'),
  ]
  return list
}

export function previewPowerShell7Paths(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return []
  const pf = envValue(env, 'ProgramFiles', platform) || 'C:\\Program Files'
  const pf86 = envValue(env, 'ProgramFiles(x86)', platform)
  const localAppData = envValue(env, 'LOCALAPPDATA', platform)
  return [
    path.join(pf, 'PowerShell', '7-preview', 'pwsh.exe'),
    ...(pf86 ? [path.join(pf86, 'PowerShell', '7-preview', 'pwsh.exe')] : []),
    ...(localAppData ? [path.join(localAppData, 'Programs', 'PowerShell', '7-preview', 'pwsh.exe')] : []),
  ]
}

export function windowsAppsPwshPath(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return undefined
  const localAppData = envValue(env, 'LOCALAPPDATA', platform)
  return localAppData ? path.join(localAppData, 'Microsoft', 'WindowsApps', 'pwsh.exe') : undefined
}

// 是否指向 Microsoft Store / MSIX 安装的 pwsh.exe 执行别名（0 字节 reparse point）。
export function isWindowsAppsAlias(exePath, env = process.env, platform = process.platform) {
  if (platform !== 'win32' || typeof exePath !== 'string' || !exePath) return false
  const alias = windowsAppsPwshPath(env, platform)
  if (!alias) return false
  return path.resolve(exePath).toLowerCase() === path.resolve(alias).toLowerCase()
}

// 是否需要把可执行文件所在目录前置到 PATH：
// - 普通安装路径（如 Program Files\PowerShell\7、便携目录）：需要，让命令内部再调 pwsh 命中同一版本；
// - Store/MSIX 别名（WindowsApps）：若 WindowsApps 已在 PATH 中（典型情况）则不再前置，
//   避免把整个 WindowsApps 目录提到其他应用之前、改变 winget/python 等别名的解析顺序；
//   仅当 WindowsApps 不在 PATH 时（少见）才补充前置。
export function shouldPrependExecutableDir(exePath, env = process.env, platform = process.platform) {
  if (typeof exePath !== 'string' || !exePath || !path.isAbsolute(exePath)) return false
  const dir = path.dirname(exePath)
  if (isWindowsAppsAlias(exePath, env, platform)) {
    const pathEnv = envValue(env, 'PATH', platform) ?? envValue(env, 'Path', platform) ?? ''
    const present = parsePathEntries(pathEnv, platform).some(
      (entry) => path.resolve(entry).toLowerCase() === path.resolve(dir).toLowerCase(),
    )
    return !present
  }
  return true
}

export function windowsPowerShell51Paths(env = process.env, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32') return []
  const root = envValue(env, 'SystemRoot', platform) || 'C:\\Windows'
  const system32 = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (arch === 'ia32') {
    return [path.join(root, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), system32]
  }
  return [system32]
}

// 已知的第三方便携版 PowerShell 7：
// 例如豆包桌面版的 sandbox_runtime 会随包分发完整便携 pwsh 7（…/bases/<hash>/pwsh/pwsh.exe）。
// 返回按目录修改时间从新到旧排序的路径，避免命中应用升级后遗留的旧目录。
export function discoverPortablePwshPaths(env = process.env, fsImpl = fs, platform = process.platform) {
  if (platform !== 'win32') return []
  let localAppData = envValue(env, 'LOCALAPPDATA', platform)
  if (!localAppData) {
    const profile = envValue(env, 'USERPROFILE', platform)
    if (profile) localAppData = path.join(profile, 'AppData', 'Local')
  }
  if (!localAppData) return []

  const basesDir = path.join(localAppData, 'Doubao', 'User Data', 'sandbox_runtime', 'bases')
  let entries
  try {
    entries = fsImpl.readdirSync(basesDir, { withFileTypes: true })
  } catch {
    return []
  }

  const found = []
  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string') continue
    const isDir = typeof entry.isDirectory === 'function' && entry.isDirectory()
    const isLink = typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()
    if (!isDir && !isLink) continue
    const exe = path.join(basesDir, entry.name, 'pwsh', 'pwsh.exe')
    const st = (() => {
      try {
        return fsImpl.statSync(exe)
      } catch {
        return null
      }
    })()
    if (!st || (typeof st.isFile === 'function' && !st.isFile())) continue
    found.push({ path: exe, mtimeMs: Number(st.mtimeMs) || 0 })
  }
  found.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.path.localeCompare(b.path))
  return found.map((item) => item.path)
}

// 收集 PowerShell 7 候选（按优先级排序、去重，并预先剔除不存在的具体路径）。
// shellInfo: { externalDeclaredPath?: string, currentExecutable?: string }
export function collectPs7Candidates(settings, shellInfo = {}, deps = {}) {
  const env = deps.env ?? process.env
  const fsImpl = deps.fs ?? fs
  const platform = deps.platform ?? process.platform
  const exeName = platform === 'win32' ? 'pwsh.exe' : 'pwsh'

  const candidates = []
  const skippedMissing = []
  const seen = new Set()

  const push = (raw, source, { allowBare = false } = {}) => {
    if (typeof raw !== 'string' || !raw.trim()) return
    let resolved = formatExeInput(raw, env, fsImpl, platform, exeName)
    if (!resolved) return
    if (isBareCommand(resolved)) {
      if (allowBare) {
        const key = platform === 'win32' ? resolved.toLowerCase() : resolved
        if (seen.has(key)) return
        seen.add(key)
        candidates.push({ path: resolved, source })
      } else {
        skippedMissing.push({ path: resolved, source, reason: 'not-on-PATH' })
      }
      return
    }
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) return
    if (!isSpawnableEntry(resolved, fsImpl)) {
      skippedMissing.push({ path: resolved, source, reason: 'not-found' })
      return
    }
    seen.add(key)
    candidates.push({ path: resolved, source })
  }

  // 1) 插件显式 preferredPath（最高优先级）
  push(settings.preferredPath, 'preferredPath', { allowBare: true })

  // 2) 用户在 shell 执行器里手动配置/修改的 pwshPath（非本插件写入的值）
  if (shellInfo.externalDeclaredPath) push(shellInfo.externalDeclaredPath, 'shell-manual', { allowBare: true })

  // 3) 插件配置的 extraPaths
  for (const item of settings.extraPaths ?? []) push(item, 'extraPaths', { allowBare: true })

  // 4) 系统常见官方安装位置（正式版）
  for (const item of systemPowerShell7Paths(env, platform)) push(item, 'system')

  // 5) PATH 中的 pwsh.exe
  const pathEnv = envValue(env, 'PATH', platform) ?? envValue(env, 'Path', platform) ?? ''
  for (const dir of parsePathEntries(pathEnv, platform)) {
    const candidate = path.join(dir, exeName)
    // PATH 中命中 WindowsApps 时直接标为 store-alias，状态面板能一眼区分官方 MSIX/Store 版
    push(candidate, isWindowsAppsAlias(candidate, env, platform) ? 'store-alias' : 'PATH')
  }

  // 6) Microsoft Store / MSIX 执行别名（若不在 PATH 上）
  const storeAlias = windowsAppsPwshPath(env, platform)
  if (storeAlias) push(storeAlias, 'store-alias')

  // 7) 7-preview（可选）
  if (settings.includePreview) {
    for (const item of previewPowerShell7Paths(env, platform)) push(item, 'system-preview')
  }

  // 8) 第三方便携版（可选兜底，如豆包桌面版自带 pwsh 7）
  if (settings.includePortablePwsh) {
    for (const item of discoverPortablePwshPaths(env, fsImpl, platform)) push(item, 'portable-bundled')
  }

  // 当前执行器已是某个 pwsh 可执行文件（例如 PATH 别名解析后得到的自定义位置）时兜底纳入
  if (shellInfo.currentExecutable && /pwsh/i.test(path.basename(shellInfo.currentExecutable))) {
    push(shellInfo.currentExecutable, 'shell-current', { allowBare: false })
  }

  return { candidates, skippedMissing }
}

// 解析探针输出：识别 PS7PROBE|<version>|<edition> 哨兵行，避免启动横幅/警告干扰。
export function parseProbeOutput(stdoutText) {
  const lines = String(stdoutText ?? '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].replace(/^﻿/, '').trim()
    if (!line.startsWith(`${PROBE_MARKER}|`)) continue
    const parts = line.split('|')
    if (parts.length !== 3) return { matched: false }
    const version = parts[1]
    const edition = parts[2]
    const nums = version.split('.').map((x) => Number.parseInt(x, 10))
    const major = Number.isInteger(nums[0]) ? nums[0] : NaN
    const minor = Number.isInteger(nums[1]) ? nums[1] : NaN
    if (!Number.isInteger(major)) return { matched: false }
    const isPowerShell7 = major >= 7 && edition.toLowerCase() === 'core'
    return {
      matched: true,
      version,
      major,
      minor: Number.isInteger(minor) ? minor : 0,
      edition,
      isPowerShell7,
    }
  }
  return { matched: false }
}

const MAX_PROBE_STREAM_BYTES = 256 * 1024

// 对单个候选可执行文件做真实启动验证：退出码为 0 且输出哨兵行才算「能运行」。
export function probeExecutable(exePath, options = {}, deps = {}) {
  const timeoutMs = options.timeoutMs ?? 8000
  const spawnImpl = deps.spawnImpl ?? spawn
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())
  const signal = options.signal

  return new Promise((resolve) => {
    const startedAt = now()
    let settled = false
    let child = null
    let timer = null
    const outChunks = []
    let outBytes = 0
    const errChunks = []
    let errBytes = 0

    const finish = (partial) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      resolve({
        path: exePath,
        durationMs: Math.max(0, now() - startedAt),
        ...partial,
      })
    }

    const onAbort = signal
      ? () => {
          try {
            child?.kill('SIGKILL')
          } catch {
            // ignore
          }
          finish({ ok: false, ran: false, isPowerShell7: false, aborted: true, error: 'probe aborted' })
        }
      : undefined

    if (signal?.aborted) {
      onAbort()
      return
    }

    try {
      child = spawnImpl(exePath, buildProbeArgs(), {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, NO_COLOR: '1' },
      })
    } catch (error) {
      finish({
        ok: false,
        ran: false,
        isPowerShell7: false,
        error: `spawn threw: ${error?.code ? `${error.code} ` : ''}${error?.message ?? String(error)}`,
      })
      return
    }

    child.stdout?.on('data', (chunk) => {
      if (outBytes >= MAX_PROBE_STREAM_BYTES) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      outChunks.push(buf)
      outBytes += buf.length
    })
    child.stderr?.on('data', (chunk) => {
      if (errBytes >= MAX_PROBE_STREAM_BYTES) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      errChunks.push(buf)
      errBytes += buf.length
    })

    child.once('error', (error) => {
      finish({
        ok: false,
        ran: false,
        isPowerShell7: false,
        error: `${error?.code ? `${error.code} ` : ''}${error?.message ?? String(error)}`.trim(),
      })
    })

    child.once('close', (code, exitSignal) => {
      const stdoutText = Buffer.concat(outChunks).toString('utf8')
      const stderrText = Buffer.concat(errChunks).toString('utf8')
      if (code !== 0) {
        finish({
          ok: false,
          ran: false,
          isPowerShell7: false,
          exitCode: code ?? null,
          error: `exit code ${code ?? 'null'}${exitSignal ? ` (${exitSignal})` : ''}: ${stderrText.trim().slice(-200)}`.trim(),
        })
        return
      }
      const parsed = parseProbeOutput(stdoutText)
      if (!parsed.matched) {
        finish({
          ok: false,
          ran: false,
          isPowerShell7: false,
          exitCode: code,
          error: `missing probe marker; stdout=${stdoutText.trim().slice(0, 160)}`,
        })
        return
      }
      finish({
        ok: parsed.isPowerShell7,
        ran: true,
        isPowerShell7: parsed.isPowerShell7,
        version: parsed.version,
        major: parsed.major,
        minor: parsed.minor,
        edition: parsed.edition,
        exitCode: code,
        error: parsed.isPowerShell7 ? null : `not PowerShell 7 (version=${parsed.version}, edition=${parsed.edition})`,
      })
    })

    if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      try {
        child?.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish({
        ok: false,
        ran: false,
        isPowerShell7: false,
        timedOut: true,
        error: `probe timed out after ${timeoutMs}ms`,
      })
    }, timeoutMs)
  })
}

async function mapWithConcurrency(items, concurrency, worker, shouldStop) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = []
  const count = Math.max(1, Math.min(concurrency, items.length))
  for (let w = 0; w < count; w++) {
    workers.push((async () => {
      while (cursor < items.length) {
        if (shouldStop && shouldStop()) break
        const index = cursor++
        results[index] = await worker(items[index], index)
      }
    })())
  }
  await Promise.all(workers)
  return results
}

function summarizeProbe(probe) {
  if (!probe) return undefined
  return {
    path: probe.path,
    ok: Boolean(probe.ok),
    ran: Boolean(probe.ran),
    isPowerShell7: Boolean(probe.isPowerShell7),
    version: probe.version ?? null,
    edition: probe.edition ?? null,
    durationMs: probe.durationMs ?? null,
    timedOut: Boolean(probe.timedOut),
    aborted: Boolean(probe.aborted),
    error: probe.error ? String(probe.error).slice(0, 240) : null,
  }
}

// 探测 PowerShell 7：按候选优先级选第一个通过 PS7 验证（PSEdition=Core 且 Major>=7）的可执行文件。
export async function detectPowerShell7(settings, shellInfo = {}, deps = {}) {
  const now = deps.now ?? (() => Date.now())
  const { candidates, skippedMissing } = collectPs7Candidates(settings, shellInfo, deps)
  const startedAt = now()
  const deadline = startedAt + settings.probeBudgetMs

  const rawResults = await mapWithConcurrency(
    candidates,
    settings.probeConcurrency ?? 4,
    (candidate) =>
      probeExecutable(candidate.path, { timeoutMs: settings.probeTimeoutMs, signal: deps.signal }, deps)
        .then((res) => ({ ...candidate, ...res })),
    () => Boolean(deps.shouldStop?.()) || now() >= deadline,
  )

  const probes = []
  for (let i = 0; i < candidates.length; i++) {
    if (rawResults[i]) {
      probes.push({ source: candidates[i].source, ...summarizeProbe(rawResults[i]) })
    } else {
      probes.push({
        path: candidates[i].path,
        source: candidates[i].source,
        ok: false,
        ran: false,
        isPowerShell7: false,
        skipped: true,
        error: deps.signal?.aborted ? 'aborted' : 'probe budget exhausted before this candidate started',
      })
    }
  }

  // 严格按候选优先级顺序选第一个成功者，而不是按谁跑得快来选
  let selected = null
  for (let i = 0; i < candidates.length; i++) {
    const r = rawResults[i]
    if (r?.isPowerShell7 && r.ran) {
      selected = { path: candidates[i].path, source: candidates[i].source, version: r.version, edition: r.edition, durationMs: r.durationMs }
      break
    }
  }

  return {
    selected,
    probes,
    skippedMissing,
    candidatesCount: candidates.length,
    budgetExceeded: now() > deadline,
    durationMs: now() - startedAt,
  }
}

// 无可用 PS7 时构建回退候选列表：不强制 PS7（可以是 Windows PowerShell 5.1），但必须能真实启动并输出探针标记。
export function collectFallbackCandidates(settings, shellInfo = {}, deps = {}) {
  const env = deps.env ?? process.env
  const fsImpl = deps.fs ?? fs
  const platform = deps.platform ?? process.platform

  const rawList = []
  if (settings.fallbackPath) rawList.push({ raw: settings.fallbackPath, source: 'config.fallbackPath' })
  if (shellInfo.originalDeclaredPath) rawList.push({ raw: shellInfo.originalDeclaredPath, source: 'shell-original-config' })
  if (shellInfo.nativeExecutable) rawList.push({ raw: shellInfo.nativeExecutable, source: 'shell-native-default' })
  if (settings.emergencyFallback) {
    for (const p of windowsPowerShell51Paths(env, platform, deps.arch ?? process.arch)) {
      rawList.push({ raw: p, source: 'emergency-ps51' })
    }
  }

  const seen = new Set()
  const out = []
  for (const { raw, source } of rawList) {
    const resolved = formatExeInput(raw, env, fsImpl, platform, platform === 'win32' ? 'powershell.exe' : 'pwsh')
    if (!resolved) continue
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    // 具体路径先查存在性；裸命令（如原配置里的 "pwsh"）允许直接交给 spawn 做一次快速失败验证
    if (!isBareCommand(resolved) && !isSpawnableEntry(resolved, fsImpl)) continue
    out.push({ path: resolved, source })
  }
  return out
}

export async function detectFallback(settings, shellInfo = {}, deps = {}) {
  const candidates = collectFallbackCandidates(settings, shellInfo, deps)
  const probes = []
  let selected = null

  for (const candidate of candidates) {
    if (deps.shouldStop?.()) break
    const res = await probeExecutable(candidate.path, { timeoutMs: settings.probeTimeoutMs, signal: deps.signal }, deps)
    probes.push({ source: candidate.source, ...summarizeProbe(res) })
    // 回退目标只要求能真实启动并跑通命令（任何 PowerShell 版本均可）
    if (res.ran && res.exitCode === 0) {
      selected = {
        path: candidate.path,
        source: candidate.source,
        version: res.version ?? null,
        edition: res.edition ?? null,
        isPowerShell7: Boolean(res.isPowerShell7),
      }
      break
    }
  }

  return { selected, probes }
}
