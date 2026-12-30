// Independent calibration. No Nearcast runtime, network or microphone input.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { emulator, until } from './receiver-emulator.mjs'

assert.ok(process.argv.includes('--qa'), 'Only run in the disposable Nearcast QA emulators')
const tv = process.argv.includes('--tv-image')
const { adb, shell, wake } = emulator({ televisionImage: tv, tv })
const app = 'lan.nearcast.fixture.green'
const component = app + '/lan.nearcast.fixture.SignalActivity'
assert.match(adb('install', '-r', resolve('.local/android/fixture-green.apk')), /Success/)
await wake()
shell('am', 'force-stop', app)
try {
  const start = shell('am', 'start', '-W', '-n', component, '--ez', 'probe', 'true')
  assert.match(start, /Status: ok/)
  const pid = shell('pidof', app)
  assert.match(pid, /^\d+$/)
  await wait(9500)
  const measurements = await until(() => {
    const samples = Array.from(
      shell('logcat', '-d', '--pid=' + pid, '-s', 'NearcastAudioClock:I').matchAll(
        /elapsedMs=(\d+) playedMs=(\d+) underruns=(\d+)/g,
      ),
      (m) => ({ elapsed: +m[1], played: +m[2], underruns: +m[3] }),
    )
    return samples.length >= 5 && samples
  }, '请先重新构建含时钟探针的测试包。')
  // Exclude startup prefill. Measure hardware head rather than queued frames.
  const [first] = measurements,
    last = measurements.at(-1)
  const elapsed = last.elapsed - first.elapsed,
    played = last.played - first.played
  const speed = played / elapsed
  console.log(tv ? 'Android TV' : 'Android', { elapsed, played, speed, underruns: last.underruns })
  assert.equal(last.underruns, 0)
  assert.ok(Math.abs(speed - 1) < 0.03, '模拟器播放时钟偏差超过 3%，请检查虚拟音频输出并重新校准。')
} finally {
  shell('am', 'force-stop', app)
}
