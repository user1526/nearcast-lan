// Render through the application's normal mix, sample just before the device,
// then mute the test stream. No physical speaker or microphone is involved.
export function observeOutput() {
  const connect = GainNode.prototype.connect
  let analyser, gain
  GainNode.prototype.connect = function (destination) {
    if (destination !== this.context.destination) return connect.apply(this, arguments)
    gain = this
    const silent = this.context.createGain()
    silent.gain.value = 0
    analyser = this.context.createAnalyser()
    analyser.fftSize = 32768
    connect.call(this, analyser)
    analyser.connect(silent)
    connect.call(silent, destination)
    return destination
  }
  window.latestFrame = () => {
    if (!analyser) return null
    const samples = new Float32Array(analyser.fftSize)
    analyser.getFloatTimeDomainData(samples)
    const ctx = analyser.context
    return {
      samples,
      at: Date.now(),
      sampleRate: ctx.sampleRate,
      gain: gain.gain.value,
      latency: ((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000,
    }
  }
}
