#!/usr/bin/env node
// 卸载脚本：从 profile 的 bundles / dependencies 移除插件行并解除 node_modules 链接。
// 永不删除插件源码；遇到真实目录（非符号链接/junction）一律移动到备份目录而不是删除。
// 用法：node scripts/uninstall.mjs --profile desktop

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, resolveProfileDir, assertDesktopNotRunning, timestampTag, atomicWriteJson } from './install.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(scriptDir, '..')

export function uninstallPlugin(options = {}) {
  const opts = { profile: 'desktop', force: false, ...options }
  assertDesktopNotRunning(opts.profile, opts.force, options.execImpl)

  const profileDir = resolveProfileDir(opts)
  const profilePkgPath = path.join(profileDir, 'package.json')
  if (!fs.existsSync(profilePkgPath)) throw new Error(`找不到 profile package.json: ${profilePkgPath}`)

  const pkgName = 'dsh-pwsh7-prefer'
  const manifest = JSON.parse(fs.readFileSync(profilePkgPath, 'utf8'))

  const backupDir = path.join(profileDir, 'backups', 'pwsh7-prefer-uninstall', timestampTag())
  fs.mkdirSync(backupDir, { recursive: true })
  fs.copyFileSync(profilePkgPath, path.join(backupDir, 'package.json'))

  const bundlesBefore = [...(manifest.dsh?.profile?.bundles ?? [])]
  const bundlesAfter = bundlesBefore.filter((b) => b !== pkgName)
  if (manifest.dsh?.profile) {
    manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh.profile, bundles: bundlesAfter } }
  }
  if (manifest.dependencies && Object.prototype.hasOwnProperty.call(manifest.dependencies, pkgName)) {
    delete manifest.dependencies[pkgName]
  }
  if (manifest.devDependencies && Object.prototype.hasOwnProperty.call(manifest.devDependencies, pkgName)) {
    delete manifest.devDependencies[pkgName]
  }
  atomicWriteJson(profilePkgPath, manifest)

  const linkPath = path.join(profileDir, 'node_modules', pkgName)
  let linkAction = 'absent'
  const st = (() => {
    try {
      return fs.lstatSync(linkPath)
    } catch {
      return null
    }
  })()

  if (st) {
    if (st.isSymbolicLink()) {
      let target = ''
      try {
        target = fs.realpathSync(linkPath)
      } catch {
        target = ''
      }
      // 只解除指向本插件目录的链接；若指向别处则保守起见移入备份
      if (target && path.resolve(target) === path.resolve(pluginRoot)) {
        fs.rmdirSync(linkPath) // 仅移除 junction/symlink 本身，不删除目标目录内容
        linkAction = 'unlinked-junction'
      } else {
        const movedTo = path.join(backupDir, 'previous-node_modules-entry')
        fs.renameSync(linkPath, movedTo)
        linkAction = 'moved-foreign-link-to-backup'
      }
    } else {
      const movedTo = path.join(backupDir, 'previous-node_modules-entry')
      fs.renameSync(linkPath, movedTo)
      linkAction = 'moved-real-directory-to-backup'
    }
  }

  const result = {
    ok: true,
    profileDir,
    removedFromBundles: bundlesAfter.length !== bundlesBefore.length,
    backupDir,
    linkAction,
  }
  if (!options.quiet) {
    console.log(`[uninstall] OK 已从 profile (${profileDir}) 移除 ${pkgName}（bundles & dependencies）。`)
    console.log(`  link 处理: ${linkAction}；备份: ${backupDir}`)
    console.log(`  插件源码保留在 ${pluginRoot}，未删除。重启 DeepSeek Harness 后彻底生效。`)
  }
  return result
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    uninstallPlugin(opts)
  } catch (error) {
    console.error(`[uninstall] 失败：${error?.message ?? String(error)}`)
    process.exitCode = 1
  }
}
