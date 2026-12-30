import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import {
  checkOutput,
  rotateReleases,
  verifyArchive,
  restoreRelease,
} from '../scripts/release-archive.mjs'

test('a release write cannot overwrite another artifact through a hard link', async (t) => {
  const { dir } = await room(t)
  await link(join(dir, 'Nearcast-0.3.0.zip'), join(dir, 'alias.zip'))
  await assert.rejects(checkOutput(dir, 'alias.zip'), /拒绝/)
  await assert.rejects(checkOutput(dir, '../alias.zip'))
})

async function room(t) {
  const root = await mkdtemp(join(tmpdir(), 'Nearcast 发布验证-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'release')
  await mkdir(dir)
  async function put(name, content = Buffer.from(name)) {
    await writeFile(join(dir, name), content)
  }
  async function sums(prefix, files, folder = '') {
    const lines = []
    for (const key of files) {
      const bytes = await readFile(join(dir, folder, key))
      lines.push(createHash('sha256').update(bytes).digest('hex') + '  ' + key)
    }
    await put(folder + prefix, lines.join('\n') + '\n')
  }
  const legacy = ['Nearcast-0.3.0.zip', 'Nearcast-iOS-0.3.0.zip', 'Nearcast-source-0.3.0.zip']
  for (const name of legacy) await put(name)
  await sums('SHA256SUMS-0.3.0.txt', legacy)
  await put('Nearcast-AV-check.mp4')
  async function publish(v) {
    const win = 'windows-' + v + '/'
    await mkdir(join(dir, win, 'Nearcast'), { recursive: true })
    const zip = {}
    for (const f of [
      'Nearcast.exe',
      'Nearcast.exe.config',
      'node.exe',
      'NODE-LICENSE.txt',
      'Microsoft.Web.WebView2.Core.dll',
      'Microsoft.Web.WebView2.WinForms.dll',
      'WebView2Loader.dll',
      'WEBVIEW2-LICENSE.txt',
      'WEBVIEW2-NOTICE.txt',
      'THIRD-PARTY-NOTICES.txt',
      'README.txt',
    ]) {
      zip['Nearcast/' + f] = Buffer.from(f + v)
      await put(win + 'Nearcast/' + f, zip['Nearcast/' + f])
    }
    const a = ['Android-', 'TV-'].map((p) => 'Nearcast-' + p + v + '.apk')
    const w = ['exe', 'zip'].map((ext) => 'Nearcast-Windows-x64-' + v + '.' + ext)
    await put(win + w[0])
    await put(win + w[1], zipSync(zip))
    await sums('SHA256SUMS-Windows-' + v + '.txt', [...w, 'Nearcast/Nearcast.exe'], win)
    const web = ['', 'mobile-', 'source-'].map((s) => 'Nearcast-' + s + v + '.zip')
    const more = ['All', 'macOS-arm64', 'macOS-x64'].map((s) => 'Nearcast-' + s + '-' + v + '.zip')
    more.push('邻享-' + v + '-使用说明.txt')
    for (const name of [...web, ...a, ...more]) await put(name)
    const native = [...w.map((f) => win + f), ...a]
    await sums('SHA256SUMS-' + v + '.txt', [...web, ...a])
    await sums('SHA256SUMS-native-' + v + '.txt', native)
    await sums('SHA256SUMS-all-' + v + '.txt', [...native, ...web, ...more, 'Nearcast-AV-check.mp4'])
  }
  await publish('0.7.0')
  return { root, dir, publish, put }
}

test('archives a legacy and a complete suite, keeps shared clip, restores only to a new directory', async (t) => {
  const { root, dir, publish } = await room(t)
  await publish('0.10.0')
  await assert.rejects(rotateReleases(root, '0.7.0', true))
  await assert.rejects(rotateReleases(root, '0.10.0'))
  await rotateReleases(root, '0.10.0', true)
  await rotateReleases(root, '0.10.0', true)
  await verifyArchive(root, '0.3.0')
  await verifyArchive(root, '0.7.0')
  assert.ok((await readdir(dir)).every((n) => n.includes('0.10.0') || n === 'Nearcast-AV-check.mp4'))
  const restored = await restoreRelease(root, '0.7.0')
  assert.deepEqual(
    await readFile(join(dir, 'Nearcast-AV-check.mp4')),
    await readFile(join(restored, 'Nearcast-AV-check.mp4')),
  )
  await assert.rejects(restoreRelease(root, '0.7.0'))
  await assert.rejects(restoreRelease(root, '../release'))
  await writeFile(join(restored, 'Nearcast-All-0.7.0.zip'), 'changed')
  await verifyArchive(root, '0.7.0')
  await writeFile(join(root, 'release-archive', '0.7.0', 'Nearcast-All-0.7.0.zip'), 'changed')
  await assert.rejects(restoreRelease(root, '0.7.0'), /校验失败/)
})

test('unknown contents, mismatched checksums and existing archives block rotation before moving files', async (t) => {
  const { root, dir, put, publish } = await room(t)
  await publish('0.8.0')
  const snapshots = await readdir(dir)
  const manifest = 'SHA256SUMS-native-0.8.0.txt'
  const original = await readFile(join(dir, manifest))
  await put(manifest, 'bad')
  await assert.rejects(rotateReleases(root, '0.8.0', true), /校验失败/)
  assert.deepEqual(await readdir(dir), snapshots)
  await put(manifest, original)
  const extra = join(dir, 'windows-0.7.0', 'Nearcast', '.local')
  await mkdir(extra)
  await assert.rejects(rotateReleases(root, '0.8.0', true))
  await rm(extra, { recursive: true })
  await put('Nearcast-Android-0.7.0.apk', 'bad')
  await assert.rejects(rotateReleases(root, '0.8.0', true), /校验失败/)
  await put('Nearcast-Android-0.7.0.apk')
  await mkdir(join(root, 'release-archive', '0.7.0'), { recursive: true })
  await assert.rejects(rotateReleases(root, '0.8.0', true), /不覆盖/)
  assert.deepEqual(await readdir(dir), snapshots)
})
