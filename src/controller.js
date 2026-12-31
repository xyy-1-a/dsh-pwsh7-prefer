// PowerShell 7 优先执行控制器：串起探测 → 绑定 → 回退 → 提示词 → 健康检查 → 生命周期回收。

import fs from 'node:fs'
import path from 'node:path'
import { ShellBinding, ProcessPathPinner } from './binding.js'
import { detectPowerShell7, detectFallback, probeExecutable, isSpawnableEntry, shouldPrependExecutableDir } from './detect.js'
import { PROMPT_SECTION_NAME, PROMPT_RETIREMENT_TEXT, buildPromptText } from './prompt.js'

function safeMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export class PreferPwsh7Controller {
  constructor(ctx, settings, deps = {}) {
    this.ctx = ctx
    this.settings = settings
    this.deps = deps
    this.logger = deps.logger ?? ctx?.logger ?? console
    this.binding = new ShellBinding(ctx?.shell)
    this.pathPinner = new ProcessPathPinner(deps.env ?? process.env, deps.platform ?? process.platform)
    this.platform = deps.platform ?? process.platform

    this.state = {
      mode: 'detecting',
      activePath: this.binding.executable() ?? '',
      version: null,
      edition: null,
      source: null,
      originalDeclaredPath: typeof this.binding.originalDeclaredRaw === 'string' ? this.binding.originalDeclaredRaw : '',
      candidatesCount: 0,
      lastError: null,
      updatedAt: new Date().toISOString(),
    }
    this.lastDetection = { probes: [], skippedMissing: [] }
    this.lastPromptText = undefined
    this.sectionDisposer = null
    this.lastSignature = ''
    this.lastStatusFileSignature = ''
    this.statusFileWarned = false
    this.timer = null
    this.inFlight = null
    this.disposed = false
    this.unsubExecute = null
  }

  detectionDeps() {
    return {
      env: this.deps.env ?? process.env,
      fs: this.deps.fs ?? fs,
      platform: this.platform,
      spawnImpl: this.deps.spawnImpl,
      now: this.deps.now,
      shouldStop: () => this.disposed,
      signal: this.deps.abortController?.signal,
    }
  }

  initialConfiguredDeclared() {
    const raw = this.binding.originalDeclaredRaw
    return typeof raw === 'string' ? raw.trim() : ''
  }

  shouldPrepend(exePath) {
    return shouldPrependExecutableDir(exePath, this.deps.env ?? process.env, this.platform)
  }

  // 启动：先注册一次初态提示词（避免极端探测超时时没有任何指引），随后立即执行首轮探测与接管。
  async start() {
    if (this.disposed) return this.getStatus()
    this.applyPrompt()
    this.writeStatusFile(true)

    this.unsubExecute = this.registerExecuteGuard()
    this.startTimer()

    await this.refresh()
    return this.getStatus()
  }

  registerExecuteGuard() {
    if (typeof this.ctx?.on !== 'function') return null
    const handler = async (exec, next) => {
      try {
        if (!this.disposed && this.settings.enabled && exec?.name === 'pwsh') {
          const active = this.state.mode === 'powershell7' ? this.state.activePath : ''
          const dDeps = this.deps.fs ? this.deps.fs : fs
          if (active && path.isAbsolute(active) && !isSpawnableEntry(active, dDeps)) {
            this.logger?.warn?.(`[pwsh7-prefer] 当前 PS7 可执行文件已不存在：${active}，立即重新探测…`)
            await this.refresh()
          }
        }
      } catch (error) {
        // 插件自身的预检异常绝不能阻断用户命令
        this.logger?.warn?.(`[pwsh7-prefer] 调用前预检失败（已放行命令）：${safeMessage(error)}`)
      }
      return next()
    }
    try {
      const disposer = this.ctx.on('tools/execute', handler)
      return typeof disposer === 'function' ? disposer : null
    } catch (error) {
      this.logger?.warn?.(`[pwsh7-prefer] 注册 tools/execute 健康预检失败（不影响主功能）：${safeMessage(error)}`)
      return null
    }
  }

  startTimer() {
    if (this.timer || this.settings.recheckIntervalMs <= 0) return
    this.timer = setInterval(() => {
      if (this.disposed) return
      void this.refresh()
    }, this.settings.recheckIntervalMs)
    this.timer.unref?.()
  }

  refresh() {
    if (this.disposed) return Promise.resolve(this.getStatus())
    if (this.inFlight) return this.inFlight
    this.inFlight = this.runRefresh()
      .catch((error) => {
        this.logger?.warn?.(`[pwsh7-prefer] 探测/绑定过程出现异常（保留当前 shell 配置）：${safeMessage(error)}`)
      })
      .finally(() => {
        this.inFlight = null
      })
    return this.inFlight
  }

  async runRefresh() {
    if (!this.binding.supported) {
      this.commitState({
        mode: 'unavailable',
        activePath: this.binding.executable() ?? '',
        version: null,
        edition: null,
        source: null,
        lastError: 'ctx.shell 不支持动态 pwshPath 配置（非 PwshLocalExecutor 兼容执行器）',
      })
      this.logger?.warn?.('[pwsh7-prefer] ctx.shell 未暴露可写的 config.pwshPath，已跳过绑定（仅输出提示词告警）')
      return
    }

    // 1) 检查用户在插件运行期间是否通过 Shell 设置手动改写了 pwshPath
    const external = this.binding.externalDeclaredRaw()
    if (external.changed) {
      const manual = typeof external.value === 'string' ? external.value.trim() : ''
      if (manual) {
        const probe = await probeExecutable(manual, { timeoutMs: this.settings.probeTimeoutMs }, this.detectionDeps())
        if (this.disposed) return
        if (probe.ran) {
          this.binding.adoptExternalPath(manual)
          if (this.settings.prependPath && probe.isPowerShell7 && this.shouldPrepend(manual)) {
            this.pathPinner.applyDir(path.dirname(manual))
          } else {
            this.pathPinner.clear()
          }
          this.commitState({
            mode: probe.isPowerShell7 ? 'powershell7' : 'fallback',
            activePath: this.binding.executable() || manual,
            version: probe.version ?? null,
            edition: probe.edition ?? null,
            source: 'manual-override',
            lastError: null,
          }, { manualProbe: { path: probe.path, isPowerShell7: probe.isPowerShell7, version: probe.version, edition: probe.edition } })
          this.logger?.info?.(`[pwsh7-prefer] 检测到外部手动 pwshPath 设置且可运行，已采纳：${manual}（${probe.version ?? '未知版本'} ${probe.edition ?? ''}）`)
          return
        }
        if (this.settings.respectManualOverride && manual.toLowerCase() !== this.state.activePath.toLowerCase()) {
          this.logger?.warn?.(`[pwsh7-prefer] 手动设置的 pwshPath 无法启动（${probe.error ?? 'unknown'}），转入自动探测以恢复可用 shell：${manual}`)
        }
      }
      // 手动清空回 ''（恢复自动）或手动路径不可运行：继续走正常自动检测
      if (!manual) this.binding.restoreOriginal()
    }

    // 2) 自动探测可用 PowerShell 7
    const configuredDeclared = this.initialConfiguredDeclared()
    const ps7 = await detectPowerShell7(
      this.settings,
      { externalDeclaredPath: configuredDeclared, currentExecutable: this.binding.executable() },
      this.detectionDeps(),
    )
    if (this.disposed) return
    this.lastDetection = { probes: ps7.probes, skippedMissing: ps7.skippedMissing }

    if (this.settings.logProbes) {
      for (const p of ps7.probes) {
        this.logger?.info?.(`[pwsh7-prefer] 候选 ${p.path} (${p.source}): ${p.isPowerShell7 ? `PS7 OK ${p.version}` : p.error ?? 'skip'}`)
      }
    }

    if (ps7.selected) {
      const target = ps7.selected.path
      const ok = this.binding.setPath(target)
      if (this.settings.prependPath && this.shouldPrepend(target)) this.pathPinner.applyDir(path.dirname(target))
      else this.pathPinner.clear()

      this.commitState({
        mode: ok ? 'powershell7' : 'unavailable',
        activePath: this.binding.executable() || target,
        version: ps7.selected.version,
        edition: ps7.selected.edition,
        source: ps7.selected.source,
        candidatesCount: ps7.candidatesCount,
        lastError: ok ? null : 'pwshPath 写入失败',
      }, { candidatesCount: ps7.candidatesCount, probeDurationMs: ps7.durationMs })

      return
    }

    // 3) 没有可用 PS7 → 回退链：先恢复原配置，再依次验证显式 fallbackPath / 原配置 / 原生默认解析 / 紧急 PS5.1
    this.binding.restoreOriginal()
    const nativeExecutable = this.binding.executable()
    const fb = await detectFallback(
      this.settings,
      { originalDeclaredPath: configuredDeclared, nativeExecutable },
      this.detectionDeps(),
    )
    if (this.disposed) return
    this.lastDetection.fallbackProbes = fb.probes

    if (fb.selected) {
      const target = fb.selected.path
      const ok = this.binding.setPath(target)
      if (this.settings.prependPath && fb.selected.isPowerShell7 && this.shouldPrepend(target)) {
        this.pathPinner.applyDir(path.dirname(target))
      } else {
        this.pathPinner.clear()
      }
      const mode = fb.selected.isPowerShell7 && ok ? 'powershell7' : (ok ? 'fallback' : 'unavailable')
      this.commitState({
        mode,
        activePath: this.binding.executable() || target,
        version: fb.selected.version ?? null,
        edition: fb.selected.edition ?? null,
        source: fb.selected.source,
        candidatesCount: ps7.candidatesCount,
        lastError: ok ? null : 'fallback pwshPath 写入失败',
      }, { fallbackReason: summarizeNoPs7Reason(ps7.probes), candidatesCount: ps7.candidatesCount })
      return
    }

    // 4) 连回退目标都无法启动（极端情况）：恢复插件前原始声明值，明确报告 unavailable
    this.binding.restoreOriginal()
    this.pathPinner.clear()
    this.commitState({
      mode: 'unavailable',
      activePath: this.binding.executable() ?? '',
      version: null,
      edition: null,
      source: null,
      candidatesCount: ps7.candidatesCount,
      lastError: summarizeFallbackFailure(fb.probes),
    }, { fallbackReason: summarizeNoPs7Reason(ps7.probes), candidatesCount: ps7.candidatesCount })
  }

  signatureOf(state) {
    return [state.mode, state.activePath, state.version ?? '', state.edition ?? '', state.source ?? ''].join('|')
  }

  commitState(patch, extra = {}) {
    if (this.disposed) return
    const next = {
      ...this.state,
      ...patch,
      updatedAt: new Date().toISOString(),
    }
    this.state = next

    const sig = this.signatureOf(next)
    const changed = sig !== this.lastSignature
    this.lastSignature = sig

    // 状态文件也只在关键运行事实变化时写（含额外诊断摘要），避免 60s 一次无意义磁盘写入
    const fileSig = `${sig}|${next.lastError ?? ''}|${JSON.stringify(extra)}`
    if (fileSig !== this.lastStatusFileSignature) {
      this.lastStatusFileSignature = fileSig
      this.writeStatusFile(true, extra)
    }

    this.applyPrompt()

    if (changed) {
      const summary = `${next.activePath || '(unknown)'}${next.version ? ` (PS ${next.version} ${next.edition ?? ''})` : ''} [source=${next.source ?? 'none'}]`
      if (next.mode === 'powershell7') {
        this.logger?.info?.(`[pwsh7-prefer] PowerShell 7 已接管 shell 执行器：${summary}`)
      } else if (next.mode === 'fallback') {
        this.logger?.warn?.(
          `[pwsh7-prefer] 未找到可用 PowerShell 7，已回退：${summary}；提示词已切换为兼容语法指引。` +
          '可运行 winget install --id Microsoft.PowerShell --source winget 安装 PS7，或在插件 config.preferredPath 指定 pwsh.exe。',
        )
      } else if (next.mode === 'unavailable') {
        this.logger?.error?.(`[pwsh7-prefer] shell 解释器不可用：${summary}；原因：${next.lastError ?? 'unknown'}`)
      }
    }
  }

  applyPrompt() {
    if (!this.settings.promptEnabled || !this.ctx?.systemPrompt || typeof this.ctx.systemPrompt.section !== 'function') {
      if (this.sectionDisposer) {
        try {
          this.sectionDisposer()
        } catch {
          // ignore
        }
        this.sectionDisposer = null
      }
      return
    }

    const text = buildPromptText(this.state)
    if (text === this.lastPromptText && this.sectionDisposer) return

    try {
      const nextDisposer = this.ctx.systemPrompt.section({
        name: PROMPT_SECTION_NAME,
        order: this.settings.promptOrder,
        text,
        interpolate: false,
        replacement: 'PowerShell 运行环境状态已更新（dsh-pwsh7-prefer）。',
        retirement: PROMPT_RETIREMENT_TEXT,
      })
      const prev = this.sectionDisposer
      this.sectionDisposer = nextDisposer
      this.lastPromptText = text
      if (typeof prev === 'function') {
        try {
          prev()
        } catch {
          // ignore
        }
      }
    } catch (error) {
      this.logger?.warn?.(`[pwsh7-prefer] 注册系统提示词段落失败（不影响 shell 绑定）：${safeMessage(error)}`)
    }
  }

  statusFilePath() {
    if (!this.settings.statusFile) return undefined
    return path.isAbsolute(this.settings.statusFile)
      ? this.settings.statusFile
      : path.resolve(process.cwd(), this.settings.statusFile)
  }

  writeStatusFile(force = false, extra = {}) {
    const target = this.statusFilePath()
    if (!target) return
    const payload = {
      ...this.getStatus(),
      diagnostics: { ...this.lastDetection, ...extra },
    }
    const tmp = `${target}.tmp-${process.pid}`
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
      fs.renameSync(tmp, target)
      this.statusFileWarned = false
    } catch (error) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {
        // ignore
      }
      if (!this.statusFileWarned || force) {
        this.statusFileWarned = true
        this.logger?.warn?.(`[pwsh7-prefer] 写入 statusFile 失败（${target}）：${safeMessage(error)}`)
      }
    }
  }

  getStatus() {
    return JSON.parse(JSON.stringify({
      ...this.state,
      platform: this.platform,
      bindingKind: this.binding.kind,
      supported: this.binding.supported,
      pathPrependedDir: this.pathPinner.appliedDir,
      disposed: this.disposed,
      lastDetection: this.lastDetection,
    }))
  }

  // 供外部主动触发一次重探测（例如 controller 服务 API 或测试调用）
  rescan() {
    return this.refresh()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true

    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.deps.abortController) {
      try {
        this.deps.abortController.abort()
      } catch {
        // ignore
      }
    }
    if (this.unsubExecute) {
      try {
        this.unsubExecute()
      } catch {
        // ignore
      }
      this.unsubExecute = null
    }
    if (this.sectionDisposer) {
      try {
        this.sectionDisposer()
      } catch {
        // ignore
      }
      this.sectionDisposer = null
    }

    // 归还 shell 配置与 PATH：卸载/禁用插件后不留任何运行时副作用
    this.binding.restoreOriginal()
    this.pathPinner.clear()
  }
}

function summarizeNoPs7Reason(probes = []) {
  if (!probes.length) return '未找到任何通过存在性检查的候选 pwsh.exe（系统未安装 PowerShell 7，PATH 中也没有 pwsh）'
  const sample = probes.slice(0, 5).map((p) => `${p.path}: ${p.error ?? (p.ran ? `PS ${p.version}` : 'failed')}`).join('; ')
  return sample
}

function summarizeFallbackFailure(probes = []) {
  if (!probes.length) return '回退候选列表为空'
  return `所有回退候选均启动失败：${probes.slice(0, 5).map((p) => `${p.path} (${p.error ?? 'failed'})`).join('; ')}`
}
