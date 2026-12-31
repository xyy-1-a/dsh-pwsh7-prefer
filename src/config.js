// dsh-pwsh7-prefer 配置：纯 JS 默认值与规整逻辑。
// 不依赖 Schemastery，因此插件本身零第三方依赖、零 @deepseek-ai 运行时 import，
// 任何 profile 通过 link 或路径直接加载都不需要额外的 node_modules junction。

export const defaultConfig = {
  // 总开关：false 时插件不接管 shell、不注入提示词
  enabled: true,
  // 显式指定优先的 PowerShell 7（pwsh.exe 完整路径或其所在目录）；空 = 自动探测
  preferredPath: '',
  // 额外候选（pwsh.exe 完整路径或目录列表，也可写成分号分隔的字符串）
  extraPaths: [],
  // 是否把官方 7-preview 安装目录纳入系统路径候选（排在正式版之后）
  includePreview: false,
  // 是否纳入已知的第三方便携版 PS7（例如豆包桌面版沙箱运行时自带的 pwsh 7），仅作官方版缺失时的兜底
  includePortablePwsh: true,
  // 单个候选可执行文件的探针超时（毫秒）
  probeTimeoutMs: 8000,
  // 候选探针并发数
  probeConcurrency: 4,
  // 单轮全量探测总预算（毫秒）：到期后不再启动新的候选探测
  probeBudgetMs: 20000,
  // 后台健康复检周期（毫秒）；0 = 关闭定时复检（仅靠启动探测与调用前存在性检查）
  recheckIntervalMs: 60000,
  // 找到 PS7 后把其目录前置到进程 PATH，使命令内部再调 pwsh 也命中 PS7；卸载/停用时恢复
  prependPath: true,
  // 无可用 PS7 时的显式回退可执行文件（不强制 PS7，但必须能跑通探针）；空 = 自动回退链
  fallbackPath: '',
  // 当原生 shell 解析结果也无法启动时，紧急回退到 Windows PowerShell 5.1 绝对路径
  emergencyFallback: true,
  // 用户在 Shell 设置里手动改了 pwshPath 且不是 PS7 时，是否尊重用户手动覆盖
  respectManualOverride: true,
  // 是否注入系统提示词（告诉模型当前实际解释器与应使用的语法）
  promptEnabled: true,
  // 系统提示词排序：官方 TOOL_PWSH = 1010，默认 1020 紧随其后
  promptOrder: 1020,
  // 可选：状态 JSON 落盘路径（每次状态变化原子写入），空 = 不写文件
  statusFile: '',
  // 排障：输出每个候选的探测结果到 Host 日志
  logProbes: false,
}

const MIN_PROBE_TIMEOUT_MS = 1000
const MAX_PROBE_TIMEOUT_MS = 60000

export function expandEnvVars(input, env = process.env) {
  if (typeof input !== 'string') return ''
  return input.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (match, name) => {
    const key = process.platform === 'win32' ? findEnvKey(env, name) : name
    const value = key === undefined ? undefined : env[key]
    return typeof value === 'string' && value.length > 0 ? value : match
  })
}

function findEnvKey(env, name) {
  if (Object.prototype.hasOwnProperty.call(env, name)) return name
  const lower = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return key
  }
  return undefined
}

function clampInt(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function cleanString(value, fallback = '') {
  return typeof value === 'string' ? value.trim().replace(/^"|"$/g, '').trim() : fallback
}

export function normalizeExtraPaths(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(';')
      : []
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim().replace(/^"|"$/g, '')
    if (trimmed) out.push(trimmed)
  }
  return out
}

// 把任意用户配置规整成完整、可安全使用的配置对象。
// patch 覆盖 config 时不会自动合并旧字段，这里为每个未填字段补默认值。
export function normalizeConfig(raw = {}, env = process.env) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  let recheckIntervalMs = input.recheckIntervalMs === undefined
    ? defaultConfig.recheckIntervalMs
    : clampInt(input.recheckIntervalMs, defaultConfig.recheckIntervalMs, 0, 86400000)
  if (recheckIntervalMs > 0 && recheckIntervalMs < 10000) recheckIntervalMs = 10000

  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : defaultConfig.enabled,
    preferredPath: expandEnvVars(cleanString(input.preferredPath), env),
    extraPaths: normalizeExtraPaths(input.extraPaths).map((p) => expandEnvVars(p, env)),
    includePreview: typeof input.includePreview === 'boolean' ? input.includePreview : defaultConfig.includePreview,
    includePortablePwsh: typeof input.includePortablePwsh === 'boolean' ? input.includePortablePwsh : defaultConfig.includePortablePwsh,
    probeTimeoutMs: clampInt(input.probeTimeoutMs, defaultConfig.probeTimeoutMs, MIN_PROBE_TIMEOUT_MS, MAX_PROBE_TIMEOUT_MS),
    probeConcurrency: clampInt(input.probeConcurrency, defaultConfig.probeConcurrency, 1, 8),
    probeBudgetMs: clampInt(input.probeBudgetMs, defaultConfig.probeBudgetMs, 5000, 120000),
    recheckIntervalMs,
    prependPath: typeof input.prependPath === 'boolean' ? input.prependPath : defaultConfig.prependPath,
    fallbackPath: expandEnvVars(cleanString(input.fallbackPath), env),
    emergencyFallback: typeof input.emergencyFallback === 'boolean' ? input.emergencyFallback : defaultConfig.emergencyFallback,
    respectManualOverride: typeof input.respectManualOverride === 'boolean' ? input.respectManualOverride : defaultConfig.respectManualOverride,
    promptEnabled: typeof input.promptEnabled === 'boolean' ? input.promptEnabled : defaultConfig.promptEnabled,
    promptOrder: Number.isFinite(input.promptOrder) ? input.promptOrder : defaultConfig.promptOrder,
    statusFile: expandEnvVars(cleanString(input.statusFile), env),
    logProbes: typeof input.logProbes === 'boolean' ? input.logProbes : defaultConfig.logProbes,
  }
}
