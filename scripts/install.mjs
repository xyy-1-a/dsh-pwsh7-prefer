#!/usr/bin/env node
// 确定性 link 安装 + 启用脚本（不触发全量 pnpm 重装，不改动 profile 里其他依赖）。
// 用法：
//   node scripts/install.mjs                        # 默认安装并启用到 desktop profile
//   node scripts/install.mjs --profile web          # 安装并启用到 web profile
//   node scripts/install.mjs --profile-dir D:\path  # 指定 profile 目录（测试/自定义 profile）
// 可选参数：--dsh-home <dir>、--no-enable（只装依赖不加入 bundles）、--force（忽略 desktop 运行中检查）

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(scriptDir, '..')

export function parseArgs(argv) {
  const opts = { profile: 'desktop', enable: true, force: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--profile') opts.profile = argv[++i]
    else if (a === '--profile-dir') opts.profileDir = argv[++i]
    else if (a === '--dsh-home') opts.dshHome = argv[++i]
    else if (a === '--no-enable') opts.enable = false
    else if (a === '--force') opts.force = true
    else throw new Error(`未知参数: ${a}`)
  }
  return opts
}

export function resolveProfileDir(opts, env = process.env) {
  if (opts.profileDir) return path.resolve(opts.profileDir)
  const home = opts.dshHome ? path.resolve(opts.dshHome) : (env.DSH_HOME || path.join(os.homedir(), '.dsh'))
  return path.join(home, 'profiles', opts.profile)
}

export function assertDesktopNotRunning(profileName, force, execImpl = execFileSync) {
  if (profileName !== 'desktop' || force || process.platform !== 'win32') return
  let out = ''
  try {
    out = execImpl('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'], { encoding: 'utf8', windowsHide: true })
  } catch {
    return // 查询失败不阻断安装
  }
  if (String(out).includes('DeepSeek Harness.exe')) {
    throw new Error(
      '检测到 DeepSeek Harness Desktop 正在运行。请先完全退出 DeepSeek Harness（含托盘），再运行安装脚本；' +
      '确定要在线修改可追加 --force（安装后仍需重启 Desktop 才生效）。',
    )
  }
}

export function timestampTag(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

export function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, filePath)
}

export async function installPlugin(options = {}) {
  const opts = {
    profile: 'desktop',
    enable: true,
    force: false,
    ...options,
  }
  const manifestPath = path.join(pluginRoot, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const pkgName = pkg.name

  assertDesktopNotRunning(opts.profile, opts.force, options.execImpl)

  const profileDir = resolveProfileDir(opts)
  const profilePkgPath = path.join(profileDir, 'package.json')
  if (!fs.existsSync(profilePkgPath)) {
    throw new Error(`profile 未初始化（找不到 ${profilePkgPath}）。请先启动一次对应的 dsh profile，或用 --profile-dir 指定正确目录。`)
  }

  const nodeModulesDir = path.join(profileDir, 'node_modules')
  const linkPath = path.join(nodeModulesDir, pkgName)
  fs.mkdirSync(nodeModulesDir, { recursive: true })

  const backupDir = path.join(profileDir, 'backups', 'pwsh7-prefer', timestampTag())
  fs.mkdirSync(backupDir, { recursive: true })
  fs.copyFileSync(profilePkgPath, path.join(backupDir, 'package.json'))
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  if (fs.existsSync(patchPath)) fs.copyFileSync(patchPath, path.join(backupDir, 'cordis.patch.yml'))

  // 处理 node_modules 链接（旧的真实目录不删除，移到备份目录保留）
  let previousLinkAction = 'created-new'
  const existing = (() => {
    try {
      return fs.lstatSync(linkPath)
    } catch {
      return null
    }
  })()

  if (existing) {
    let resolvesToUs = false
    if (existing.isSymbolicLink()) {
      try {
        resolvesToUs = path.resolve(fs.realpathSync(linkPath)) === path.resolve(fs.realpathSync(pluginRoot))
      } catch {
        resolvesToUs = false
      }
    }
    if (resolvesToUs) {
      previousLinkAction = 'already-linked'
    } else {
      const movedTo = path.join(backupDir, 'previous-node_modules-entry')
      fs.renameSync(linkPath, movedTo)
      fs.writeFileSync(path.join(backupDir, 'link-note.txt'), `原 node_modules/${pkgName} 已移动到: ${movedTo}\n`, 'utf8')
      previousLinkAction = 'moved-previous-to-backup'
      fs.symlinkSync(pluginRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    }
  } else {
    fs.symlinkSync(pluginRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  }

  // 更新 profile package.json（dependencies + dsh.profile.bundles）
  const manifest = JSON.parse(fs.readFileSync(profilePkgPath, 'utf8'))
  manifest.dependencies = { ...(manifest.dependencies ?? {}), [pkgName]: `link:${pluginRoot.replace(/\\/g, '/')}` }
  if (opts.enable) {
    const bundles = [...(manifest.dsh?.profile?.bundles ?? [])]
    if (!bundles.includes(pkgName)) bundles.push(pkgName)
    manifest.dsh = {
      ...(manifest.dsh ?? {}),
      profile: { ...(manifest.dsh?.profile ?? {}), bundles },
    }
  }
  atomicWriteJson(profilePkgPath, manifest)

  // 安装后校验：文件链接真实可达、模块可 import 且导出 apply
  const realLinked = fs.realpathSync(linkPath)
  const mod = await import(pathToFileURL(path.join(pluginRoot, 'src', 'index.js')).href)
  if (typeof mod.apply !== 'function') throw new Error('插件入口 src/index.js 未导出 apply 函数')

  const result = {
    ok: true,
    packageName: pkgName,
    version: pkg.version,
    profile: opts.profile,
    profileDir,
    linkPath,
    realLinked,
    linkTarget: path.resolve(fs.realpathSync(pluginRoot)),
    dependencySpec: manifest.dependencies[pkgName],
    enabledInBundles: Array.isArray(manifest.dsh?.profile?.bundles) && manifest.dsh.profile.bundles.includes(pkgName),
    backupDir,
    previousLinkAction,
  }

  if (!options.quiet) {
    console.log(`[install] ${result.ok ? 'OK' : 'FAIL'} ${pkgName}@${pkg.version} -> profile "${opts.profile}" (${profileDir})`)
    console.log(`  link: ${linkPath} -> ${result.linkTarget}`)
    console.log(`  dependency: ${result.dependencySpec}`)
    console.log(`  enabledInBundles: ${result.enabledInBundles}`)
    console.log(`  backup: ${backupDir}`)
    console.log('  生效方式：完全重启 DeepSeek Harness（桌面版需退出托盘后重新启动）后生效；Host 源码运行中不热加载。')
  }
  return result
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    await installPlugin(opts)
  } catch (error) {
    console.error(`[install] 失败：${error?.message ?? String(error)}`)
    process.exitCode = 1
  }
}
