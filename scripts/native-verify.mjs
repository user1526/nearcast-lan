// Verify the desktop and APK resources against the staged universal room.
// Windows test.ps1 -Published additionally verifies both embedded .NET assemblies.
// Add --android for read-only SDK checks against the candidates and 0.6 releases.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { checkOutput } from './release-archive.mjs'

const version = '0.7.0'
const root = fileURLToPath(new URL('../', import.meta.url))
const release = join(root, 'release')
const stage = join(root, 'artifacts/native-0.7')
const windows = 'windows-' + version
const android = process.argv.includes('--android')
assert.ok(
  !android || !process.argv.includes('--write'),
  '--android is read-only. Run --write separately.',
)
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const load = (name) => readFile(join(release, name))
function distributed(v) {
  const old = join(root, 'release-archive', v)
  return v !== version && existsSync(old) ? old : release
}
async function verifyList(folder, file, count, v = version) {
  const base = join(distributed(v), folder)
  const entries = (await readFile(join(base, file), 'utf8')).trim().split(/\r?\n/)
  assert.equal(entries.length, count, file)
  const files = new Set()
  for (const entry of entries) {
    const [, fingerprint, name] = /^([0-9a-f]{64})  ([\w.\-\/]+)$/i.exec(entry) ?? []
    assert.ok(name && !name.includes('..') && !name.startsWith('/') && !files.has(name), file)
    files.add(name)
    assert.equal(hash(await readFile(join(base, name))), fingerprint.toLowerCase(), name)
  }
  console.log('OK', file, count)
}
await verifyList(windows, 'SHA256SUMS-Windows-' + version + '.txt', 3)
const zip = unzipSync(await readFile(join(stage, 'Nearcast-native-' + version + '.zip')))
const assets = [
  'index.html',
  'app.js',
  'app.css',
  'receiver-processor.js',
  'live-processor.js',
  'mark.svg',
]
const expected = [
  'app/host.mjs',
  ...assets.map((file) => 'dist/' + file),
  'dist/nearcast-android.apk',
  'dist/nearcast-tv.apk',
  'package.json',
  'THIRD-PARTY-NOTICES.txt',
]
assert.deepEqual(Object.keys(zip).sort(), expected.map((n) => 'Nearcast/' + n).sort())
assert.equal(JSON.parse(Buffer.from(zip['Nearcast/package.json'])).version, version)
const runtime = async (path) => {
  const disk = await readFile(join(stage, path))
  assert.ok(disk.equals(zip['Nearcast/' + path]), path)
  return disk
}
await runtime('app/host.mjs')
const paths = ['exe', 'zip'].map((ext) => windows + '/Nearcast-Windows-x64-' + version + '.' + ext)
const seen = new Set()
for (const type of ['Android', 'TV']) {
  const apkName = (v) => 'Nearcast-' + type + '-' + v + '.apk'
  const name = apkName(version)
  const bytes = await load(name)
  if (android) {
    assert.ok(
      bytes.equals(await readFile(join(stage, 'candidate', name))),
      name + ' differs from candidate',
    )
    const { verifyAndroid } = await import('./native-verify-android.mjs')
    verifyAndroid(type, version, (v) => join(distributed(v), apkName(v)))
  }
  assert.ok(bytes.equals(await runtime('dist/nearcast-' + type.toLowerCase() + '.apk')), name)
  assert.ok(!seen.has(hash(bytes)), 'Expected different phone and TV packages')
  seen.add(hash(bytes))
  const apk = unzipSync(bytes)
  assert.ok(apk['AndroidManifest.xml'] && apk['classes.dex'], name)
  assert.deepEqual(
    Object.keys(apk)
      .filter((key) => key.startsWith('assets/room/'))
      .sort(),
    assets.map((n) => 'assets/room/' + n).sort(),
  )
  for (const file of assets)
    assert.ok((await runtime('dist/' + file)).equals(apk['assets/room/' + file]), name + ' ' + file)
  for (const file of Object.keys(apk))
    assert.doesNotMatch(file, /(?:^|\/)\.local\/|\.(?:key|pfx|p12|keystore|jks|pem)$/i)
  console.log('OK', name, assets.length, 'room assets')
  paths.push(name)
}
if (process.argv.includes('--baseline')) {
  const legacy = 'SHA256SUMS-0.3.0.txt'
  if (existsSync(join(root, 'release-archive', '0.3.0')) || existsSync(join(release, legacy)))
    await verifyList('', legacy, 3, '0.3.0')
  await verifyList('', 'SHA256SUMS-0.4.0.txt', 5, '0.4.0')
  await verifyList('windows', 'SHA256SUMS-Windows-0.4.0.txt', 3, '0.4.0')
  for (const v of ['0.5.0', '0.6.0']) {
    await verifyList('', 'SHA256SUMS-native-' + v + '.txt', 4, v)
    await verifyList('windows-' + v, 'SHA256SUMS-Windows-' + v + '.txt', 3, v)
  }
}
const listing = join(release, 'SHA256SUMS-native-' + version + '.txt')
const data =
  (await Promise.all(paths.map(async (name) => hash(await load(name)) + '  ' + name))).join('\n') + '\n'
if (process.argv.includes('--write')) {
  await checkOutput(release, 'SHA256SUMS-native-' + version + '.txt')
  await writeFile(listing, data)
}
assert.equal((await readFile(listing, 'utf8')).replaceAll('\r\n', '\n'), data)
console.log('OK', listing)
