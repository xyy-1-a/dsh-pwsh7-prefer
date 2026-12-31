// 把验证通过的 PowerShell 7 路径绑定到 DSH 的 ShellExecutor（ctx.shell）。
//
// DSH 官方 PwshLocalExecutor / SandboxPwshExecutor 的 pwshPath 字段是 Schemastery
// volatile 引用（this.config.pwshPath.get()，每次执行命令动态读取）。
// cosmokit 使用全局符号 Symbol.for('cosmokit.volatile.write') 写入引用，
// 因此直接通过这个全局 Symbol 写入即可兼容任意 cosmokit 模块实例，无需 import 外部包。

export const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
const NOT_WRITTEN = Symbol('not-written')

export function createMutableRef(initial = undefined) {
  let current = initial
  return {
    get: () => current,
    [VOLATILE_WRITE]: (value) => {
      current = value
    },
  }
}

function normalizeComparable(value, platform = process.platform) {
  const trimmed = String(value ?? '').trim().replace(/^"|"$/g, '')
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

export class ShellBinding {
  constructor(shell) {
    this.shell = shell ?? null
    this.config = this.shell && typeof this.shell === 'object' ? this.shell.config : undefined
    this.ref = this.config ? this.config.pwshPath : undefined
    this.kind = this.resolveKind()
    this.originalDeclaredRaw = this.readDeclaredRaw()
    this.lastWrittenRaw = NOT_WRITTEN
  }

  resolveKind() {
    if (this.ref && typeof this.ref.get === 'function' && typeof this.ref[VOLATILE_WRITE] === 'function') return 'volatile'
    if (this.ref && typeof this.ref.get === 'function' && typeof this.ref.set === 'function') return 'getset'
    if (this.config && typeof this.config === 'object' && Object.prototype.hasOwnProperty.call(this.config, 'pwshPath')) return 'plain'
    return 'unsupported'
  }

  get supported() {
    return this.kind !== 'unsupported'
  }

  readDeclaredRaw() {
    try {
      if (this.kind === 'volatile' || this.kind === 'getset') return this.ref.get()
      if (this.kind === 'plain') return this.config.pwshPath
    } catch {
      return undefined
    }
    return undefined
  }

  readDeclaredString() {
    const v = this.readDeclaredRaw()
    return typeof v === 'string' ? v : ''
  }

  writeDeclaredRaw(value) {
    try {
      if (this.kind === 'volatile') {
        this.ref[VOLATILE_WRITE](value)
        return true
      }
      if (this.kind === 'getset') {
        this.ref.set(value)
        return true
      }
      if (this.kind === 'plain') {
        this.config.pwshPath = value
        return true
      }
    } catch {
      return false
    }
    return false
  }

  setPath(exePath) {
    const ok = this.writeDeclaredRaw(exePath)
    if (ok) this.lastWrittenRaw = exePath
    return ok
  }

  // 插件已接管后，用户在 Shell 设置界面/配置编辑器里又改了 pwshPath：
  // 只有和插件最后一次写入值不同的声明值才算「外部手动修改」（含手动清空回 ''）。
  externalDeclaredRaw() {
    if (this.lastWrittenRaw === NOT_WRITTEN) return { changed: false, value: this.readDeclaredRaw() }
    const cur = this.readDeclaredRaw()
    return { changed: cur !== this.lastWrittenRaw, value: cur }
  }

  externalDeclaredString() {
    const { changed, value } = this.externalDeclaredRaw()
    return changed && typeof value === 'string' ? value : ''
  }

  adoptExternalPath(exePath) {
    this.lastWrittenRaw = exePath
  }

  restoreOriginal() {
    if (this.lastWrittenRaw === NOT_WRITTEN) return true
    const ok = this.writeDeclaredRaw(this.originalDeclaredRaw)
    if (ok) this.lastWrittenRaw = NOT_WRITTEN
    return ok
  }

  executable() {
    try {
      const fromProgram = this.shell?.program?.executable
      if (typeof fromProgram === 'string' && fromProgram.length > 0) return fromProgram
    } catch {
      // ignore getter failure
    }
    const declared = this.readDeclaredString()
    return declared || undefined
  }

  dialect() {
    try {
      return this.shell?.program?.dialect
    } catch {
      return undefined
    }
  }
}

// 管理子进程 PATH 中本插件前置的目录：只增删自己那一项，不覆盖其他来源对 PATH 的改动。
export class ProcessPathPinner {
  constructor(env = process.env, platform = process.platform) {
    this.env = env
    this.platform = platform
    this.appliedDir = null
  }

  currentPath() {
    if (!this.env) return ''
    return String(this.env.PATH ?? this.env.Path ?? '')
  }

  writePath(value) {
    if (!this.env) return
    this.env.PATH = value
  }

  applyDir(dir) {
    if (!this.env || typeof dir !== 'string' || !dir.trim()) return
    const trimmed = dir.trim()
    const sep = this.platform === 'win32' ? ';' : ':'
    const parts = this.currentPath().split(sep).map((p) => p.trim().replace(/^"|"$/g, '')).filter(Boolean)
    const remaining = parts.filter((p) => normalizeComparable(p, this.platform) !== normalizeComparable(trimmed, this.platform))
    const next = [trimmed, ...remaining].join(sep)
    if (next !== this.currentPath()) this.writePath(next)
    this.appliedDir = trimmed
  }

  clear() {
    if (!this.env || !this.appliedDir) return
    const sep = this.platform === 'win32' ? ';' : ':'
    const target = normalizeComparable(this.appliedDir, this.platform)
    const remaining = this.currentPath()
      .split(sep)
      .map((p) => p.trim().replace(/^"|"$/g, ''))
      .filter((p) => p && normalizeComparable(p, this.platform) !== target)
    const next = remaining.join(sep)
    if (next !== this.currentPath()) this.writePath(next)
    this.appliedDir = null
  }
}
