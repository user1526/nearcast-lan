// Source and room bridge checks. Only in-memory diagnostic blocks, no capture.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { WebSocket } from 'ws'
import { LiveEngine } from '../client/live/engine.ts'
import { LiveController } from '../client/live/controller.ts'
import { ProcessCapture } from '../client/live/process.ts'
import { appAudioEvent, setupNative } from '../client/native.ts'
import { renderContext } from '../client/audio/render-context.ts'
import { attachMacCapture, MacMusic } from '../server/mac-music.ts'
import { LIVE_BYTES, LIVE_LEAD_MS, encodeLiveFrame, decodeLiveFrame } from '../shared/live.ts'
import { musicBuffer } from '../shared/timing.ts'

const id = '12345678-3366-4727-aac0-c4200607f0d7'
const token = 'u'.repeat(43)
const pcm = Buffer.alloc(LIVE_BYTES, 17).toString('base64')
const zero = Buffer.alloc(LIVE_BYTES).toString('base64')
const messages = []
let dispatch
const windowMock = {
  setTimeout() {},
  chrome: {
    webview: {
      addEventListener(_type, cb) {
        dispatch = (packet) => cb({ data: { v: 1, id, ...packet } })
      },
      postMessage(data) {
        messages.push(JSON.parse(data))
      },
    },
  },
}
windowMock.top = windowMock
globalThis.window = windowMock
setupNative()
dispatch({ type: 'ready', platform: 'windows', enabled: false, appAudio: true })

test('音乐统一缓冲相对主机时戳计算，独立于低延迟、投屏和本机同播档位', async () => {
  const engine = new LiveEngine({
    now: () => 8000,
    onError: assert.fail,
    onFrame: assert.fail,
    onEnded: assert.fail,
  })
  const calls = new Map()
  for (const [name, music, monitor] of [
    ['left', true, false],
    ['local', true, true],
    ['fast', false, false],
    ['plain', false, true],
  ]) {
    calls.set(name, [])
    engine.listeners.set(name, {
      monitor,
      music,
      audio: {
        retime(_now, ms) {
          calls.get(name).push(ms)
        },
      },
    })
  }
  engine.setFast(0)
  engine.setDelay(3500)
  engine.setTrackDelay('left', 7500)
  engine.setTrackDelay('local', -500)
  assert.equal(engine.bufferMs('local'), 1000)
  assert.equal(engine.bufferMs('left'), 1000)
  assert.equal(engine.bufferMs('fast'), 300)
  assert.equal(engine.bufferMs('plain'), 5000)
  assert.deepEqual(calls.get('local'), [])
  assert.deepEqual(calls.get('left'), [])
  engine.setMusicDelay(50)
  assert.deepEqual(calls.get('left'), [1050 - LIVE_LEAD_MS])
  assert.deepEqual(calls.get('local'), [1050 - LIVE_LEAD_MS])
  assert.deepEqual(calls.get('fast'), [300 - LIVE_LEAD_MS])
  assert.deepEqual(calls.get('plain'), [3500])
  assert.equal(musicBuffer(1200), 1300)
  assert.equal(musicBuffer(0, -2000), 500)
  assert.equal(musicBuffer(10, 1400), 2000)
  assert.equal(musicBuffer(0, Number.NaN), 1000)
  engine.retime()
  assert.equal(calls.get('local').length, 2)
  engine.listeners.clear()
  engine.dispose()
})

test('48 kHz 优先，硬件不支持时退回系统采样率，权限故障不盲目重试', () => {
  const attempts = []
  const result = renderContext((options) => {
    attempts.push(options)
    if (options.sampleRate) throw new DOMException('rate', 'NotSupportedError')
    return { sampleRate: 44100 }
  })
  assert.equal(result.sampleRate, 44100)
  assert.deepEqual(attempts, [
    { latencyHint: 'interactive', sampleRate: 48000 },
    { latencyHint: 'interactive' },
  ])
  let denied = 0
  assert.throws(
    () =>
      renderContext(() => {
        denied++
        throw new DOMException('blocked', 'NotAllowedError')
      }),
    /blocked/,
  )
  assert.equal(denied, 1)
})

test('Windows 单进程数据隔离，未确认时仅零块，异常序号立即释放，取消不重开', async () => {
  const calls = [],
    errors = [],
    frames = []
  const capture = new ProcessCapture(id, true, {
    frame: (b) => frames.push(b),
    ended: (e) => errors.push(e),
    change: () => calls.push('synced'),
  })
  const ready = capture.start()
  assert.deepEqual(messages.at(-1), { type: 'appOpen', v: 1, id, sync: true })
  dispatch({ type: 'appOpened', sync: true })
  await ready
  capture.heard()
  assert.equal(messages.at(-1).type, 'appOpen')
  dispatch({ type: 'appPcm', id: crypto.randomUUID(), seq: 1, pcm })
  assert.equal(frames.length, 0)
  dispatch({ type: 'appPcm', seq: 1, pcm })
  assert.equal(frames[0].some(Boolean), false)
  assert.equal(messages.at(-1).seq, 1)
  capture.heard()
  capture.heard()
  assert.equal(messages.filter((p) => p.type === 'appMonitor').length, 1)
  dispatch({ type: 'appSynced' })
  dispatch({ type: 'appPcm', seq: 2, pcm })
  assert.equal(Buffer.from(frames[1]).toString('base64'), pcm)
  assert.equal(messages.at(-1).seq, 2)
  dispatch({ type: 'appPcm', seq: 4, pcm })
  assert.equal(messages.at(-1).type, 'appClose')
  assert.equal(errors.length, 1)
  dispatch({ type: 'appPcm', seq: 3, pcm })
  assert.equal(frames.length, 2)
  assert.deepEqual(calls, ['synced'])
  const next = new ProcessCapture(id, false, {
    frame: assert.fail,
    ended: assert.fail,
    change: assert.fail,
  })
  const opened = next.start()
  dispatch({ type: 'appEnded', message: '' })
  await assert.rejects(opened, { name: 'AbortError' })
  for (const invalid of [
    { seq: 0, pcm },
    { seq: 1, pcm: pcm.slice(0, -1) },
    { seq: 1, pcm, id: 'live' },
    { seq: 1, pcm, v: 7 },
  ])
    assert.equal(appAudioEvent({ type: 'appPcm', v: 1, id, ...invalid }), undefined)
})

test('只有房间确认发布、确认本机订阅并收到可播放回传后才接管，停止和断线关闭输出', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  for (const end of ['stop', 'disconnect', 'subscription', 'stalled', 'unlisten', 'reject']) {
    messages.length = 0
    const published = [],
      packets = [],
      errors = [],
      finished = []
    const live = new LiveController({
      send: (p) => {
        published.push(p)
        return true
      },
      binary: (p) => packets.push(decodeLiveFrame(p)),
      error: (e) => errors.push(e),
      now: () => 1234,
    })
    live.observe([], 'me')
    await assert.rejects(live.publish('旋钮', 'processMusic'), /更新房间主机/)
    live.musicSync = true
    let playable = false
    live.engine.listen = async () => {}
    live.engine.stopListening = (key) => finished.push(key)
    live.engine.receive = () => playable
    const publishing = live.publish('旋钮', 'processMusic')
    const key = messages.find((p) => p.type === 'appOpen').id
    const source = { ownerId: 'me', id: key, music: true, source: 'app', listeners: [], label: '旋钮' }
    const event = (type, more = {}) => dispatch({ id: key, type, ...more })
    event('appOpened', { sync: true })
    event('appPcm', { pcm, seq: 1 })
    await publishing
    assert.equal(packets.length, 0)
    assert.equal(published[0].music, true)
    assert.equal(published[0].source, 'app')
    assert.equal(published[0].centerMs, undefined)
    if (end === 'reject') live.reject(key, 'live.publish')
    else {
      live.observe([source], 'me')
      await Promise.resolve()
      assert.equal(published.at(-1).type, 'live.listen')
      assert.equal(published.at(-1).monitor, true)
      event('appPcm', { pcm, seq: 2 })
      assert.equal(packets[0].pcm.some(Boolean), false)
      const receive = () => live.receive(encodeLiveFrame({ ...packets[0], playAt: 2700 }).buffer)
      receive()
      live.observe([{ ...source, listeners: ['me'] }], 'me')
      receive()
      assert.ok(!messages.some((p) => p.type === 'appMonitor'))
      playable = true
      receive()
      assert.equal(messages.at(-1).type, 'appMonitor')
      event('appSynced')
      event('appPcm', { seq: 3, pcm })
      assert.equal(packets[1].pcm[6], 17)
      assert.ok(live.musicReady(key))
      if (end === 'stop') live.stop(key)
      if (end === 'disconnect') live.suspend(0)
      if (end === 'subscription') live.observe([source], 'me')
      if (end === 'unlisten') live.unlisten(key)
      if (end === 'stalled') {
        live.sending.get(key).lastReturn = performance.now() - 3000
        t.mock.timers.tick(500)
        assert.match(errors[0], /未收到/)
      }
    }
    assert.equal(live.count, 0, end)
    assert.equal(live.receiving(key), undefined)
    assert.equal(messages.filter((p) => p.type === 'appClose').length, 1)
    assert.equal(finished.length, 1, end)
    live.dispose()
  }
})

test('停止分享或系统停止可以取消待确认的选择，迟到的授权不会重新发布', async () => {
  for (const cancel of ['stopListening', 'stopPublishing']) {
    for (const late of ['picker', 'host']) {
      messages.length = 0
      const commands = [],
        stopped = []
      const live = new LiveController({
        send: (p) => {
          commands.push(p)
          return true
        },
        binary: assert.fail,
        error: assert.fail,
        now: () => 400,
      })
      live.observe([], 'me')
      live.musicSync = true
      live.engine.listen = async () => {}
      live.engine.stopListening = (key) => stopped.push(key)
      const pending = live.publish('测试音乐', 'processMusic')
      const key = messages.find((e) => e.type === 'appOpen').id
      const opened = () => dispatch({ type: 'appOpened', sync: true, id: key })
      if (late === 'host') {
        opened()
        await pending
      }
      assert.equal(live.count, 1)
      assert.equal(live.pending, true)
      live[cancel]()
      if (late === 'picker') opened()
      await pending
      live.observe(
        [{ ownerId: 'me', id: key, source: 'app', music: true, label: '测试音乐', listeners: [] }],
        'me',
      )
      assert.deepEqual(
        commands.map((e) => e.type),
        late === 'host' ? ['live.publish', 'live.stop'] : [],
      )
      assert.equal(live.count, 0)
      assert.equal(live.receiving(key), undefined)
      assert.deepEqual(stopped, [key])
      assert.equal(messages.filter((e) => e.type === 'appClose').length, 1)
      live.dispose()
    }
  }
})

test('连续八秒无信号只提示来源静音，右声道恢复即清除，不结束分享', () => {
  let packets = 0
  const live = new LiveController({
    send: () => true,
    binary: () => packets++,
    error: assert.fail,
    now: () => 600,
  })
  live.sending.set(id, { status: 'active', sequence: 0, music: true })
  const pcm = new Uint8Array(LIVE_BYTES)
  for (let i = 0; i < 199; i++) live.sendAudio(id, pcm)
  assert.equal(live.quietCapture(id), false)
  live.sendAudio(id, pcm)
  assert.equal(live.quietCapture(id), true)
  pcm[pcm.length - 1] = 0x80
  live.sendAudio(id, pcm)
  assert.equal(live.quietCapture(id), false)
  assert.equal(packets, 201)
  live.dispose()
})

test('标签页的音乐就绪需要首个可播放帧，单独订阅确认无效', async () => {
  const commands = []
  const live = new LiveController({
    send: (p) => {
      commands.push(p)
      return true
    },
    binary: assert.fail,
    error: assert.fail,
    now: () => 600,
  })
  live.musicSync = true
  live.observe([], 'me')
  live.engine.canCapture = () => true
  live.engine.listen = live.engine.capture = async () => {}
  let ready = false
  live.engine.receive = () => ready
  await live.publish('标签页', 'music')
  const id = commands[0].id
  const s = { id, ownerId: 'me', label: '标签页', source: 'tab', music: true, listeners: [] }
  live.observe([s], 'me')
  await Promise.resolve()
  live.observe([{ ...s, listeners: ['me'] }], 'me')
  assert.equal(live.musicReady(id), false)
  const frame = encodeLiveFrame({
    id,
    pcm: new Uint8Array(LIVE_BYTES),
    sequence: 0,
    playAt: 2600,
  }).buffer
  live.receive(frame)
  assert.equal(live.musicReady(id), false)
  ready = true
  live.receive(frame)
  assert.equal(live.musicReady(id), true)
  live.stopListening()
  assert.equal(live.count, 0)
  live.dispose()
})

test('取消未输出的新来源不清空其他播放器的原生缓冲', () => {
  const engine = new LiveEngine({
    now: () => 500,
    onError: assert.fail,
    onFrame: assert.fail,
    onEnded: assert.fail,
  })
  let flushed = 0
  engine.playback = {
    flushNative() {
      flushed++
    },
    dispose() {},
  }
  const add = (key) =>
    engine.listeners.set(key, {
      cancel: new AbortController(),
      audio: {
        push() {
          return true
        },
        dispose() {},
      },
    })
  add('one')
  add('two')
  engine.stopListening('two')
  assert.equal(flushed, 0)
  add('three')
  engine.receive('three', 2000, new Uint8Array(LIVE_BYTES))
  engine.stopListening('three')
  assert.equal(flushed, 1)
  engine.dispose()
})

function mac(auth = true) {
  const sent = [],
    commands = []
  const room = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN })
  const ws = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send(data) {
      sent.push(JSON.parse(data))
    },
    close() {
      ws.readyState = WebSocket.CLOSED
      ws.emit('close')
    },
  })
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill() {
      this.signalCode = 'SIGKILL'
    },
  })
  child.stdin.on('data', (b) => commands.push(JSON.parse(b)))
  const send = (type, extra = {}) =>
    ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type, id, ...extra })), false)
  const output = (type, extra = {}) =>
    child.stdout.write(JSON.stringify({ v: 1, type, id, ...extra }) + '\n')
  attachMacCapture(
    ws,
    () => child,
    '本机房间',
    (candidate) => (auth && candidate === token ? room : undefined),
  )
  return { room, sent, ws, commands, send, output, child }
}
test('Mac 本机桥仅允许已认证成员，不能注入来源、房间或可执行路径', () => {
  assert.equal(new MacMusic('').enabled, false)
  for (const edit of [
    { token: 'invalid' },
    { origin: 'elsewhere' },
    { pid: 22 },
    { program: 'abc' },
    { sync: 'true' },
    {},
  ]) {
    const m = mac(Object.keys(edit).length !== 0)
    m.send('appOpen', { token, sync: true, ...edit })
    assert.equal(m.commands.length, 0)
    assert.equal(m.ws.readyState, WebSocket.CLOSED)
  }
})

test('Mac 双重静音门控、增量读取、ACK 顺序和房间关闭联动', () => {
  for (const sync of [true, false]) {
    const m = mac()
    m.send('appOpen', { token, sync })
    assert.deepEqual(m.commands[0], { v: 1, type: 'appOpen', id, sync, origin: '本机房间' })
    m.output('appOpened', { sync })
    const line = JSON.stringify({ v: 1, type: 'appPcm', id, seq: 1, pcm }) + '\n'
    m.child.stdout.write(line.slice(0, 5000))
    assert.equal(m.sent.length, 1)
    m.child.stdout.write(line.slice(5000))
    assert.equal(m.sent[1].pcm, sync ? zero : pcm)
    m.send('appAck', { seq: 1 })
    if (sync) {
      m.send('appMonitor', { active: true })
      m.output('appSynced')
    }
    m.output('appPcm', { seq: 2, pcm })
    assert.equal(m.sent.at(-1).pcm, pcm)
    m.room.emit('close')
    assert.equal(m.child.stdin.writable, false)
    assert.equal(m.ws.readyState, WebSocket.CLOSED)
  }
})

test('Mac 非法原生数据、跳 ACK、回路无应答都应停止子进程', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const problem of ['input', 'early', 'seq', 'oversize', 'timeout']) {
    const m = mac()
    m.send('appOpen', { token, sync: true })
    m.output('appOpened', { sync: true })
    if (problem === 'input') m.output('appPcm', { seq: 1, pcm: '!'.repeat(pcm.length) })
    if (problem === 'early') m.output('appSynced')
    if (problem === 'seq') m.send('appAck', { seq: 2 })
    if (problem === 'oversize') m.child.stdout.write('0'.repeat(12001))
    if (problem === 'timeout') t.mock.timers.tick(3001)
    assert.equal(m.ws.readyState, WebSocket.CLOSED, problem)
    assert.equal(m.child.stdin.writable, false)
  }
})
