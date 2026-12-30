// Real room, file decode, Web Audio, PCM framing and role changes. Only the
// operating-system audio endpoints and media controls are simulated here.
import assert from 'node:assert/strict'
import { harness, button, click, silentWave, shot } from './browser-kit.mjs'
function installHost({ legacy, largeBurst }) {
  if (legacy) {
    Object.defineProperty(BaseAudioContext.prototype, 'audioWorklet', {
      get() {
        return undefined
      },
    })
    // Cover the array methods absent from an older domestic television WebView.
    delete Array.prototype.at
  }
  if (legacy || largeBurst) {
    Object.defineProperty(AudioContext.prototype, 'baseLatency', {
      get() {
        return 0.09083333
      },
    })
  }
  const events = [],
    frames = [],
    outputs = []
  const connect = GainNode.prototype.connect
  GainNode.prototype.connect = function (dest) {
    if (dest === this.context.destination) outputs.push(this)
    return connect.apply(this, arguments)
  }
  const create = BaseAudioContext.prototype.createScriptProcessor
  BaseAudioContext.prototype.createScriptProcessor = function (size) {
    events.push({ type: 'script', size })
    return create.apply(this, arguments)
  }
  let handler
  const dispatch = (packet) => handler({ data: JSON.stringify({ v: 1, ...packet }) })
  const ready = (enabled = true, reconfiguring = false, leadMs = 200) =>
    dispatch({
      type: 'ready',
      enabled,
      platform: 'windows',
      leadMs,
      tailMs: 0,
      outputs: 2,
      reconfiguring,
    })
  const host = {
    addEventListener(type, fn) {
      if (type === 'message') handler = fn
    },
    postMessage(text) {
      const p = JSON.parse(text)
      if (p.v !== 1) throw new Error('Bridge protocol version')
      if (p.type === 'pcm') {
        const raw = atob(p.pcm)
        const word = (i) => ((raw.charCodeAt(i) | (raw.charCodeAt(i + 1) << 8)) << 16) >> 16
        frames.push({
          id: p.id,
          seq: p.seq,
          bytes: raw.length,
          due: p.at,
          received: Date.now(),
          left: word(640),
          right: word(642),
        })
        if (frames.length > 480) frames.shift()
      } else {
        events.push(p)
        if (p.type === 'hello') ready()
        if (p.type === 'open') setTimeout(() => dispatch({ type: 'active', id: p.id }), 180)
      }
    },
  }
  Object.defineProperty(window.chrome, 'webview', { value: host })
  window.checkNative = {
    events,
    frames,
    dispatch,
    ready,
    out: () => outputs.map((node) => node.gain.value),
    clear: () => {
      frames.length = 0
    },
  }
}

const h = await harness()
try {
  const host = await h.page('native-controller')
  await host.goto(h.app.url + '/#audio')
  await button(host, '加入同播').waitFor()
  const { code } = await (
    await fetch(h.app.url + '/api/info', { headers: { 'X-Nearcast': '1' } })
  ).json()
  const signal = silentWave(42, 48000, 2)
  for (let i = 44; i < signal.length; i += 4) {
    signal.writeInt16LE(4096, i)
    signal.writeInt16LE(-2048, i + 2)
  }
  await host
    .getByLabel('上传同播音频')
    .setInputFiles({ name: '左右声道测试.wav', mimeType: 'audio/wav', buffer: signal })
  await click(host, '同步播放')
  await click(host, '音箱组')
  for (const mode of ['AudioWorklet', 'AudioWorklet 大缓冲', '旧 WebView 回调']) {
    const legacy = mode === '旧 WebView 回调'
    const largeBurst = mode === 'AudioWorklet 大缓冲'
    const p = await h.page('native-sink', legacy ? 780 : 1410, legacy ? 585 : 920)
    p.setDefaultTimeout(12000)
    await p.addInitScript(installHost, { legacy, largeBurst })
    const name = legacy ? '兼容接收端' : largeBurst ? '大缓冲接收端' : '音箱测试终端'
    await p.goto(h.app.url + '/?join=1#audio')
    await p.getByLabel('设备名称').fill(name)
    await p.getByLabel('配对码', { exact: true }).fill(code)
    assert.equal(await p.getByLabel('记住此设备').isChecked(), false)
    await click(p, '加入空间')
    await click(p, '音频同播')
    await click(p, '加入同播')
    const read = () =>
      p.evaluate(() => ({
        events: window.checkNative.events,
        frames: window.checkNative.frames,
        out: window.checkNative.out(),
      }))
    const sample = async (left, right, id = 'playlist') => {
      await p.waitForFunction(
        ({ left, right, id }) => {
          const frames = window.checkNative.frames
          const f = frames[frames.length - 1]
          return f && f.id === id && Math.abs(f.left - left) <= 3 && Math.abs(f.right - right) <= 3
        },
        { left, right, id },
      )
    }
    await sample(3277, -1638)
    await p.waitForFunction(() => window.checkNative.frames.length > 18)
    const initial = await read()
    assert.equal(initial.events.filter((e) => e.type === 'hello').length, 1)
    assert.equal(initial.events.filter((e) => e.type === 'open').length, 1)
    assert.equal(initial.events.find((e) => e.type === 'script')?.size, legacy ? 8192 : undefined)
    assert.equal(initial.out[initial.out.length - 1], 0)
    assert.deepEqual(
      initial.frames.map((f) => f.seq),
      initial.frames.map((_, i) => i),
    )
    const valid = initial.frames.filter((f) => f.due > f.received - 25 && f.due < f.received + 650)
    assert.ok(valid.length >= initial.frames.length * 0.85)
    for (const f of initial.frames) assert.equal(f.bytes, 7680)
    for (let i = 1; i < initial.frames.length; i++)
      assert.ok(initial.frames[i].due >= initial.frames[i - 1].due)
    await click(p, '音箱组')
    await p.getByText(legacy ? /预留 500 ms/ : largeBurst ? /预留 350 ms/ : /预留 200 ms/).waitFor()
    await click(p, '左前')
    await sample(3277, 3277)
    await click(p, '右前')
    await sample(-1638, -1638)
    await click(p, '单声道')
    await sample(819, 819)
    await click(p, '右后')
    await sample(-1720, -1720)
    await p.getByLabel('允许主机分配声道').click()
    await host.getByLabel('分配声道给' + name).selectOption('rearLeft')
    await sample(1720, 1720)
    await p.getByLabel('允许主机分配声道').click()
    await sample(-1720, -1720)
    await click(p, '立体声')
    await sample(3277, -1638)
    await click(p, '输出设置')
    assert.ok((await read()).events.some((e) => e.type === 'settings'))
    await shot(p, legacy ? 'speaker-small' : largeBurst ? 'speaker-burst' : 'speaker-desktop')
    await p.evaluate(() => window.checkNative.dispatch({ type: 'action', action: 'pause' }))
    await sample(0, 0)
    await click(p, '恢复本机收听')
    await sample(3277, -1638)
    assert.ok((await read()).events.some((e) => e.type === 'action' && e.action === 'play'))
    await p.evaluate(() => window.checkNative.ready(false, true))
    assert.equal((await read()).out.pop(), 0)
    await p.evaluate(() => {
      window.checkNative.clear()
      window.checkNative.ready(true, false, 400)
    })
    await sample(3277, -1638)
    await p.evaluate(() =>
      window.checkNative.dispatch({ type: 'error', id: 'playlist', message: '路由中断' }),
    )
    await button(p, '检查输出').waitFor()
    assert.equal((await read()).out.pop(), 0)
    await p.evaluate(() => window.checkNative.ready(false))
    assert.equal((await read()).out.pop(), 1)
    await p.evaluate(() => {
      window.checkNative.clear()
      window.checkNative.ready()
    })
    await sample(3277, -1638)
    await p.evaluate(() => window.checkNative.dispatch({ type: 'action', action: 'stop' }))
    await click(p, '播放列表')
    await button(p, '加入同播').waitFor()
    const final = await read()
    assert.equal(
      final.events.filter((e) => e.type === 'open').length,
      final.events.filter((e) => e.type === 'close').length,
    )
    await p.close()
    console.log('PASS ·', mode, '双声道、6 种分配、40 ms PCM、静音切换、授权、暂停、恢复、停止')
  }
  assert.deepEqual(h.errors, [])
} finally {
  await h.close()
}
