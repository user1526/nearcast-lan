// Render through the application's normal mix, sample just before the device,
// then mute the test stream. No physical speaker or microphone is involved.
export function observeOutput() {
  const connect = GainNode.prototype.connect
  const mobileBuses = new WeakSet()
  if (typeof MediaElementAudioSourceNode !== 'undefined') {
    const mediaConnect = MediaElementAudioSourceNode.prototype.connect
    MediaElementAudioSourceNode.prototype.connect = function (destination) {
      if (this.mediaElement.loop && this.mediaElement.src.startsWith('blob:'))
        mobileBuses.add(destination)
      return mediaConnect.apply(this, arguments)
    }
  }
  let analyser
  GainNode.prototype.connect = function (destination) {
    if (
      typeof MediaStreamAudioDestinationNode !== 'undefined' &&
      destination instanceof MediaStreamAudioDestinationNode
    )
      mobileBuses.add(this)
    if (destination !== this.context.destination && !mobileBuses.has(destination))
      return connect.apply(this, arguments)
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
      // The final node switches between web and native output. Use the
      // actual playlist volume to derive the expected PCM amplitude.
      gain: document.querySelector('.local-audio input[aria-label="本机音量"]').valueAsNumber / 100,
      latency: ((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000,
    }
  }
}
