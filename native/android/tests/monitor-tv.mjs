// Connect the actual TV package to the same temporary HTTPS room as the phone sender.
// Use asynchronous ADB during playback so the test server keeps forwarding packets.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { emulator, until } from './receiver-emulator.mjs'
import { checkTestHost, prepareTvPairing } from './receiver-connect.mjs'

export function televisionListener(getRoom) {
  const tv = emulator({ televisionImage: true, tv: true })
  let id
  let previous
  async function press(text) {
    const control = await until(async () => {
      const items = await tv.asyncUi()
      return items.find((n) => n.text === text && n.x > 0 && n.x < 1920 && n.y > 0 && n.y < 1050)
    }, '电视没有可操作的' + text)
    await tv.input('tap', control.x, control.y)
    await wait(600)
  }

  function subscribed() {
    return getRoom().live.filter((s) => s.listeners.includes(id)).length
  }

  function verify(s) {
    assert.ok(
      s.active && s.live && !s.paused && !s.standby && !s.playlist && s.ageMs < 500,
      '电视未保持实时收听 ' + JSON.stringify(s),
    )
  }

  return {
    async join(url, code, identity, leafFingerprint) {
      assert.equal(new URL(url).protocol, 'https:')
      await tv.install()
      await prepareTvPairing(tv, {
        televisionImage: true,
        url,
        code,
        // This suite also exercises a TV pointer. The --remember-tv suite checks every
        // step with the directional pad, including default cancellation.
        approveTestIdentity: (device) => checkTestHost(device, { identity, leafFingerprint }),
      })
      tv.key('DPAD_CENTER')
      id = await until(
        () => getRoom().members.find((m) => m.name === '客厅电视')?.id,
        '电视没有加入手机分享的房间',
      )
      await press('音频同播')
      await press('应用声音')
      console.log('PASS · 电视已进入同一 HTTPS 房间的应用声音页')
    },
    async listen() {
      for (let i = 1; i <= 2; i++) {
        await press('收听')
        await until(() => subscribed() === i, '电视没有正确订阅第 ' + i + ' 路声音')
      }
      await until(async () => (await tv.sample()).sound > 130, '电视未播出手机的应用声音', 20000)
      await tv.input('keyevent', 'KEYCODE_SLEEP')
      await wait(1300)
      console.log('PASS · 电视已订阅两路手机来源并息屏')
    },
    async trace(goal) {
      const status = await tv.sample()
      console.log(
        '电视观测',
        goal,
        status.active,
        status.live,
        status.ageMs,
        status.accepted,
        status.rejected,
        status.written,
        status.sound,
      )
      verify(status)
      assert.equal(subscribed(), 2)
      if (previous) {
        const blocks = status.written - previous.written
        assert.equal(status.rejected, previous.rejected)
        assert.ok(blocks > 0 && status.sound - previous.sound >= blocks * 0.9, '切档时电视停止输出')
      }
      previous = status
    },
    async sample() {
      const s = await tv.sample()
      console.log(
        '电视订阅数、距上包毫秒、接收包、拒收包、输出块、有效块',
        subscribed(),
        s.ageMs,
        s.accepted,
        s.rejected,
        s.written,
        s.sound,
      )
      assert.equal(subscribed(), 2)
      verify(s)
      assert.match(await tv.inspect('power'), /mWakefulness=Asleep/)
      return s
    },
    async advance(before, seconds) {
      const next = await this.sample()
      const blocks = next.written - before.written
      const signal = next.sound - before.sound
      const packets = next.accepted - before.accepted
      const rejected = next.rejected - before.rejected
      console.log('电视接收手机分享', { blocks, signal, packets, rejected })
      assert.equal(rejected, 0)
      assert.ok(
        blocks >= seconds * 85 && signal >= blocks * 0.9 && packets >= seconds * 20,
        '手机分享期间电视未持续输出有效声音',
      )
      return next
    },
    async lastSource() {
      await until(() => subscribed() === 1, '停止第一路时电视的另一路没有保留')
      const baseline = await tv.sample()
      await wait(2400)
      const now = await tv.sample()
      verify(now)
      assert.ok(now.sound > baseline.sound + 140 && now.accepted > baseline.accepted + 35)
      console.log('PASS · 手机停一路后电视继续播放另一路')
    },
    async finished() {
      await until(async () => !(await tv.sample()).active, '最后一路停止后电视没有释放输出')
      console.log('PASS · 手机结束分享后电视已释放后台播放')
    },
    async close() {
      tv.forceStop()
      await tv.wake()
    },
  }
}
