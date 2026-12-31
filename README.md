# dsh-pwsh7-prefer

DeepSeek Harness（dsh）插件：让 Windows 上的 Agent 命令**优先在真正的 PowerShell 7（`pwsh.exe`）上执行**，未安装或运行失效时**自动回退**，并把当前真实解释器与对应语法规则实时写进系统提示词，避免模型按 PS7 语法写命令、却落在 Windows PowerShell 5.1 里报 `ParserError`。

- 纯 ESM JavaScript（免构建）、Host-only、**零第三方运行时依赖、零 `@deepseek-ai/*` 运行时 import**。
- 在 **Windows 11 + dsh 0.4.0-rc.1** 上实测通过：`desktop` / `web` 组合、真实 `SandboxPwshExecutor`（Windows ACL 沙箱）与非沙箱执行均验证。
- 官方 PowerShell 7（MSI / winget MSIX / Store）优先；没有官方版时可回退到常见便携版（可选），再不行按四级回退链回到 Windows PowerShell 5.1。

---

## 1. 它解决什么问题

DSH 0.4 在 Windows 默认给模型提供 `pwsh` 工具，工具描述写的是执行 `pwsh -Command`，模型因此会写出 PS7 语法（`??` 空合并、`? :` 三元、`&&`/`||` 链式操作符、`ForEach-Object -Parallel` 等）。

但底层执行器 `@deepseek-ai/dsh-pwsh-local` 的默认解析逻辑 `resolvePwshPath()` **只检查路径存在，不验证能否运行**，顺序是：

1. 配置里的 `pwshPath`（若非空）
2. `C:\Program Files\PowerShell\7\pwsh.exe`（存在即可）
3. `PATH` 各目录下的 `pwsh.exe`
4. **`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`（Windows PowerShell 5.1）**

如果机器上没装官方 PS7、`pwsh` 不在 PATH，或配置指向了失效路径，`ctx.shell.program.executable` 就会悄悄落到 **`powershell.exe`（5.1）**，与工具描述宣称的 `pwsh` 不一致 → 模型写 PS7 语法直接 `ParserError`，然后反复重试绕路。

本插件的做法：

1. 在插件自己的候选列表里**真实启动验证**每个 `pwsh.exe`（退出码 0 + `PSEdition=Core` + `Major>=7`），把验证通过的路径写入 `ctx.shell` 的 `pwshPath`（DSH 每次执行命令都会动态读取）；
2. 候选优先官方安装（`Program Files\PowerShell\7`、PATH、`WindowsApps` 执行别名），可选兜底扫描第三方便携版（例如豆包桌面版沙箱运行时自带的 `%LOCALAPPDATA%\Doubao\User Data\sandbox_runtime\bases\*\pwsh\pwsh.exe`，按目录新旧排序）；
3. 一个可用 PS7 都没有时，按四级回退链挑一个**实测能启动**的解释器（通常是 5.1），并把系统提示词切换成「PS 5.1 兼容语法」规则。

> 没装官方 7 时，也可先装官方版（推荐）：
> ```powershell
> winget install --id Microsoft.PowerShell --exact --source winget
> ```
> 装好后插件复检（默认 60s）或重启 DSH 会自动优先选中官方 7；官方版存在时不会再使用便携兜底候选。

---

## 2. 调用逻辑（Agent 的命令是怎么走到 PS7 的）

分三层，主次分明、不改写命令文本：

### 第 1 层：直接绑定底层执行器（硬路由，核心）

- DSH 的 `pwsh-sandbox`（`SandboxPwshExecutor`，继承 `PwshLocalExecutor`）挂载在 **Host 平面单例 `ctx.shell`** 上。Web/Desktop 下各 agent preset（默认、自定义 preset、子代理）里的 `tool-pwsh` 都消费同一个 `ctx.shell`。
- `PwshLocalExecutor` 每次执行命令都会通过 `this.config.pwshPath.get()` **动态读取**可执行文件路径（`argv[0]`，沙箱 `ctx.sandbox.confine` 包裹的也是这个 `argv[0]`）。
- 本插件把验证通过的 PS7 路径写入该 **volatile 引用**（用 cosmokit 的全局符号 `Symbol.for('cosmokit.volatile.write')` 写入，兼容不同模块实例，无需 import 外部包）。
- 结果：**下一次命令调用立即生效**，不需要重新注册工具或重启会话。前台命令、`run_in_background` 后台任务、超时转后台任务、沙箱内命令全部走同一个 PS7 可执行文件。
- 默认 `prependPath: true` 会把选中 PS7 所在目录前置到宿主进程 `PATH`（只管理自己那一项，卸载/停用时精准移除），使命令内部再调用 `pwsh` 也能命中 PS7。
  - **Store/MSIX 别名例外**：若选中的是 `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` 且 `WindowsApps` 已在 `PATH` 中（winget/MSIX 安装的典型情况），则**不再前置**，避免改变 `winget.exe`、`python.exe` 等其他别名的解析顺序；只有 `WindowsApps` 不在 `PATH` 时才补前置。

### 第 2 层：系统提示词指引（软路由，管工具选择与语法匹配）

- 通过 `ctx.systemPrompt.section` 在全局层注册段落 `dsh-pwsh7-prefer:shell-guidance`（默认 `order: 1020`，紧接官方 `TOOL_PWSH = 1010` 之后；`interpolate: false` 字面注入；主会话、子代理、preset 都会看到）。
- **PS7 生效时**告诉模型：
  - Windows 命令优先调用 `pwsh` 工具，不要优先用 `bash`，也不要在命令里再套一层 `powershell` / `powershell.exe -Command ...`；
  - 当前解释器路径与 PS7 版本（真实探测值），可直接使用 PS7 语法，注意 `$env:`、原生路径与 bash 语法差异；
  - 仅在明确要求或仅支持 PS5.1 的场景才显式调用 `powershell.exe`。
- **回退到 PS5.1 时**，提示词自动切换成「回退模式」：明确告知当前 `pwsh` 工具实际调用的是 PS 5.1（附真实路径与版本），要求只用 5.1 兼容语法（禁用 `&&`/`||`、`?:`、`??`/`?.` 等），并给出 `$LASTEXITCODE` 串联写法。
- 提示词文本不含时间戳、只在运行事实变化时更新，不会因为 60s 一次的健康复检而反复改写会话提示词。

### 第 3 层：运行期健康检查与自愈（不碰命令内容）

- **周期复检**：默认每 60s 后台复检当前 PS7（定时器 `unref()`，由 `ctx.effect` 托管，不阻止进程退出）。
- **调用前预检**：监听 `tools/execute`，当模型调用 `pwsh` 工具且插件处于 PS7 模式时，用 `lstat` 检查当前 PS7 文件是否还在；若已不存在（例如便携目录被所属应用升级清理），**在 `next()` 执行前完成重探测并切到新 PS7 或回退路径**。
- **安全边界（重要）**：
  - 插件**从不改写**模型的命令字符串，**从不**因为命令返回非零退出码就换解释器重跑——命令失败原样返回，避免有副作用的命令被执行两次。
  - 若模型在 `pwsh` 命令内部**主动写死 `powershell.exe`** 调 5.1，插件不强行篡改命令（有些系统管理任务确实只能用 5.1），由提示词规则约束。

---

## 3. PowerShell 7 检测机制

### 3.1 候选优先级顺序（去重、剔除不存在路径后依次探测）

| 顺序 | 候选来源 | 说明 |
|---|---|---|
| 1 | `config.preferredPath` | 用户显式指定 `pwsh.exe` 完整路径或其所在目录，最高优先级 |
| 2 | shell 配置里的非插件 `pwshPath` | 用户在 profile patch / Shell 设置页手动配置的 `pwshPath` |
| 3 | `config.extraPaths` | 额外候选列表（完整路径或目录，支持 `%ENV%` 环境变量） |
| 4 | 系统常见安装位置 | `%ProgramFiles%\PowerShell\7\pwsh.exe`、`%ProgramFiles(x86)%`、按用户安装的 `Programs\PowerShell\7`、Scoop（`shims` / `current`）、Chocolatey |
| 5 | `PATH` 中的 `pwsh.exe` | 逐个 PATH 目录查找；命中 `WindowsApps` 执行别名时来源标为 `store-alias` |
| 6 | Microsoft Store / MSIX 执行别名 | `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`（若不在 PATH；winget 安装官方 7 后通常已在用户 PATH 上，来源 `store-alias`） |
| 7 | `7-preview` 目录（可选） | `includePreview: true` 时纳入，排在正式版之后 |
| 8 | 第三方便携版 PS7（可选，兜底） | `includePortablePwsh: true`（默认开）：扫描 `%LOCALAPPDATA%\Doubao\User Data\sandbox_runtime\bases\*\pwsh\pwsh.exe`，按目录 mtime 从新到旧排列；官方版可用时不会走到这里 |

候选存在性用 `lstatSync`（与官方一致，兼容 Store 的 0 字节 reparse-point 执行别名）；不存在的具体路径只记入诊断，不会浪费进程启动。

### 3.2 真实启动探针（不是只看文件在不在）

对每个通过预筛的候选直接 `child_process.spawn`（`shell: false`、`windowsHide: true`、stdout/stderr 限长收集）：

```text
pwsh.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand <UTF-16LE Base64 脚本>
```

- 使用 **`-EncodedCommand`**，脚本以 UTF-16LE 编码为 Base64，无空格、无引号，彻底规避 Windows 命令行引号转义与中文编码问题。
- 探针脚本向 stdout 输出一行哨兵：`PS7PROBE|<PSVersion>|<PSEdition>`。
- **判定为可用 PS7 必须同时满足**：进程退出码 `0`、解析到哨兵行、`Major >= 7`、`PSEdition` 为 `Core`。
  - 系统 `powershell.exe`（PS 5.1）探针会返回 `ran=true, isPowerShell7=false, edition=Desktop`——绝不会把 5.1 误认成 7。
  - WindowsApps 空壳别名、损坏安装、启动即崩溃、卡死进程都会被排除（卡死超过 `probeTimeoutMs` 默认 8s 会 `SIGKILL` 杀掉探针进程并记为失败）。
- 候选按 `probeConcurrency`（默认 4）并发探测、受 `probeBudgetMs`（默认 20s）总预算约束，但**严格按优先级顺序选第一个通过者**（不会因为低优先级候选先跑完就选了低优先级版本）。

---

## 4. 回退机制

### 4.1 什么时候触发回退

- 首轮或复检时**没有任何候选通过 PS7 验证**（系统未装 PS7、`preferredPath` 失效、便携 pwsh 被清理等）。
- 用户在运行期间手动把 `pwshPath` 改成别的值（见 4.3）。

### 4.2 四级回退链（每一级都真实启动验证，要求「能跑通」，不要求必须是 PS7）

进入回退时，插件**先恢复原配置 `pwshPath`**，再按顺序验证并选定第一个可启动且输出探针哨兵的候选：

1. `config.fallbackPath`（用户显式指定的回退程序，若配置了）
2. 插件启动前用户原有的 `pwshPath` 配置值（若非空）
3. DSH 原生解析结果 `ctx.shell.program.executable`（即官方链当前算出的解释器，通常是 `powershell.exe`）
4. 紧急回退路径 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（`emergencyFallback: true` 默认开；32 位宿主优先 `Sysnative`）

- 选中回退目标后，也会把它**显式写入 volatile `pwshPath`**——这样即使官方原生链原本会返回不存在的裸命令名 `'pwsh'`（导致 spawn `ENOENT`），也能被换成实测能启动的解释器。
- 若四级回退全部启动失败（极端环境损坏）：恢复到插件接管前的原始声明值，状态置为 `unavailable`，系统提示词告警「解释器启动异常、不要反复重试」，并建议配置 `preferredPath` 或安装官方 PS7。

### 4.3 用户手动改设置的处理

插件运行中，如果用户在官方「Shell / 终端」设置卡片或 profile patch 里改了同一个 `pwshPath` 字段（其值与插件最后写入的值不同）：

- 新值能启动验证通过：直接采纳（是 PS7 则 `powershell7` 模式，是 PS 5.1 则 `fallback` 模式并给出 5.1 语法提示，状态来源 `manual-override`）。
- 用户把 `pwshPath` 清空回 `''`：视为恢复自动管理，重新自动探测 PS7。
- 新值无法启动：不保留坏路径，回到自动探测恢复 shell。

### 4.4 卸载 / 停用 / 热重载时归还现场

所有清理都挂在 `ctx.effect` 生命周期上：

- 恢复原 `config.pwshPath` 声明值（保留原值的 `undefined` / `''` 精确形态）；
- 从 `PATH` 中精准移除插件前置的那一项目录（不覆盖其他程序对 PATH 的改动）；
- 清除定时器、中止未完成探针、移除 `tools/execute` 监听、注销系统提示词段落。

---

## 5. 安装和启用

前提：Windows 10/11 x64、Node.js ≥ 18、已初始化对应的 DSH profile（`~/.dsh/profiles/<profile>`，桌面版默认 `desktop`）。推荐先装官方 PowerShell 7：

```powershell
winget install --id Microsoft.PowerShell --exact --source winget
```

### 方式 0：从 npm 安装（包已发布后）

在 DSH 插件页点「添加插件」，输入包名 **`dsh-pwsh7-prefer`** 即可；或用 CLI：

```powershell
dsh plugin --profile desktop add dsh-pwsh7-prefer
```

> 如果 DSH 使用 npmmirror 镜像且刚发布不久提示找不到，等镜像同步几分钟，或把安装源切到 npm 官方源后重试。

### 方式 A：仓库自带脚本（推荐，无 pnpm 全量重装副作用）

在插件目录（下称 `<插件目录>`，即本仓库 clone/下载后的目录）执行：

```powershell
# 装入 desktop（桌面版）并启用（默认）
node "<插件目录>\scripts\install.mjs"

# 装入 web 或 headless profile
node "<插件目录>\scripts\install.mjs" --profile web
node "<插件目录>\scripts\install.mjs" --profile headless

# 只安装依赖、暂不加入 bundles 启用
node "<插件目录>\scripts\install.mjs" --profile desktop --no-enable
```

脚本特点：

- 不用 `pnpm add` 重算整棵依赖树，只创建 junction + 原子更新 profile `package.json` 的两个字段（`dependencies` 与 `dsh.profile.bundles`），**不动其他插件版本**。
- 自动备份 `package.json`（和 `cordis.patch.yml`）到 `<profile>\backups\pwsh7-prefer\<时间戳>\`。
- `desktop` 正在运行时默认拒绝执行（防止与 Electron 争用 profile 文件）；确认无误可加 `--force`（仍需重启 Desktop 才生效）。
- 若目标 `node_modules\<包名>` 之前是别人的真实目录，不会删除，而是移到本次备份目录里保留。

### 方式 B：官方 CLI（等价于插件管理器的 pnpm 安装）

先完全退出 DeepSeek Harness Desktop，再执行：

```powershell
dsh plugin --profile desktop add "<插件目录>"
```

`dsh` 不在 PATH 时用桌面版自带 CLI 全路径（路径以你的实际安装位置为准，`<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd`）：

```bat
"<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "<插件目录>"
```

官方命令会完成 `pnpm` link、把含 `dsh.bundle` 声明的包加进 `dsh.profile.bundles`，并检查 `engines.dsh` 兼容性（本插件声明 `>=0.2.0`）。执行后**重启 DSH** 生效。

### 方式 C：手工配置、停用与卸载

- 用上面任一方式 link 好依赖后，也可以在 profile 的 `cordis.patch.yml`（`%USERPROFILE%\.dsh\profiles\<profile>\cordis.patch.yml`）手工插入或覆盖行：

  ```yaml
  - insert:
      - id: pwsh7-prefer
        name: dsh-pwsh7-prefer
  ```

- 临时停用而不卸载：在 profile `cordis.patch.yml` 里把 `pwsh7-prefer` 行设为 `disabled: true`（或设 `config.enabled: false`），重载/重启后 shell 立即归还官方默认行为。`patchReload: "live"` 的 profile 改配置可热重载；**改插件源码或新增 bundle 后需要完全重启 DSH**（ESM 缓存不热更源码）。
- 卸载（推荐配套脚本，干净移除 `bundles`、`dependencies` 与 junction 并备份；只解除指向本插件的 junction，**绝不删除插件源码**）：

  ```powershell
  node "<插件目录>\scripts\uninstall.mjs" --profile desktop
  ```

  重启 DSH 后彻底移除。

---

## 6. 插件配置项

配置写在 profile 的 `cordis.patch.yml`，**用行 id `pwsh7-prefer` 覆盖 `config`**。本插件为每个字段单独补默认值，所以**只写想改的字段即可**，不需要抄全表：

```yaml
- id: pwsh7-prefer
  config:
    preferredPath: ""        # 例如 "C:\\Program Files\\PowerShell\\7\\pwsh.exe" 固定用正式安装版
    recheckIntervalMs: 60000
    includePortablePwsh: true
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 不接管 shell、不注入提示词 |
| `preferredPath` | `""` | 优先 PS7 的 `pwsh.exe` 路径或所在目录（支持 `%ENV%`、带引号路径）；空 = 自动 |
| `extraPaths` | `[]` | 额外候选路径/目录列表（也可写分号分隔字符串），优先级在系统/PATH 之前、便携版更之前 |
| `includePreview` | `false` | 是否纳入 `PowerShell\7-preview` 目录 |
| `includePortablePwsh` | `true` | 是否纳入已知的第三方便携版 PS7（如豆包桌面版沙箱运行时自带的 pwsh 7），仅作官方版缺失时的兜底 |
| `probeTimeoutMs` | `8000` | 单个候选探针超时（毫秒），收敛在 1000–60000 |
| `probeConcurrency` | `4` | 并发探针数（1–8） |
| `probeBudgetMs` | `20000` | 单轮探测总预算（毫秒，5000–120000），到期不再启动新候选 |
| `recheckIntervalMs` | `60000` | 健康复检周期（毫秒）；`0` 关闭定时复检；非 0 最小 10000 |
| `prependPath` | `true` | PS7 激活时把其目录加到宿主 `PATH` 最前（Store/MSIX 别名已在 PATH 时跳过；退出/停用时移除） |
| `fallbackPath` | `""` | 无 PS7 时的首选回退可执行文件（必须能启动验证通过），空 = 自动回退链 |
| `emergencyFallback` | `true` | 原生解析解释器也不可用时，回退到 Windows PowerShell 5.1 绝对路径 |
| `respectManualOverride` | `true` | 运行中用户手动改 `pwshPath` 时是否采纳其可运行设置 |
| `promptEnabled` | `true` | 是否注入系统提示词段落 |
| `promptOrder` | `1020` | 提示词段落排序（官方 `TOOL_PWSH` 为 1010） |
| `statusFile` | `""` | 可选：把最新状态与候选诊断 JSON 原子写到指定路径（支持 `%USERPROFILE%` 等环境变量）；空 = 不写文件 |
| `logProbes` | `false` | 逐候选输出 info 日志（排障时打开） |

---

## 7. 验证与排障

### 7.1 自动化测试

```bash
npm test
# 等价于：
node --test tests/unit.test.mjs tests/install-scripts.test.mjs tests/integration.real.test.mjs
```

- `tests/unit.test.mjs`：候选优先级/去重/Store 别名标记、PATH 引号解析、PS7 vs PS5.1 探针分类、超时/ENOENT、并发选优先级最高者、四级回退、外部手动覆盖与恢复、提示词零抖动、WindowsApps 别名不重复前置 PATH、控制器全生命周期与卸载还原。
- `tests/install-scripts.test.mjs`：在临时 profile 上验证安装/幂等安装/卸载/保留其他依赖。
- `tests/integration.real.test.mjs`（需 Windows 且本机有 DSH）：真实加载官方 `PwshLocalExecutor` 类 + 真实 Cordis `Context` 跑 `apply()`，并真实执行 PS7 专属语法。需设置环境变量 `DSH_APP_ROOT` 指向 DSH 的 `resources\app` 目录（位于你的 DSH 安装目录下）；未找到 DSH 时该文件会自动跳过，不会导致失败：

  ```powershell
  $env:DSH_APP_ROOT = "<DSH 安装目录>\resources\app"
  npm test
  ```

### 7.2 实测参考（2026-12-31，Windows 11，dsh 0.4.0-rc.1）

- **真实 dsh 启动冒烟**（隔离 `DSH_HOME` + 完整 `dsh-base` / `dsh-web-app` + 真实 `SandboxPwshExecutor`）：控制器状态 `mode=powershell7`、`version=7.7.1`、`edition=Core`、`source=store-alias`、`pathPrependedDir=null`；`workspace-write` 沙箱与 `danger-full-access` 均 `exitCode=0`、`stderr=""`，输出 `OK_PS7_NC|OK_TERNARY|Core|7.7.1`（覆盖 `??` 空合并与三元 `?:` 等 PS7 专属语法）。
- **启动速度对比**（Node `spawn` 每次新进程、轮转顺序取中位数）：

  | 场景 | PS 5.1 | 便携版 7.6.4 | 官方 7.7.1（MSIX） |
  |---|---|---|---|
  | 空命令 `-EncodedCommand` | 160 ms | 300 ms | 227 ms |
  | DSH 同款 `-Command` + UTF-8 前导（空命令） | 165 ms | 321 ms | 249 ms |
  | 输出 `PSVersion` | 165 ms | 330 ms | 248 ms |
  | 200 项对象处理 + `Measure-Object` | 239 ms | 447 ms | 442 ms |

  **结论**：官方 7.7.1 纯启动比 7.6.4 便携版快约 70 ms（20–25%），但仍比 PS5.1 慢 65–85 ms；短 cmdlet 任务里 PS7 比 5.1 慢（新进程要加载 .NET 运行时与自动加载模块）。PS7 的真正收益是**消除语法错配报错、现代语法/并行能力、UTF-8 与维护活跃**；纯计算重循环（如 200 万次 `for` 累加）PS7 可快约 2–3 倍，`ForEach-Object -Parallel` 在并行任务上收益最大。

### 7.3 如何确认插件在工作

重启 DSH 后任选一种：

- **看会话工具调用**：让 Agent 执行一个 PS7 专属表达式（如 `$a=$null; $a ?? 'ok7'`）并输出 `$PSVersionTable.PSVersion.ToString()`；工具卡应为 `pwsh`。
- **配 `statusFile` 最直观**：在 `cordis.patch.yml` 给 `pwsh7-prefer` 加 `statusFile: '%USERPROFILE%\\.dsh\\pwsh7-status.json'`，插件状态变化时写入 `mode`（`powershell7` / `fallback` / `unavailable`）、`activePath`、`version`、`edition`、`source`、`pathPrependedDir` 与每次候选探测详情。成功日志默认 `info` 级别（DSH 默认日志过滤下不一定显示），回退日志是 `warn` 级别（会直接看到）。
- **Host 内部检查**：在调试探针插件里读 `ctx.get('pwsh7Prefer')?.getStatus()` 或 `ctx.shell.program.executable`。

### 7.4 常见现象对照表

| 现象 | 原因 / 处理 |
|---|---|
| 仍报 PS5 语法错误（`&&` / `??` / `? :` ParserError） | 先看工具卡 `command` 里是否模型自己写死了 `powershell -Command ...`（显式调 5.1）或用了 `bash` 工具；插件不会强行改写这种命令文本。确认 `ctx.shell` 已指向 `pwsh.exe` 且模型遵循提示词用 `pwsh` 工具。 |
| `statusFile` 显示 `source: portable-bundled` | 当前用的是第三方便携版 PS7（系统未装官方 PS7）。功能正常；便携目录可能随所属应用升级被清理，建议 `winget install --id Microsoft.PowerShell --exact --source winget` 安装官方版，装完无需改配置，插件优先级会自动切到官方版。 |
| 沙箱下报 `SandboxUnavailableError` / `grantWrite Win32 5` | Windows ACL 沙箱 runner 给工作区目录写 ACL 被拒，与解释器无关；把会话工作区换到纯英文 NTFS 路径（中文路径曾实测触发），或在会话权限里切到完全访问（自行评估风险）。 |
| 只读沙箱里 `.NET` 静态方法/COM 报错 | DSH 官方沙箱策略在只读模式下让 pwsh 跑在 `ConstrainedLanguage`，这是 DSH 原生安全策略（见 `dsh-tool-pwsh` 说明），不是插件回退；回退到 5.1 同样受此约束。 |
| 官方 Shell 设置卡片里看到的 `pwshPath` 变了 | 正常现象：插件改的就是同一个 volatile 字段，官方设置页/状态文件能看到当前生效值；卸载插件时会把运行期覆盖还原（不会永久改写 profile `package.json` / `cordis.patch.yml`）。 |
| Web 右侧 UI 手动开的「终端面板」仍是 `powershell` | UI 终端面板（`dsh-terminal-panel` 的 `preferredShells: ['pwsh','powershell']`）属于交互终端面板，不走 `ctx.shell`。插件把 PS7 目录前置到进程 PATH 后，按 `pwsh` 名称查找的新会话更容易命中 PS7，但已打开的终端会话不会中途更换进程。 |

### 7.5 常见误解：注册表里「5 的优先级比 7 高」？

**不是真的**。Windows 不存在让 PowerShell 5.1 压过 PowerShell 7 的全局「优先级」；两者是**不同文件名**的可执行程序，各走各的解析：

| 命令名 | 实际可执行文件 | 注册表 / 环境（装官方 7 后实测） |
|---|---|---|
| `powershell` / `powershell.exe` | 永远是 Windows PowerShell **5.1** | `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\powershell.exe` → `C:\WINDOWS\system32\WindowsPowerShell\v1.0\PowerShell.exe`；机器 `PATH` 含 `C:\Windows\System32\WindowsPowerShell\v1.0\` |
| `pwsh` / `pwsh.exe` | 官方 PowerShell 7（如 winget MSIX 安装） | `HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\pwsh.exe` → `C:\Program Files\WindowsApps\Microsoft.PowerShell_<版本>_x64__8wekyb3d8bbwe\pwsh.exe`；用户 `PATH` 含 `%LOCALAPPDATA%\Microsoft\WindowsApps`（其中 `pwsh.exe` 是 0 字节执行别名，指向该包） |

- 注册表 `App Paths` 只影响 Win+R / `ShellExecute` 之类按应用名启动，不参与命令行 `PATH` 查找；`pwsh.exe` 与 `powershell.exe` 根本不会互相抢占。
- 机器 PATH 里 5.1 的目录通常排在用户 PATH（`WindowsApps`）前面，但因为文件名不同，**顺序不产生 5 压 7 的效应**。
- 真正造成「5 优先 / 总回到 5」错觉的原因：
  1. 很多旧工具、脚本、定时任务、Win+X 菜单**写死了 `powershell.exe`**，拿到的一定是 5.1（微软为兼容性永久保留它，PowerShell 7 安装包不会替换 `powershell.exe`）；
  2. 没装 7（或 7 不在 PATH）时，像 DSH 0.4 的 `resolvePwshPath()` 这类自动回退逻辑会**主动退回 5.1**——这是软件回退策略，不是注册表优先级；
  3. 旧版 PowerShell 7 MSI 安装器把 `C:\Program Files\PowerShell\7` **追加**到 PATH 末尾，而 5.1 目录早就在 PATH 里——但只有写死 `powershell` 的调用才会命中 5.1；调用 `pwsh` 不受影响。
- 想让工具/模型总是用 7：调用 **`pwsh`**（本插件保证 `ctx.shell` 指向验证过的 7），不要依赖 `powershell`。

---

## 8. 目录结构

```text
package.json            bundle 清单（dsh.bundle.patch、platforms=["win32"]、engines.dsh >=0.2.0）
cordis.patch.yml        组合层：insert 插件行 id=pwsh7-prefer
LICENSE                 MIT
.github/workflows/      简单 CI（Windows：单元测试 + 安装/卸载脚本测试）
src/
  index.js              插件入口：inject=['shell','systemPrompt']，生命周期托管与 ctx.provide('pwsh7Prefer')
  config.js             纯 JS 默认配置与规整（零依赖、环境变量展开、范围收敛）
  detect.js             候选收集、便携版发现、-EncodedCommand 真实探针、并发优先级选择、四级回退验证
  binding.js            volatile pwshPath 读写（全局 Symbol）、外部手动改动识别、PATH 精准前置与回收
  prompt.js             PS7 模式 / PS5.1 回退模式 / 异常模式的系统提示词生成（无时间戳、幂等）
  controller.js         状态机：启动探测、绑定、回退、复检、调用前预检、statusFile、dispose 归还现场
locale/{zh,en}.json     插件管理器显示标题与简介
icon.svg                图标
scripts/
  install.mjs           确定性 link 安装 + bundles 启用（自动备份、防误删、desktop 运行保护）
  uninstall.mjs         安全卸载（移除 bundles/dependencies，只解除自身 junction，保留源码）
tests/
  unit.test.mjs         单元测试（假 fs / 假 spawn / 状态机与生命周期）
  integration.real.test.mjs  真实 Cordis + 真实 PwshLocalExecutor + 真实 PS7 执行测试（需 DSH_APP_ROOT）
  install-scripts.test.mjs   安装/卸载脚本在临时 profile 上的端到端测试
```

## License

[MIT](./LICENSE)
