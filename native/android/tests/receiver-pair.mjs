// Play the same split-channel fixture in two independent Android applications.
// Only count nonzero samples before the final AudioTrack write. No microphone,
// screenshots, room identifiers, hardware names or acoustic sync claims.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { silence } from '../../../tests/integration-fixtures.ts'
import { until } from './receiver-emulator.mjs'

export function channelFixture() {
  // Two 8-bit channels, 8 kHz, 80 seconds. Start with the normal blank WAV
  // helper, double the data bytes, and set the stereo format fields.
  const wave = silence(160)
  wave.writeUInt16LE(2, 22)
  wave.writeUInt32LE(16000, 28)
  wave.writeUInt16LE(2, 32)
  for (let frame = 0; frame < 8000 * 80; frame++) {
    const seconds = frame / 8000
    const left = seconds < 40 || seconds >= 60
    const right = seconds < 20 || seconds >= 40
    if (left) wave[44 + 2 * frame] = 126 + Math.floor(Math.random() * 5)
    if (right) wave[45 + 2 * frame] = 126 + Math.floor(Math.random() * 5)
  }
  return wave
}

export async function pairPlayback({ tv, phone, state, audio }) {
  const devices = [tv, phone]
  const sample = () => Promise.all(devices.map((d) => d.sample()))
  await until(() => {
    const room = state()
    const participants = room.members.filter((m) => m.listening && m.readyFor === room.audio.trackId)
    return (
      participants.length === 2 &&
      ['left', 'right'].every((role) => participants.some((p) => p.speaker?.role === role))
    )
  }, '两个设备应同时就绪，电视左前，手机右前')
  await until(() => tv.status().accepted > 40, '电视没有收到播放列表数据')
  tv.key('SLEEP')
  await wait(1400)
  const seek = async (positionMs) => {
    const revision = state().audio.revision
    audio('seek', { positionMs })
    await until(() => state().audio.revision > revision && state().audio.running, '主机未确认定位')
    await wait(2700)
  }
  const measure = async (label, expected) => {
    for (const d of devices) d.asleep()
    const before = await sample()
    await wait(4800)
    const after = await sample()
    for (const [i, output] of after.entries()) {
      const blocks = output.written - before[i].written
      const signal = output.sound - before[i].sound
      const frames = output.accepted - before[i].accepted
      console.log(label, i ? '手机右前' : '电视左前', '接收', frames, '有效块', signal, '写入块', blocks)
      assert.ok(output.active && output.playlist && !output.paused && !output.standby)
      assert.ok(frames > 85 && blocks > 390, '未持续接收与写入')
      if (expected[i]) assert.ok(signal > blocks * 0.85, '目标声道信号不足')
      else assert.equal(signal, 0, '静音侧发生串音')
    }
  }
  await seek(22000)
  await measure('左侧单独有声', [true, false])
  await seek(42000)
  await measure('右侧单独有声', [false, true])
  await seek(62000)
  await measure('两侧同时有声', [true, true])
  tv.media('pause')
  await until(() => tv.status().paused, '电视本机暂停失败')
  const [a, b] = await sample()
  await wait(3300)
  const [c, d] = await sample()
  assert.ok(c.paused && c.sound === a.sound && !d.paused && d.sound - b.sound > 210)
  assert.ok(state().audio.running, '电视本机暂停意外暂停房间')
  tv.media('play')
  await until(() => !tv.status().paused && tv.status().sound > c.sound + 50, '电视本机恢复失败')
  audio('pause')
  await until(
    () => !state().audio.running && devices.every((d) => d.status().standby),
    '房间暂停未覆盖两端',
  )
  audio('play')
  await until(
    () => state().audio.running && devices.every((d) => !d.status().standby),
    '房间继续未恢复两端',
  )
  await seek(2000)
  await measure('房间继续', [true, true])
  console.log('PASS · 双端同时锁屏，两种单侧信号、双侧信号、本机暂停隔离、房间暂停与恢复')
}
