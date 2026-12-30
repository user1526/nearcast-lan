import { useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent } from 'react'
import { nativeEdition } from '../../shared/edition.ts'
import {
  ArrowRight,
  ArrowUpRight,
  AudioLines,
  ChevronRight,
  Copy,
  Download,
  Eye,
  EyeOff,
  File,
  FileAudio,
  FileText,
  HardDrive,
  Inbox,
  LockKeyhole,
  Paperclip,
  Plus,
  Search,
  Send,
  Text,
  Trash2,
  UserRoundMinus,
  Wifi,
  X,
} from 'lucide-react'
import { STREAM_AUDIO_BYTES, STREAM_ROOM_BYTES } from '../../shared/media.ts'
import { LIMITS, type BoardItem, type FileEntry } from '../../shared/protocol.ts'
import { deviceTime, sizeText, tvWebView } from '../helpers.ts'
import { useRoom } from './context.ts'
import { DeviceIcon, LiveDot, Tags, Tool } from './parts.tsx'
import { EmptyArt, FeatureArt, NetworkArt } from './illustrations.tsx'

export function PairCode({ code, mask = false }: { code: string; mask?: boolean }) {
  const { client } = useRoom()
  const [hidden, hide] = useState(mask)
  return (
    <div className="code-widget">
      <div className="row">
        <span>房间配对码</span>
        <Tool
          label={hidden ? '显示配对码' : '隐藏配对码'}
          icon={hidden ? EyeOff : Eye}
          size={15}
          onClick={() => hide(!hidden)}
        />
      </div>
      <div className="row pairing-line">
        <strong className="pair-code" data-testid="pair-code">
          {hidden ? '••• •••' : code.slice(0, 3) + ' ' + code.slice(3)}
        </strong>
        <Tool icon={Copy} label="复制配对码" size={18} onClick={() => void client.copy(code)} />
      </div>
    </div>
  )
}
function PairCard() {
  const { self, room, info, selectedAddress, view, go, open } = useRoom()
  const host = room.members.find((m) => m.host)
  return (
    <section className="pair-card">
      <NetworkArt />
      <div className="pair-body">
        {self.host && info.code ? (
          room.locked ? (
            <div>
              <div className="row pair-label">
                <LockKeyhole size={15} />
                房间已锁定
              </div>
              <button className="pair-more" onClick={() => open({ kind: 'invite' })}>
                管理邀请
                <ArrowUpRight size={18} />
              </button>
            </div>
          ) : (
            <PairCode
              key={view.screen.phase === 'sharing' ? 'masked' : 'visible'}
              code={info.code}
              mask={view.screen.phase === 'sharing'}
            />
          )
        ) : (
          <div className="guest-details">
            <div className="row pair-label">
              <LiveDot />
              已成功配对
            </div>
            <h2>已加入共享空间</h2>
            <div className="muted">{host ? '主机 · ' + host.name : '主机控制台离线'}</div>
          </div>
        )}
        <button
          className="pair-address"
          onClick={() => (self.host ? open({ kind: 'invite' }) : go('settings'))}
        >
          <Wifi size={16} />
          <span>
            {self.host && !info.lan
              ? '本机模式 · 查看连接方式'
              : self.host && !info.addresses.length
                ? '暂无可用地址 · 查看连接方式'
                : selectedAddress}
          </span>
          <ChevronRight size={15} />
        </button>
      </div>
    </section>
  )
}

export function TransferProgress() {
  const { view, client } = useRoom()
  return view.task ? (
    <div className="transfer" role="status">
      <span>{view.task.name}</span>
      <progress value={view.task.percent} max="100" />
      <small>{view.task.percent}%</small>
      <Tool icon={X} label="取消上传" onClick={() => client.cancelUpload()} />
    </div>
  ) : null
}

function Composer() {
  const { client, view } = useRoom()
  const { text, sending } = useSyncExternalStore(client.draft.subscribe, client.draft.snapshot)
  const [drag, setDrag] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  function submit() {
    client.postText()
  }
  function keydown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.nativeEvent.isComposing &&
      e.keyCode !== 229 &&
      (e.metaKey || e.ctrlKey || matchMedia('(pointer: fine)').matches)
    ) {
      e.preventDefault()
      submit()
    }
  }
  function upload(selected: FileList | null) {
    const item = selected?.[0]
    if (!item) return
    if (selected.length > 1) return client.notify('一次请分享一个文件', true)
    void client.run(() => client.upload(item))
  }
  function drop(event: DragEvent) {
    event.preventDefault()
    setDrag(false)
    upload(event.dataTransfer.files)
  }
  return (
    <div
      className={'card composer' + (drag ? ' dragging' : '')}
      onDragOver={(e) => {
        e.preventDefault()
        setDrag(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false)
      }}
      onDrop={drop}
    >
      <div className="row split">
        <h2>快速分享</h2>
        <span className="muted input-count">
          {text.length > 0 ? text.length + ' / ' + LIMITS.textChars : ''}
        </span>
      </div>
      <textarea
        aria-label="分享内容"
        value={text}
        maxLength={LIMITS.textChars}
        onKeyDown={keydown}
        onChange={(e) => client.draft.edit(e.target.value)}
        readOnly={sending}
        placeholder="输入文字、粘贴链接，或拖入文件…"
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault()
            upload(e.clipboardData.files)
          }
        }}
      />
      <input
        ref={file}
        type="file"
        aria-label="共享文件"
        hidden
        onChange={(e) => {
          upload(e.target.files)
          e.target.value = ''
        }}
      />
      {view.task ? (
        <TransferProgress />
      ) : (
        <div className="row split composer-foot">
          <button
            className="file-pick"
            type="button"
            onClick={() => file.current?.click()}
            title="普通文件最大 64 MiB，音频最大 1 GiB"
          >
            <Paperclip size={17} />
            发送文件
          </button>
          <button
            className="btn primary send-btn"
            type="button"
            onClick={submit}
            disabled={sending || !text.trim()}
          >
            <Send size={15} />
            {sending ? '发送中' : '发送'}
          </button>
        </div>
      )}
      {drag && (
        <div className="drag-pad">
          <Inbox size={24} />
          松开即可上传 · 普通文件 64 MiB，音频 1 GiB
        </div>
      )}
    </div>
  )
}
function Features() {
  const { room, go, view } = useRoom()
  const cards = [
    {
      key: 'screen',
      title: '屏幕共享',
      note: room.screenOwnerId ? '正在共享 · 查看画面' : '分享窗口或整个屏幕',
      active: !!room.screenOwnerId,
    },
    {
      key: 'audio',
      title: '音频同播',
      note: room.live?.length
        ? (room.audio.running ? '同播中 · ' : '') + room.live.length + ' 路应用声音'
        : room.audio.running
          ? '同播进行中'
          : room.audio.trackId
            ? '音频已就绪'
            : '多台设备同步播放',
      active: room.audio.running || !!room.live?.length,
    },
    {
      key: 'bluetooth',
      title: '蓝牙设备',
      note: view.peer ? view.peer.name : nativeEdition ? '本机音箱与输出设置' : '连接附近的蓝牙外设',
      active: !!view.peer,
    },
  ] as const
  return (
    <div className="feature-grid">
      {cards.map((card) => (
        <button key={card.key} onClick={() => go(card.key)} className="card feature">
          <div className="feature-art">
            <FeatureArt type={card.key} />
          </div>
          <div className="feature-label">
            <strong>{card.title}</strong>
            <span className={card.active ? 'lit' : ''}>{card.note}</span>
          </div>
          <ChevronRight className="feature-arrow" size={17} />
        </button>
      ))}
    </div>
  )
}
export function Members({ audio = false }: { audio?: boolean }) {
  const { room, self, open, view } = useRoom()
  const people = room.members.slice().sort((a, b) => Number(b.id === self.id) - Number(a.id === self.id))
  return (
    <section className="card members">
      <div className="section-head">
        <h2>
          {audio ? '播放设备' : '在线设备'}
          <span className="count">{people.length}</span>
        </h2>
        {self.host && !audio && (
          <Tool label="添加设备" icon={Plus} size={18} onClick={() => open({ kind: 'invite' })} />
        )}
      </div>
      <div className="roster">
        {people.map((member) => {
          const me = member.id === self.id
          const ready = room.audio.trackId && member.readyFor === room.audio.trackId
          return (
            <div className="member" key={member.id}>
              <span className="device-avatar">
                <DeviceIcon kind={member.kind} />
                <LiveDot active={!audio || member.listening} />
              </span>
              <div className="member-name">
                <div className="row">
                  <strong title={member.name}>{member.name}</strong>
                  <Tags me={me} member={member} sharing={room.screenOwnerId === member.id} />
                </div>
                <small>
                  {audio
                    ? member.listening
                      ? ready
                        ? room.audio.running
                          ? '正在同播'
                          : '已就绪'
                        : room.audio.trackId
                          ? '正在载入'
                          : '等待音频'
                      : '未加入同播'
                    : member.listening
                      ? '已加入同播'
                      : me && tvWebView()
                        ? '电视'
                        : member.kind === 'desktop'
                          ? '电脑'
                          : member.kind === 'tablet'
                            ? '平板'
                            : '手机'}
                  {audio && ready && member.nextReadyFor ? ' · 下首已就绪' : null}
                </small>
              </div>
              {me && !audio && (
                <span className="latency" title="与主机的最低往返延迟">
                  {view.clock.rttMs === null ? '校时中' : Math.round(view.clock.rttMs) + ' ms'}
                </span>
              )}
              {self.host && !member.host && !audio && (
                <Tool
                  icon={UserRoundMinus}
                  label={'移除 ' + member.name}
                  onClick={() => open({ kind: 'kick', member })}
                />
              )}
              {audio && member.listening && <AudioLines size={17} className={ready ? 'lit' : 'muted'} />}
            </div>
          )
        })}
      </div>
      {self.host && people.length === 1 && !audio && (
        <button className="add-device" onClick={() => open({ kind: 'invite' })}>
          <Plus size={15} />
          连接另一台设备
        </button>
      )}
      {audio && <p className="panel-note">每台设备均需点击「加入同播」。播放时加入也会跟上当前进度。</p>}
    </section>
  )
}

function FileActions({ file }: { file: FileEntry }) {
  const { client, go, room } = useRoom()
  const listed = room.audio.playlist?.some((track) => track.trackId === file.id)
  const [loading, setLoading] = useState(false)
  function useFile(audio: boolean) {
    setLoading(true)
    void client.run(async () => {
      try {
        if (audio) {
          await client.chooseTrack(file)
          go('audio')
        } else await client.download(file)
      } finally {
        setLoading(false)
      }
    })
  }
  return (
    <>
      {file.size <= STREAM_AUDIO_BYTES && file.mime.startsWith('audio/') && (
        <Tool
          icon={AudioLines}
          label={listed ? '查看播放列表' : '加入播放列表'}
          onClick={() => useFile(true)}
          disabled={loading}
        />
      )}
      <Tool
        icon={Download}
        label={'下载 ' + file.name}
        onClick={() => useFile(false)}
        disabled={loading}
      />
    </>
  )
}
function Entry({ item }: { item: BoardItem }) {
  const { client, self, open } = useRoom()
  const [expand, toggle] = useState(false)
  const file = item.kind === 'file'
  const Icon = file
    ? item.mime.startsWith('audio/')
      ? FileAudio
      : item.mime.startsWith('text/')
        ? FileText
        : File
    : Text
  const mayDelete = self.host || self.id === item.authorId
  return (
    <article className={'board-entry' + (expand ? ' expanded' : '')}>
      <span className={'entry-icon ' + (file ? 'file' : 'text')}>
        <Icon size={18} />
      </span>
      <div className="entry-content">
        {item.kind === 'text' ? (
          <button
            className="text-preview"
            title={expand ? '收起内容' : '点击展开完整文字'}
            aria-expanded={expand}
            onClick={() => toggle(!expand)}
          >
            {item.text}
          </button>
        ) : (
          <strong className="filename" title={item.name}>
            {item.name}
          </strong>
        )}
        <div className="entry-meta">
          <span>{item.authorId === self.id ? '我' : item.authorName}</span>
          <span>{deviceTime(item.createdAt)}</span>
          {file && <span>{sizeText(item.size)}</span>}
        </div>
      </div>
      <div className="row entry-actions">
        {item.kind === 'file' ? (
          <FileActions file={item} />
        ) : (
          <Tool icon={Copy} label="复制文字" onClick={() => void client.copy(item.text)} />
        )}
        {mayDelete && (
          <Tool
            icon={Trash2}
            size={16}
            label="删除记录"
            onClick={() => open({ kind: 'delete', id: item.id })}
          />
        )}
      </div>
    </article>
  )
}
function HistoryList({ items, filtered = false }: { items: BoardItem[]; filtered?: boolean }) {
  if (!items.length)
    return (
      <div className="no-records">
        <EmptyArt />
        <strong>{filtered ? '没有匹配的记录' : '还没有共享记录'}</strong>
        <small>{filtered ? '试试其他关键词或类型' : '发送的文字和文件会出现在这里'}</small>
      </div>
    )
  return (
    <div className="entry-list">
      {items.map((item) => (
        <Entry key={item.id} item={item} />
      ))}
    </div>
  )
}

export function Overview() {
  const { room, go } = useRoom()
  return (
    <div className="overview">
      <div className="overview-top">
        <PairCard />
        <Composer />
      </div>
      <Features />
      <div className="overview-bottom">
        <section className="card recent">
          <div className="section-head">
            <h2>最近共享</h2>
            <button className="text-button" onClick={() => go('history')}>
              查看全部 <ArrowRight size={14} />
            </button>
          </div>
          <HistoryList items={room.items.slice(-4).reverse()} />
        </section>
        <Members />
      </div>
    </div>
  )
}

export function HistoryPage() {
  const { room, self, open } = useRoom()
  const [filter, setFilter] = useState<'all' | 'text' | 'file'>('all')
  const [query, search] = useState('')
  const keyword = query.trim().toLowerCase()
  const items = room.items
    .filter(
      (item) =>
        (filter === 'all' || item.kind === filter) &&
        ((item.kind === 'file' ? item.name : item.text) + ' ' + item.authorName)
          .toLowerCase()
          .includes(keyword),
    )
    .reverse()
  const used = room.items.reduce(
    (total, item) => total + (item.kind === 'file' && !item.segmented ? item.size : 0),
    0,
  )
  const disk = room.items.reduce(
    (total, item) => total + (item.kind === 'file' && item.segmented ? item.size : 0),
    0,
  )
  return (
    <div className="history-page">
      <section className="card history-card">
        <div className="section-head">
          <h2>
            房间记录<span className="count">{room.items.length}</span>
          </h2>
          {self.host && (
            <button
              className="text-button danger"
              disabled={!room.items.length}
              onClick={() => open({ kind: 'clear' })}
            >
              <Trash2 size={15} />
              清空记录
            </button>
          )}
        </div>
        <div className="history-filter">
          <div className="segments">
            {(['all', 'text', 'file'] as const).map((id, i) => (
              <button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>
                {['全部', '文字', '文件'][i]}
              </button>
            ))}
          </div>
          <label className="search">
            <Search size={16} />
            <input
              aria-label="搜索记录"
              type="search"
              placeholder="搜索内容或发送人"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          </label>
        </div>
        <HistoryList items={items} filtered={!!keyword || filter !== 'all'} />
      </section>
      <div className="stack">
        <Composer />
        <section className="card storage">
          <h2>
            <HardDrive size={18} />
            临时存储
          </h2>
          <p>
            {sizeText(used)} / {sizeText(LIMITS.storageBytes)}
          </p>
          <progress aria-label="房间内存" max={LIMITS.storageBytes} value={used} />
          {disk > 0 && (
            <>
              <p>分段音频 · {sizeText(disk)} / 2 GiB</p>
              <progress aria-label="分段音频临时存储" max={STREAM_ROOM_BYTES} value={disk} />
            </>
          )}
          <p className="muted">
            普通文件最多 64 MiB，分段音频最多 1 GiB。房间保留 24 个文件和 80 条文字。内容保留 1
            小时，播放中的列表延后清理，关闭服务后清空。
          </p>
        </section>
      </div>
    </div>
  )
}
