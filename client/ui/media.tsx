import { LiveRow, ResumeListening } from './live.tsx'
import { MobileShare, phoneOS, useViewingLock } from './mobile-share.tsx'
import { StreamView } from './stream.tsx'
import { BluetoothGuide } from './bluetooth-guide.tsx'
import { nativeEdition } from '../../shared/edition.ts'
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import { observeNative, nativeInfo, postNative } from '../native.ts'
import {
  BatteryMedium,
  Bluetooth,
  BluetoothConnected,
  ChevronRight,
  Info,
  LoaderCircle,
  MonitorUp,
  Play,
  Settings2,
  Square,
  Users,
} from 'lucide-react'
import { useRoom } from './context.ts'
import { tvWebView } from '../helpers.ts'
import { Hint, LiveDot } from './parts.tsx'
import { FeatureArt } from './illustrations.tsx'

function Instructions({ title, steps }: { title: string; steps: ReactNode[] }) {
  return (
    <section className="card steps">
      <h2>{title}</h2>
      <ol>
        {steps.map((step, i) => (
          <li key={i}>{step}</li>
        ))}
      </ol>
    </section>
  )
}

export function ScreenPage() {
  const { view, client, room, self, open } = useRoom()
  const [mode, setMode] = useState<'direct' | 'relay'>(client.screen.canWatch() ? 'direct' : 'relay')
  const [audio, setAudio] = useState(false)
  const [fps, setFps] = useState(30)
  const { phase, viewers } = view.screen
  const owner = room.members.find((member) => member.id === room.screenOwnerId)
  const busy = phase === 'capturing' || phase === 'connecting'
  const sending = phase === 'sharing'
  const playing = sending || phase === 'watching'
  const canStart = client.screen.canCapture() && (mode === 'relay' || client.screen.canWatch())
  const canWatch = room.relayId !== null || client.screen.canWatch()
  const idle = phase === 'idle'
  const mobile = phoneOS()
  useViewingLock(phase === 'watching')
  const sameDevice = room.live?.filter((source) => !source.music && source.ownerId === owner?.id) ?? []
  const route = room.relayId ? '主机中转' : 'WebRTC 直连'
  return (
    <div className="media-grid">
      <div className="stack">
        <section className="card media-card">
          <div className="section-head">
            <h2>共享画面</h2>
            <span className="row status-mini">
              <LiveDot active={!!owner} />
              {owner ? route : '尚未共享'}
            </span>
          </div>
          {playing ? (
            <StreamView />
          ) : mobile && idle && !owner ? null : (
            <div className="screen-empty">
              {busy ? (
                <LoaderCircle size={32} className="spin" />
              ) : (
                <div className="large-art">
                  <FeatureArt type="screen" />
                </div>
              )}
              <h3>
                {busy
                  ? phase === 'capturing'
                    ? '请在浏览器中选择画面'
                    : '正在接收画面…'
                  : owner
                    ? owner.name + ' 正在共享屏幕'
                    : '将屏幕分享给房间内的设备'}
              </h3>
              <p>
                {busy
                  ? '可随时取消'
                  : owner
                    ? '观看前请确认当前使用的网络可信。'
                    : '手动选择浏览器标签页、应用窗口或整个屏幕。'}
              </p>
              {idle && owner && (
                <button className="btn primary" disabled={!canWatch} onClick={() => client.watchShare()}>
                  <Play size={16} />
                  观看屏幕
                </button>
              )}
            </div>
          )}
          {idle && !owner && mobile ? (
            <MobileShare mode="screen" />
          ) : idle && !owner ? (
            <div className="screen-config">
              <div className="config-line">
                <strong>传输方式</strong>
                <div className="segments">
                  <button
                    aria-pressed={mode === 'direct'}
                    disabled={!client.screen.canWatch()}
                    onClick={() => setMode('direct')}
                  >
                    设备直连
                  </button>
                  <button aria-pressed={mode === 'relay'} onClick={() => setMode('relay')}>
                    主机中转
                  </button>
                </div>
              </div>
              {mode === 'direct' ? (
                <div className="config-line">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={audio}
                      onChange={(e) => setAudio(e.target.checked)}
                    />
                    尝试共享声音
                  </label>
                  <select aria-label="帧率上限" value={fps} onChange={(e) => setFps(+e.target.value)}>
                    <option value={15}>15 帧 · 节流</option>
                    <option value={30}>30 帧 · 标准</option>
                    <option value={60}>60 帧 · 流畅</option>
                  </select>
                </div>
              ) : (
                <Hint icon={Info}>
                  适合直连失败时共享文档。画面经主机转发，最多 5 帧/秒，不传声音。主机仅暂存最新一帧。
                </Hint>
              )}
              {!canStart && (
                <Hint>
                  {!isSecureContext
                    ? '发起共享需要在主机的本机地址或受信任的 HTTPS 下打开。仍可在这里观看。'
                    : '当前浏览器无法发起屏幕共享，请使用支持屏幕采集的桌面浏览器。'}
                </Hint>
              )}
              <button
                className="btn primary wide"
                disabled={!canStart}
                onClick={() => void client.run(() => client.startShare(audio, fps, mode))}
              >
                <MonitorUp size={17} />
                开始共享
              </button>
            </div>
          ) : (
            <div className="screen-actions">
              <span className="row">
                {sending && !room.relayId ? (
                  <>
                    <Users size={17} />
                    {viewers} 台设备观看
                  </>
                ) : sending ? (
                  '正在中转画面'
                ) : owner ? (
                  '来自 ' + owner.name
                ) : (
                  '等待授权'
                )}
              </span>
              {!idle ? (
                <button className="btn stop" onClick={() => client.stopShare()}>
                  <Square size={14} />
                  {busy ? '取消' : sending ? '停止共享' : '停止观看'}
                </button>
              ) : null}
              {self.host && owner && !sending && owner.id !== self.id ? (
                <button className="text-button danger" onClick={() => open({ kind: 'stop' })}>
                  结束房间共享
                </button>
              ) : null}
            </div>
          )}
          {!!sameDevice.length &&
            (owner?.id !== self.id ||
              (nativeEdition && sending && !view.screen.stream?.getAudioTracks().length)) && (
              <section className="paired-live">
                <h3>{sending ? '本机配套声音' : '来自同一设备的声音'}</h3>
                <ResumeListening />
                {sameDevice.map((source) => (
                  <LiveRow key={source.id} source={source} />
                ))}
                <p className="muted">音轨可独立收听，停止观看后仍可在「应用声音」管理。</p>
              </section>
            )}
          {owner && !canWatch && <Hint>当前浏览器无法观看直连画面，可请分享者切换到主机中转。</Hint>}
          {playing &&
            sending &&
            audio &&
            !room.relayId &&
            !view.screen.stream?.getAudioTracks().length && (
              <Hint>浏览器未提供声音轨道，本次仅发送画面。</Hint>
            )}
        </section>
      </div>
      <div className="stack">
        <Instructions
          title="如何共享"
          steps={
            tvWebView()
              ? [
                  '在另一台设备开始共享后，选择「观看屏幕」。按确定进入全屏，按返回退出全屏。',
                  '选择「2×」后，用方向键移动画面，按确定还原。需要声音时，可选「开启声音」或收听同一设备的应用声音。',
                  '分享电视画面时，在电视菜单中打开发送端，核对内容并确认系统授权。也可以只分享一张遮挡过的图片。',
                ]
              : mobile
                ? [
                    '观看不需要安装发送端。点击「观看屏幕」后，可用双指在画面任意位置放大并拖动。',
                    mobile === 'ios'
                      ? '可在网页演示已选内容。全屏广播限已安装旧版签名发送端的设备。'
                      : '从 Android 发送端选择全屏或单应用，在系统面板确认后开始。',
                    '可在系统广播控件或常驻通知中停止。切换应用前请确认共享范围。',
                  ]
                : [
                    '确认观看设备已加入当前房间。一次只能有一台设备发起共享。',
                    '点击开始共享，选择要展示的窗口。浏览器可能需要系统录屏权限。',
                    '在其他设备进入屏幕共享页，点击「观看屏幕」。如直连失败，可改用主机中转。',
                  ]
          }
        />
        <section className="card detail-card">
          <h2>
            <Info size={17} />
            分享提醒
          </h2>
          <p>所有配对设备均可观看。建议只分享目标窗口，隐藏配对码和私人通知。</p>
          <p>
            {nativeEdition
              ? '本机同播请选带声音的单个窗口。要分享整屏，请取消共享系统声音，再在「应用声音」选择单独的来源，避免回声。观看端默认静音。'
              : '直连时视频轨与可选音轨分开传输。观看端默认静音，可在本机分别调整声音和画面的延迟。'}
          </p>
        </section>
      </div>
    </div>
  )
}

export function BluetoothPage() {
  const { client, view, go } = useRoom()
  const { peer, pairing } = view
  const supported = client.bluetooth.supported()
  const output = useSyncExternalStore(observeNative, nativeInfo)
  return (
    <div className={nativeEdition ? 'native-bluetooth' : 'media-grid pairing-page'}>
      {!nativeEdition && <BluetoothGuide supported={supported} />}
      <div className="stack">
        {nativeEdition && (
          <section className="card detail-card">
            <h2>
              <Bluetooth size={18} />
              本机声音输出
            </h2>
            <p>
              {output?.enabled
                ? '已选择 ' + (output.outputs ?? 1) + ' 路输出。实际出声设备由系统路由决定。'
                : '使用系统当前输出。音箱连接后可选择声道和调整延迟。'}
            </p>
            {output ? (
              <button
                className="btn primary"
                onClick={() => {
                  if (!postNative({ type: 'settings' }))
                    client.notify('请在应用菜单中选择输出设置', true)
                }}
              >
                <Settings2 size={16} />
                输出设置
              </button>
            ) : (
              <button className="btn neutral" onClick={() => go('audio')}>
                打开音频同播
              </button>
            )}
            <p>蓝牙音箱和耳机由系统管理，多路同时出声取决于硬件支持。</p>
          </section>
        )}
        {(!nativeEdition || supported || peer) && (
          <section className="card media-card" id="local-ble" tabIndex={-1} aria-label="本机低功耗蓝牙">
            <div className="section-head">
              <h2>本机蓝牙 · BLE</h2>
              <span className="row status-mini">
                <LiveDot active={!!peer} />
                {peer ? '已连接' : pairing ? '连接中' : '未连接'}
              </span>
            </div>
            <div className="bt-empty">
              {peer ? (
                <div className="large-icon">
                  <BluetoothConnected size={41} />
                </div>
              ) : (
                <div className="large-art">
                  <FeatureArt type="bluetooth" />
                </div>
              )}
              <h3>{peer ? peer.name : pairing ? '请选择附近的外设' : '连接低功耗蓝牙设备'}</h3>
              {peer ? (
                <p className="row">
                  <BatteryMedium size={17} />
                  {peer.battery === null ? '设备未提供电量信息' : '剩余电量 ' + peer.battery + '%'}
                </p>
              ) : (
                <p>仅连接支持 GATT 的外设。耳机和音箱请在系统中配对。</p>
              )}
              {peer || pairing ? (
                <button className="btn neutral" onClick={() => client.bluetooth.disconnect()}>
                  {pairing ? '取消连接' : '断开连接'}
                </button>
              ) : (
                <button
                  className="btn primary"
                  disabled={!supported}
                  onClick={() => void client.run(() => client.connectBluetooth())}
                >
                  <Bluetooth size={16} />
                  选择蓝牙设备
                </button>
              )}
            </div>
            {!supported && (
              <Hint>
                {phoneOS() === 'ios'
                  ? 'iPhone 和 iPad 请在系统设置中配对蓝牙设备。浏览器未提供 Web Bluetooth，专用 BLE 外设可使用厂商应用。'
                  : isSecureContext
                    ? '浏览器未提供 Web Bluetooth。可换用支持该功能的浏览器，或使用外设厂商的应用。'
                    : nativeEdition
                      ? '请在系统设置连接音箱，再在音箱组选择输出。'
                      : '连接 BLE 外设需从本机地址或受信任的 HTTPS 进入。音箱和耳机请用上方系统配对引导。'}
              </Hint>
            )}
          </section>
        )}
        {!nativeEdition && (
          <section className="card detail-card">
            <h2>
              <Settings2 size={17} />
              配对码与隐私
            </h2>
            <p>
              邻享的 6 位配对码只用于加入房间。蓝牙配对请核对系统弹窗里的数字，配件 PIN 请查阅说明书。
            </p>
            <p>本页不代替系统配对或切换声音输出。外设名称、电量和引导选择不会发给房间成员。</p>
            <button className="text-button" onClick={() => go('settings')}>
              查看本机能力
              <ChevronRight size={15} />
            </button>
          </section>
        )}
      </div>
    </div>
  )
}
