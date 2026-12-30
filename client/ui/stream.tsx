import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { liveLeadMs, observeSink, screenLeadMs } from '../audio/native-sink.ts'
import { observeVisibility, roomHidden } from '../visibility.ts'
import { Maximize, SlidersHorizontal, Volume2, VolumeX, ZoomOut } from 'lucide-react'
import { useRoom } from './context.ts'
import { DelayControl, WindowChoice } from './delay-control.tsx'
import { nativeEdition } from '../../shared/edition.ts'
import { monitorTiming, monitorCenter, monitorRange, restoreMonitor } from '../../shared/monitor.ts'
import { LIVE_MIN_BUFFER_MS } from '../../shared/timing.ts'
import { MonitorVideo } from '../links/monitor-video.ts'
import { Tool } from './parts.tsx'
import { store, tvWebView } from '../helpers.ts'
import {
  ScreenVideoBuffer,
  type ScreenTiming,
  nativeTiming,
  nativeVideoDelay,
  playoutDelay,
  relayReserve,
  restoreTiming,
  timingMax,
} from '../links/playout.ts'
import { ScreenAudio } from '../links/stream-audio.ts'
import { useScreenZoom } from './stream-zoom.ts'
import './stream.css'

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
  outputLead,
  transport = 0,
  reserve = 0,
  sender,
  reference,
  following,
  selectCenter,
}: {
  timing: ScreenTiming
  change: (timing: ScreenTiming) => void
  audio: boolean
  video: boolean
  audioAvailable: boolean
  outputLead: number
  transport?: number
  reserve?: number
  sender: boolean
  reference?: number
  following: boolean
  selectCenter: (center?: 1000 | 3000 | 5000) => void
}) {
  const [linked, link] = useState(false)
  if (nativeEdition) {
    const center = monitorCenter(timing.buffer)
    const range = monitorRange(center)
    const sound = Math.min(10000, center + timing.audio + reserve)
    const picture = Math.min(10000, center + timing.video + reserve)
    function move(field: 'audio' | 'video', value: number) {
      if (!audio || !video || !audioAvailable || !linked) return change({ ...timing, [field]: value })
      const delta = Math.min(
        center - Math.max(timing.audio, timing.video),
        Math.max(-center - Math.min(timing.video, timing.audio), value - timing[field]),
      )
      change({ ...timing, audio: timing.audio + delta, video: timing.video + delta })
    }
    return (
      <section className="stream-timing" aria-label="本机音画调节">
        <div className="row split stream-timing-head">
          <h3 className="row">
            <SlidersHorizontal size={16} />
            {sender ? '本机延时预览' : '本机音画调节'}
          </h3>
          <button
            className="text-button"
            disabled={!timing.audio && !timing.video}
            onClick={() => change({ buffer: center, audio: 0, video: 0 })}
          >
            全部归零
          </button>
        </div>
        <WindowChoice center={center} onChange={selectCenter} />
        <div className="timing-toggles">
          {audio && video && audioAvailable && (
            <label className="check">
              <input type="checkbox" checked={linked} onChange={(e) => link(e.target.checked)} />
              音画联动
            </label>
          )}
          {!sender && reference && (
            <label className="check">
              <input
                type="checkbox"
                checked={following}
                onChange={(e) => selectCenter(e.target.checked ? undefined : center)}
              />
              跟随分享端档位
            </label>
          )}
        </div>
        <DelayControl
          label="画面补偿"
          value={timing.video}
          {...range}
          disabled={!video}
          onChange={(ms) => move('video', ms)}
        />
        {audio && (
          <DelayControl
            label="声音补偿"
            value={timing.audio}
            {...range}
            disabled={!audioAvailable}
            onChange={(ms) => move('audio', ms)}
          />
        )}
        <div className="stream-timing-note">
          <p>
            零点预留 {center / 1000} 秒。向左提前，向右推迟。
            {sender ? '跟随的设备会同步档位，微调只影响本机。' : '手动选档后可单独调整本机。'}
          </p>
          <p>
            目标缓冲 · {video ? '画面 ' + picture + ' ms' : '画面直出'}
            {audio && (audioAvailable ? ' · 声音 ' + sound + ' ms' : ' · 声音直出')}
            {transport > 0 && ' · 已按采集时间校正约 ' + transport + ' ms'}
          </p>
          {reserve > 0 && <p>已为传输和本机音箱补足 {reserve} ms，画面最多缓存 10 秒。</p>}
          {sender && <p>全屏观看这里的延时画面。原应用和桌面仍实时显示，请尽量只共享来源窗口。</p>}
          {!video && <p>当前设备无法缓冲画面，已恢复实时预览。</p>}
        </div>
      </section>
    )
  }
  const delay = playoutDelay(timing)
  const canBuffer = video && (!audio || audioAvailable)
  function disabled(key: keyof ScreenTiming) {
    return key === 'audio' ? !audio || !audioAvailable : key === 'video' ? !video : !canBuffer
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
      {fields.map(([key, label]) => (
        <DelayControl
          key={key}
          label={label}
          value={timing[key]}
          max={timingMax[key]}
          disabled={disabled(key)}
          onChange={(ms) => change({ ...timing, [key]: ms })}
        />
      ))}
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
              : outputLead > 0
                ? '直连声音包含原生排程时间。本机声音 ' +
                  Math.max(outputLead, delay.audio) +
                  ' ms，画面 ' +
                  nativeVideoDelay(delay, outputLead) +
                  ' ms。'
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
  const pictures = useRef<ScreenVideoBuffer | MonitorVideo | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [blocked, block] = useState(false)
  const [fallbackFull, fill] = useState(false)
  const [buffering, setBuffering] = useState(false)
  const [videoAvailable, allowVideo] = useState(true)
  const sender = nativeEdition && phase === 'sharing' && !!stream
  const preference = nativeEdition
    ? sender
      ? 'native.screen.send'
      : 'native.screen.watch'
    : 'screenTiming'
  const [localTiming, setTiming] = useState<ScreenTiming>(() =>
    nativeEdition ? restoreMonitor(store.get(preference)) : restoreTiming(store.get(preference)),
  )
  const [following, follow] = useState(true)
  const reference = nativeEdition && !sender ? room.screenCenter : undefined
  const timing =
    following && reference ? monitorTiming({ ...localTiming, buffer: reference }) : localTiming
  const [transport, setTransport] = useState(0)
  const [surfaceLead, setSurfaceLead] = useState(0)
  const watching = phase === 'watching'
  const zoom = useScreenZoom(watching)
  const direct = (watching || sender) && !!stream && !view.frame
  const nativeLead = useSyncExternalStore(observeSink, screenLeadMs)
  const liveLead = useSyncExternalStore(observeSink, liveLeadMs)
  const outputLead = direct && enabled ? nativeLead || (nativeEdition ? surfaceLead : 0) : 0
  const relayOwner =
    (watching && view.frame && room.relayId) ||
    (nativeEdition && direct && (watching || !stream.getAudioTracks().length))
      ? (room.screenOwnerId ?? undefined)
      : undefined
  const companion =
    !!relayOwner &&
    !!room.live?.some(
      (source) => !source.music && source.ownerId === relayOwner && source.listeners.includes(self.id),
    )
  const audioTrack = direct
    ? stream.getAudioTracks().find((track) => track.readyState === 'live')
    : undefined
  const pairedInstead = nativeEdition && watching && !!audioTrack && companion
  useLayoutEffect(() => {
    if (pairedInstead && enabled) sound.current?.mute()
  }, [pairedInstead, enabled])
  const audioAvailable =
    typeof AudioContext === 'function' &&
    typeof AudioContext.prototype.createDelay === 'function' &&
    typeof AudioContext.prototype.createMediaStreamSource === 'function'
  const hostMix =
    sender &&
    !!audioTrack &&
    (stream.getVideoTracks()[0]?.getSettings().displaySurface === 'monitor' ||
      audioTrack.getSettings().displaySurface === 'monitor')
  const isolated =
    sender &&
    audioTrack &&
    (audioTrack.getSettings() as { suppressLocalAudioPlayback?: boolean }).suppressLocalAudioPlayback
  const delay = nativeEdition
    ? {
        video: videoAvailable ? timing.buffer + timing.video : 0,
        audio: audioAvailable || companion ? timing.buffer + timing.audio : 0,
      }
    : playoutDelay({
        buffer: videoAvailable && (audioAvailable || !audioTrack) ? timing.buffer : 0,
        video: videoAvailable ? timing.video : 0,
        audio: audioAvailable ? timing.audio : 0,
      })

  const reserve = nativeEdition
    ? Math.max(
        0,
        (companion
          ? Math.max(LIVE_MIN_BUFFER_MS, liveLead + 100)
          : enabled && audioTrack
            ? outputLead + transport
            : 0) - delay.audio,
      )
    : companion
      ? relayReserve(delay.audio, liveLead)
      : 0
  const localSound = nativeEdition
    ? Math.max(0, Math.min(10000, delay.audio + reserve) - transport)
    : delay.audio
  const localPicture = nativeEdition
    ? Math.min(10000, delay.video + reserve)
    : nativeVideoDelay(delay, outputLead)
  useLayoutEffect(() => {
    if (relayOwner)
      client.relayTiming(relayOwner, delay.video + reserve, delay.audio + reserve, companion)
  }, [client, relayOwner, delay.audio, delay.video, companion, reserve])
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
        onChange: (on) => {
          setEnabled(on)
          if (!on && nativeEdition) setSurfaceLead(0)
        },
        onOutputLead: setSurfaceLead,
        onError: (message) => client.notify(message, true),
      })
      const BufferType = nativeEdition ? MonitorVideo : ScreenVideoBuffer
      pictures.current = new BufferType(target, canvas.current, {
        compact: window.matchMedia('(pointer: coarse), (max-width: 640px)').matches,
        onBuffering: setBuffering,
        onError: () => allowVideo(false),
        onTransport: setTransport,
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
      if (!roomHidden() && current && target.paused) play()
    }
    play()
    const unwatch = observeVisibility(resume)
    return () => {
      unwatch()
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
      pictures.current?.configure(videoAvailable ? localPicture : 0, videoAvailable && !roomHidden())
      sound.current?.configure(audioTrack, localSound, !roomHidden())
    }
    apply()
    return observeVisibility(apply)
  }, [direct, audioTrack, localPicture, localSound, videoAvailable])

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
  function selectCenter(center?: 1000 | 3000 | 5000) {
    follow(center === undefined)
    if (!center) return
    updateTiming(monitorTiming({ ...timing, buffer: center }))
    if (sender && view.info?.nativeSync)
      client.send({ type: 'sync.window', scope: 'screen', centerMs: center })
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
          {audioTrack && !hostMix && !pairedInstead && (
            <Tool
              icon={enabled ? Volume2 : VolumeX}
              label={
                sender ? (enabled ? '关闭本机声音' : '开启本机声音') : enabled ? '静音' : '开启声音'
              }
              onClick={() => sound.current?.toggle()}
            />
          )}
          <Tool icon={Maximize} label="切换全屏" onClick={() => void client.run(expand)} />
        </div>
      </div>
      {watching && (
        <p className="stream-gesture-hint">
          {tvWebView()
            ? '选择 2× 后用方向键平移，按确定还原。按返回退出全屏。'
            : '双指缩放，放大后单指拖动。双击放大或还原。'}
        </p>
      )}
      {sender && audioTrack && (
        <div className="local-monitor">
          {!hostMix && (
            <button
              type="button"
              className={'btn ' + (enabled ? 'neutral' : 'primary')}
              onClick={() => sound.current?.toggle()}
              aria-pressed={enabled}
            >
              {enabled ? <VolumeX size={16} /> : <Volume2 size={16} />}
              {enabled ? '停止本机同播' : '本机同播'}
            </button>
          )}
          <p>
            {hostMix
              ? '整屏混音可能再次采集回听。请改为带声音的单个窗口，或重新分享时取消系统声音，再单独分享应用声音。'
              : isolated
                ? '来源已报告抑制原声。本机同播只在这台设备上播放。'
                : '若还能听到来源原声，请关闭本机同播，避免叠音。'}
          </p>
        </div>
      )}
      {companion && (
        <p className="paired-timing" role="status">
          配套声音已开启，画面按主机时间对齐。{room.relayId && '中转每秒最多 5 帧，必要时可微调。'}
          {pairedInstead && '已静音直连音轨。停止收听配套声音后可切回直连。'}
          {!nativeEdition && reserve > 0 && '已为本机音箱额外预留 ' + reserve + ' ms，画面同步延后。'}
        </p>
      )}
      {(direct || !!relayOwner) && (
        <TimingControls
          timing={timing}
          change={updateTiming}
          audio={(!!audioTrack && !hostMix) || companion}
          video={videoAvailable}
          audioAvailable={audioAvailable || (nativeEdition && companion)}
          outputLead={outputLead}
          transport={transport}
          reserve={reserve}
          sender={sender}
          reference={reference}
          following={following}
          selectCenter={selectCenter}
        />
      )}
    </>
  )
}
