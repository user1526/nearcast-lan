// Assemble only named release artifacts. No recursive copy of a room,
// a test directory, local preferences or a previous installation.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { basename, join } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { assets, launchers, sourcePaths } from './package.mjs'
import { checkOutput, rotateReleases } from './release-archive.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = join(root, 'release')
const stage = join(root, 'artifacts/native-0.7')
const { version: v } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
assert.equal(v, '0.7.0')
const write = process.argv.includes('--write')
const windows = 'windows-' + v + '/Nearcast-Windows-x64-' + v
const mac = ['arm64', 'x64'].map((arch) => 'Nearcast-macOS-' + arch + '-' + v + '.zip')
const android = ['Android', 'TV'].map((kind) => 'Nearcast-' + kind + '-' + v + '.apk')
const web = 'Nearcast-' + v + '.zip',
  mobile = 'Nearcast-mobile-' + v + '.zip'
const source = 'Nearcast-source-' + v + '.zip',
  all = 'Nearcast-All-' + v + '.zip'
const movie = 'Nearcast-AV-check.mp4'
const guide = '邻享-' + v + '-使用说明.txt'
if (write) {
  for (const name of [...mac, guide, all, 'SHA256SUMS-all-' + v + '.txt'])
    await checkOutput(output, name)
}
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const get = (name) => readFile(join(output, name))
const seen = new Map()
const deliver = async (name, bytes) => {
  if (write) await writeFile(join(output, name), bytes)
  const got = await get(name)
  assert.ok(got.equals(bytes), 'Release mismatch ' + name)
  return got
}
const line = (path, bytes) => hash(bytes) + '  ' + path + '\n'
const lines = (map) =>
  [...map.keys()]
    .sort()
    .map((path) => line(path, map.get(path)))
    .join('')
const subset = (names) => new Map(names.map((name) => [name, seen.get(name)]))
for (const name of [windows + '.exe', windows + '.zip', ...android, web, mobile, source, movie])
  seen.set(name, await get(name))
assert.equal(hash(seen.get(movie)), '8800a72dfed7a8d281d6f5766ba0ab5c02198201de6f7ed0f594b74cadfcb0dc')
assert.equal(
  (await get('SHA256SUMS-' + v + '.txt')).toString(),
  lines(subset([...android, web, mobile, source])),
)
const compare = async (map, path, file) => {
  assert.ok(map[path] && (await readFile(file)).equals(map[path]), 'Embedded file differs ' + path)
}
const files = await sourcePaths(root)
const project = unzipSync(seen.get(source))
assert.deepEqual(
  Object.keys(project).sort(),
  files.map((file) => 'Nearcast-source/' + file),
)
for (const file of files) await compare(project, 'Nearcast-source/' + file, join(root, file))

const apks = ['nearcast-android.apk', 'nearcast-tv.apk']
const room = async (map, prefix, withApks = true) => {
  for (const asset of [...assets, ...(withApks ? apks : [])])
    await compare(map, prefix + 'dist/' + asset, join(stage, 'dist', asset))
  await compare(map, prefix + 'app/host.mjs', join(stage, 'app/host.mjs'))
  await compare(map, prefix + 'THIRD-PARTY-NOTICES.txt', join(stage, 'THIRD-PARTY-NOTICES.txt'))
}
assert.ok(
  !seen.get(android[0]).equals(seen.get(android[1])),
  'Expected separate Android and TV packages',
)
for (const [index, name] of android.entries()) {
  const contents = unzipSync(seen.get(name))
  assert.ok(contents['AndroidManifest.xml'] && contents['classes.dex'], name)
  for (const asset of assets) await compare(contents, 'assets/room/' + asset, join(stage, 'dist', asset))
  assert.ok(seen.get(name).equals(await readFile(join(stage, 'dist', apks[index]))))
}
for (const name of [web, mobile]) {
  const contents = unzipSync(seen.get(name))
  const expected = [
    ...launchers,
    'app/host.mjs',
    'package.json',
    'THIRD-PARTY-NOTICES.txt',
    ...[...assets, ...(name === mobile ? apks : [])].map((file) => 'dist/' + file),
  ]
  assert.deepEqual(Object.keys(contents).sort(), expected.map((file) => 'Nearcast/' + file).sort(), name)
  await room(contents, 'Nearcast/', name === mobile)
  assert.equal(JSON.parse(Buffer.from(contents['Nearcast/package.json'])).version, v)
  for (const file of launchers) {
    const data = await readFile(join(root, 'scripts/launchers', file), 'utf8')
    const text = file.endsWith('.cmd') ? data.replace(/\r?\n/g, '\r\n') : data
    assert.ok(Buffer.from(text).equals(contents['Nearcast/' + file]), name + ' ' + file)
  }
}
const winZip = seen.get(windows + '.zip')
const winExe = seen.get(windows + '.exe')
assert.ok(winExe.includes(winZip), 'Windows portable EXE contains a different ZIP')
const win = unzipSync(winZip)
for (const file of [
  'node.exe',
  'NODE-LICENSE.txt',
  'Nearcast.exe.config',
  'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll',
  'WEBVIEW2-LICENSE.txt',
  'WEBVIEW2-NOTICE.txt',
])
  await compare(win, 'Nearcast/' + file, join(output, 'windows-' + v, 'Nearcast', file))
assert.equal(Object.keys(win).length, 11, 'Unexpected Windows ZIP entries')
const inner = 'Nearcast/Nearcast.exe'
await compare(win, inner, join(output, 'windows-' + v, inner))
const windowsSums = new Map([
  [basename(windows) + '.exe', winExe],
  [basename(windows) + '.zip', winZip],
  [inner, win[inner]],
])
assert.equal(
  (await get('windows-' + v + '/SHA256SUMS-Windows-' + v + '.txt')).toString().replaceAll('\r\n', '\n'),
  lines(windowsSums),
)
const program = Buffer.from(win[inner])
for (const file of ['app/host.mjs', ...[...assets, ...apks].map((file) => 'dist/' + file)])
  assert.ok(program.includes(await readFile(join(stage, file))), 'Stale Windows resource ' + file)
await compare(win, 'Nearcast/README.txt', join(root, 'docs/windows-native-0.7.md'))
await compare(win, 'Nearcast/THIRD-PARTY-NOTICES.txt', join(stage, 'THIRD-PARTY-NOTICES.txt'))
const macSums = await readFile(join(stage, 'mac-release/SHA256SUMS.txt'), 'utf8')
for (const name of mac) {
  const bytes = await readFile(join(stage, 'mac-release', name))
  const archive = unzipSync(bytes)
  await room(archive, 'Nearcast.app/Contents/Resources/')
  for (const file of [
    'Helpers/node',
    'MacOS/Nearcast',
    'Resources/Node-LICENSE.txt',
    'Resources/manager.mjs',
  ])
    assert.ok(archive['Nearcast.app/Contents/' + file]?.length, name + ' missing ' + file)
  await compare(archive, 'Nearcast.app/Contents/Info.plist', join(root, 'native/macos/Info.plist'))
  await compare(
    archive,
    'Nearcast.app/Contents/Resources/Nearcast.icns',
    join(root, 'native/macos/Nearcast.icns'),
  )
  await compare(archive, '使用说明.txt', join(root, 'docs/macos-0.7.md'))
  seen.set(name, bytes)
}
assert.equal(macSums, lines(subset(mac)))
seen.set(guide, await readFile(join(root, 'docs/使用说明-0.7.txt')))
// Finish validating all inputs before replacing any 0.7 suite output.
for (const name of [...mac, guide]) await deliver(name, seen.get(name))
const group = new Map()
for (const name of [guide, windows + '.exe', ...android, ...mac, mobile, movie]) {
  const base = basename(name)
  assert.ok(!group.has(base))
  group.set(base, seen.get(name))
}
group.set('SHA256SUMS.txt', Buffer.from(lines(group)))
const entries = Object.fromEntries(
  [...group].map(([name, bytes]) => ['Nearcast-' + v + '/' + name, bytes]),
)
if (write)
  await writeFile(join(output, all), zipSync(entries, { level: 0, mtime: new Date(2026, 0, 1) }))
seen.set(all, await get(all))
const verified = unzipSync(seen.get(all))
assert.deepEqual(Object.keys(verified).sort(), Object.keys(entries).sort())
for (const [path, bytes] of Object.entries(entries)) assert.ok(bytes.equals(verified[path]), path)
await deliver('SHA256SUMS-all-' + v + '.txt', Buffer.from(lines(seen)))
await rotateReleases(root, v, write)
console.log(
  'PASS · 网页、双架构 Mac、两款 APK 与原生房间资源一致，逐项复读完整包，校验清单共',
  seen.size,
  '项',
)
