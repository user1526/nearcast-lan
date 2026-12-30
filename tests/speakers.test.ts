import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { startRoom } from './integration-fixtures.ts'
import { command, VERSION, serverInfo, type RoomState } from '../shared/protocol.ts'
import { SPEAKER_ROLES, speakerMix } from '../shared/speakers.ts'
import { LIVE_BYTES, LIVE_FRAME_MS, LIVE_RATE, LIVE_HISTORY_MS } from '../shared/live.ts'
import { RenderClockGuard } from '../client/audio/render-clock.ts'
import { PacketEncoder, type AudioPacket } from '../client/audio/receiver-processor.ts'

test('音箱组 · 能力查询仅描述版本、接口和容量，不暴露当前房间的私有信息', async (t) => {
  const h = await startRoom(t)
  const headers = { 'X-Nearcast': '1' }
  const caps = await (await h.request('/api/v1/capabilities', { headers })).json()
  assert.equal(caps.version, 1)
  assert.equal(caps.protocol, VERSION)
  assert.equal(caps.live.historyMs, LIVE_HISTORY_MS)
  assert.equal(caps.live.musicTargetMs, 1000)
  assert.equal(caps.live.sampleRate, LIVE_RATE)
  assert.equal(caps.live.frameMs, LIVE_FRAME_MS)
  assert.equal(caps.speakers.requiresConsent, true)
  assert.deepEqual(caps.speakers.roles, SPEAKER_ROLES)
  assert.deepEqual(caps.native.buses, ['playlist', 'live', 'screen', 'cinema'])
  assert.equal(caps.cinema.requiresSubscription, true)
  assert.equal(caps.cinema.packet, 'NCC1')
  assert.equal(caps.roomVolume.requiresConsent, true)
  assert.equal(caps.roomVolume.requiresAck, true)
  assert.doesNotMatch(
    JSON.stringify(caps),
    /"(?:code|addresses|token|roomId|membersList|credential|fingerprint|devices)"\s*:/,
  )
  const info = serverInfo.parse(await (await h.request(caps.endpoints.info)).json())
  assert.equal(info.speakers, true)
  assert.equal(info.cinema, true)
  assert.equal(info.nativeSync, true)
  assert.equal(info.musicSync, true)
  assert.equal(info.local, false)
  assert.equal(info.code, undefined)
})

test('音箱组 · 分配只改变获准设备的临时声道，不能请求播音、改音量、改原声道或替别人授权', async (t) => {
  const h = await startRoom(t)
  const host = await h.member('主机', true)
  const a = await h.member('左音箱')
  const b = await h.member('电视')
  const assign = { type: 'speaker.assign', id: a.id, role: 'rearLeft' } as const
  const source = (r: RoomState) => r.members.find((m) => m.id === a.id)
  const get = (r: RoomState) => source(r)?.speaker
  await host.refused(assign)
  a.send({ type: 'speaker.configure', role: 'left', allowHost: false })
  await host.state((r) => get(r)?.role === 'left')
  await host.refused(assign)
  a.send({ type: 'speaker.configure', role: 'left', allowHost: true })
  await host.state((r) => !!get(r)?.allowHost)
  await b.refused(assign)
  await a.refused(assign)
  await host.refused({ ...assign, id: b.id })
  host.send(assign)
  const assigned = await b.state((r) => get(r)?.assigned === 'rearLeft')
  assert.deepEqual(get(assigned), { role: 'left', assigned: 'rearLeft', allowHost: true })
  assert.equal(source(assigned)?.listening, false)
  assert.equal(assigned.members.find((m) => m.id === b.id)?.speaker, undefined)
  host.send({ ...assign, role: null })
  await b.state((r) => get(r)?.allowHost === true && get(r)?.assigned === undefined)
  host.send(assign)
  await b.state((r) => get(r)?.assigned === 'rearLeft')
  a.send({ type: 'speaker.configure', role: 'mono', allowHost: false })
  const revoked = await host.state((r) => get(r)?.role === 'mono')
  assert.deepEqual(get(revoked), { role: 'mono', allowHost: false })
  await host.refused(assign)
  for (const extras of [
    { allowHost: true },
    { gain: 2 },
    { volume: 0 },
    { enabled: true },
    { role: 'external' },
  ]) {
    assert.equal(command.safeParse({ ...assign, ...extras }).success, false)
  }
  assert.equal(
    command.safeParse({ type: 'speaker.configure', role: 'left', allowHost: true, id: b.id }).success,
    false,
  )
})

test('音箱组 · 任一方断线即撤销分配，复用会话不恢复授权', async (t) => {
  const h = await startRoom(t)
  const a = await h.member('电视')
  const configure = { type: 'speaker.configure', role: 'right', allowHost: true } as const
  const assign = { type: 'speaker.assign', id: a.id, role: 'left' } as const
  const speaker = (r: RoomState) => r.members.find((m) => m.id === a.id)?.speaker
  await a.refused(configure)
  const host = await h.member('主机', true)
  a.send(configure)
  await host.state((r) => !!speaker(r)?.allowHost)
  host.send(assign)
  await a.state((r) => speaker(r)?.assigned === 'left')
  host.ws.close()
  await once(host.ws, 'close')
  const remaining = await a.state((r) => r.members.length === 1 && speaker(r)?.allowHost === false)
  assert.deepEqual(speaker(remaining), { role: 'right', allowHost: false })
  const next = await h.connect(host.token)
  await next.waitFor('room.code')
  await next.refused(assign)
  a.send(configure)
  await next.state((r) => !!speaker(r)?.allowHost)
  a.ws.close()
  await once(a.ws, 'close')
  await next.state((r) => r.members.length === 1)
  const restored = await h.connect(a.token)
  assert.equal(speaker(restored.initial), undefined)
  await next.refused(assign)
})

test('简易环绕 · 保留立体声，单声道后置相消，左右差分反相、等电平、延后 15 ms', () => {
  assert.equal(speakerMix('stereo'), null)
  const mono = speakerMix('mono')!
  assert.equal(mono.left + mono.right, 1)
  assert.equal(speakerMix('left')!.right, 0)
  assert.equal(speakerMix('right')!.left, 0)
  const left = speakerMix('rearLeft')!,
    right = speakerMix('rearRight')!
  assert.equal(left.left + left.right, 0)
  assert.equal(left.left, -right.left)
  assert.equal(left.right, -right.right)
  assert.equal(right.delay, 0.015)
  assert.equal(left.delay, right.delay)
})

test('原生输出 · 成批时钟以每路独立状态确认偏差，反向、归零、重连均取消上次观察', () => {
  const a = new RenderClockGuard(65, 1.6)
  const b = new RenderClockGuard(65, 1.6)
  assert.equal(a.jumped(-160, 200, 0.09), false)
  assert.equal(b.jumped(-160, 300, 0.09), false)
  assert.equal(a.jumped(165, 300, 0.09), false)
  assert.equal(a.jumped(80, 400, 0.09), false)
  assert.equal(a.jumped(165, 440, 0.09), false)
  a.reset()
  assert.equal(a.jumped(165, 540, 0.09), false)
  assert.equal(a.jumped(131, 629, 0.09), false)
  assert.equal(a.jumped(131, 630, 0.09), true)
  assert.equal(b.jumped(-131, 390, 0.09), true)
  assert.equal(a.jumped(310, 640, 0.09), true)
  assert.equal(a.jumped(-80, 670, 0.005), true)
  assert.equal(a.jumped(64, 790, Number.NaN), false)
  assert.equal(a.jumped(66, 820, Number.NaN), true)
})

function worklet(sampleRate = LIVE_RATE) {
  type Receiver = {
    process(inputs: Float32Array[][]): boolean
    port: { onmessage(e: { data: unknown }): void }
  }
  const output: AudioPacket[] = []
  let receiver!: Receiver
  const scope = {
    currentFrame: 0,
    sampleRate,
    AudioWorkletProcessor: class {
      port = {
        postMessage(p: AudioPacket, transfer: ArrayBuffer[]) {
          assert.equal(transfer[0], p.bytes)
          output.push(structuredClone(p, { transfer }))
        },
      }
    },
    registerProcessor(name: string, implementation: new () => Receiver) {
      assert.equal(name, 'nearcast-receiver')
      receiver = new implementation()
    },
  }
  const source = readFileSync('client/audio/receiver-processor.ts', 'utf8')
  runInNewContext(transformSync(source, { loader: 'ts', format: 'iife' }).code, scope)
  function push(frame: number, value?: number) {
    scope.currentFrame = frame
    const left = new Float32Array(128).fill((value ?? 0) / 32768)
    return receiver.process([value === undefined ? [] : [left, left.map((x) => -x)]])
  }
  return { receiver, output, push }
}

test('原生 Worklet · 重复报告帧号后跳回正常时钟，保留每个回调的双声道采样', () => {
  const { output, push } = worklet()
  // Some Android WebViews hold currentFrame for one quantum or an entire burst.
  for (let n = 0; n < 90; n++) {
    const stamp = n >= 22 && n < 54 ? 22 : n === 13 || n === 60 ? n - 1 : n
    push(stamp * 128, n + 1)
  }
  assert.equal(output.length, 6)
  for (let i = 0; i < output.length; i++) {
    const packet = output[i]!
    assert.equal(packet.frame, i * 1920)
    const data = new DataView(packet.bytes)
    for (let j = 0; j < 1920; j++) {
      const value = 1 + i * 15 + Math.floor(j / 128)
      assert.equal(data.getInt16(4 * j, true), value)
      assert.equal(data.getInt16(4 * j + 2, true), -value)
    }
  }
})

test('原生 Worklet · 真正缺失输入或时钟跳变不拼接上次输出，时钟冻结受限', () => {
  const { output, push, receiver } = worklet()
  for (let i = 0; i < 10; i++) push(i * 128, 1)
  push(10 * 128)
  for (let i = 11; i < 26; i++) push(i * 128, 2)
  for (let i = 26; i < 36; i++) push(i * 128, 3)
  for (let i = 68; i < 83; i++) push(i * 128, 4)
  assert.deepEqual(
    output.map((p) => p.frame),
    [11 * 128, 68 * 128],
  )
  assert.deepEqual(
    output.map((p) => new DataView(p.bytes).getInt16(0, true)),
    [2, 4],
  )
  for (let i = 0; i < 150; i++) push(83 * 128, 5)
  assert.ok(output.length <= 5)
  for (let i = 233; i < 248; i++) push(i * 128, 6)
  assert.equal(output.at(-1)!.frame, 233 * 128)
  receiver.port.onmessage({ data: 'end' })
  assert.equal(push(248 * 128, 7), false)
})

test('原生 Worklet · 44.1 kHz 冻结满 120 ms 后丢弃余帧，恢复不拼接旧声音', () => {
  for (const next of [5292, 5376]) {
    const { output, push } = worklet(44100)
    // An unfinished 896-frame prefix, then 42 quanta. The last quantum
    // straddles 120 ms (5292 source frames) by 84 frames.
    for (let i = 0; i < 7; i++) push(i * 128, 1)
    for (let i = 0; i < 42; i++) push(896, 2)
    assert.equal(output.length, 3)
    for (let i = 0; i < 14; i++) push(896 + next + i * 128, 3)
    assert.equal(output.length, 4)
    const recovered = output.at(-1)!
    assert.equal(recovered.frame, 896 + next)
    const data = new DataView(recovered.bytes)
    for (let i = 0; i < 1920; i++) {
      assert.equal(data.getInt16(i * 4, true), 3)
      assert.equal(data.getInt16(i * 4 + 2, true), -3)
    }
  }
})

for (const rate of [8000, 22050, 44100, 48000, 88200, 96000]) {
  test('原生 PCM · ' + rate + ' Hz 跨回调重采样到 48 kHz，帧长、首样本时间、双声道连续', () => {
    const packets: AudioPacket[] = []
    const encoder = new PacketEncoder(rate, (p) => packets.push(p))
    let offset = 0
    while (offset < rate + 7) {
      const n = Math.min(offset % 3 === 1 ? 128 : 223, rate + 7 - offset)
      const left = Float32Array.from({ length: n }, (_, i) => (offset + i) / rate)
      encoder.push(
        left,
        left.map((v) => -v),
        offset + 1000,
      )
      offset += n
    }
    assert.equal(packets.length, 25)
    for (const [idx, p] of packets.entries()) {
      assert.equal(p.bytes.byteLength, LIVE_BYTES)
      assert.ok(Math.abs(p.frame - (1000 + idx * rate * 0.04)) < 1e-6)
      const view = new DataView(p.bytes)
      for (let frame = 0; frame < LIVE_BYTES / 4; frame++) {
        const expected = Math.round((idx / 25 + frame / LIVE_RATE) * 32768)
        assert.ok(Math.abs(view.getInt16(frame * 4, true) - expected) <= 1)
        assert.ok(Math.abs(view.getInt16(frame * 4 + 2, true) + expected) <= 1)
      }
    }
  })
}

test('原生 PCM · 跳时清除余帧，PCM16 有符号饱和与静音', () => {
  const packets: AudioPacket[] = []
  const encoder = new PacketEncoder(48000, (p) => packets.push(p))
  const l = new Float32Array(1920).fill(2),
    r = new Float32Array(1920).fill(-3)
  encoder.push(r.slice(0, 500), l.slice(0, 500), 0)
  encoder.push(l, r, 2400)
  encoder.push(new Float32Array(1920), new Float32Array(1920), 4320)
  assert.equal(packets.length, 2)
  assert.equal(packets[0]!.frame, 2400)
  const data = new DataView(packets[0]!.bytes)
  assert.equal(data.getInt16(0, true), 32767)
  assert.equal(data.getInt16(2, true), -32768)
  assert.ok(new Uint8Array(packets[1]!.bytes).every((v) => !v))
  assert.throws(() => new PacketEncoder(0, () => {}), RangeError)
})
