import { useLayoutEffect, useRef, useState } from 'react'
import { Maximize, RotateCcw, SlidersHorizontal, Volume2, VolumeX, ZoomOut } from 'lucide-react'
import { useRoom } from './context.ts'
import { Tool } from './parts.tsx'
import { store } from '../helpers.ts'
import {
  ScreenVideoBuffer,
  type ScreenTiming,
  nativeTiming,
  playoutDelay,
  restoreTiming,
  stepBuffer,
  stepMillisecond,
  timingMax,
  timingStep,
} from '../links/playout.ts'
import { ScreenAudio } from '../links/stream-audio.ts'
import { useScreenZoom } from './stream-zoom.ts'
import './stream.css'

const preference = 'screenTiming'
const fields = [
  ['buffer', '播放缓冲'],
  ['audio', '声音延迟'],
  ['video', '画面延迟'],
] as const

function TimingControls({
  timing,
  change,
  audio,
  video,
  audioAvailable,
}: {
  timing: ScreenTiming
  change: (timing: ScreenTiming) => void
  audio: boolean
  video: boolean
  audioAvailable: boolean
}) {
  const delay = playoutDelay(timing)
  const canBuffer = video && (!audio || audioAvailable)
  function disabled(key: keyof ScreenTiming) {
    return key === 'audio' ? !audio || !audioAvailable : key === 'video' ? !video : !canBuffer
  }
  function stepButton([key, label]: (typeof fields)[number], direction: -1 | 1, seconds = false) {
    const text = (direction < 0 ? '−1' : '+1') + (seconds ? 's' : 'ms')
    const next = seconds ? stepBuffer(timing, direction) : stepMillisecond(timing, key, direction)
    return (
      <button
        type="button"
        className={seconds ? 'timing-step buffer-step' : 'timing-step'}
        title={label + (direction < 0 ? '减少 1 ' : '增加 1 ') + (seconds ? '秒' : '毫秒')}
        aria-label={label + ' ' + text}
        aria-controls={'screen-' + key}
        disabled={disabled(key) || next[key] === timing[key]}
        onClick={() => change(next)}
      >
        {text}
      </button>
    )
  }
  return (
    <section className="stream-timing" aria-label="本机音画调节">
      <div className="row split stream-timing-head">
        <h3 className="row">
          <SlidersHorizontal size={16} />
          本机音画调节
        </h3>
        <button
          className="text-button"
          disabled={!delay.audio && !delay.video}
          onClick={() => change(nativeTiming)}
        >
          全部归零
        </button>
      </div>
      {fields.map((field) => {
        const [key, label] = field
        return (
          <div className="stream-setting" key={key}>
            <label htmlFor={'screen-' + key}>{label}</label>
            <div className="stream-slider">
              {key === 'buffer' && stepButton(field, -1, true)}
              <input
                id={'screen-' + key}
                type="range"
                min={0}
                step={timingStep}
                max={timingMax[key]}
                disabled={disabled(key)}
                aria-valuetext={timing[key] + ' 毫秒'}
                value={timing[key]}
                onChange={(event) => change({ ...timing, [key]: event.currentTarget.valueAsNumber })}
              />
              {key === 'buffer' && stepButton(field, 1, true)}
            </div>
            {stepButton(field, -1)}
            <span aria-live="polite">{timing[key]} ms</span>
            {stepButton(field, 1)}
            <Tool
              icon={RotateCcw}
              size={14}
              label={label + '归零'}
              disabled={!timing[key]}
              onClick={() => change({ ...timing, [key]: 0 })}
            />
          </div>
        )
      })}
      <div className="stream-timing-note">
        <p>
          {audio
            ? '播放缓冲让声音和画面一起延后。声音先到就延后声音，声音晚到就延后画面。'
            : '当前未收听配套声音，只调节画面。'}
        </p>
        <p>
          {!video
            ? '当前浏览器无法缓冲画面，已切回原生画面。'
            : audio && !audioAvailable
              ? '当前浏览器不支持声音缓冲，只能调整画面延迟。'
              : delay.video || (audio && delay.audio)
                ? '本机额外延迟为' +
                  (audio ? '声音 ' + delay.audio + ' ms、' : '') +
                  '画面 ' +
                  delay.video +
                  ' ms。'
                : '当前使用浏览器原生播放。设置仅在本机保存。'}
        </p>
      </div>
    </section>
  )
}

export function StreamView() {
  const { view } = useRoom()
  // Do not carry an unmute gesture or buffered frames across incoming streams.
  return <StreamSurface key={view.screen.stream?.id ?? 'relay'} />
}

function StreamSurface() {
  const { client, view, room, self } = useRoom()
  const { stream, phase } = view.screen
  const video = useRef<HTMLVideoElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const player = useRef<HTMLDivElement>(null)
  const sound = useRef<ScreenAudio | null>(null)
  const pictures = useRef<ScreenVideoBuffer | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [blocked, block] = useState(false)
  const [fallbackFull, fill] = useState(false)
  const [buffering, setBuffering] = useState(false)
  const [videoAvailable, allowVideo] = useState(true)
  const [timing, setTiming] = useState(() => restoreTiming(store.get(preference)))
  const watching = phase === 'watching'
  const zoom = useScreenZoom(watching)
  const direct = watching && !!stream && !view.frame
  const relayOwner =
    watching && view.frame && room.relayId ? (room.screenOwnerId ?? undefined) : undefined
  const companion =
    !!relayOwner &&
    !!room.live?.some((source) => source.ownerId === relayOwner && source.listeners.includes(self.id))
  const audioTrack = direct
    ? stream.getAudioTracks().find((track) => track.readyState === 'live')
    : undefined
  const audioAvailable =
    typeof AudioContext === 'function' &&
    typeof AudioContext.prototype.createDelay === 'function' &&
    typeof AudioContext.prototype.createMediaStreamSource === 'function'
  const delay = playoutDelay({
    buffer: videoAvailable && (audioAvailable || !audioTrack) ? timing.buffer : 0,
    video: videoAvailable ? timing.video : 0,
    audio: audioAvailable ? timing.audio : 0,
  })

  useLayoutEffect(() => {
    if (relayOwner) client.relayTiming(relayOwner, delay.video, delay.audio, companion)
  }, [client, relayOwner, delay.audio, delay.video, companion])
  useLayoutEffect(
    () => () => {
      if (relayOwner) client.relayTiming(undefined)
    },
    [client, relayOwner],
  )

  useLayoutEffect(() => {
    const target = video.current
    if (!target || !stream) return
    let current = true
    target.muted = true
    target.srcObject = stream
    if (direct && canvas.current) {
      sound.current = new ScreenAudio(target, {
        onChange: setEnabled,
        onError: (message) => client.notify(message, true),
      })
      pictures.current = new ScreenVideoBuffer(target, canvas.current, {
        compact: window.matchMedia('(pointer: coarse), (max-width: 640px)').matches,
        onBuffering: setBuffering,
        onError: () => allowVideo(false),
      })
    }
    const play = () =>
      void target
        .play()
        .then(() => {
          if (current) block(false)
        })
        .catch(() => {
          if (current) block(true)
        })
    const resume = () => {
      if (!document.hidden && current && target.paused) play()
    }
    play()
    document.addEventListener('visibilitychange', resume)
    return () => {
      document.removeEventListener('visibilitychange', resume)
      current = false
      sound.current?.dispose()
      pictures.current?.dispose()
      sound.current = pictures.current = null
      target.muted = true
      target.srcObject = null
    }
  }, [client, direct, stream])

  useLayoutEffect(() => {
    if (!direct) return
    const apply = () => {
      pictures.current?.configure(delay.video, !document.hidden)
      sound.current?.configure(audioTrack, delay.audio, !document.hidden)
    }
    apply()
    document.addEventListener('visibilitychange', apply)
    return () => document.removeEventListener('visibilitychange', apply)
  }, [direct, audioTrack, delay.video, delay.audio])

  useLayoutEffect(() => {
    if (!fallbackFull) return
    function close(event: KeyboardEvent) {
      if (event.key === 'Escape') fill(false)
    }
    document.addEventListener('keydown', close)
    return () => document.removeEventListener('keydown', close)
  }, [fallbackFull])

  function updateTiming(next: ScreenTiming) {
    setTiming(next)
    store.put(preference, JSON.stringify(next))
  }

  async function expand() {
    if (fallbackFull) fill(false)
    else if (document.fullscreenElement) await document.exitFullscreen()
    else if (player.current?.requestFullscreen) {
      try {
        await player.current.requestFullscreen()
      } catch {
        // Some embedded browsers expose requestFullscreen but reject the call.
        fill(true)
      }
    } else if (
      !watching &&
      video.current &&
      'webkitEnterFullscreen' in video.current &&
      typeof video.current.webkitEnterFullscreen === 'function'
    )
      video.current.webkitEnterFullscreen()
    else fill(true)
  }
  return (
    <>
      <div ref={player} className={'video-box' + (fallbackFull ? ' stream-expanded' : '')}>
        {view.frame ? (
          <img src={view.frame} alt="中转共享画面" />
        ) : (
          <video
            aria-label={watching ? '共享画面' : '本机共享预览'}
            ref={video}
            muted
            autoPlay
            playsInline
          />
        )}
        {direct && <canvas className="stream-delayed" ref={canvas} hidden aria-hidden="true" />}
        {watching && (
          <div
            ref={zoom.area}
            className={'stream-gesture' + (zoom.zoomed ? ' zoomed' : '')}
            aria-hidden="true"
          />
        )}
        {buffering && !blocked && (
          <span className="stream-wait" role="status">
            正在缓冲画面…
          </span>
        )}
        {blocked && (
          <button
            className="btn primary video-prompt"
            onClick={() =>
              void client.run(async () => {
                await video.current?.play()
                block(false)
              })
            }
          >
            点击播放
          </button>
        )}
        <div className="video-tools">
          {zoom.zoomed && <Tool icon={ZoomOut} label="还原画面" onClick={zoom.reset} />}
          {audioTrack && (
            <Tool
              icon={enabled ? Volume2 : VolumeX}
              label={enabled ? '静音' : '开启声音'}
              onClick={() => sound.current?.toggle()}
            />
          )}
          <Tool icon={Maximize} label="切换全屏" onClick={() => void client.run(expand)} />
        </div>
      </div>
      {watching && <p className="stream-gesture-hint">双指缩放，放大后单指拖动。双击放大或还原。</p>}
      {companion && (
        <p className="paired-timing" role="status">
          配套声音已开启，画面按主机时间对齐。中转每秒最多 5 帧，必要时可微调。
        </p>
      )}
      {(direct || !!relayOwner) && (
        <TimingControls
          timing={timing}
          change={updateTiming}
          audio={!!audioTrack || companion}
          video={videoAvailable}
          audioAvailable={audioAvailable}
        />
      )}
    </>
  )
}
