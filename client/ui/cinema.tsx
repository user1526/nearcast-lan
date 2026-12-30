import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  AlertCircle,
  AudioLines,
  Check,
  ChevronRight,
  Clapperboard,
  FolderOpen,
  HardDrive,
  Headphones,
  LoaderCircle,
  Maximize2,
  Minimize2,
  MonitorPlay,
  Pause,
  Play,
  Redo2,
  RotateCcw,
  Settings2,
  Smartphone,
  Speaker,
  Square,
  Tv,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { MOVIE_ROLES, type MovieRole } from '../../shared/cinema.ts'
import { browserAudio, nativeInfo, observeNative, postNative } from '../native.ts'
import { observeVisibility, roomHidden, visibleInterval } from '../visibility.ts'
import { useRoom } from './context.ts'
import { DelayControl } from './delay-control.tsx'
import { LocalLevel, RoomVolumePanel } from './room-volume.tsx'
import { Modal } from './parts.tsx'
import './cinema.css'

const roleTitle = { stereo: '立体声', left: '左声道', right: '右声道' }
const mark = (role: MovieRole) => (role === 'left' ? 'L' : role === 'right' ? 'R' : 'LR')
function time(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const hh = Math.floor(seconds / 3600)
  const mm = Math.floor(seconds / 60) % 60
  return (hh ? hh + ':' : '') + String(mm).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')
}
function useMovie() {
  const room = useRoom()
  const cinema = room.client.cinema!
  useSyncExternalStore(cinema.subscribe, cinema.snapshot)
  return { ...room, cinema, movie: room.room.cinema }
}
function useClock() {
  const { cinema, movie } = useMovie()
  const [, tick] = useState(0)
  useEffect(() => {
    if (!movie?.running) return
    return visibleInterval(() => tick((n) => n + 1), 180)
  }, [movie?.running])
  return { remaining: cinema.remaining(), position: cinema.position() }
}

function OpenFilm() {
  const { cinema, info } = useMovie()
  const native = useSyncExternalStore(observeNative, nativeInfo)
  const input = useRef<HTMLInputElement>(null)
  const web = browserAudio()
  const desktop = web || native?.platform === 'windows'
  const supported = (native?.cinema || web) && info.cinema
  return (
    <div className="film-welcome">
      <section className="film-hero">
        <div className="film-kicker">
          <span className="film-dot" />
          仅共享音轨
        </div>
        <div className="film-scene" aria-hidden="true">
          <span className="film-side">
            <Smartphone />L
          </span>
          <div className="film-screen">
            <div className="film-mountain" />
            <div className="film-sun" />
            <span>
              <Play fill="currentColor" />
            </span>
          </div>
          <span className="film-side right">
            <Smartphone />R
          </span>
        </div>
        <div className="film-hero-copy">
          <h2>大屏看电影，手机做左右音箱</h2>
          <p>在看画面的设备上选片。开播前会预读一段声音，再让画面和各台音箱一起播放。</p>
          <input
            ref={input}
            type="file"
            accept="video/mp4,.mp4,.m4v"
            hidden
            onChange={(e) => {
              const file = e.currentTarget.files?.[0]
              e.currentTarget.value = ''
              if (file) cinema.choose(file)
            }}
          />
          <button
            className="btn primary film-primary"
            disabled={!supported}
            onClick={() => (desktop ? input.current?.click() : cinema.choose())}
          >
            <FolderOpen size={19} />
            选择影片
          </button>
        </div>
      </section>
      <div className="stack">
        <section className="card detail-card film-intro">
          <div className="film-icon">
            <HardDrive />
          </div>
          <h2>哪些影片能同步</h2>
          <p>
            {!info.cinema
              ? '请将房间主机升级到邻享 0.7。'
              : web
                ? '本地影片，或在系统文件选择器中打开已挂载的 NAS。需要浏览器支持 MP4 和 AAC 解码。'
                : !native?.cinema
                  ? '正在检查播放器，请使用新版 EXE 或 APK。'
                  : desktop
                    ? '本地文件、网络共享文件夹和已映射的 NAS。'
                    : '本机、U 盘、系统文件选择器中的网盘，以及局域网直链、WebDAV 和 DLNA 媒体库。'}
          </p>
          <p>
            优先选可拖动进度的 H.264 视频、AAC 双声道 MP4。只支持能提前读取的文件。受保护的影片、第三方
            App 画面和投屏无法使用此模式。
          </p>
          <p>设备会分享影片时长和声音。文件、片名与网络地址留在本机。</p>
        </section>
        <section className="card detail-card film-intro">
          <div className="film-icon">
            <Headphones />
          </div>
          <h2>手机只想听声音</h2>
          <p>
            让电视先选择影片。留在本页等待，出现「加入收听」后，两部手机分别选左、右声道。无需把电视系统静音。
          </p>
        </section>
      </div>
    </div>
  )
}

function Stage() {
  const { cinema, movie, page } = useMovie()
  const { position, remaining } = useClock()
  const stage = useRef<HTMLDivElement>(null)
  const [large, expand] = useState(false)
  const [idle, hide] = useState(false)
  const [preview, setPreview] = useState<number>()
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const endIdle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const main = useRef<HTMLButtonElement>(null)
  const source = cinema.source!
  const total = source.durationMs
  const playing = !!movie?.running
  const recovering = cinema.recovering
  const canPauseStart = cinema.canPauseStart
  const blocked = cinema.inFlight || !cinema.owns
  const active = page === 'cinema'
  useLayoutEffect(() => {
    const el = stage.current
    if (!el) return
    cinema.attach(el)
    const measure = () => cinema.layout()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    // Android renders on a native surface above the WebView. An open Web
    // dialog must hide that surface, then get fresh bounds when dismissed.
    let covered = !!document.querySelector('dialog[open],.reconnect')
    const overlays = new MutationObserver(() => {
      const now = !!document.querySelector('dialog[open],.reconnect')
      if (now !== covered) {
        covered = now
        if (covered && cinema.canPauseStart) cinema.pause()
        measure()
      }
    })
    if (!source.isWindows)
      overlays.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['open'],
      })
    window.addEventListener('scroll', measure, true)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      overlays.disconnect()
      window.removeEventListener('scroll', measure, true)
      window.removeEventListener('resize', measure)
      cinema.attach(undefined)
      clearTimeout(debounce.current)
    }
  }, [cinema, source])
  useLayoutEffect(() => {
    cinema.layout()
  }, [large, idle, active, cinema, cinema.selecting, !!movie, cinema.issue, recovering])
  useLayoutEffect(() => {
    if (!canPauseStart) return
    clearTimeout(debounce.current)
    setPreview(undefined)
    if (document.querySelector('dialog[open],.reconnect')) cinema.pause()
  }, [cinema, canPauseStart])
  useEffect(() => {
    if (cinema.issue) expand(false)
  }, [cinema.issue])
  useLayoutEffect(() => {
    const check = () => {
      const visible = active && !roomHidden()
      if (!visible) expand(false)
      cinema.visible(visible)
    }
    check()
    return observeVisibility(check)
  }, [active, cinema])
  function wake() {
    hide(false)
    clearTimeout(endIdle.current)
    if (playing && large && !canPauseStart) endIdle.current = setTimeout(() => hide(true), 3600)
  }
  useEffect(() => {
    if (!large) {
      hide(false)
      return
    }
    wake()
    document.documentElement.classList.add('movie-visible')
    main.current?.focus({ preventScroll: true })
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'BrowserBack') {
        e.preventDefault()
        expand(false)
      } else wake()
    }
    window.addEventListener('keydown', key, true)
    return () => {
      document.documentElement.classList.remove('movie-visible')
      clearTimeout(endIdle.current)
      window.removeEventListener('keydown', key, true)
    }
  }, [large, playing, canPauseStart])
  function seek(ms: number) {
    setPreview(undefined)
    clearTimeout(debounce.current)
    cinema.seek(ms)
  }
  const controlsHidden = large && playing && idle && !canPauseStart
  return (
    <div
      className={'film-player' + (large ? ' movie-large' : '') + (controlsHidden ? ' movie-hidden' : '')}
      onPointerMove={wake}
      onPointerDown={wake}
    >
      <div
        ref={stage}
        className="film-stage"
        aria-label="本机静音画面"
        onDoubleClick={() => expand(!large)}
      />
      <div className="film-transport">
        <div className="film-trackbar">
          <span>{time(preview ?? position)}</span>
          <input
            aria-label="影片进度"
            aria-valuetext={time(preview ?? position)}
            type="range"
            min="0"
            max={Math.max(1, total)}
            step={Math.min(1000, Math.max(1, Math.floor(total / 100)))}
            value={preview ?? position}
            disabled={blocked}
            onChange={(e) => {
              const ms = e.currentTarget.valueAsNumber
              setPreview(ms)
              clearTimeout(debounce.current)
              debounce.current = setTimeout(() => seek(ms), 350)
            }}
            onPointerUp={() => {
              if (preview !== undefined) seek(preview)
            }}
          />
          <span>{time(total)}</span>
        </div>
        <div className="film-buttons">
          <button
            title="后退 10 秒"
            aria-label="后退 10 秒"
            disabled={blocked}
            onClick={() => seek(position - 10000)}
          >
            <RotateCcw size={17} />
            10
          </button>
          <button
            ref={main}
            aria-label={playing || canPauseStart ? '暂停影片' : '播放影片'}
            className="film-main"
            aria-busy={blocked && !canPauseStart}
            onClick={() => {
              if (canPauseStart) cinema.pause()
              else if (!blocked) playing ? cinema.pause() : cinema.play()
            }}
          >
            {blocked && !canPauseStart ? (
              <LoaderCircle size={18} className="spin" />
            ) : playing || canPauseStart ? (
              <Pause size={18} fill="currentColor" />
            ) : (
              <Play size={18} fill="currentColor" />
            )}
            <span>
              {canPauseStart
                ? '保持暂停'
                : cinema.inFlight
                  ? '正在准备'
                  : playing
                    ? '暂停'
                    : cinema.ended
                      ? '重播'
                      : cinema.interrupted
                        ? '继续'
                        : '播放'}
            </span>
          </button>
          <button
            title="前进 10 秒"
            aria-label="前进 10 秒"
            disabled={blocked}
            onClick={() => seek(position + 10000)}
          >
            10
            <Redo2 size={17} />
          </button>
          <small>
            {recovering
              ? '重新缓冲中'
              : canPauseStart
                ? '准备播放中'
                : cinema.interrupted
                  ? '已保留进度'
                  : cinema.staging
                    ? '预读中'
                    : remaining
                      ? '约 ' + (remaining / 1000).toFixed(1) + ' 秒开播'
                      : playing
                        ? '同步播放中'
                        : cinema.ended
                          ? '播放结束'
                          : '已就绪'}
          </small>
          <button
            onClick={() => expand(!large)}
            aria-label="切换全屏"
            title={large ? '退出全屏' : '全屏'}
          >
            {large ? <Minimize2 size={19} /> : <Maximize2 size={19} />}
          </button>
        </div>
      </div>
    </div>
  )
}
function Participants() {
  const { cinema, movie, room } = useMovie()
  if (!movie) return null
  const { listeners } = movie
  const active = listeners.filter((l) => !l.hold)
  const pair = active.some((l) => l.role === 'left') && active.some((l) => l.role === 'right')
  const missing = listeners.find(
    (l) => l.hold && l.role !== 'stereo' && !active.some((a) => a.role === l.role),
  )
  return (
    <section className="card detail-card film-members">
      <div className="section-head">
        <h2>出声设备</h2>
        <small>
          {active.length === listeners.length
            ? listeners.length + ' 台'
            : active.length + ' / ' + listeners.length + ' 台就绪'}
          {pair ? ' · 左右已分配' : ''}
        </small>
      </div>
      {listeners.map((item) => {
        const device = room.members.find((m) => m.id === item.id)
        return (
          <div className="film-device" key={item.id}>
            <span className={'film-badge ' + item.role}>{mark(item.role)}</span>
            <div>
              <strong>{device?.name}</strong>
              <small>
                {roleTitle[item.role]}
                {item.id === movie.ownerId ? ' · 放映端' : ''}
                {item.hold === 'paused' ? ' · 本机暂停' : item.hold === 'late' ? ' · 等待声音' : ''}
              </small>
            </div>
            <small>
              {item.audioMs > 0 ? '+' : ''}
              {item.audioMs} ms
            </small>
          </div>
        )
      })}
      {!listeners.length && <p>尚未有设备收听。两台手机进入「邻享观影」，分别选左、右声道并加入。</p>}
      {missing ? (
        <p>请先检查{roleTitle[missing.role]}的收听状态，再继续播放。</p>
      ) : (
        !!listeners.length &&
        !pair &&
        listeners.some((l) => l.role !== 'stereo') && (
          <p>
            左右还没配齐。请另一台手机选择{listeners.some((l) => l.role === 'left') ? '右' : '左'}声道。
          </p>
        )
      )}
      {cinema.owns && !!listeners.length && <p>画面留在本机。其他设备只接收声音。</p>}
    </section>
  )
}
function TuneSound() {
  const { cinema } = useMovie()
  const audio = cinema.audioMs
  return (
    <div className="film-tuning">
      {cinema.output.paused && (
        <button className="btn neutral" onClick={() => cinema.output.resume()}>
          <Play size={17} />
          恢复本机收听
        </button>
      )}
      <DelayControl
        label="本机声音补偿"
        value={audio}
        min={-5000}
        max={5000}
        onChange={cinema.setAudio}
        precise
        commitOnRelease
      />
      {cinema.movieRole !== 'stereo' && (
        <div className="film-fine">
          <small>左右音箱精调</small>
          <button disabled={audio <= -5000} onClick={() => cinema.setAudio(audio - 1)}>
            −1 ms
          </button>
          <button disabled={audio >= 5000} onClick={() => cinema.setAudio(audio + 1)}>
            +1 ms
          </button>
        </div>
      )}
      <small>只调整这台设备。声音比另一边早就调高，比另一边晚就调低。</small>
    </div>
  )
}
function Receiver() {
  const { cinema, movie, room } = useMovie()
  const { remaining, position } = useClock()
  const device = room.members.find((x) => x.id === movie?.ownerId)
  return (
    <section className="card film-receiver">
      <div className="film-now">
        <div className="film-kicker">
          <span className="film-dot" />
          {remaining ? '即将开播' : movie?.running ? '正在放映' : '等待播放'}
        </div>
        <div className="film-current">
          <div className="film-cover">
            <Clapperboard />
          </div>
          <div>
            <h2>{device?.name ?? '房间设备'}</h2>
            <p>只收听声音 · 画面留在放映端</p>
          </div>
        </div>
        <div className="film-prog">
          <i style={{ width: (100 * position) / Math.max(1, movie?.durationMs ?? 1) + '%' }} />
        </div>
        <div className="film-caption">
          <span>{time(position)}</span>
          <span>{time(movie?.durationMs ?? 0)}</span>
        </div>
      </div>
      <div className="film-join">
        <h2>这台设备放哪边</h2>
        <div className="film-channels" role="group" aria-label="选择观影声道">
          {([MOVIE_ROLES[1], MOVIE_ROLES[0], MOVIE_ROLES[2]] as const).map((role) => (
            <button key={role} aria-pressed={role === cinema.role} onClick={() => cinema.setRole(role)}>
              <span className={'film-badge ' + role}>{mark(role)}</span>
              <span>{roleTitle[role]}</span>
              {role === cinema.role && <Check size={14} />}
            </button>
          ))}
        </div>
        <p>两台手机分别选左、右。只用一台或一对组合音箱时选立体声。</p>
        <button
          onClick={() => cinema.listen(!cinema.listening)}
          className={'btn film-subscribe ' + (cinema.listening ? 'neutral' : 'primary')}
        >
          {cinema.listening ? <Square size={16} /> : <Headphones size={17} />}
          {cinema.listening ? (cinema.received ? '停止收听' : '取消连接') : '加入收听'}
        </button>
        {cinema.received && (
          <div className="film-live" role="status">
            <AudioLines size={17} />
            {cinema.output.paused
              ? '系统已暂停本机收听'
              : cinema.output.waiting
                ? '等待放映端的声音'
                : movie?.running
                  ? cinema.output.sent
                    ? '正在收听 · ' + roleTitle[cinema.role]
                    : '正在预读音轨'
                  : '已加入 · 等待播放'}
          </div>
        )}
        {cinema.received && (
          <>
            <LocalLevel />
            <TuneSound />
          </>
        )}
      </div>
    </section>
  )
}
function EndMovie({ remote = false }: { remote?: boolean }) {
  const { cinema, movie, client } = useMovie()
  const [confirming, confirm] = useState<string>()
  const keepPlaying = () => {
    confirm(undefined)
    if (nativeInfo()?.platform === 'tv') {
      requestAnimationFrame(() => {
        const selector = remote ? '.cinema .film-subscribe' : '.cinema .film-main'
        document.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true })
      })
    }
  }
  const finish = () => {
    if (remote && movie) client.send({ type: 'cinema.close', id: movie.id })
    else cinema.close()
    confirm(undefined)
  }
  return (
    <>
      <button
        className="text-button danger"
        onClick={() => {
          if (movie && (remote || nativeInfo()?.platform === 'tv') && !cinema.ended) confirm(movie.id)
          else finish()
        }}
      >
        {!remote && <X size={16} />}
        {remote ? '结束房间观影' : cinema.owns ? '结束观影' : '取消'}
      </button>
      {confirming && confirming === movie?.id && (
        <Modal title="结束这场观影？" close={keepPlaying}>
          <p>放映画面和所有收听设备都会停止。下次观看需要重新选片。</p>
          <div className="film-choices">
            <button className="btn neutral film-keep" onClick={keepPlaying}>
              继续观影
            </button>
            <button className="btn danger" onClick={finish}>
              确认结束
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}
function Present() {
  const { cinema } = useMovie()
  const native = nativeInfo()
  const here = native?.platform === 'tv' ? '电视' : '本机'
  const [previous, back] = useState<number>()
  const adjust = (value: number) => {
    back(cinema.videoMs)
    cinema.setVideo(value)
  }
  return (
    <div className="stack">
      <section className="card film-show">
        <div className="film-heading">
          <div>
            <MonitorPlay size={18} />
            <h2 dir="auto">{cinema.source?.title || '准备影片'}</h2>
          </div>
          <EndMovie />
        </div>
        <Stage />
        <div className="film-listen">
          <div className="film-caption">
            <strong>谁来出声</strong>
            <small>原片直出已关闭</small>
          </div>
          <div className="film-choices" role="group" aria-label="放映端是否出声">
            <button aria-pressed={!cinema.listening} onClick={() => cinema.listen(false)}>
              <VolumeX size={18} />
              只用外部音箱
            </button>
            <button
              aria-pressed={cinema.listening}
              disabled={!cinema.owns}
              onClick={() => cinema.listen(true)}
            >
              <Volume2 size={18} />
              {here}也参与同播
            </button>
          </div>
          {cinema.listening && cinema.received ? (
            <TuneSound />
          ) : (
            <p>
              {cinema.listening
                ? '正在连接本机音箱…'
                : here + '不参与收听，本机声音补偿已停用。请保持系统音量正常。'}
            </p>
          )}
        </div>
      </section>
      <section className="card detail-card film-picture">
        <div className="film-caption">
          <h2>对齐画面与声音</h2>
          {previous !== undefined && (
            <button
              className="text-button"
              onClick={() => {
                cinema.setVideo(previous)
                back(undefined)
              }}
            >
              撤销
            </button>
          )}
        </div>
        <div className="film-choices">
          <button disabled={cinema.videoMs >= 5000} onClick={() => adjust(cinema.videoMs + 50)}>
            画面早了 · 推迟 50 ms
          </button>
          <button disabled={cinema.videoMs <= -5000} onClick={() => adjust(cinema.videoMs - 50)}>
            画面晚了 · 提前 50 ms
          </button>
        </div>
        <DelayControl
          label="画面补偿"
          min={-5000}
          max={5000}
          value={cinema.videoMs}
          onChange={adjust}
          commitOnRelease
        />
        <p>只调整{here}画面，左右音箱保持不变。先对齐两只音箱，再校准口型。大幅调整时会重新预读。</p>
      </section>
    </div>
  )
}

export function CinemaPage() {
  const { self, room, movie, cinema, go, page } = useMovie()
  const native = useSyncExternalStore(observeNative, nativeInfo)
  const notice = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!cinema.issue || page !== 'cinema') return
    const frame = requestAnimationFrame(() => notice.current?.scrollIntoView({ block: 'nearest' }))
    return () => cancelAnimationFrame(frame)
  }, [cinema.issue, page])
  return (
    <div className="cinema">
      {cinema.issue && (
        <div ref={notice} className="film-issue" role="alert">
          <AlertCircle size={18} />
          {cinema.issue}
        </div>
      )}
      {!movie && !cinema.source ? (
        <OpenFilm />
      ) : cinema.selecting && !cinema.source?.hasData ? (
        <section className="card film-busy">
          <LoaderCircle className="spin" />
          <h2>选择并检查影片</h2>
          <p>确认能否单独读取声音和定位画面</p>
          <button className="btn neutral" onClick={cinema.close}>
            取消选片
          </button>
        </section>
      ) : (
        <div className="film-layout">
          {cinema.source ? <Present /> : <Receiver />}
          <div className="stack">
            <Participants />
            <RoomVolumePanel showLocal={!!cinema.source || !cinema.received} />
            <section className="card detail-card film-output">
              <div className="film-caption">
                <h2>
                  <Speaker size={17} />
                  本机输出
                </h2>
                <small>
                  {native?.platform === 'tv' ? <Tv size={18} /> : null}
                  {native?.enabled ? '原生播放' : browserAudio() ? '浏览器播放' : '尚未启用'}
                </small>
              </div>
              <p>观影声道单独设置。蓝牙或有线音箱切换后，请重新核对时间差。</p>
              {browserAudio() ? (
                <p>浏览器使用系统媒体输出。锁屏收听建议用安卓客户端。</p>
              ) : (
                <button className="btn neutral" onClick={() => postNative({ type: 'settings' })}>
                  <Settings2 size={16} />
                  音频输出
                </button>
              )}
              <button className="text-button" onClick={() => go('audio')}>
                音频同播
                <ChevronRight size={15} />
              </button>
            </section>
            {self.host && room.cinema && !cinema.owns && <EndMovie remote />}
          </div>
        </div>
      )}
    </div>
  )
}
