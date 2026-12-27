// macOS only. No physical capture, Bluetooth, microphone, files or real user data.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { createNearcast } from '../../../server/app.ts'
import { decodeLiveFrame, LIVE_PACKET } from '../../../shared/live.ts'
import { isScreenJpeg } from '../../../shared/jpeg.ts'
import { VERSION } from '../../../shared/protocol.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const run = (command, args, options = {}) =>
  execFileSync(command, args, { cwd: root, encoding: 'utf8', ...options })
const plist = (file) => JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', file]))
const swift = (group) =>
  readdirSync(join(root, group))
    .filter((file) => file.endsWith('.swift'))
    .map((file) => group + '/' + file)

function project() {
  const config = plist('Nearcast.xcodeproj/project.pbxproj')
  const records = config.objects
  const project = records[config.rootObject]
  const targets = project.targets.map((id) => records[id])
  assert.deepEqual(
    targets.map((t) => t.productType),
    ['com.apple.product-type.application', 'com.apple.product-type.app-extension'],
  )
  for (const [index, group] of ['App', 'Broadcast'].entries()) {
    const phases = targets[index].buildPhases.map((id) => records[id])
    const refs = phases.find((phase) => phase.isa === 'PBXSourcesBuildPhase').files
    const sources = refs.map((id) => records[records[id].fileRef].path)
    assert.deepEqual(
      sources.sort(),
      [...swift('Shared'), ...swift(group)].map((name) => name.split('/')[1]).sort(),
    )
    const settings = records[targets[index].buildConfigurationList].buildConfigurations
    for (const id of settings) {
      const build = records[id].buildSettings
      assert.equal(build.INFOPLIST_FILE, group + '/Info.plist')
      if (index) assert.equal(build.APPLICATION_EXTENSION_API_ONLY, 'YES')
    }
  }
  const embed = targets[0].buildPhases
    .map((id) => records[id])
    .find((phase) => phase.isa === 'PBXCopyFilesBuildPhase')
  assert.equal(records[embed.files[0]].fileRef, targets[1].productReference)
  assert.equal(records[targets[0].dependencies[0]].target, project.targets[1])
  const app = plist('App/Info.plist')
  const ext = plist('Broadcast/Info.plist')
  assert.equal(app.NearcastGroup, ext.NearcastGroup)
  assert.equal(
    plist('Nearcast.entitlements')['com.apple.security.application-groups'][0],
    app.NearcastGroup,
  )
  assert.equal(app.CFBundleURLTypes[0].CFBundleURLSchemes[0], 'nearcast')
  assert.equal(ext.NSExtension.RPBroadcastProcessMode, 'RPBroadcastProcessModeSampleBuffer')
  assert.ok(app.NSLocalNetworkUsageDescription)
  for (const info of [app, ext]) {
    assert.equal(info.NSMicrophoneUsageDescription, undefined)
    assert.equal(info.NSAppTransportSecurity.NSAllowsArbitraryLoads, undefined)
    const exceptions = info.NSAppTransportSecurity.NSExceptionDomains
    assert.deepEqual(Object.keys(exceptions).sort(), [
      '10.0.0.0/8',
      '169.254.0.0/16',
      '172.16.0.0/12',
      '192.168.0.0/16',
    ])
    assert.ok(
      Object.values(exceptions).every((value) => value.NSExceptionAllowsInsecureHTTPLoads === true),
    )
  }
  const scheme = 'Nearcast.xcodeproj/xcshareddata/xcschemes/Nearcast.xcscheme'
  run('xmllint', ['--noout', scheme])
  assert.ok(readFileSync(join(root, scheme), 'utf8').includes(project.targets[0]))
  console.log('PASS · Xcode 工程、Scheme、扩展嵌入、App Group 与权限配置')
}

function compile(output) {
  const compiler = run('xcrun', ['--find', 'swiftc']).trim()
  const flags = ['-swift-version', '5', '-module-cache-path', join(output, 'cache')]
  // Some upgraded stand-alone Command Line Tools have two definitions of
  // SwiftBridging. Hide only the identical old declaration for these builds.
  // The mapping and its empty file are both in the private test directory.
  const include = join(dirname(compiler), '..', 'include', 'swift')
  const older = join(include, 'module.modulemap')
  const newer = join(include, 'bridging.modulemap')
  const declaration = (file) =>
    readFileSync(file, 'utf8')
      .replace(/^\/\/.*$/gm, '')
      .trim()
  if (
    existsSync(older) &&
    existsSync(newer) &&
    declaration(older) === declaration(newer) &&
    declaration(older).startsWith('module SwiftBridging ')
  ) {
    const blank = join(output, 'blank.modulemap')
    const map = join(output, 'overlay.json')
    writeFileSync(blank, '')
    writeFileSync(
      map,
      JSON.stringify({ version: 0, roots: [{ type: 'file', name: older, 'external-contents': blank }] }),
    )
    flags.push('-vfsoverlay', map, '-Xcc', '-ivfsoverlay', '-Xcc', map)
  }
  const invoke = (args) => run(compiler, args, { stdio: 'inherit' })
  const shared = swift('Shared')
  // Parse iOS branches explicitly. The two type checks below target only the
  // installed macOS SDK and do not replace building or signing with Xcode.
  invoke([
    '-frontend',
    '-parse',
    '-target',
    'arm64-apple-ios16.0',
    ...flags,
    ...shared,
    ...swift('App'),
    ...swift('Broadcast'),
  ])
  flags.push(
    '-target',
    process.arch === 'arm64' ? 'arm64-apple-macos13.0' : 'x86_64-apple-macos13.0',
    '-sdk',
    run('xcrun', ['--sdk', 'macosx', '--show-sdk-path']).trim(),
  )
  invoke([...flags, '-typecheck', ...shared, ...swift('App')])
  invoke([...flags, '-typecheck', '-application-extension', ...shared, ...swift('Broadcast')])
  const binary = join(output, 'Checks')
  invoke([
    ...flags,
    '-D',
    'NEARCAST_LOCAL_TEST',
    '-parse-as-library',
    ...shared,
    'App/Slides.swift',
    'Broadcast/AppAudio.swift',
    'Tests/Checks.swift',
    '-o',
    binary,
  ])
  console.log('PASS · iOS Swift 语法、macOS SDK 前台与扩展类型检查')
  return binary
}

async function until(fn, reason, ms = 5000) {
  const start = performance.now()
  while (!(await fn())) {
    if (performance.now() - start > ms) throw new Error(reason)
    await wait(25)
  }
}

// Run all network tests only against one project-owned ephemeral loopback room.
async function loopback(binary, mode) {
  const host = await createNearcast({ host: '127.0.0.1', port: 0 })
  const header = { 'X-Nearcast': '1' }
  let socket, child
  try {
    const info = await (await fetch(host.url + '/api/info', { headers: header })).json()
    const response = await fetch(host.url + '/api/join', {
      method: 'POST',
      headers: { ...header, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: info.code, name: 'iOS 测试主机', kind: 'desktop', host: true }),
    })
    const { token, id } = await response.json()
    const audio = mode !== '仅本应用演示'
    const video = mode !== '仅应用声音'
    let room,
      subscribed,
      stopped = false,
      firstVideo = 0,
      lastSeq = 0,
      previous,
      packets = 0,
      started = 0
    const errors = []
    socket = new WebSocket(host.url.replace('http://', 'ws://') + '/ws', { origin: host.url })
    const send = (data) => socket.send(JSON.stringify(data))
    socket.on('message', (payload, binary) => {
      if (binary) {
        const packet = decodeLiveFrame(payload)
        if (!audio || packet?.id !== subscribed || !(packet.playAt > 0) || packet.pcm.length !== 7680)
          errors.push('invalid packet')
        else {
          if (previous !== undefined && packet.sequence <= previous) errors.push('sequence regression')
          previous = packet.sequence
          packets++
        }
        return
      }
      const message = JSON.parse(payload)
      if (message.type === 'error') errors.push(message.code)
      if (message.type !== 'room.state') return
      room = message.room
      if (!video && room.screenOwnerId) errors.push('audio-only leaked screen')
      if (!audio && room.live?.length) errors.push('document leaked sound')
      if (room.members.length > 1) started++
      if (room.live?.length && !subscribed) {
        subscribed = room.live[0].id
        send({ type: 'live.listen', id: subscribed, enabled: true })
      }
    })
    await once(socket, 'open')
    send({ type: 'session.hello', token, version: VERSION })
    await until(() => room?.members.some((member) => member.id === id), 'host session')
    child = spawn(binary, ['--room', String(host.port), mode], {
      cwd: root,
      stdio: ['pipe', 'inherit', 'inherit'],
      timeout: 20000,
    })
    const result = once(child, 'close')
    child.stdin.end(info.code + '\n')
    await until(
      async () => {
        if (child.exitCode !== null || child.signalCode !== null) return true
        if (video && room.relayId) {
          const frame = await fetch(host.url + '/api/screen/' + room.relayId + '?after=' + lastSeq, {
            headers: { ...header, Authorization: 'Bearer ' + token },
          })
          if (frame.status === 200) {
            const seq = Number(frame.headers.get('X-Frame-Seq'))
            assert.ok(seq > lastSeq && isScreenJpeg(new Uint8Array(await frame.arrayBuffer())))
            if (!lastSeq) firstVideo = performance.now()
            lastSeq = seq
          } else if (frame.status !== 204 && frame.status !== 404) errors.push('JPEG ' + frame.status)
        }
        if (mode === '屏幕和应用声音' && !stopped && packets >= 32 && lastSeq >= 4) {
          stopped = true
          send({ type: 'screen.stop' })
        }
        return false
      },
      'Swift session',
      21000,
    )
    const [code] = await result
    assert.equal(code, 0)
    await until(() => room.members.length === 1 && !room.screenOwnerId && !room.live.length, 'release')
    assert.ok(started > 0)
    if (video) {
      assert.ok(lastSeq >= 2)
      assert.ok(lastSeq <= (performance.now() - firstVideo) / 200 + 2)
    } else assert.equal(lastSeq, 0)
    if (audio) assert.ok(packets >= 15)
    else assert.equal(packets, 0)
    assert.deepEqual(errors, [])
    console.log(
      'PASS ·',
      mode,
      'JPEG 最终帧序号',
      lastSeq,
      '接收 PCM 包',
      packets,
      '连接和房间占用均已释放',
    )
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    socket?.terminate()
    await host.close()
  }
}

if (process.platform !== 'darwin') throw new Error('本测试需要 macOS 和 Xcode Command Line Tools。')
const output = mkdtempSync(join(tmpdir(), 'nearcast-ios-'))
try {
  project()
  const binary = compile(output)
  const fixtures = join(output, 'fixtures')
  mkdirSync(fixtures)
  run(binary, [fixtures], { stdio: 'inherit' })
  assert.ok(isScreenJpeg(readFileSync(join(fixtures, 'masked.jpg'))))
  const audio = readFileSync(join(fixtures, 'sound.bin'))
  const packet = decodeLiveFrame(audio)
  assert.equal(audio.byteLength, LIVE_PACKET)
  assert.equal(packet.id, 'abcddcba-4444-4555-abcd-0123456789ab')
  assert.equal(packet.sequence, 0)
  assert.equal(packet.playAt, 0)
  assert.ok(audio.readInt16LE(52) > 0 && audio.readInt16LE(54) < 0)
  console.log('PASS · TypeScript 直接读取 Swift 生成的 JPEG 和 NCL1 双声道包')
  if (process.argv.includes('--loopback')) {
    for (const mode of ['屏幕和应用声音', '仅应用声音', '仅本应用演示']) await loopback(binary, mode)
  }
} finally {
  rmSync(output, { recursive: true, force: true })
}
