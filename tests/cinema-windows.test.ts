import assert from 'node:assert/strict'
import test from 'node:test'
import { indexWindowsMovie } from '../client/cinema/windows-index.ts'

function words(...values: number[]) {
  const b = Buffer.alloc(values.length * 4)
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4))
  return b
}
function atom(tag: string, ...parts: Buffer[]) {
  const data = Buffer.concat(parts)
  return Buffer.concat([words(8 + data.length), Buffer.from(tag), data])
}
const full = (tag: string, ...parts: Buffer[]) => atom(tag, words(0), ...parts)
function descriptor(tag: number, ...parts: Buffer[]) {
  const data = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag, data.length]), data])
}

// Sparse movie: two audio chunks interleaved with video above 4 GiB, moov
// at the tail. Reading any mdat payload during the index scan fails the test.
function fixture(invalid?: 'outside' | 'external' | 'encrypted' | 'mono' | 'edit' | 'size') {
  const ftyp = atom('ftyp', Buffer.from('isom'), words(0))
  const tail = 2 ** 32 + 4096
  const head = Buffer.concat([ftyp, words(1), Buffer.from('mdat'), words(1, tail - ftyp.length)])
  const track = (video: boolean) => {
    const mdhd = full('mdhd', words(0, 0, 48000, video ? 48000 : 4096, 0))
    const hdlr = full('hdlr', words(0), Buffer.from(video ? 'vide' : 'soun'), Buffer.alloc(16))
    const refs = full('dref', words(1), atom('url ', words(invalid === 'external' ? 0 : 1)))
    const format = Buffer.alloc(video ? 78 : 28)
    format.writeUInt16BE(1, 6)
    let stbl: Buffer
    if (video) {
      format.writeUInt16BE(160, 24)
      format.writeUInt16BE(96, 26)
      const avc = atom('avcC', Buffer.from([1, 100, 0, 31, 255, 225, 0]))
      stbl = atom(
        'stbl',
        full('stsd', words(1), atom(invalid === 'encrypted' ? 'encv' : 'avc1', format, avc)),
      )
    } else {
      format.writeUInt16BE(2, 16)
      format.writeUInt16BE(16, 18)
      format.writeUInt32BE(48000 * 65536, 24)
      const asc = descriptor(5, Buffer.from([17, invalid === 'mono' ? 136 : 144]))
      const config = descriptor(4, Buffer.from([64, 21]), Buffer.alloc(11), asc)
      const esds = full('esds', descriptor(3, Buffer.from([0, 1, 0]), config))
      stbl = atom(
        'stbl',
        full('stsd', words(1), atom('mp4a', format, esds)),
        full('stsz', words(4, invalid === 'size' ? 0xffffffff : 4)),
        full('stts', words(1, 4, 1024)),
        full('stsc', words(1, 1, 2, 1)),
        full('co64', words(2, 1, 1024, 1, invalid === 'outside' ? 4093 : 3072)),
      )
    }
    const minf = atom('minf', atom('dinf', refs), stbl)
    const edit = atom(
      'edts',
      full('elst', words(2, 100, -1, 65536, 64, 1024, invalid === 'edit' ? 0 : 65536)),
    )
    return atom('trak', atom('tkhd', words(7)), ...(video ? [] : [edit]), atom('mdia', mdhd, hdlr, minf))
  }
  const moov = atom(
    'moov',
    full('mvhd', words(0, 0, 1000, 1000), Buffer.alloc(80)),
    track(true),
    track(false),
  )
  return new (class extends Blob {
    read = 0
    override get size() {
      return tail + moov.length
    }
    override slice(start = 0, end = this.size) {
      this.read += end - start
      assert.ok(end <= head.length || start >= tail)
      return new Blob([
        Uint8Array.from(
          start < tail ? head.subarray(start, end) : moov.subarray(start - tail, end - tail),
        ),
      ])
    }
  })()
}

test('Windows 观影索引跳过大于 4 GiB 的 mdat，独立读取 co64、音轨空白和编码延迟', async () => {
  const file = fixture()
  const movie = await indexWindowsMovie(file)
  assert.ok(file.read < 2048)
  assert.deepEqual(
    [...movie.offsets].map((value) => value - 2 ** 32),
    [1024, 1028, 3072, 3076],
  )
  assert.deepEqual([...movie.lengths], [4, 4, 4, 4])
  assert.equal(movie.codec, 'avc1.64001f')
  assert.equal(movie.durationMs, 1000)
  assert.equal(movie.audioStartMs, 100)
  assert.equal(movie.videoStartMs, 0)
  assert.equal(movie.trim, 1024)
  assert.equal(movie.frames, 3072)
})

test('Windows 观影拒绝越界、外部引用、受保护和歧义轨道，取消时不再读取', async () => {
  for (const kind of ['outside', 'external', 'encrypted', 'mono', 'edit', 'size'] as const)
    await assert.rejects(indexWindowsMovie(fixture(kind)), /MP4/)
  const file = fixture()
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(indexWindowsMovie(file, ctrl.signal), { name: 'AbortError' })
  assert.equal(file.read, 0)
})
