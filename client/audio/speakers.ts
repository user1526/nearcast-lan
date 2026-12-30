import { speakerMix, speakerRole, type SpeakerRole } from '../../shared/speakers.ts'
import { store } from '../helpers.ts'
import { nativeInfo, observeNative } from '../native.ts'
import { nativeEdition } from '../../shared/edition.ts'

const observers = new Set<() => void>()
let prefix = 'speaker.'
let local: SpeakerRole = 'stereo'
let current = { role: local as SpeakerRole, volume: 100 }
let retained = 1
export function setFallbackLimit(limit: number) {
  if (retained === limit) return
  retained = limit
  for (const fn of observers) fn()
}
export function observeSpeakers(fn: () => void) {
  observers.add(fn)
  return () => {
    observers.delete(fn)
  }
}
export const speakerSettings = () => current
export const localRole = () => local
function update(role: SpeakerRole, volume: number) {
  if (current.role === role && current.volume === volume) return
  current = { role, volume }
  for (const fn of observers) fn()
}
export function initSpeakers(guest: boolean) {
  prefix = guest ? 'guestSpeaker.' : 'speaker.'
  local = speakerRole(store.get(prefix + 'role'))
  const saved = Number(store.get(prefix + 'volume') ?? 100)
  update(local, Number.isInteger(saved) && saved >= 0 && saved <= 100 ? saved : 100)
}
export function setSpeakerRole(role: SpeakerRole) {
  local = role
  store.put(prefix + 'role', role)
  update(role, current.volume)
}
export function setSpeakerVolume(n: number) {
  if (!Number.isFinite(n)) return
  const volume = Math.min(100, Math.max(0, Math.round(n)))
  store.put(prefix + 'volume', String(volume))
  update(current.role, volume)
}
// Never persist a remote assignment. The local controls always take precedence.
export function applySpeakerAssignment(role?: SpeakerRole) {
  update(role ?? local, current.volume)
}

export function speakerGraph(ctx: AudioContext, input: AudioNode, routed = false) {
  const output = ctx.createGain()
  let last: SpeakerRole | undefined
  const routing: AudioNode[] = []
  function detach() {
    input.disconnect()
    for (const node of routing) node.disconnect()
    routing.length = 0
  }
  function route() {
    const { volume } = current
    const role = routed ? 'stereo' : current.role
    // With the 0.6 native mixer, gain belongs at the very end of the output queue.
    // A Web Audio fallback must still honour the user's last lower limit.
    const native = nativeEdition && nativeInfo()
    output.gain.value = native && native.enabled && native.roomGain ? 1 : (volume / 100) * retained
    if (last === role) return
    last = role
    detach()
    const mix = speakerMix(role)
    if (!mix) {
      input.connect(output)
      return
    }
    const split = ctx.createChannelSplitter(2)
    // Upmix mono sources before taking L/R. Rear difference of a mono
    // source is intentionally zero.
    const stereo = ctx.createGain()
    stereo.channelCount = 2
    stereo.channelCountMode = 'explicit'
    const sum = ctx.createGain()
    routing.push(stereo, split, sum)
    input.connect(stereo)
    stereo.connect(split)
    for (const [channel, coefficient] of [mix.left, mix.right].entries()) {
      if (!coefficient) continue
      const gain = ctx.createGain()
      gain.gain.value = coefficient
      routing.push(gain)
      split.connect(gain, channel)
      gain.connect(sum)
    }
    if (mix.delay) {
      const delay = ctx.createDelay(0.05)
      delay.delayTime.value = mix.delay
      routing.push(delay)
      sum.connect(delay)
      delay.connect(output)
    } else sum.connect(output)
  }
  route()
  const stop = observeSpeakers(route)
  const off = observeNative((event) => {
    if (event.type === 'ready') route()
  })
  return {
    output,
    dispose() {
      stop()
      off()
      detach()
      output.disconnect()
    },
  }
}
