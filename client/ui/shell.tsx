import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react'
import {
  ArrowRight,
  AudioLines,
  Bluetooth,
  BookOpenText,
  ChevronRight,
  CircleHelp,
  Clapperboard,
  History,
  LayoutGrid,
  LoaderCircle,
  LogOut,
  MonitorUp,
  PencilLine,
  QrCode,
  Settings2,
  Square,
  Wifi,
  WifiOff,
} from 'lucide-react'
import type { Nearcast, ViewState } from '../controller.ts'
import { LIMITS } from '../../shared/protocol.ts'
import { RoomContext, type Layer, type Page, useRoom } from './context.ts'
import { Brand, DeviceIcon, LiveDot, Toast, Tool } from './parts.tsx'
import { Overview, HistoryPage } from './sharing.tsx'
import { AudioPage } from './live.tsx'
import { CinemaPage } from './cinema.tsx'
import { observePause, playbackPaused, resumeLocalPlayback } from '../audio/playback-session.ts'
import { observeSink, sinkStatus } from '../audio/native-sink.ts'
import { postNative, nativeInfo } from '../native.ts'
import { nativeEdition } from '../../shared/edition.ts'
import { BluetoothPage, ScreenPage } from './media.tsx'
import { DialogLayer, SettingsPage } from './settings.tsx'

const pages = {
  overview: { title: '共享空间', icon: LayoutGrid, panel: Overview },
  history: { title: '共享记录', icon: History, panel: HistoryPage },
  screen: { title: '屏幕共享', icon: MonitorUp, panel: ScreenPage },
  audio: { title: '音频同播', icon: AudioLines, panel: AudioPage },
  cinema: { title: '邻享观影', icon: Clapperboard, panel: CinemaPage },
  bluetooth: { title: '蓝牙设备', icon: Bluetooth, panel: BluetoothPage },
  settings: { title: '连接设置', icon: Settings2, panel: SettingsPage },
}

function getPage(): Page {
  const key = location.hash.slice(1)
  if (key === 'cinema' && !nativeEdition) return 'overview'
  return Object.prototype.hasOwnProperty.call(pages, key) ? (key as Page) : 'overview'
}
function Entrance({ client, view }: { client: Nearcast; view: ViewState }) {
  const [name, changeName] = useState(client.name)
  const [code, changeCode] = useState('')
  const [remember, setRemember] = useState(false)
  const [permanent, setPermanent] = useState(false)
  const canKeep = nativeEdition && view.info?.canRememberPermanently && view.info.tls
  const trusted = !!view.info?.tls || !view.info?.lan
  const [help, showHelp] = useState(false)
  const waiting = view.phase === 'loading' || view.phase === 'joining' || view.phase === 'reconnecting'
  const consoleView = view.info?.local && !client.guestView
  const appLink =
    view.info?.lan &&
    !view.info.local &&
    /Android/i.test(navigator.userAgent) &&
    !/(?:NearcastAndroid|NearcastTV)/i.test(navigator.userAgent) &&
    !/^127\.|^localhost$/.test(location.hostname)
  useEffect(() => {
    if (view.id) changeCode('')
  }, [view.id])
  function backToPairing() {
    changeCode('')
    showHelp(false)
    client.leave()
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    if (name.trim() && code.length === 6 && !waiting)
      void client.join(name, code, false, !!view.info?.deviceMemory && remember, !!canKeep && permanent)
  }
  return (
    <main className="entrance">
      <div className="entry-header">
        <Brand />
      </div>
      <section className="entry-card">
        <div className="entry-symbol">
          {waiting ? (
            <LoaderCircle className="spin" />
          ) : view.phase === 'failed' ? (
            <WifiOff />
          ) : (
            <Wifi />
          )}
        </div>
        {waiting ? (
          <>
            <h1>
              {view.phase === 'joining' ? '正在加入空间' : view.id ? '正在恢复连接' : '正在连接主机'}
            </h1>
            <p role="status">{view.id ? '正在等待主机确认房间状态。' : '请稍候。'}</p>
            {view.info && (
              <button className="btn neutral" onClick={backToPairing}>
                取消连接
              </button>
            )}
          </>
        ) : view.phase === 'failed' ? (
          <>
            <h1>暂时无法连接</h1>
            <p role="alert">{view.problem}</p>
            <p className="entry-help">
              {consoleView
                ? '请确认主机服务仍在运行。如果重启过服务，请打开终端中最新的控制台地址。'
                : '请确认设备与主机连接同一局域网。用 Safari 或 Chrome 打开含协议和端口的完整地址，并在系统询问时允许访问本地网络。'}
            </p>
            <button className="btn primary" onClick={() => client.retry()}>
              重新连接
            </button>
            {view.id && (
              <button className="text-button" onClick={backToPairing}>
                使用其他配对码
              </button>
            )}
          </>
        ) : (
          <>
            <h1>加入共享空间</h1>
            <p>输入主机上显示的 6 位配对码。</p>
            <form onSubmit={submit}>
              <label>
                设备名称
                <input
                  type="text"
                  value={name}
                  required
                  maxLength={LIMITS.nameChars}
                  autoComplete="off"
                  placeholder="例如：客厅平板"
                  onChange={(e) => changeName(e.target.value)}
                />
              </label>
              <label>
                配对码
                <input
                  type="text"
                  name="code"
                  className="pin"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="000 000"
                  value={code}
                  onChange={(e) => changeCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  required
                />
              </label>
              {view.info?.deviceMemory && (
                <label className="remember-device">
                  <input
                    type="checkbox"
                    aria-label="记住此设备"
                    checked={remember}
                    onChange={(event) => {
                      setRemember(event.currentTarget.checked)
                      setPermanent(false)
                    }}
                  />
                  <span>
                    记住此设备
                    <small>
                      {canKeep
                        ? permanent
                          ? '直至撤销或清除本机数据。'
                          : '30 天内自动加入。'
                        : view.info.deviceMemory === 'month'
                          ? '30 天内用此浏览器自动加入。'
                          : '本次开房期间用此浏览器自动加入。'}
                      {trusted ? '仅在个人设备上勾选。' : 'HTTP 为明文，请谨慎勾选。'}
                    </small>
                  </span>
                </label>
              )}
              {canKeep && remember && (
                <div className="segments memory-period" role="group" aria-label="记住时长">
                  <button type="button" aria-pressed={!permanent} onClick={() => setPermanent(false)}>
                    30 天
                  </button>
                  <button type="button" aria-pressed={permanent} onClick={() => setPermanent(true)}>
                    永久
                  </button>
                </div>
              )}
              {view.problem && (
                <div className="entry-error" role="alert">
                  {view.problem}
                </div>
              )}
              <button className="btn primary" disabled={!name.trim() || code.length !== 6}>
                加入空间 <ArrowRight size={17} />
              </button>
            </form>
            {consoleView ? (
              <button className="text-button" onClick={() => void client.start(false)}>
                以本机管理员身份进入
              </button>
            ) : (
              <button className="text-button" onClick={() => showHelp(!help)} aria-expanded={help}>
                <CircleHelp size={15} />
                在哪里查看配对码？
              </button>
            )}
            {help && (
              <p className="entry-help">
                在主机浏览器打开「共享空间」，从左上方配对卡片查看。配对码会随主机重启或手动更换而变化。
              </p>
            )}
            {appLink && (
              <div className="app-pairing">
                <a
                  className="text-button"
                  href={'nearcast://room?address=' + encodeURIComponent(location.origin)}
                >
                  在邻享 App 打开
                </a>
                {view.info?.android && (
                  <a
                    className="text-button"
                    href="/nearcast-android.apk"
                    download="Nearcast-Android.apk"
                  >
                    下载手机 APK
                  </a>
                )}
                {view.info?.tv && (
                  <a className="text-button" href="/nearcast-tv.apk" download="Nearcast-TV.apk">
                    下载电视 APK
                  </a>
                )}
              </div>
            )}
          </>
        )}
      </section>
      <p className="entry-foot">
        {nativeEdition
          ? (nativeInfo()?.origin ?? view.info?.publicOrigin ?? location.origin)
          : location.origin}
      </p>
    </main>
  )
}

function NavItem({ id }: { id: Page }) {
  const { page, go, room, view } = useRoom()
  const { title, icon: Icon } = pages[id]
  const active =
    id === 'cinema'
      ? room.cinema
      : id === 'screen'
        ? room.screenOwnerId
        : id === 'audio'
          ? room.audio.running || !!room.live?.length
          : id === 'bluetooth'
            ? view.peer
            : false
  return (
    <button className="nav-item" aria-current={page === id ? 'page' : undefined} onClick={() => go(id)}>
      <Icon size={19} />
      <span>{title}</span>
      {active && <LiveDot />}
    </button>
  )
}

function SideBar() {
  const { self, open } = useRoom()
  return (
    <aside className="sidebar">
      <Brand />
      <nav aria-label="主导航" className={nativeEdition ? 'native-rail' : undefined}>
        <NavItem id="overview" />
        <NavItem id="history" />
        <div className="nav-label">媒体与设备</div>
        <NavItem id="screen" />
        <NavItem id="audio" />
        {nativeEdition && <NavItem id="cinema" />}
        <NavItem id="bluetooth" />
      </nav>
      <div className="side-foot">
        <NavItem id="settings" />
        <button className="nav-item" onClick={() => open({ kind: 'leave' })}>
          <LogOut size={19} />
          退出空间
        </button>
        <button
          className="profile"
          aria-label={self.name + ' ' + (self.host ? '房间主机' : '已配对设备') + '，修改本机名称'}
          onClick={() => open({ kind: 'name' })}
        >
          <span className="device-avatar">
            <DeviceIcon kind={self.kind} />
            <LiveDot />
          </span>
          <span className="profile-name">
            <strong>{self.name}</strong>
            <small>{self.host ? '房间主机' : '已配对设备'}</small>
          </span>
          <PencilLine size={15} />
        </button>
      </div>
    </aside>
  )
}

function Header() {
  const { page, room, info, self, go, open } = useRoom()
  return (
    <header>
      <div className="mobile-brand">
        <Brand />
        <Tool label="连接设置" icon={Settings2} size={20} onClick={() => go('settings')} />
      </div>
      <div className="heading">
        <div className="row heading-text">
          <h1>{pages[page].title}</h1>
          <span className="status-label">
            <LiveDot />
            {room.locked ? '房间已锁定' : info.lan ? '局域网在线' : '仅本机'}
          </span>
        </div>
        {self.host ? (
          <button className="btn primary invite-btn" onClick={() => open({ kind: 'invite' })}>
            <QrCode size={17} />
            邀请设备
          </button>
        ) : (
          <button className="btn neutral invite-btn" onClick={() => open({ kind: 'name' })}>
            <DeviceIcon kind={self.kind} size={17} />
            <span>{self.name}</span>
            <ChevronRight size={15} />
          </button>
        )}
      </div>
    </header>
  )
}
function SharingSound() {
  const { client, room, self, page, go } = useRoom()
  useSyncExternalStore(client.live.subscribe, client.live.snapshot)
  const own = room.live?.filter((source) => source.ownerId === self.id)
  if (!own?.length && !client.live.pending) return null
  return (
    <div className="ongoing">
      <AudioLines size={17} />
      <span>
        {own?.length
          ? `本机正在分享 ${own.length} 路${own.some((s) => s.music) ? '' : '应用'}声音`
          : '正在准备分享声音'}
      </span>
      {page !== 'audio' && (
        <button className="text-button" onClick={() => go('audio')}>
          管理
          <ChevronRight size={14} />
        </button>
      )}
      <button className="text-button danger" onClick={() => client.live.stopPublishing()}>
        <Square size={13} />
        停止分享声音
      </button>
    </div>
  )
}

function Ongoing() {
  const { page, view, room, client, go } = useRoom()
  if (nativeEdition && page !== 'cinema' && room.cinema)
    return (
      <div className="ongoing">
        <Clapperboard size={17} />
        <span>
          {room.members.find((d) => d.id === room.cinema?.ownerId)?.name} ·{' '}
          {room.cinema.running ? '正在放映' : '已选择影片'}
        </span>
        <button className="text-button" onClick={() => go('cinema')}>
          邻享观影
          <ChevronRight size={14} />
        </button>
      </div>
    )
  const sharing = view.screen.phase === 'sharing'
  const watching = view.screen.phase === 'watching'
  if (page !== 'screen' && (sharing || watching || room.screenOwnerId)) {
    const owner = room.members.find((member) => member.id === room.screenOwnerId)
    return (
      <div className="ongoing">
        <MonitorUp size={17} />
        <span>
          {sharing
            ? '你正在共享屏幕'
            : watching
              ? '正在观看屏幕'
              : (owner?.name ?? '设备') + ' 正在共享屏幕'}
        </span>
        <button className="text-button" onClick={() => go('screen')}>
          {sharing || watching ? '查看画面' : '去观看'}
          <ChevronRight size={14} />
        </button>
        {(sharing || watching) && (
          <button className="text-button danger" onClick={() => client.stopShare()}>
            <Square size={13} />
            停止
          </button>
        )}
      </div>
    )
  }
  if (page !== 'audio' && room.audio.running) {
    return (
      <div className="ongoing">
        <AudioLines size={17} />
        <span>房间正在同播音频</span>
        <button className="text-button" onClick={() => go('audio')}>
          播放控制
          <ChevronRight size={14} />
        </button>
      </div>
    )
  }
  return null
}

export function App({ client }: { client: Nearcast }) {
  const view = useSyncExternalStore(client.subscribe, client.snapshot)
  const pausedHere = useSyncExternalStore(observePause, playbackPaused)
  const output = useSyncExternalStore(observeSink, sinkStatus)
  const [page, setPage] = useState<Page>(getPage)
  const [layer, setLayer] = useState<Layer | null>(null)
  const [address, setAddress] = useState('')
  const { room, info } = view
  const self = room?.members.find((m) => m.id === view.id)
  const go = (id: Page) => {
    if (page !== id) location.hash = id
  }
  useEffect(() => {
    function route() {
      setLayer(null)
      setPage(getPage())
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', route)
    return () => window.removeEventListener('hashchange', route)
  }, [])
  useEffect(() => {
    if (!room) setLayer(null)
  }, [room])
  useEffect(() => {
    document.title = (room ? pages[page].title : '连接房间') + ' · 邻享 Nearcast'
  }, [page, !!room])
  if (!room || !info || !self) return <Entrance client={client} view={view} />
  const selectedAddress = info.addresses.includes(address)
    ? address
    : (info.addresses[0] ??
      (nativeEdition && !info.local ? (nativeInfo()?.origin ?? info.publicOrigin) : undefined) ??
      location.origin)
  const Panel = pages[page].panel
  return (
    <RoomContext.Provider
      value={{ client, view, self, room, info, go, page, open: setLayer, selectedAddress, setAddress }}
    >
      <div className="shell">
        <SideBar />
        <main className="workspace">
          <div className="canvas">
            <Header />
            {output === 'blocked' && (
              <div className="ongoing" role="status">
                <AudioLines size={17} />
                <span>所选音箱不可用，本路已静音</span>
                <button
                  className="text-button"
                  onClick={() => {
                    if (!postNative({ type: 'settings' })) client.notify('请在应用中重新打开房间', true)
                  }}
                >
                  检查输出
                </button>
              </div>
            )}
            {pausedHere && (
              <div className="ongoing" role="status">
                <AudioLines size={17} />
                <span>本机收听已暂停</span>
                <button className="text-button" onClick={resumeLocalPlayback}>
                  恢复本机收听
                </button>
              </div>
            )}
            <SharingSound />
            <Ongoing />
            {nativeEdition ? (
              <>
                {(page === 'screen' ||
                  view.screen.phase === 'sharing' ||
                  view.screen.phase === 'watching') && (
                  <div hidden={page !== 'screen'}>
                    <ScreenPage />
                  </div>
                )}
                {(page === 'cinema' || client.cinema?.source) && (
                  <div hidden={page !== 'cinema'}>
                    <CinemaPage />
                  </div>
                )}
                {page !== 'screen' && page !== 'cinema' && <Panel />}
              </>
            ) : (
              <Panel />
            )}
            <footer>
              <BookOpenText size={14} />
              <span>仅在当前房间共享 · 记录保留 1 小时</span>
              <span className="foot-version">Nearcast 0.7</span>
            </footer>
          </div>
        </main>
        {view.phase === 'reconnecting' ? (
          <div className="reconnect" role="alertdialog" aria-modal="true">
            <section className="card">
              <LoaderCircle size={22} className="spin" />
              <h2>连接中断，正在重试</h2>
              <p>屏幕共享已停止。若会话仍有效，重连后将恢复房间内容。</p>
              <div className="row">
                <button className="btn neutral" onClick={() => client.leave()}>
                  返回配对
                </button>
                <button className="btn primary" onClick={() => client.retry()}>
                  立即重试
                </button>
              </div>
            </section>
          </div>
        ) : layer ? (
          <DialogLayer layer={layer} close={() => setLayer(null)} />
        ) : (
          <Toast toast={view.toast} />
        )}
      </div>
    </RoomContext.Provider>
  )
}
