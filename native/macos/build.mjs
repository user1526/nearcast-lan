import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { unzipSync, zipSync } from 'fflate'
import { digest, runtimes, stage, tools } from './prepare.mjs'

const src = import.meta.dirname
const preview = process.argv.includes('--preview')
const output = join(stage, preview ? 'mac-preview' : 'mac-release')
const version = '0.7.0'
const app = 'Nearcast.app/Contents/'
const resources = app + 'Resources/'
const binary = app + 'MacOS/Nearcast'
const runtime = app + 'Helpers/node'
const manager = (
  await build({
    entryPoints: [join(src, 'main.mjs')],
    platform: 'node',
    format: 'esm',
    target: 'node24',
    banner: {
      js: "import {createRequire as createNodeRequire} from 'node:module';const require=createNodeRequire(import.meta.url);",
    },
    define: {
      'process.env.WS_NO_BUFFER_UTIL': '"1"',
      'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
    },
    bundle: true,
    write: false,
  })
).outputFiles[0].contents

// Check the Mach-O architecture, linker target, code directory and every
// hashed executable page. This is an integrity test, not Apple notarization
// or chain-of-trust verification, which requires a real Mac.
function verifyMachO(file, arch, helper) {
  const b = Buffer.from(file.buffer, file.byteOffset, file.byteLength)
  assert.equal(b.readUInt32LE(0), 0xfeedfacf)
  assert.equal(b.readUInt32LE(4), arch === 'arm64' ? 0x100000c : 0x1000007)
  assert.equal(b.readUInt32LE(12), 2)
  const libs = []
  let target,
    signed = false
  for (let offset = 32; offset < 32 + b.readUInt32LE(20);) {
    const cmd = b.readUInt32LE(offset)
    const size = b.readUInt32LE(offset + 4)
    assert.ok(size >= 8 && offset + size <= b.length)
    if (cmd === 0x32) target = b.readUInt32LE(offset + 12)
    if (cmd === 12) {
      const path = b
        .subarray(offset + 24, offset + size)
        .toString()
        .split('\0')[0]
      assert.match(path, /^\/(usr\/lib|System\/Library\/Frameworks)\//)
      libs.push(path)
    }
    if (cmd === 29) {
      const end = b.readUInt32LE(offset + 8)
      const superblob = b.subarray(end, end + b.readUInt32LE(offset + 12))
      assert.equal(superblob.readUInt32BE(), 0xfade0cc0)
      assert.equal(superblob.readUInt32BE(12), 0)
      const directory = superblob.subarray(superblob.readUInt32BE(16))
      assert.equal(directory.readUInt32BE(), 0xfade0c02)
      if (!helper) assert.ok(directory.readUInt32BE(12) & 2, 'expected linker ad-hoc signature')
      const start = directory.readUInt32BE(16)
      const count = directory.readUInt32BE(28)
      const page = 2 ** directory[39]
      assert.equal(directory.readUInt32BE(32), end)
      assert.equal(directory[36], 32)
      assert.equal(directory[37], 2)
      assert.equal(Math.ceil(end / page), count)
      for (let i = 0; i < count; i++) {
        const expected = directory.subarray(start + i * 32, start + i * 32 + 32).toString('hex')
        assert.equal(digest(b.subarray(i * page, Math.min((i + 1) * page, end))), expected)
      }
      signed = true
    }
    offset += size
  }
  assert.equal(target, 0x0d0500)
  if (helper || arch === 'arm64') assert.ok(signed)
  if (!helper) assert.ok(libs.some((lib) => lib.endsWith('/AppKit')))
  if (!helper) {
    assert.ok(b.includes('--mac-tap') && b.includes('AudioHardwareCreateProcessTap'))
    assert.ok(libs.some((lib) => lib.endsWith('/Security')) && b.includes('SecItemCopyMatching'))
    assert.ok(
      !libs.some((lib) => lib.includes('CoreAudio.framework')),
      'macOS 13 must not link tap APIs',
    )
  }
}

const common = {
  [app + 'Info.plist']: await readFile(join(src, 'Info.plist')),
  [resources + 'Nearcast.icns']: await readFile(join(src, 'Nearcast.icns')),
  [resources + 'manager.mjs']: manager,
  '使用说明.txt': await readFile(join(src, '../../docs/macos-0.7.md')),
}
const files = [
  'THIRD-PARTY-NOTICES.txt',
  'app/host.mjs',
  'dist/index.html',
  'dist/app.js',
  'dist/app.css',
  'dist/mark.svg',
  'dist/live-processor.js',
  'dist/receiver-processor.js',
]
if (!preview) files.push('dist/nearcast-android.apk', 'dist/nearcast-tv.apk')
for (const name of files) common[resources + name] = await readFile(join(stage, name))
assert.match(common[resources + 'app/host.mjs'].toString(), /NEARCAST_DATA_DIR/)
assert.match(common[resources + 'app/host.mjs'].toString(), /parent-pid/)
assert.match(common[app + 'Info.plist'].toString(), /NSAudioCaptureUsageDescription/)
assert.match(Buffer.from(manager).toString(), /NEARCAST_MAC_TAP/)
if (!preview) {
  assert.match(common[resources + 'app/host.mjs'].toString(), /NEARCAST_MAC_TAP/)
  assert.ok(common[resources + 'dist/app.js'].includes('/mac-audio'), 'rebuild the 0.7 Web client')
}
assert.match(common[resources + 'THIRD-PARTY-NOTICES.txt'].toString(), /^Nearcast 0\.7\.0/)
assert.ok(common[app + 'Info.plist'].includes('<string>' + version + '</string>'))
for (const name of files.filter((file) => file.endsWith('.apk'))) {
  const apk = unzipSync(common[resources + name], { filter: (e) => e.name.startsWith('assets/room/') })
  for (const file of files.filter((f) => f.startsWith('dist/') && !f.endsWith('.apk'))) {
    const asset = apk[file.replace('dist/', 'assets/room/')]
    assert.ok(asset && common[resources + file].equals(asset), name + ' is out of date: ' + file)
  }
}
await mkdir(output, { recursive: true })
const checksums = []
for (const [arch, { name, binary: expected }] of Object.entries(runtimes)) {
  const filename = 'Nearcast-macOS-' + arch + '-' + version + '.zip'
  const all = {
    ...common,
    [binary]: await readFile(join(stage, 'mac-build/Nearcast-' + arch)),
    [runtime]: await readFile(join(tools, name + '/bin/node')),
    [resources + 'Node-LICENSE.txt']: await readFile(join(tools, name + '/LICENSE')),
  }
  assert.equal(digest(all[runtime]), expected)
  const executable = (path) => path === runtime || path === binary
  const zip = {}
  for (const [path, bytes] of Object.entries(all)) {
    const attrs = (executable(path) ? 0o100755 : 0o100644) * 65536
    zip[path] = [bytes, { os: 3, attrs, level: path.endsWith('.apk') ? 0 : 6 }]
  }
  const out = join(output, filename)
  if (!process.argv.includes('--verify')) {
    await writeFile(out, zipSync(zip, { mtime: new Date(2026, 0, 1) }))
  }
  const archive = await readFile(out)
  const unpacked = unzipSync(archive, {
    filter(entry) {
      assert.equal(entry.attrs >>> 16, executable(entry.name) ? 0o100755 : 0o100644)
      return true
    },
  })
  assert.deepEqual(Object.keys(unpacked).sort(), Object.keys(all).sort())
  for (const [path, bytes] of Object.entries(all))
    assert.equal(digest(unpacked[path]), digest(bytes), path)
  verifyMachO(unpacked[binary], arch, false)
  verifyMachO(unpacked[runtime], arch, true)
  checksums.push(digest(archive) + '  ' + filename)
  console.log('Verified', filename, archive.byteLength, 'bytes,', Object.keys(all).length, 'files')
}
if (!process.argv.includes('--verify'))
  await writeFile(join(output, 'SHA256SUMS.txt'), checksums.join('\n') + '\n')
else assert.equal(await readFile(join(output, 'SHA256SUMS.txt'), 'utf8'), checksums.join('\n') + '\n')
