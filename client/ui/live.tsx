import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  AudioLines,
  Clapperboard,
  Headphones,
  MonitorSpeaker,
  Music2,
  Pause,
  Play,
  Square,
  Volume2,
} from 'lucide-react'
import { mediaTime } from '../helpers.ts'
import { LIVE_PER_DEVICE, liveAudience, type LiveSource } from '../../shared/live.ts'
import { awaitingNative, browserAudio, nativeInfo, observeNative, postNative } from '../native.ts'
import type { PublishMode } from '../live/controller.ts'
import type { FileMusic } from '../live/file.ts'
import { chooseNativeSong, type NativeSong, type SongChoice } from '../live/native-song.ts'
import {
  audioRange,
  FAST_LIVE_EXTRA_MS,
  FAST_LIVE_MIN_MS,
  fastLiveBuffer,
  LIVE_HISTORY_MS,
  LIVE_LEAD_MS,
  liveDelayForOutput,
  musicBuffer,
  musicRange,
  MUSIC_TARGET_MS,
} from '../../shared/timing.ts'
import { observeSink, liveLeadMs } from '../audio/native-sink.ts'
import { DelayControl, WindowChoice } from './delay-control.tsx'
import { nativeEdition } from '../../shared/edition.ts'
import { monitorRange, liveOffset } from '../../shared/monitor.ts'
import { useRoom } from './context.ts'
import { MobileShare, phoneOS } from './mobile-share.tsx'
import { AudioPage as FilePlayer } from './playlist.tsx'
import { Speakers } from './speakers.tsx'
import './live.css'

export function ResumeListening() {
  const {
    client: { live },
  } = useRoom()
  useSyncExternalStore(live.subscribe, live.snapshot)
  return live.needsResume ? (
    <button className="btn primary" onClick={live.wake}>
      恢复收听
    </button>
  ) : null
}

function SingleTrack({ file, ready }: { file: FileMusic | NativeSong; ready: boolean }) {
  const { client } = useRoom()
  const [preview, setPreview] = useState<number>()
  const dragging = useRef(false)
  const draft = useRef<number | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const commit = (cancel = false) => {
    dragging.current = false
    clearTimeout(timer.current)
    const target = draft.current
    draft.current = undefined
    setPreview(undefined)
    if (!cancel && target !== undefined && !file.finishing) file.seek(target)
  }
  const position = preview ?? file.position
  return (
    <div className="single-music">
      <strong dir="auto">{file.name}</strong>
      <div>
        <button
          type="button"
          className="btn primary"
          disabled={!ready || file.finishing}
          onClick={() => void client.run(() => file.toggle())}
        >
          {file.playing ? <Pause size={16} /> : <Play size={16} />}
          {file.finishing
            ? '即将结束'
            : file.playing
              ? '暂停歌曲'
              : file.position
                ? '继续放歌'
                : '开始放歌'}
        </button>
        <span>
          {mediaTime(position)} / {mediaTime(file.duration)}
        </span>
      </div>
      <input
        type="range"
        aria-label="单曲发送进度"
        min={0}
        max={file.duration}
        step={100}
        aria-valuetext={mediaTime(position)}
        value={position}
        disabled={file.finishing}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture?.(event.pointerId)
          dragging.current = true
          clearTimeout(timer.current)
        }}
        onPointerUp={() => commit()}
        onPointerCancel={() => commit(true)}
        onLostPointerCapture={() => {
          if (dragging.current) commit()
        }}
        onBlur={() => commit()}
        onChange={(e) => {
          draft.current = e.currentTarget.valueAsNumber
          setPreview(draft.current)
          clearTimeout(timer.current)
          if (!dragging.current) timer.current = setTimeout(commit, 200)
        }}
      />
      <p>
        {!ready
          ? '正在确认本机能够收听…'
          : file.playing || file.finishing
            ? '显示的是发送进度，实际声音会稍晚播放。'
            : '让其他设备先点「收听」，再开始放歌。等待或暂停满一分钟会结束分享。'}
      </p>
    </div>
  )
}

export function LiveRow({ source }: { source: LiveSource }) {
  const { client, self, room, page } = useRoom()
  const live = client.live
  useSyncExternalStore(live.subscribe, live.snapshot)
  const own = source.ownerId === self.id
  const host = room.members.find((m) => m.id === source.ownerId)
  const status = live.receiving(source.id)
  const file = live.fileMusic(source.id)
  const listening = status === 'active'
  const monitored = nativeEdition && live.monitoredBySender(source.id)
  const local = nativeEdition && live.sharedBySender(source.id)
  const audience = liveAudience([source], local ? self.id : undefined)
  const paired = !source.music && nativeEdition && live.screenOwner === source.ownerId
  const gain = Math.round(live.volume(source.id) * 100)
  const slider = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!listening || live.focus !== source.id || (page !== 'audio' && !paired)) return
    slider.current?.focus({ preventScroll: true })
    slider.current?.scrollIntoView({ block: 'center' })
    live.clearFocus()
  }, [live, live.focus, source.id, listening, page, paired])
  return (
    <article className="live-source" aria-label={source.label}>
      <div className="live-source-line">
        <span className="source-icon">
          {source.music ? <Music2 size={19} /> : <AudioLines size={19} />}
        </span>
        <div className="source-title">
          <h3>{source.label}</h3>
          <p>
            {own ? '本机' : local ? '本机发送端' : host?.name} ·{' '}
            {source.music
              ? '音乐同播'
              : source.source === 'tab'
                ? '标签页或窗口'
                : source.source === 'app'
                  ? '应用'
                  : '系统播放'}{' '}
            · {nativeEdition ? audience.total + ' 个收听连接' : source.listeners.length + ' 台收听'}
            {nativeEdition &&
              audience.following !== undefined &&
              ' · ' + audience.following + ' 个跟随档位'}
            {nativeEdition && source.centerMs && ' · 分享档位 ±' + source.centerMs / 1000 + ' 秒'}
            {listening && paired && ' · 随画面播放'}
            {listening && !source.music && !paired && !own && live.fast && ' · 低延迟'}
          </p>
        </div>
        {!(own && source.music) && (
          <button
            className={'btn ' + (listening ? 'neutral' : 'primary')}
            disabled={!!status && !listening}
            onClick={() => {
              if (monitored) {
                if (!postNative({ type: 'sender', mode: 'audio', id: source.id }))
                  client.notify('请从本机发送端打开回听控制', true)
              } else if (listening) live.unlisten(source.id)
              else void client.run(() => live.listen(source.id, own))
            }}
          >
            {listening ? <Square size={14} /> : <Headphones size={15} />}
            {monitored
              ? '去发送端调节'
              : listening
                ? '停止收听'
                : status
                  ? '连接中'
                  : own
                    ? '本机同播'
                    : '收听'}
          </button>
        )}
        {(own || self.host) && (
          <button className="text-button danger" onClick={() => live.stop(source.id)}>
            {own ? '停止分享' : '结束此路'}
          </button>
        )}
      </div>
      {file && <SingleTrack key={source.id} file={file} ready={live.musicReady(source.id)} />}
      {own && live.quietCapture(source.id) && (
        <p role="status" className="quiet-signal">
          连接正常，近 8 秒采到的声音接近静音。若正在放歌，请检查来源是否被静音，并确认共享了音频。
        </p>
      )}
      {own && !file && source.music && !live.quietCapture(source.id) && (
        <p role="status">
          {!live.musicReady(source.id)
            ? '正在确认本机同播和来源声音…'
            : source.source === 'tab'
              ? '已由邻享同播。停止分享后，标签页恢复原声。'
              : '已由邻享同播。请在下方调节音量，停止分享后恢复应用原声。'}
        </p>
      )}
      {own &&
        !source.music &&
        (nativeEdition && !status ? (
          <p>本机同播已关。调整本机补偿不会改变来源原声或其他设备的声音。</p>
        ) : (
          <p>本机同播会按房间时间播放。如果还能听到来源原声，请关闭本机同播，避免回声。</p>
        ))}
      {monitored && (
        <p role="status">本机发送端已在回听这一路，可前往调节音量或关闭回听。这里不会重复播放。</p>
      )}
      {listening && (
        <label className="live-gain">
          <Volume2 size={16} />
          <input
            ref={slider}
            aria-label={source.label + ' 音量'}
            type="range"
            min="0"
            max="100"
            value={gain}
            onChange={(e) => live.setVolume(source.id, e.currentTarget.valueAsNumber / 100)}
          />
          <span>{gain}%</span>
        </label>
      )}
    </article>
  )
}

function MusicTiming({ lead }: { lead: number }) {
  const {
    client: { live },
    view,
  } = useRoom()
  const target = musicBuffer(lead, live.musicDelay)
  const extra = target - MUSIC_TARGET_MS - live.musicDelay
  return (
    <section className="card detail-card">
      <h2>音乐同播</h2>
      <p className="live-target">
        本机目标 <strong>{target} ms</strong> · {view.clock.samples ? '已自动对时' : '正在对时'}
      </p>
      <DelayControl
        label="本机音乐补偿"
        {...musicRange}
        value={live.musicDelay}
        onChange={live.setMusicDelay}
        commitOnRelease
      />
      <p>归零时以 1 秒为共同目标。声音偏晚时调低，偏早时调高。仅影响本机的音乐同播。</p>
      {extra > 0 && <p role="status">当前输出需额外预留 {extra} ms，补偿值已保留。</p>}
    </section>
  )
}

function NativeLiveTiming({ lead }: { lead: number }) {
  const { client, room, view, self } = useRoom()
  const live = client.live
  const active = (room.live ?? []).filter((s) => !s.music && live.receiving(s.id) === 'active')
  const audience = liveAudience((room.live ?? []).filter((s) => !s.music && s.ownerId === self.id))
  const unpaired = active.filter((s) => s.ownerId !== live.screenOwner)
  const monitor = unpaired.some((s) => s.ownerId === self.id)
  const independent = unpaired.some((s) => s.ownerId !== self.id)
  const requested = liveOffset(view.liveDelay, view.liveCenter)
  const standard = liveDelayForOutput(requested, lead)
  const floor = fastLiveBuffer(lead)
  const track = !live.fast || monitor
  return (
    <>
      <div className="segments live-mode" role="group" aria-label="独立收听模式">
        <button type="button" aria-pressed={!live.fast} onClick={() => live.setFast(false)}>
          标准同步
        </button>
        <button type="button" aria-pressed={live.fast} onClick={() => live.setFast(true)}>
          低延迟
        </button>
      </div>
      {live.fast && (
        <>
          <p className="live-target" role="status">
            独立收听目标 <strong>{fastLiveBuffer(lead, live.fastDelay)} ms</strong> · 下限 {floor} ms
          </p>
          {floor > FAST_LIVE_MIN_MS && <p>当前输出需提前 {lead} ms 排程，另预留 100 ms 传输时间。</p>}
          <DelayControl
            label="本机声音补偿"
            value={live.fastDelay}
            max={FAST_LIVE_EXTRA_MS}
            disabled={!independent}
            onChange={live.setFastDelay}
          />
          <p>
            归零回到下限。网络不稳时可增加补偿或切回标准同步。低延迟只影响独立收听，投屏伴音和本机同播保持原设定。
          </p>
        </>
      )}
      {(!live.fast || !!live.standardCount) && (
        <WindowChoice
          label={live.standardCount ? '分享档位' : '缓冲范围'}
          center={view.liveCenter}
          onChange={client.setLiveCenter}
        />
      )}
      {!!live.standardCount && (
        <p>
          {audience.following !== undefined &&
            `共 ${audience.total} 个收听连接，${audience.following} 个跟随档位，已排除本机同播。`}
          {view.info?.nativeSync
            ? '收听端可自行选择是否跟随分享档位。本机补偿不会同步给其他设备。'
            : '当前主机不支持分享档位，调整只影响本机。'}
        </p>
      )}
      {!live.fast && view.info?.nativeSync && !live.standardCount && (
        <label className="check">
          <input
            type="checkbox"
            checked={view.followLive}
            onChange={(e) =>
              e.target.checked ? client.followLive() : client.setLiveCenter(view.liveCenter)
            }
          />
          跟随分享端档位
        </label>
      )}
      {track && (
        <>
          <DelayControl
            label={live.fast ? '本机同播补偿' : '本机声音补偿'}
            {...monitorRange(view.liveCenter)}
            disabled={!unpaired.length}
            value={view.liveDelay}
            onChange={client.setLiveDelay}
          />
          <p className="live-target">
            {live.fast ? '本机同播目标' : '本机目标缓冲'} <strong>{LIVE_LEAD_MS + standard} ms</strong> ·
            下限 {liveDelayForOutput(-LIVE_LEAD_MS, lead) + LIVE_LEAD_MS} ms
          </p>
          {standard !== requested && (
            <p role="status">为网络和音箱排程补足 {standard - requested} ms，原补偿值已保留。</p>
          )}
          {!live.fast && (
            <p>
              归零时预留 {view.liveCenter / 1000} 秒。
              {!live.standardCount &&
                view.followLive &&
                view.info?.nativeSync &&
                '多路档位不同时取 3 秒。'}
              声音偏晚时调低，偏早时调高。
            </p>
          )}
        </>
      )}
      {active.length > unpaired.length && <p>配套声音请在「屏幕共享」中调整。</p>}
      {!unpaired.length && !active.length && <p>开始收听后可调节本机补偿。</p>}
      <p>
        主机缓存最近 {live.historyMs / 1000} 秒，{view.clock.samples ? '已自动对时' : '正在对时'}
        。目标缓冲不含发送端采集时间。
      </p>
    </>
  )
}

function LiveAudio({ playlist }: { playlist: () => void }) {
  const { client, room, view, go } = useRoom()
  const live = client.live
  const [name, setName] = useState('')
  const [takeOver, setTakeOver] = useState(false)
  const chooseMusic = useRef<HTMLInputElement>(null)
  const [picked, setPicked] = useState<File | SongChoice>()
  const [choosing, setChoosing] = useState(false)
  const selection = useRef<AbortController | null>(null)
  useEffect(() => () => selection.current?.abort(), [])
  function clearChoice() {
    selection.current?.abort()
    selection.current = null
    setPicked(undefined)
    setChoosing(false)
  }
  function pickSong() {
    if (awaitingNative() || native?.reconfiguring) return
    if (!native?.songPcm) return chooseMusic.current?.click()
    clearChoice()
    const request = (selection.current = new AbortController())
    setChoosing(true)
    void client.run(async () => {
      try {
        const choice = await chooseNativeSong(request.signal)
        if (!request.signal.aborted) setPicked(choice)
      } finally {
        if (!request.signal.aborted) setChoosing(false)
      }
    })
  }
  const readyButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!picked) return
    readyButton.current?.scrollIntoView({ block: 'nearest' })
    readyButton.current?.focus({ preventScroll: true })
    const timeout = setTimeout(clearChoice, 60000)
    return () => clearTimeout(timeout)
  }, [picked])
  const native = useSyncExternalStore(observeNative, nativeInfo)
  const process = !!native?.appAudio || live.macMusic
  const lead = useSyncExternalStore(observeSink, liveLeadMs)
  const actualDelay = liveDelayForOutput(view.liveDelay, lead)
  useSyncExternalStore(live.subscribe, live.snapshot)
  const sources = room.live ?? []
  const label = '应用声音 ' + (live.count + 1)
  const hasMusic = sources.some((s) => s.music && live.receiving(s.id))
  const hasStandard = !hasMusic || sources.some((s) => !s.music)
  const busy = live.pending || live.count >= LIVE_PER_DEVICE
  const tabMusic = live.available && live.musicSync && browserAudio()
  const publish = (mode: PublishMode) =>
    void client.run(async () => {
      await live.publish(
        name.trim() || (mode === 'music' || mode === 'processMusic' ? '音乐同播' : label),
        mode,
      )
      setName('')
    })
  return (
    <div className={'media-grid live-grid' + (sources.length ? '' : ' awaiting-source')}>
      <div className="stack">
        <section className="card media-card">
          <div className="section-head">
            <h2>正在分享的声音</h2>
            <span className="muted">{sources.length} 路</span>
          </div>
          <ResumeListening />
          {sources.length ? (
            sources.map((source) => <LiveRow key={source.id} source={source} />)
          ) : (
            <div className="live-empty">
              <span className="source-icon">
                <MonitorSpeaker size={30} />
              </span>
              <h3>还没有设备分享声音</h3>
              <p>在电脑或手机上选择一个声音来源，其他设备就能在这里单独收听。</p>
            </div>
          )}
        </section>
        {hasMusic && <MusicTiming lead={lead} />}
        {hasStandard && (
          <section className="card detail-card">
            <h2>应用声音同步</h2>
            {nativeEdition ? (
              <NativeLiveTiming lead={lead} />
            ) : (
              <>
                <DelayControl
                  label="本机声音补偿"
                  {...audioRange}
                  value={view.liveDelay}
                  onChange={client.setLiveDelay}
                />
                <p>
                  主机缓存最近 {LIVE_HISTORY_MS / 1000} 秒。本机目标缓冲 {LIVE_LEAD_MS + actualDelay}{' '}
                  ms，
                  {view.clock.samples ? '已自动对时' : '正在对时'}。
                </p>
                {actualDelay !== view.liveDelay && (
                  <p role="status">
                    已为提前出声的音箱临时增加 {actualDelay - view.liveDelay} ms
                    缓冲。调低输出提前量后可恢复原值。
                  </p>
                )}
                <p>声音偏晚时调低，偏早时调高。播放列表和投屏配套声音分别调节。</p>
              </>
            )}
          </section>
        )}
      </div>
      <div className="stack">
        <section className="card media-card live-share">
          <div className="section-head">
            <h2>分享本机声音</h2>
          </div>
          {phoneOS() ? (
            <MobileShare mode="audio" />
          ) : live.available || process ? (
            <div className="live-publish">
              <label>
                声音名称
                <input
                  value={name}
                  placeholder={label}
                  maxLength={24}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              {process && (
                <>
                  {live.musicSync && (
                    <label className="check music-option">
                      <input
                        type="checkbox"
                        checked={takeOver}
                        disabled={busy || live.processBusy}
                        onChange={(event) => setTakeOver(event.target.checked)}
                      />
                      由邻享接管本机声音
                    </label>
                  )}
                  <button
                    className="btn primary wide"
                    disabled={busy || live.processBusy}
                    onClick={() => publish(takeOver && live.musicSync ? 'processMusic' : 'process')}
                  >
                    <Music2 size={16} />
                    选择音乐应用
                  </button>
                  <p>
                    {takeOver && live.musicSync
                      ? live.macMusic
                        ? '实验功能。请在 Mac 窗口选择正在播放的应用，并允许系统录音。采集时由系统关闭该应用的原声，停止分享时恢复。'
                        : '保持音乐播放。确认后仅将所选应用降至接近无声，改由邻享同播。请勿自行静音，停止分享时自动恢复。'
                      : '请先播放音乐。默认只分享声音，原声不变。' +
                        (live.musicSync ? '开启接管可让本机与其他设备同时播放。' : '')}
                  </p>
                </>
              )}
              {tabMusic && (
                <>
                  <button className="btn primary wide" disabled={busy} onClick={() => publish('music')}>
                    <Music2 size={16} />
                    标签页同播放歌
                  </button>
                  <p>
                    选择播放音乐的另一个标签页，勾选「共享音频」。浏览器确认抑制原声后，邻享才会开始同播。
                  </p>
                </>
              )}
              {live.available && (
                <>
                  <button
                    className={'btn wide ' + (process || tabMusic ? 'neutral' : 'primary')}
                    disabled={busy}
                    onClick={() => publish('normal')}
                  >
                    <AudioLines size={16} />
                    {live.pending ? '等待选择' : '选择应用声音'}
                  </button>
                  <p>
                    选择标签页或受支持的窗口，勾选「共享音频」。只发送声音。若浏览器关闭了原声，可在本页开启本机同播。
                  </p>
                </>
              )}
              <p>每台设备最多 3 路。请勿选择邻享自身，以免产生回声。</p>
            </div>
          ) : (
            <div className="live-publish">
              <p>
                可以在这里收听。发送声音需使用支持共享标签页声音的桌面浏览器，并从本机地址或受信任的
                HTTPS 地址进入。
              </p>
            </div>
          )}
          <div className="music-file">
            {live.musicSync && typeof AudioContext === 'function' && (
              <>
                <input
                  type="file"
                  hidden
                  accept="audio/*"
                  aria-label="选择单曲文件"
                  ref={chooseMusic}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ''
                    if (!file) return
                    // Android's external picker can outlive the room socket
                    // or the user activation required to resume Web Audio.
                    // Keep the file local until the owner confirms in the room.
                    if (
                      native?.platform === 'android' ||
                      native?.platform === 'tv' ||
                      client.snapshot().phase !== 'online'
                    ) {
                      setPicked(file)
                    } else void client.run(() => live.publish('单曲同播', file))
                  }}
                />
                {picked ? (
                  <div className="single-music">
                    <strong dir="auto">{picked.name}</strong>
                    <p>
                      {view.phase === 'online'
                        ? '先让其他设备加入收听，再开始放歌。'
                        : '正在重新连接房间，文件仍在本机。'}
                    </p>
                    <div>
                      <button
                        type="button"
                        className="btn primary"
                        ref={readyButton}
                        disabled={view.phase !== 'online' || busy || live.fileBusy}
                        onClick={() => {
                          void client.run(() => live.publish('单曲同播', picked))
                          // publish claims the document synchronously, or the abort releases it.
                          clearChoice()
                        }}
                      >
                        <Music2 size={16} />
                        准备同播
                      </button>
                      <button type="button" className="text-button" onClick={clearChoice}>
                        取消选曲
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn neutral wide"
                    disabled={
                      !choosing && (busy || live.fileBusy || awaitingNative() || native?.reconfiguring)
                    }
                    onClick={choosing ? clearChoice : pickSong}
                  >
                    <Music2 size={16} />
                    {choosing ? '取消选曲' : '选择单曲同播'}
                  </button>
                )}
                <p>
                  只发送实时声音，文件名和原文件留在本机。请先暂停原播放器，再选本机或已挂载的音乐文件。
                </p>
              </>
            )}
            <button className="text-button" onClick={playlist}>
              <Music2 size={16} />
              用播放列表放歌
            </button>
            <p>适合连续播放多首。上传的原文件可由房间成员下载。</p>
          </div>
        </section>
        <section className="card detail-card">
          <h2>独立收听</h2>
          <p>多路声音可以同时收听，音量互不影响。切换页面后继续播放，退出房间后停止。</p>
          {nativeEdition ? (
            <>
              <p>
                普通分享无法推迟其他应用的画面。静音来源可能让远端也听不到，听到回声时请先关闭本机同播。
              </p>
              {view.info?.cinema && (
                <>
                  <p>本地或 NAS 影片可在「邻享观影」中预读音轨，让画面等声音就绪。</p>
                  <button className="text-button" onClick={() => go('cinema')}>
                    <Clapperboard size={16} />
                    邻享观影
                  </button>
                </>
              )}
            </>
          ) : (
            <p>48 kHz · 16 位立体声。主机按房间时钟安排播放，仅向选择收听的设备实时转发。</p>
          )}
        </section>
      </div>
    </div>
  )
}
export function AudioPage() {
  const {
    room,
    self,
    view,
    client: { live },
  } = useRoom()
  const [mode, setMode] = useState<'playlist' | 'live' | 'speakers'>(() =>
    room.live?.some(
      (source) =>
        source.ownerId === self.id ||
        source.listeners.includes(self.id) ||
        (nativeEdition && live.monitoredBySender(source.id)),
    )
      ? 'live'
      : 'playlist',
  )
  const focus = useSyncExternalStore(live.subscribe, () => live.focus)
  useEffect(() => {
    if (focus) setMode('live')
  }, [focus])
  const count = room.live?.length ?? 0
  const listening =
    view.sound.phase === 'playing' ||
    view.sound.phase === 'scheduled' ||
    room.live?.some((source) => source.listeners.includes(self.id))
  return (
    <>
      <div className="segments audio-switch" role="group" aria-label="音频模式">
        <button aria-pressed={mode === 'playlist'} onClick={() => setMode('playlist')}>
          播放列表
        </button>
        <button aria-pressed={mode === 'live'} onClick={() => setMode('live')}>
          应用声音{count > 0 && <span aria-hidden="true"> · {count}</span>}
        </button>
        <button aria-pressed={mode === 'speakers'} onClick={() => setMode('speakers')}>
          音箱组
        </button>
      </div>
      {listening && phoneOS() === 'android' && (
        <p className="lock-playback-note">
          <Headphones size={16} aria-hidden="true" />
          {room.live?.some((source) => source.ownerId === self.id && source.music)
            ? '锁屏暂停会结束音乐分享。只想本机静音，请把这一路音量调到零。'
            : '如锁屏显示媒体控制，暂停只影响本机。'}
        </p>
      )}
      {mode === 'speakers' ? (
        <Speakers />
      ) : mode === 'live' ? (
        <LiveAudio playlist={() => setMode('playlist')} />
      ) : (
        <FilePlayer />
      )}
    </>
  )
}
