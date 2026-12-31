// dsh-pwsh7-prefer 插件入口（Host-only，纯 ESM，零外部依赖）。
//
// 作用：让 DeepSeek Harness 在 Windows 上的 pwsh 工具（及其底层 ctx.shell 执行器）
// 优先使用经过真实运行验证的 PowerShell 7（pwsh.exe），而不是静默回落到
// Windows PowerShell 5.1（powershell.exe）导致 PS7 语法频繁报错。
//
// 生效点：
// - ctx.shell（pwsh-sandbox / PwshLocalExecutor）在 host 平面是单例，
//   desktop/web 的所有 agent preset（default / 自定义 preset / 子代理）的 tool-pwsh 都消费它。
// - 修改其 volatile config.pwshPath 后，下一次命令（前台、后台、沙箱内）立即走新解释器。
// - 同时注入全局系统提示词段落，指引模型优先用 pwsh 工具并匹配当前解释器版本语法。

import { normalizeConfig } from './config.js'
import { PreferPwsh7Controller } from './controller.js'

export const name = 'dsh-pwsh7-prefer'
export const inject = ['shell', 'systemPrompt']

export async function apply(ctx, rawConfig = {}) {
  const settings = normalizeConfig(rawConfig)

  if (!settings.enabled) {
    ctx.logger?.info?.('[pwsh7-prefer] enabled=false，插件未启用')
    return
  }
  if (process.platform !== 'win32') {
    ctx.logger?.info?.(`[pwsh7-prefer] 当前平台 ${process.platform} 非 Windows，插件不接管 shell`)
    return
  }

  const abortController = new AbortController()
  const controller = new PreferPwsh7Controller(ctx, settings, { abortController })

  // 用 ctx.effect 托管整个生命周期：禁用插件、HMR 热重载配置、卸载 profile 时自动 dispose，
  // 恢复插件接管前的 pwshPath 原始声明值并还原 PATH、移除提示词段落与定时器。
  ctx.effect(() => {
    return () => controller.dispose()
  }, 'dsh-pwsh7-prefer: lifecycle')

  // 暴露给 Host 内部检查（例如脚本/调试工具通过 ctx.get('pwsh7Prefer')?.getStatus() 查看运行状态）
  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide('pwsh7Prefer', controller)
    } catch (error) {
      ctx.logger?.warn?.(`[pwsh7-prefer] ctx.provide('pwsh7Prefer') 失败（不影响主功能）：${error?.message ?? String(error)}`)
    }
  }

  ctx.logger?.info?.(
    `[pwsh7-prefer] 启动：当前 shell 解释器=${controller.binding.executable() ?? '(unknown)'}，开始探测 PowerShell 7…`,
  )

  await controller.start()
}
