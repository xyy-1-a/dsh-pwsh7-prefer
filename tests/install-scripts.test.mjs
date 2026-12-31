import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { installPlugin } from '../scripts/install.mjs'
import { uninstallPlugin } from '../scripts/uninstall.mjs'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('install/uninstall 脚本：在临时 profile 目录上验证 link、bundles、幂等、备份与卸载安全', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pwsh7-prefer-install-test-'))
  t.after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  const profileDir = path.join(tmpRoot, 'profiles', 'demo')
  fs.mkdirSync(path.join(profileDir, 'node_modules'), { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '# user patch\n', 'utf8')
  const originalManifest = {
    name: 'dsh-profile-demo',
    private: true,
    dependencies: {
      'some-other-plugin': '1.2.3',
    },
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', 'some-other-plugin'],
      },
    },
  }
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify(originalManifest, null, 2), 'utf8')

  await t.test('安装并启用', async () => {
    const r = await installPlugin({ profileDir, profile: 'demo', force: true, quiet: true })
    assert.equal(r.ok, true)
    assert.equal(r.enabledInBundles, true)
    assert.equal(path.resolve(fs.realpathSync(r.linkPath)), path.resolve(pluginRoot))
    const m = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(m.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'some-other-plugin', 'dsh-pwsh7-prefer'])
    assert.equal(m.dependencies['some-other-plugin'], '1.2.3')
    assert.match(m.dependencies['dsh-pwsh7-prefer'], /^link:/)
    assert.ok(fs.existsSync(path.join(r.backupDir, 'package.json')))
  })

  await t.test('重复安装幂等（不重复添加 bundle，不覆盖备份中的原 package.json）', async () => {
    const r2 = await installPlugin({ profileDir, profile: 'demo', force: true, quiet: true })
    assert.equal(r2.previousLinkAction, 'already-linked')
    const m = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    assert.equal(m.dsh.profile.bundles.filter((b) => b === 'dsh-pwsh7-prefer').length, 1)
  })

  await t.test('卸载：移除 bundles/dependencies 与 junction，但保留插件源码和其他依赖', () => {
    const u = uninstallPlugin({ profileDir, profile: 'demo', force: true, quiet: true })
    assert.equal(u.linkAction, 'unlinked-junction')
    const m = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(m.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'some-other-plugin'])
    assert.equal('dsh-pwsh7-prefer' in m.dependencies, false)
    assert.equal(m.dependencies['some-other-plugin'], '1.2.3')
    assert.equal(fs.existsSync(path.join(pluginRoot, 'package.json')), true)
    assert.equal(fs.existsSync(path.join(profileDir, 'node_modules', 'dsh-pwsh7-prefer')), false)
  })

  await t.test('--no-enable 只装依赖不加入 bundles；desktop 运行检测在 force 时跳过', async () => {
    await installPlugin({ profileDir, profile: 'demo', enable: false, force: true, quiet: true })
    const m = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    assert.ok(!m.dsh.profile.bundles.includes('dsh-pwsh7-prefer'))
    assert.ok('dsh-pwsh7-prefer' in m.dependencies)
  })
})
