import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react'
import {
  ArrowRight,
  AudioLines,
  Bluetooth,
  BookOpenText,
  ChevronRight,
  CircleHelp,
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
import { BluetoothPage, ScreenPage } from './media.tsx'
import { DialogLayer, SettingsPage } from './settings.tsx'

const pages = {
  overview: { title: '共享空间', icon: LayoutGrid, panel: Overview },
  history: { title: '共享记录', icon: History, panel: HistoryPage },
  screen: { title: '屏幕共享', icon: MonitorUp, panel: ScreenPage },
  audio: { title: '音频同播', icon: AudioLines, panel: AudioPage },
  bluetooth: { title: '蓝牙设备', icon: Bluetooth, panel: BluetoothPage },
  settings: { title: '连接设置', icon: Settings2, panel: SettingsPage },
}

function getPage(): Page {
  const key = location.hash.slice(1)
  return Object.prototype.hasOwnProperty.call(pages, key) ? (key as Page) : 'overview'
}
function Entrance({ client, view }: { client: Nearcast; view: ViewState }) {
  const [name, changeName] = useState(client.name)
  const [code, changeCode] = useState('')
  const [help, showHelp] = useState(false)
  const waiting = view.phase === 'loading' || view.phase === 'joining' || view.phase === 'reconnecting'
  const consoleView = view.info?.local && !client.guestView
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
    if (name.trim() && code.length === 6 && !waiting) void client.join(name, code)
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
          </>
        )}
      </section>
      <p className="entry-foot">{location.origin}</p>
    </main>
  )
}

function NavItem({ id }: { id: Page }) {
  const { page, go, room, view } = useRoom()
  const { title, icon: Icon } = pages[id]
  const active =
    id === 'screen'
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
      <nav aria-label="主导航">
        <NavItem id="overview" />
        <NavItem id="history" />
        <div className="nav-label">媒体与设备</div>
        <NavItem id="screen" />
        <NavItem id="audio" />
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
  const own = room.live?.filter((source) => source.ownerId === self.id)
  if (!own?.length) return null
  return (
    <div className="ongoing">
      <AudioLines size={17} />
      <span>本机正在分享 {own.length} 路应用声音</span>
      {page !== 'audio' && (
        <button className="text-button" onClick={() => go('audio')}>
          管理
          <ChevronRight size={14} />
        </button>
      )}
      <button
        className="text-button danger"
        onClick={() => own.forEach((source) => client.live.stop(source.id))}
      >
        <Square size={13} />
        停止分享声音
      </button>
    </div>
  )
}

function Ongoing() {
  const { page, view, room, client, go } = useRoom()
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
    : (info.addresses[0] ?? location.origin)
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
            <SharingSound />
            <Ongoing />
            <Panel />
            <footer>
              <BookOpenText size={14} />
              <span>仅在当前房间共享 · 记录保留 1 小时</span>
              <span className="foot-version">Nearcast 0.3</span>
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
