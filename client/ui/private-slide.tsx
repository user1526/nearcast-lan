import { ensureActive } from '../cancel.ts'
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { ImagePlus, Undo2 } from 'lucide-react'
import { fitScreenFrame } from '../../shared/jpeg.ts'
import { compressPicture } from '../links/relay.ts'
import { useRoom } from './context.ts'
import { Modal } from './parts.tsx'

type Point = { x: number; y: number }
type Mask = { from: Point; to: Point }
function position(e: PointerEvent<HTMLCanvasElement>): Point {
  const rect = e.currentTarget.getBoundingClientRect()
  const normalized = (n: number) => Math.max(0, Math.min(1, n))
  return {
    x: normalized((e.clientX - rect.left) / rect.width),
    y: normalized((e.clientY - rect.top) / rect.height),
  }
}

function paint(canvas: HTMLCanvasElement, image: HTMLCanvasElement, masks: Mask[]) {
  if (canvas.width !== image.width || canvas.height !== image.height) {
    canvas.width = image.width
    canvas.height = image.height
  }
  const { width, height } = canvas
  const brush = canvas.getContext('2d', { alpha: false })
  if (!brush) throw new Error('设备无法处理此图片')
  brush.drawImage(image, 0, 0)
  brush.fillStyle = '#163b32'
  for (const { from, to } of masks) {
    const x = Math.floor(Math.min(from.x, to.x) * width)
    const y = Math.floor(Math.min(from.y, to.y) * height)
    // Round out at both edges. Only this already flattened bitmap is encoded.
    brush.fillRect(
      x - 2,
      y - 2,
      Math.ceil(Math.max(from.x, to.x) * width) - x + 4,
      Math.ceil(Math.max(from.y, to.y) * height) - y + 4,
    )
  }
}
async function preview(file: File, signal: AbortSignal) {
  if (
    !/^image\/(jpeg|png|webp|heic|heif)$/i.test(file.type) ||
    !file.size ||
    file.size > 32 * 1024 * 1024
  )
    throw new Error('请选择不超过 32 MiB 的照片或截图')
  const image = new Image()
  const url = URL.createObjectURL(file)
  try {
    image.src = url
    try {
      await image.decode()
    } catch {
      throw new Error('无法读取这张图片，请换用 JPEG 或 PNG')
    }
    ensureActive(signal)
    const { width, height } = fitScreenFrame(image.naturalWidth, image.naturalHeight)
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) throw new Error('无法建立预览')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(image, 0, 0, width, height)
    return canvas
  } finally {
    URL.revokeObjectURL(url)
    image.removeAttribute('src')
  }
}

function Redact({ image, close }: { image: HTMLCanvasElement; close: () => void }) {
  const { client, view } = useRoom()
  const ref = useRef<HTMLCanvasElement>(null)
  const pressed = useRef<{ point: Point; id: number } | null>(null)
  const [masks, setMasks] = useState<Mask[]>([])
  const [drag, setDrag] = useState<Mask>()
  const [busy, setBusy] = useState(false)
  const cancel = useRef(new AbortController())
  useEffect(() => () => cancel.current.abort(), [])
  useLayoutEffect(() => {
    if (ref.current) paint(ref.current, image, drag ? [...masks, drag] : masks)
  }, [image, masks, drag])
  function mark(item: Mask) {
    if (!busy) setMasks((prev) => [...prev, item])
  }
  async function present() {
    if (!ref.current || busy || pressed.current) return
    setBusy(true)
    try {
      const signal = cancel.current.signal
      paint(ref.current, image, masks)
      const jpeg = await compressPicture(ref.current, signal)
      ensureActive(signal)
      client.presentSlide(jpeg)
    } finally {
      if (!cancel.current.signal.aborted) setBusy(false)
    }
  }
  return (
    <Modal title="隐私演示" close={close} toast={view.toast}>
      <p>在图片上拖出遮挡区域。确认后，房间只能看到下方预览，不会收到原图、文件名或麦克风声音。</p>
      <div className="privacy-preview">
        <canvas
          aria-label="图片遮挡预览"
          ref={ref}
          onPointerDown={(e) => {
            if (busy || pressed.current || e.button !== 0) return
            e.currentTarget.setPointerCapture(e.pointerId)
            const point = position(e)
            pressed.current = { point, id: e.pointerId }
            setDrag({ from: point, to: point })
          }}
          onPointerMove={(e) => {
            if (pressed.current?.id === e.pointerId)
              setDrag({ from: pressed.current.point, to: position(e) })
          }}
          onPointerUp={(e) => {
            if (pressed.current?.id !== e.pointerId) return
            mark({ from: pressed.current.point, to: position(e) })
            pressed.current = null
            setDrag(undefined)
          }}
          onLostPointerCapture={(e) => {
            if (pressed.current?.id === e.pointerId) {
              pressed.current = null
              setDrag(undefined)
            }
          }}
        />
      </div>
      <div className="privacy-tools">
        <button disabled={busy} onClick={() => mark({ from: { x: 0, y: 0 }, to: { x: 1, y: 0.15 } })}>
          遮住顶部
        </button>
        <button disabled={busy} onClick={() => mark({ from: { x: 0, y: 0.85 }, to: { x: 1, y: 1 } })}>
          遮住底部
        </button>
        <button disabled={!masks.length || busy} onClick={() => setMasks((old) => old.slice(0, -1))}>
          <Undo2 size={14} />
          撤销
        </button>
      </div>
      <div className="modal-actions">
        <button className="btn neutral" onClick={close}>
          取消
        </button>
        <button
          className="btn primary"
          disabled={busy || !!drag}
          onClick={() => void client.run(present)}
        >
          分享预览画面
        </button>
      </div>
    </Modal>
  )
}

export function PrivateSlide() {
  const { client } = useRoom()
  const input = useRef<HTMLInputElement>(null)
  const [image, choose] = useState<HTMLCanvasElement>()
  const [busy, read] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  async function load(file: File) {
    pending.current?.abort()
    const request = new AbortController()
    pending.current = request
    read(true)
    try {
      const result = await preview(file, request.signal)
      ensureActive(request.signal)
      choose(result)
    } finally {
      if (!request.signal.aborted) read(false)
    }
  }
  return (
    <section className="privacy-entry">
      <h3>只演示一张图片</h3>
      <p>在浏览器中选择照片或截图，先遮挡再分享。无需安装应用或开启录屏。</p>
      <input
        type="file"
        hidden
        aria-label="演示图片"
        ref={input}
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0]
          e.currentTarget.value = ''
          if (file) void client.run(() => load(file))
        }}
      />
      <button className="btn neutral wide" disabled={busy} onClick={() => input.current?.click()}>
        <ImagePlus size={16} />
        {busy ? '正在生成预览' : '选择图片并遮挡'}
      </button>
      {image && <Redact image={image} close={() => choose(undefined)} />}
    </section>
  )
}
