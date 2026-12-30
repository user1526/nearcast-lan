// Generate a reproducible, low-level, non-musical L/R and lip-sync reference.
// All samples are generated here. Nothing from the user's media library is read.
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, rmdir, mkdir, copyFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
const ff = process.env.NEARCAST_FFMPEG || 'ffmpeg'
const out = resolve('artifacts/native-0.7/qa-results')
await mkdir(out, { recursive: true })
const work = await mkdtemp(join(tmpdir(), 'nearcast-av-ref-'))
const duration = 120,
  rate = 48000
const bytes = Buffer.alloc(duration * rate * 4)
const ffmpeg = (args, input) =>
  execFileSync(
    ff,
    ['-loglevel', 'error', '-nostdin', '-threads', '2', '-filter_threads', '2', ...args],
    { cwd: work, windowsHide: true, timeout: 180000, maxBuffer: 30 * 1024 * 1024, input },
  )
const lines = [
  '[Script Info]',
  'ScriptType: v4.00+',
  'PlayResX: 1280',
  'PlayResY: 720',
  'ScaledBorderAndShadow: yes',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Base,Microsoft YaHei,32,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
]
const two = (n) => String(n).padStart(2, '0')
const ts = (t) =>
  '0:' + two(Math.floor(t / 60)) + ':' + two(Math.floor(t % 60)) + '.' + two(Math.round((t % 1) * 100))
const rgb = (s) => '&H' + s.slice(4, 6) + s.slice(2, 4) + s.slice(0, 2) + '&'
const plain = 'EFF9F5',
  teal = '8CF3C7',
  gold = 'FFCA7D',
  muted = 'AAC8C1',
  deep = '0E2828'
function cue(t, e, layer, body) {
  lines.push('Dialogue: ' + layer + ',' + ts(t) + ',' + ts(e) + ',Base,,0,0,0,,' + body)
}
function label(t, e, x, y, size, col, str, align = 5, bold = 0) {
  cue(
    t,
    e,
    6,
    '{\\an' +
      align +
      '\\pos(' +
      x +
      ',' +
      y +
      ')\\fs' +
      size +
      '\\b' +
      bold +
      '\\c' +
      rgb(col) +
      '}' +
      str,
  )
}
function drawing(t, e, x, y, c, layer, d) {
  cue(t, e, layer, '{\\an7\\pos(' + x + ',' + y + ')\\p1\\c' + rgb(c) + '}' + d + '{\\p0}')
}
function bar(t, e, x, y, w, h, c, l = 1) {
  drawing(t, e, x, y, c, l, 'm 0 0 l ' + w + ' 0 ' + w + ' ' + h + ' 0 ' + h + ' 0 0')
}
function disk(t, e, x, y, r, c, l) {
  const q = Math.round(r * 0.55228),
    d = 2 * r,
    a = r - q,
    b = r + q
  drawing(
    t,
    e,
    x - r,
    y - r,
    c,
    l,
    ['m', r, 0, 'b', b, 0, d, a, d, r, d, b, b, d, r, d, a, d, 0, b, 0, r, 0, a, a, 0, r, 0].join(' '),
  )
}
label(0, duration, 76, 59, 29, teal, '邻享观影     /     NEARCAST', 4, -1)
label(0, duration, 1204, 59, 25, muted, '左右声道与音画校准', 6)
bar(0, duration, 76, 100, 1128, 2, '2A4B49')
bar(0, duration, 76, 650, 1128, 6, '355451')
for (const [start, end, title, hint] of [
  [0, 5, '准备校准', '先调低系统音量  ·  关闭电视回听  ·  两台手机分别选左、右'],
  [5, 10, '只听左边', '左侧亮起时，只有左手机应当出声'],
  [10, 15, '只听右边', '右侧亮起时，只有右手机应当出声'],
  [15, 115, '左右同时', '先让两边合成一声，再让声音与亮起的一刻对齐'],
  [115, 120, '校准结束', '画面先到，就把画面推迟 50 毫秒  ·  声音先到，就把画面提前 50 毫秒'],
]) {
  label(start, end, 640, 172, 54, plain, title, 5, -1)
  label(start, end, 640, 563, 30, muted, hint)
}
for (let s = 0; s < duration; s++) {
  const left = s >= 5 && (s < 10 || s >= 15) && s < 115,
    right = s >= 10 && s < 115
  for (let channel = 0; channel < 2; channel++) {
    const on = channel ? right : left,
      x = channel ? 937 : 343,
      color = channel ? gold : teal
    disk(s, s + 1, x, 366, 112, on ? color : '3C5A56', 2)
    disk(s, s + 1, x, 366, 109, '173D39', 3)
    // Place the transition between frame timestamps, not on a rounding boundary.
    if (on) disk(s, s + 0.1, x, 366, 107, plain, 4)
    label(s, s + (on ? 0.1 : 1), x, 366, 88, on ? deep : '6B9188', channel ? 'R' : 'L', 5, -1)
    if (on) label(s + 0.1, s + 1, x, 366, 88, color, channel ? 'R' : 'L', 5, -1)
    if (on)
      for (let i = 0; i < rate * 0.04; i++) {
        const env = Math.min(1, i / 48, (rate * 0.04 - 1 - i) / 144)
        const sample = Math.round(2350 * env * Math.sin((2 * Math.PI * 900 * i) / rate))
        bytes.writeInt16LE(sample, (s * rate + i) * 4 + channel * 2)
      }
  }
  const count = s < 5 ? 5 - s : s < 15 ? ((s - 5) % 5) + 1 + ' / 5' : s < 115 ? s - 14 + ' / 100' : '✓'
  label(s, s + 1, 640, 361, 45, plain, String(count), 5, -1)
  label(s, s + 1, 640, 418, 22, muted, s < 5 ? '秒后开始' : s < 115 ? '当前拍次' : '完成')
  label(s, s + 1, 76, 616, 23, muted, two(Math.floor(s / 60)) + ':' + two(s % 60), 4)
  label(s, s + 1, 1204, 616, 23, muted, '02:00', 6)
  bar(s, s + 1, 76, 650, Math.round(((s + 1) * 1128) / duration), 6, teal, 2)
}
try {
  await writeFile(join(work, 'visual.ass'), '\ufeff' + lines.join('\n'))
  ffmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      'color=c=0x0E2828:s=1280x720:r=25:d=120',
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-i',
      'pipe:0',
      '-vf',
      'ass=visual.ass',
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-crf',
      '18',
      '-g',
      '25',
      '-bf',
      '0',
      '-profile:v',
      'baseline',
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      '-movflags',
      '+faststart',
      'check.mp4',
    ],
    bytes,
  )
  const pcm = ffmpeg([
    '-i',
    'check.mp4',
    '-map',
    '0:a:0',
    '-f',
    's16le',
    '-ar',
    '48000',
    '-ac',
    '2',
    'pipe:1',
  ])
  const pictures = ffmpeg([
    '-i',
    'check.mp4',
    '-map',
    '0:v:0',
    '-vf',
    'crop=640:2:320:302,format=gray',
    '-pix_fmt',
    'gray',
    '-f',
    'rawvideo',
    'pipe:1',
  ])
  assert.equal(pictures.length, 1280 * 25 * duration)
  let verified = 0
  for (let s = 0; s < duration; s++)
    for (let side = 0; side < 2; side++) {
      const on = s >= 5 && s < 115 && (side ? s >= 10 : s < 10 || s >= 15)
      let start = -1,
        peak = 0
      for (let i = 0; i < rate; i++) {
        const amp = Math.abs(pcm.readInt16LE((s * rate + i) * 4 + side * 2))
        if (amp >= 500 && start === -1) start = i
        peak = Math.max(peak, amp)
      }
      assert.equal(start >= 0, on, 'wrong channel at ' + s + 's')
      if (on) {
        assert.ok(start < 48 && peak < 3600)
        verified++
      }
      for (let frame = 0; frame < 25; frame++)
        assert.equal(
          pictures[(25 * s + frame) * 1280 + (side ? 617 : 23)] > 190,
          on && frame < 3,
          'wrong light ' + s + '/' + side + '/' + frame,
        )
    }
  for (const s of [5, 10.3, 41])
    ffmpeg([
      '-ss',
      String(s),
      '-i',
      'check.mp4',
      '-vframes',
      '1',
      '-vf',
      'scale=800:450',
      '-threads',
      '1',
      join(out, 'av-check-' + s + '.png'),
      '-y',
    ])
  await copyFile(join(work, 'check.mp4'), join(out, 'Nearcast-AV-check.mp4'))
  console.log(
    'PASS 120 s · 25 fps · 48 kHz stereo · 5 left + 5 right + 100 simultaneous ·',
    verified,
    'active channels within 1 ms',
  )
} finally {
  for (const name of ['visual.ass', 'check.mp4']) await rm(join(work, name), { force: true })
  await rmdir(work)
}
