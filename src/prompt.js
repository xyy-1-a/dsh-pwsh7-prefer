// 系统提示词文本生成：让模型清楚知道当前真实解释器是什么、优先用哪个工具、该写什么语法。
// 注意：文本只依赖稳定的运行事实（模式、路径、版本、版本族），不包含时间戳，
// 因此周期健康检查若未改变运行环境，不会产生任何提示词文本变化。

export const PROMPT_SECTION_NAME = 'dsh-pwsh7-prefer:shell-guidance'
export const PROMPT_RETIREMENT_TEXT = 'PowerShell 7 优先执行插件已停用，其 shell 使用指引不再适用。'

function cleanInline(value) {
  return String(value ?? '').replace(/[`\r\n]/g, '').trim()
}

export function buildPromptText(state) {
  const mode = state?.mode ?? 'detecting'

  if (mode === 'powershell7') {
    const exe = cleanInline(state.activePath) || 'pwsh'
    const version = cleanInline(state.version) || '7.x'
    return [
      '## Shell 运行环境：PowerShell 7 优先（插件已生效）',
      '',
      `当前 Windows 的 shell 执行器已绑定到经过真实运行验证的 PowerShell 7：\`${exe}\`（版本 ${version}，PSEdition=Core）。`,
      '',
      '执行命令请遵守以下规则：',
      '- **优先使用 `pwsh` 工具**执行本机命令。在 Windows 上不要优先选 `bash` 工具，也不要在命令里再套一层 `powershell` / `powershell.exe -Command ...`（那会退回到常报错的 Windows PowerShell 5.1）。',
      '- 直接按 PowerShell 7 语法编写：`$env:NAME` 读环境变量，路径用 Windows 原生形式（如 `C:\\...` 或 `E:\\...`），可使用 PS7 的 `&&`/`||`、三元 `?:`、`??` 等语法；不要把 bash 语法（`export A=B`、`2>/dev/null`、GNU 专属参数）直接写进 PowerShell。',
      '- 每次 `pwsh` 工具调用都是独立进程：工作目录优先用工具的 `workdir` 参数传递，不要假定上一次 `cd` 仍然生效。仅当确实需要交互式 stdin 或跨调用保持终端状态时，才使用终端类（terminal_open 等）工具。',
      '- 只有当用户明确要求或某项能力仅支持 Windows PowerShell 5.1 时，才显式调用 `powershell.exe`。',
    ].join('\n')
  }

  if (mode === 'fallback') {
    const exe = cleanInline(state.activePath) || 'powershell.exe'
    const version = cleanInline(state.version) || '未知版本'
    const edition = cleanInline(state.edition)
    const isDesktop51 = state.version
      ? (edition === 'Desktop' || /^5\./.test(state.version))
      : (edition === 'Desktop' || /powershell\.exe$/i.test(exe))

    if (isDesktop51) {
      return [
        '## Shell 运行环境：回退到 Windows PowerShell 5.1（避免语法报错）',
        '',
        `当前未探测到可用 PowerShell 7，插件已自动回退。\`pwsh\` 工具当前实际调用：\`${exe}\`（版本 ${version}，Windows PowerShell 5.1 Desktop）。`,
        '',
        '请严格遵守以下回退期语法规则（可显著减少 PS 5.1 解析报错）：',
        '- 执行本机命令仍**优先调用 `pwsh` 工具**（它当前已指向上述解释器），不要改用 `bash` 工具（除非用户明确要求 POSIX bash/WSL/Git Bash）。',
        '- **只使用 Windows PowerShell 5.1 兼容语法**：禁止 `&&` / `||` 链式操作符、三元 `? :`、`??` / `??=` / `?.` 空合并与空条件运算符、`ForEach-Object -Parallel` 等 PS7 专属语法。',
        '- 多命令串联改用分号 `;`（只关心顺序时）或 `cmd1; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; cmd2`（需短路时）；条件分支写 `if (...) { ... } else { ... }`。',
        '- 环境变量用 `$env:NAME`；路径写原生 Windows 形式；含中文的复杂脚本建议用 `-EncodedCommand` 或先写成脚本文件再执行，减少引号与编码问题；不要臆造 `pwsh` 专属的编码/终端行为。',
        '- 若用户安装官方 PowerShell 7（如 `winget install --id Microsoft.PowerShell --source winget`）或通过插件 `preferredPath` 指定 `pwsh.exe`，插件会在健康复检时自动切回 PowerShell 7，届时本提示也会更新。',
      ].join('\n')
    }

    return [
      '## Shell 运行环境：当前处于回退模式',
      '',
      `PowerShell 7 暂不可用，当前 shell 解释器为 \`${exe}\`（版本 ${version}${edition ? `，${edition}` : ''}）。`,
      '',
      '- 执行本机命令优先使用 `pwsh` 工具（它当前指向上述解释器），非必要不要调用 `powershell.exe` 或 `bash` 切换解释器。',
      '- 若命令因解释器版本差异报语法错误，先改用兼容语法或拆成简单命令执行，不要盲目重复同一条失败命令。',
      '- 可通过安装 PowerShell 7（`winget install --id Microsoft.PowerShell --source winget`）或配置插件 `preferredPath` 恢复 PowerShell 7。',
    ].join('\n')
  }

  if (mode === 'unavailable') {
    const exe = cleanInline(state.activePath) || '(未知)'
    return [
      '## Shell 运行环境告警（解释器探测异常）',
      '',
      `插件未能验证可用的 PowerShell 7，且回退解释器探测也未成功；当前 shell 配置指向 \`${exe}\`。`,
      '',
      '- 执行命令时优先尝试 `pwsh` 工具并使用最简单、兼容 Windows PowerShell 5.1 的语法；若连续出现解释器启动失败（ENOENT / spawn 失败），停止重试并向用户说明 shell 环境异常。',
      '- 建议用户在插件配置 `preferredPath` 中填入有效的 `pwsh.exe` 绝对路径，或安装官方 PowerShell 7（`winget install --id Microsoft.PowerShell --source winget`）。',
    ].join('\n')
  }

  return [
    '## Shell 运行环境检测中',
    '',
    '正在检测 PowerShell 7。在此之前执行本机命令请优先使用 `pwsh` 工具，避免显式调用 `powershell.exe`（Windows PowerShell 5.1）。',
  ].join('\n')
}
