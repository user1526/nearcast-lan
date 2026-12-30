import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { createServer } from 'node:net'
import { X509Certificate, createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { unzipSync } from 'fflate'
import { silence } from './integration-fixtures.ts'
import { serverInfo, credentials, serverEvent, VERSION } from '../shared/protocol.ts'
import { listenWeb } from '../server/transport.ts'

const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const sums = (await readFile('release/SHA256SUMS-' + version + '.txt', 'utf8')).trim().split('\n')
const verified = new Set()
for (const line of sums) {
  const entry = /^([a-f0-9]{64})  (Nearcast[-.a-zA-Z0-9]+\.(?:zip|apk))$/.exec(line)
  assert.ok(entry && !verified.has(entry[2]), '校验清单无效或重复')
  assert.equal(
    createHash('sha256')
      .update(await readFile('release/' + entry[2]))
      .digest('hex'),
    entry[1],
    entry[2],
  )
  verified.add(entry[2])
}
const source = unzipSync(await readFile('release/Nearcast-source-' + version + '.zip'))
for (const key of Object.keys(source)) {
  assert.match(key, /^Nearcast-source\//)
  assert.doesNotMatch(
    key,
    /(?:^|\/)(?:node_modules|release|release-archive|local-installations|rollback|dist|artifacts|\.\.|\.env|\.git|\.local)(?:$|\/)|\.(?:pem|key|pfx|cer|crt|p12|keystore|jks|apk|exe)$/i,
  )
}
for (const file of [
  'README.md',
  'package-lock.json',
  'scripts/package.mjs',
  'scripts/receiver.mjs',
  'shared/receiver-node.ts',
  'tests/receiver-sdk.test.ts',
  'tests/receiver-capacity.mjs',
  'tests/native-browser.mjs',
  'tests/music-sync07.mjs',
  'tests/file-music.test.ts',
  'tests/music-browser07.mjs',
  'tests/cinema-browser07.mjs',
  'client/live/file.ts',
  'client/live/process.ts',
  'client/cinema/browser-output.ts',
  'server/mac-music.ts',
  'native/macos/Nearcast.m',
  'native/macos/Nearcast.icns',
  'native/macos/tap.m',
  'native/macos/standalone.h',
  'native/macos/Info.plist',
  'native/macos/compile.mjs',
  'native/macos/build.mjs',
  'docs/macos-0.7.md',
  'docs/windows-native-0.7.md',
  'docs/windows-app-audio-0.7.md',
  'docs/android-background-0.7.md',
  'docs/requirements-0.7.md',
  'tests/native-android-checks.mjs',
  'tests/native-room-checks.mjs',
  'tests/native-receiver-checks.mjs',
  'tests/speakers.test.ts',
  'tests/television.mjs',
  'docs/receivers.md',
  'docs/native-qa.md',
  'docs/native-requirements.md',
  'docs/android-client.md',
  'docs/television.md',
  'docs/tv-outputs.png',
  'docs/windows.md',
  'docs/ios-plan.md',
  'docs/macos-plan.md',
  'scripts/launchers/启动邻享.command',
  'tests/browser.mjs',
  'tests/playlist-browser.mjs',
  'tests/device-browser.mjs',
  'tests/device.test.ts',
  'shared/timing.ts',
  'client/ui/delay-control.tsx',
  'client/ui/delay-control.css',
  'client/audio/playback-session.ts',
  'client/audio/native-sink.ts',
  'client/audio/render-clock.ts',
  'client/audio/receiver-processor.ts',
  'client/live/controller.ts',
  'tests/live-engine.test.ts',
  'client/ui/speakers.tsx',
  'client/tv.ts',
  'client/native.ts',
  'shared/speakers.ts',
  'native/windows/Main.cs',
  'native/windows/build.ps1',
  'native/windows/test.ps1',
  'native/windows/Nearcast.manifest',
  'native/windows/Nearcast.exe.config',
  'native/android/app/src/tv/AndroidManifest.xml',
  'native/android/app/src/tv/java/lan/nearcast/TvRoomActivity.java',
  'native/android/app/src/main/java/lan/nearcast/RoomActivity.java',
  'native/android/app/src/main/java/lan/nearcast/RoomHttp.java',
  'native/android/app/src/main/java/lan/nearcast/PcmMixer.java',
  'native/android/app/src/main/java/lan/nearcast/AudioOutputDialog.java',
  'native/android/app/src/main/java/lan/nearcast/RoomPlaybackService.java',
  'native/android/tests/receiver-cancel.mjs',
  'native/android/tests/receiver-device.mjs',
  'native/android/tests/receiver-emulator.mjs',
  'native/android/tests/receiver-pair.mjs',
  'native/android/build.mjs',
  'native/android/build.ps1',
  'native/android/tools/MergeManifest.java',
  'server/devices.ts',
  'server/windows-tls.ts',
  'tests/screen-sync.mjs',
  'tests/private-slide.mjs',
  'client/ui/private-slide.tsx',
  'client/ui/playlist.tsx',
  'client/ui/stream.tsx',
  'client/playlist-writer.ts',
  'docs/audio.md',
  'docs/links.md',
  'docs/playlist.png',
  'docs/viewer-timing.png',
  'docs/QA.md',
  'docs/HTTPS.md',
  'docs/first-https.png',
  'docs/segmented.md',
  'docs/flac.md',
  'docs/m4a.md',
  'client/audio/block-reader.ts',
  'client/audio/m4a-index.ts',
  'client/audio/m4a.ts',
  'client/audio/flac.ts',
  'client/audio/flac-frames.ts',
  'client/audio/media-clock.ts',
  'tests/https-phone.mjs',
  'tests/controller-connect.test.ts',
  'tests/audio-boundaries.mjs',
  'tests/pcm-browser.mjs',
  'tests/segmented-browser.mjs',
  'tests/audio-observer.mjs',
  'client/audio/pcm.ts',
  'client/audio/pcm-voice.ts',
  'server/local-tls.ts',
  'public/mark.svg',
  'public/live-processor.js',
  'native/ios/Nearcast.xcodeproj/project.pbxproj',
  'native/ios/Config.xcconfig',
  'native/ios/Broadcast/SampleHandler.swift',
  'native/android/app/src/main/java/lan/nearcast/RoomLink.java',
  'native/android/app/src/main/AndroidManifest.xml',
  'native/android/app/src/main/assets/THIRD-PARTY-NOTICES.txt',
  'native/android/build.sh',
  'native/android/tests/device.mjs',
  'native/android/tests/build-signals.mjs',
  'docs/android-speakers.png',
  'docs/windows-home.png',
  'docs/windows-outputs.png',
  'docs/tv-speakers.png',
  'scripts/launchers/启动邻享-HTTP.command',
  'server/main.ts',
  'client/main.tsx',
  'shared/protocol.ts',
]) {
  assert.deepEqual(Buffer.from(source['Nearcast-source/' + file]), await readFile(file), file)
}
const mobile = process.argv.includes('--mobile')
const files = unzipSync(
  await readFile('release/Nearcast-' + (mobile ? 'mobile-' : '') + version + '.zip'),
)
for (const name of ['Nearcast', 'Nearcast-source', ...(mobile ? ['Nearcast-mobile'] : [])])
  assert.ok(verified.has(name + '-' + version + '.zip'))
if (mobile)
  for (const flavor of ['Android', 'TV'])
    assert.ok(verified.has('Nearcast-' + flavor + '-' + version + '.apk'))
const expected = [
  'app/host.mjs',
  'dist/index.html',
  'dist/app.js',
  'dist/app.css',
  'dist/mark.svg',
  'dist/live-processor.js',
  'dist/receiver-processor.js',
  '启动邻享-HTTP.command',
  ...(mobile ? ['dist/nearcast-android.apk', 'dist/nearcast-tv.apk'] : []),
  '启动邻享.command',
  '使用说明.txt',
  'Start-Nearcast.cmd',
  'Start-Nearcast.sh',
  'Start-Nearcast-HTTP.cmd',
  'Start-Nearcast-HTTP.sh',
  'package.json',
  'THIRD-PARTY-NOTICES.txt',
]
assert.deepEqual(Object.keys(files).sort(), expected.map((name) => 'Nearcast/' + name).sort())
for (const name of expected.filter((n) => /\.(?:command|cmd|sh)$/.test(n))) {
  const launcher = Buffer.from(files['Nearcast/' + name]).toString()
  assert.match(launcher, / --lan /)
  assert.equal(launcher.includes('--local-https'), !name.includes('-HTTP.'), name)
}
const tmp = await mkdtemp(join(tmpdir(), 'nearcast-check-'))
const dir = join(tmp, 'Nearcast')
const secure = process.argv.includes('--https') || process.argv.includes('--launcher')
const launcher = secure || process.argv.includes('--http')
const windowsLauncher = launcher && process.platform === 'win32'
let server
async function stopTestHost() {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const closed = once(server, 'exit', { signal: AbortSignal.timeout(5000) })
    // The Windows launcher waits for its child. Close only this isolated test process tree.
    if (windowsLauncher)
      execFileSync(
        join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(server.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' },
      )
    else server.kill('SIGTERM')
    await closed
  }
}
try {
  for (const [name, data] of Object.entries(files)) {
    const destination = join(tmp, name)
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, data, { mode: /\.(command|sh)$/.test(name) ? 0o755 : 0o644 })
  }
  const reserve = createServer()
  const port = await listenWeb(reserve, '127.0.0.1')
  await new Promise((resolve) => reserve.close(resolve))
  const args = windowsLauncher
    ? [process.env.ComSpec, '/d', '/c', secure ? 'Start-Nearcast.cmd' : 'Start-Nearcast-HTTP.cmd']
    : launcher
      ? process.platform === 'darwin'
        ? [join(dir, secure ? '启动邻享.command' : '启动邻享-HTTP.command')]
        : [join(dir, secure ? 'Start-Nearcast.sh' : 'Start-Nearcast-HTTP.sh')]
      : [process.execPath, join(dir, 'app', 'host.mjs')]
  // Start outside the project with no NODE_PATH. No system browser or real data.
  const env = {
    ...process.env,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    NEARCAST_PORT: String(port),
    NEARCAST_NO_OPEN: '1',
  }
  for (const key of ['NODE_PATH', 'NODE_OPTIONS', 'NEARCAST_TLS_KEY', 'NEARCAST_TLS_CERT'])
    delete env[key]
  async function startTestHost() {
    server = spawn(args[0], args.slice(1), {
      cwd: windowsLauncher ? dir : tmp,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let url = 'http://127.0.0.1:' + port
    let log = ''
    const signal = AbortSignal.timeout(secure ? 35000 : 12000)
    await new Promise((resolve, reject) => {
      server.stdout.on('data', (chunk) => {
        log += chunk.toString()
        const control = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
        if (secure && control && log.includes('Ctrl+C')) url = control
        if (log.includes(url) && (!secure || log.includes('Ctrl+C'))) resolve()
      })
      server.stderr.on('data', (chunk) => console.error(chunk.toString().trim()))
      server.once('error', reject)
      server.once('exit', () => reject(new Error('运行包未能启动')))
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const headers = { 'X-Nearcast': '1', Origin: url }
    return { url, log, signal, headers }
  }
  const { url, log, signal, headers } = await startTestHost()
  for (const asset of [
    '',
    'app.js',
    'app.css',
    'mark.svg',
    'live-processor.js',
    'receiver-processor.js',
    ...(mobile ? ['nearcast-android.apk', 'nearcast-tv.apk'] : []),
  ]) {
    const result = await fetch(url + '/' + asset, { signal })
    assert.equal(result.status, 200)
    assert.deepEqual(
      Buffer.from(await result.arrayBuffer()),
      Buffer.from(files['Nearcast/dist/' + (asset || 'index.html')]),
    )
  }
  const binary = await fetch(url + '/nearcast-android.apk', { signal, method: 'HEAD' })
  assert.equal(binary.status, mobile ? 200 : 404)
  if (mobile) {
    assert.match(
      binary.headers.get('content-disposition'),
      /attachment; filename="nearcast-android.apk"/,
    )
    assert.equal(binary.headers.get('content-type'), 'application/vnd.android.package-archive')
    assert.equal(binary.headers.get('content-encoding'), null)
  }
  const info = serverInfo.parse(await (await fetch(url + '/api/info', { headers, signal })).json())
  const caps = await (await fetch(url + '/api/v1/capabilities', { signal })).json()
  assert.equal(caps.protocol, VERSION)
  assert.equal(caps.native.bridge, 1)
  assert.equal(!!caps.downloads.tv, mobile)
  assert.equal(!!info.tv, mobile)
  assert.equal(info.speakers, true)
  const tv = await fetch(url + '/nearcast-tv.apk', { signal, method: 'HEAD' })
  assert.equal(tv.status, mobile ? 200 : 404)
  if (mobile) {
    assert.equal(tv.headers.get('content-disposition'), 'attachment; filename="nearcast-tv.apk"')
    assert.deepEqual(
      Buffer.from(files['Nearcast/dist/nearcast-tv.apk']),
      await readFile('release/Nearcast-TV-' + version + '.apk'),
    )
  }
  assert.equal(info.lan, launcher)
  assert.equal(!!info.android, mobile)
  assert.equal(info.tls, secure)
  if (secure) {
    assert.ok(info.certificate)
    const root = new X509Certificate(
      await (
        await fetch(url + info.certificate.path, { signal })
      )
        .arrayBuffer()
        .then((bytes) => Buffer.from(bytes)),
    )
    assert.equal(root.fingerprint256, info.certificate.fingerprint)
    assert.ok(root.ca && log.includes(root.fingerprint256))
    assert.ok(info.leafFingerprint && log.includes(info.leafFingerprint))
    assert.notEqual(info.leafFingerprint, root.fingerprint256)
    assert.ok(
      info.addresses.every((addr) => addr.startsWith('https://') && new URL(addr).port === String(port)),
    )
  }
  if (mobile)
    assert.deepEqual(
      Buffer.from(files['Nearcast/dist/nearcast-android.apk']),
      await readFile('release/Nearcast-Android-' + version + '.apk'),
    )
  const auth = await fetch(url + '/api/join', {
    signal,
    headers: { ...headers, 'Content-Type': 'application/json' },
    method: 'POST',
    body: JSON.stringify({ code: info.code, name: '离线验收', kind: 'desktop' }),
  })
  const { token, id } = credentials.parse(await auth.json())
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws', { origin: url })
  await once(ws, 'open', { signal })
  ws.send(JSON.stringify({ type: 'session.hello', token, version: VERSION }))
  const [first] = await once(ws, 'message', { signal })
  assert.equal(serverEvent.parse(JSON.parse(first.toString())).room.members[0].id, id)
  ws.send(JSON.stringify({ type: 'board.post', text: '本机离线包' }))
  const [second] = await once(ws, 'message', { signal })
  assert.equal(serverEvent.parse(JSON.parse(second.toString())).room.items[0].text, '本机离线包')
  async function nextAudio() {
    const [message] = await once(ws, 'message', { signal })
    const event = serverEvent.parse(JSON.parse(message.toString()))
    assert.equal(event.type, 'room.state')
    return event.room.audio
  }
  const tracks = []
  for (const seconds of [0.5, 1]) {
    const published = nextAudio()
    const upload = await fetch(url + '/api/files?name=' + seconds + '.wav', {
      method: 'POST',
      headers: { ...headers, Authorization: 'Bearer ' + token, 'Content-Type': 'audio/wav' },
      body: silence(seconds),
      signal,
    })
    assert.equal(upload.status, 201)
    tracks.push({ trackId: (await upload.json()).id, durationMs: seconds * 1000 })
    await published
  }
  ws.send(JSON.stringify({ type: 'audio.enqueue', requestId: 1, revision: 0, tracks }))
  const queued = await nextAudio()
  assert.deepEqual(queued.playlist, tracks)
  assert.equal(queued.trackId, tracks[0].trackId)
  ws.send(JSON.stringify({ type: 'audio.play', revision: queued.revision }))
  const playing = await nextAudio()
  const automatic = await nextAudio()
  assert.equal(automatic.running, true)
  assert.equal(automatic.anchorMs, playing.anchorMs + tracks[0].durationMs)
  assert.equal(automatic.trackId, tracks[1].trackId)
  ws.close()
  await once(ws, 'close', { signal })
  if (secure && process.argv.includes('--android-browser')) {
    const { androidRemember } = await import('./https-phone.mjs')
    await androidRemember(url, info, join(tmp, 'phone-profile'), async () => {
      await stopTestHost()
      const next = await startTestHost()
      const restored = serverInfo.parse(
        await (
          await fetch(next.url + '/api/info', { headers: next.headers, signal: next.signal })
        ).json(),
      )
      assert.notEqual(restored.roomId, info.roomId)
      assert.equal(restored.certificate?.fingerprint, info.certificate.fingerprint)
      assert.deepEqual(restored.addresses, info.addresses)
    })
  }
  if (secure && process.argv.includes('--phone')) {
    const { phoneHTTPS } = await import('./https-phone.mjs')
    await phoneHTTPS(url, info)
  }
  console.log(
    'PASS · 解压至独立目录，无 node_modules 启动、静态资源比对、配对、WS 文字回传、共享列表和定时切歌' +
      (launcher ? '、实际启动脚本' : ''),
  )
} finally {
  await stopTestHost()
  await rm(tmp, { recursive: true, force: true })
}
