import { useState, useSyncExternalStore } from 'react'
import { AudioLines, Headphones, MonitorSpeaker, Square, Volume2 } from 'lucide-react'
import { LIVE_PER_DEVICE, type LiveSource } from '../../shared/live.ts'
import { useRoom } from './context.ts'
import { MobileShare, phoneOS } from './mobile-share.tsx'
import { AudioPage as FilePlayer } from './playlist.tsx'
import './live.css'

export function LiveRow({ source }: { source: LiveSource }) {
  const { client, self, room } = useRoom()
  const live = client.live
  useSyncExternalStore(live.subscribe, live.snapshot)
  const own = source.ownerId === self.id
  const host = room.members.find((m) => m.id === source.ownerId)
  const status = live.receiving(source.id)
  const listening = status === 'active'
  const gain = Math.round(live.volume(source.id) * 100)
  return (
    <article className="live-source" aria-label={source.label}>
      <div className="live-source-line">
        <span className="source-icon">
          <AudioLines size={19} />
        </span>
        <div className="source-title">
          <h3>{source.label}</h3>
          <p>
            {own ? '本机' : host?.name} ·{' '}
            {source.source === 'tab' ? '标签页或窗口' : source.source === 'app' ? '应用' : '系统播放'} ·{' '}
            {source.listeners.length} 台收听
          </p>
        </div>
        {!own && (
          <button
            className={'btn ' + (listening ? 'neutral' : 'primary')}
            disabled={!!status && !listening}
            onClick={() =>
              listening ? live.unlisten(source.id) : void client.run(() => live.listen(source.id))
            }
          >
            {listening ? <Square size={14} /> : <Headphones size={15} />}
            {listening ? '停止收听' : status ? '连接中' : '收听'}
          </button>
        )}
        {(own || self.host) && (
          <button className="text-button danger" onClick={() => live.stop(source.id)}>
            {own ? '停止分享' : '结束此路'}
          </button>
        )}
      </div>
      {listening && (
        <label className="live-gain">
          <Volume2 size={16} />
          <input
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

function LiveAudio() {
  const { client, room, view } = useRoom()
  const live = client.live
  const [name, setName] = useState('')
  useSyncExternalStore(live.subscribe, live.snapshot)
  const sources = room.live ?? []
  const label = '应用声音 ' + (live.count + 1)
  return (
    <div className={'media-grid live-grid' + (sources.length ? '' : ' awaiting-source')}>
      <div className="stack">
        <section className="card media-card">
          <div className="section-head">
            <h2>正在分享的声音</h2>
            <span className="muted">{sources.length} 路</span>
          </div>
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
        <section className="card detail-card">
          <h2>本机声音补偿</h2>
          <label className="live-gain">
            <span>提前</span>
            <input
              aria-label="本机声音补偿"
              type="range"
              min="-500"
              max="500"
              step="1"
              value={view.delay}
              onChange={(e) => client.setDelay(e.currentTarget.valueAsNumber)}
            />
            <span>延后</span>
          </label>
          <div className="row split">
            <strong>
              {view.delay > 0 ? '+' : ''}
              {view.delay} ms
            </strong>
            <button className="text-button" onClick={() => client.setDelay(0)}>
              恢复默认
            </button>
          </div>
          <p>应用声音和播放列表共用本机补偿。用蓝牙耳机时，可提前播放以抵消输出延迟。</p>
        </section>
      </div>
      <div className="stack">
        <section className="card media-card live-share">
          <div className="section-head">
            <h2>分享本机声音</h2>
          </div>
          {phoneOS() ? (
            <MobileShare mode="audio" />
          ) : live.available ? (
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
              <button
                className="btn primary wide"
                disabled={live.pending || live.count >= LIVE_PER_DEVICE}
                onClick={() =>
                  void client.run(async () => {
                    await live.publish(name.trim() || label)
                    setName('')
                  })
                }
              >
                <AudioLines size={16} />
                {live.pending ? '等待选择' : '选择应用声音'}
              </button>
              <p>选择有声音的标签页或受支持的窗口，勾选「共享音频」。只发送声音，画面会立即关闭。</p>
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
        </section>
        <section className="card detail-card">
          <h2>独立收听</h2>
          <p>多路声音可以同时收听，音量互不影响。切换页面后继续播放，退出房间后停止。</p>
          <p>48 kHz · 16 位立体声。主机按房间时钟安排播放，仅向选择收听的设备实时转发。</p>
        </section>
      </div>
    </div>
  )
}
export function AudioPage() {
  const { room, self } = useRoom()
  const [live, setLive] = useState(
    () =>
      !!room.live?.some((source) => source.ownerId === self.id || source.listeners.includes(self.id)),
  )
  const count = room.live?.length ?? 0
  return (
    <>
      <div className="segments audio-switch" role="group" aria-label="音频模式">
        <button aria-pressed={!live} onClick={() => setLive(false)}>
          播放列表
        </button>
        <button aria-pressed={live} onClick={() => setLive(true)}>
          应用声音{count > 0 && <span aria-hidden="true"> · {count}</span>}
        </button>
      </div>
      {live ? <LiveAudio /> : <FilePlayer />}
    </>
  )
}
