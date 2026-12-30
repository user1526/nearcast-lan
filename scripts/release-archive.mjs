// Rotate only the exact shipping layout after release-suite verifies the new build.
// Preserving relative paths keeps the original, signed-off checksum lists usable.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants, createReadStream, lstatSync } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { unzipSync } from 'fflate'

const movie = 'Nearcast-AV-check.mp4'
const record = 'ARCHIVE-SHA256.txt'
const versionPattern = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/
const windowsFiles = [
  'Nearcast.exe',
  'Nearcast.exe.config',
  'node.exe',
  'NODE-LICENSE.txt',
  'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll',
  'WEBVIEW2-LICENSE.txt',
  'WEBVIEW2-NOTICE.txt',
  'THIRD-PARTY-NOTICES.txt',
  'README.txt',
]

function compare(a, b) {
  const parts = b.split('.').map(Number)
  return a
    .split('.')
    .map(Number)
    .reduce((n, x, i) => n || x - parts[i], 0)
}
async function digest(path) {
  const sha = createHash('sha256')
  for await (const chunk of createReadStream(path)) sha.update(chunk)
  return sha.digest('hex')
}
async function directory(path, create = false) {
  if (create)
    await mkdir(path).catch((e) => {
      if (e.code !== 'EEXIST') throw e
    })
  assert.ok((await lstat(path)).isDirectory(), '拒绝链接或非目录 ' + path)
}
async function unused(path) {
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, '目标已存在，不覆盖 ' + path)
}

// Top-level release writes must never follow a link back to a historical build.
export async function checkOutput(base, name) {
  assert.ok(name && !/[\\/:]/.test(name) && name !== '.' && name !== '..')
  await directory(base)
  const file = lstatSync(join(base, name), { throwIfNoEntry: false })
  if (file) assert.ok(file.isFile() && file.nlink === 1, '拒绝写入链接或特殊文件 ' + name)
}
function layout(v) {
  assert.match(v, versionPattern)
  const win = v === '0.4.0' ? 'windows' : 'windows-' + v
  const web = ['Nearcast-' + v + '.zip', 'Nearcast-source-' + v + '.zip']
  const phone = ['Android', 'TV'].map((type) => 'Nearcast-' + type + '-' + v + '.apk')
  const desktop = ['exe', 'zip'].map((ext) => 'Nearcast-Windows-x64-' + v + '.' + ext)
  const lists = new Map()
  const extra = []
  const webList = 'SHA256SUMS-' + v + '.txt'
  if (v === '0.3.0') lists.set(webList, [...web, 'Nearcast-iOS-' + v + '.zip'])
  else {
    const modern = compare(v, '0.7.0') >= 0
    const native = [...phone, ...desktop.map((n) => win + '/' + n)]
    const browser = [...web, ...phone, 'Nearcast-mobile-' + v + '.zip']
    lists.set(win + '/SHA256SUMS-Windows-' + v + '.txt', [...desktop, 'Nearcast/Nearcast.exe'])
    if (v === '0.4.0' || modern) lists.set(webList, browser)
    if (v !== '0.4.0') lists.set('SHA256SUMS-native-' + v + '.txt', native)
    if (v === '0.5.0') extra.push('邻享-0.5.0-原生预览说明.md')
    if (v === '0.6.0') extra.push('邻享-0.6.0-观影版说明.md', movie)
    if (modern)
      lists.set('SHA256SUMS-all-' + v + '.txt', [
        ...new Set([...native, ...browser]),
        movie,
        'Nearcast-All-' + v + '.zip',
        '邻享-' + v + '-使用说明.txt',
        ...['arm64', 'x64'].map((a) => 'Nearcast-macOS-' + a + '-' + v + '.zip'),
      ])
    extra.push(...windowsFiles.map((n) => win + '/Nearcast/' + n))
  }
  const names = new Set(extra)
  for (const [list, items] of lists) {
    names.add(list)
    for (const n of items) names.add(list.startsWith(win + '/') ? win + '/' + n : n)
  }
  return {
    win,
    lists,
    names: [...names].sort(),
    top: [...new Set([...names].map((n) => n.split('/')[0]))].sort(),
  }
}

// Never recurse through a used installation or accept private files in a version folder.
async function exactTree(base, names) {
  const dirs = new Map()
  for (const name of names) {
    const parts = name.split('/')
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/')
      if (!dirs.has(dir)) dirs.set(dir, new Set())
      dirs.get(dir).add(parts[i])
    }
  }
  for (const [sub, children] of dirs) {
    const path = join(base, sub)
    await directory(path)
    assert.deepEqual(
      (await readdir(path)).sort(),
      [...children].sort(),
      '目录有缺件或额外文件，请先检查 ' + path,
    )
  }
  for (const name of names) assert.ok((await lstat(join(base, name))).isFile(), '拒绝链接 ' + name)
}

async function inventory(base, v) {
  const { win, lists, names } = layout(v)
  const hashes = new Map()
  for (const name of names) hashes.set(name, await digest(join(base, name)))
  for (const [list, files] of lists) {
    const lines = (await readFile(join(base, list), 'utf8'))
      .trimEnd()
      .split(/\r?\n/)
      .map((s) => s.replace(/^[a-fA-F0-9]{64}/, (h) => h.toLowerCase()))
    const wanted = files.map(
      (n) => hashes.get(list.startsWith(win + '/') ? win + '/' + n : n) + '  ' + n,
    )
    assert.deepEqual(lines.sort(), wanted.sort(), '校验失败 ' + list)
  }
  if (v !== '0.3.0') {
    const zip = unzipSync(await readFile(join(base, win, 'Nearcast-Windows-x64-' + v + '.zip')))
    assert.deepEqual(Object.keys(zip).sort(), windowsFiles.map((n) => 'Nearcast/' + n).sort())
    for (const [n, value] of Object.entries(zip))
      assert.equal(createHash('sha256').update(value).digest('hex'), hashes.get(win + '/' + n), n)
  }
  return [...hashes].map(([name, h]) => h + '  ' + name + '\n').join('')
}

export async function verifyArchive(root, v) {
  const { names } = layout(v)
  const history = join(root, 'release-archive')
  await directory(history)
  const base = join(history, v)
  await exactTree(base, [...names, record])
  const expected = await inventory(base, v)
  assert.equal(await readFile(join(base, record), 'utf8'), expected, '归档内容发生变化 ' + v)
  return expected
}

export async function rotateReleases(root, current, write = false) {
  assert.match(current, versionPattern)
  const live = join(root, 'release')
  const history = join(root, 'release-archive')
  await directory(live)
  const vs = new Set([current])
  for (const name of await readdir(live)) {
    const v = /^SHA256SUMS-(?:native-|all-)?(\d+\.\d+\.\d+)\.txt$/.exec(name)?.[1]
    if (!v) continue
    assert.match(v, versionPattern)
    assert.ok(compare(v, current) <= 0, '拒绝将较新的发布版归档 ' + v)
    vs.add(v)
  }
  const old = [...vs].filter((v) => v !== current).sort(compare)
  await exactTree(live, [...new Set([...vs].flatMap((v) => layout(v).names))])
  // Validate every current manifest and the unpacked desktop files before retiring an older build.
  await inventory(live, current)
  if (!old.length) return
  assert.ok(write, '存在未归档的版本，请完成 package:suite')
  await directory(history, true)
  const pending = []
  for (const v of old) {
    const base = join(history, v)
    await unused(base)
    pending.push({ v, base, summary: await inventory(live, v) })
  }
  // All versions were checked before moving anything. On an I/O failure put
  // every moved item back, in reverse order. Never merge or replace an archive.
  const undo = []
  try {
    for (const { v, base, summary } of pending) {
      await mkdir(base)
      undo.push(() => rmdir(base))
      for (const name of layout(v).top) {
        const src = join(live, name),
          dest = join(base, name)
        if (name === movie) {
          await copyFile(src, dest, constants.COPYFILE_EXCL)
          undo.push(() => unlink(dest))
        } else {
          await unused(dest)
          await rename(src, dest)
          undo.push(async () => {
            await unused(src)
            await rename(dest, src)
          })
        }
      }
      await writeFile(join(base, record), summary, { flag: 'wx' })
      undo.push(() => unlink(join(base, record)))
      await verifyArchive(root, v)
    }
    await exactTree(live, layout(current).names)
  } catch (error) {
    const errors = [error]
    for (const restore of undo.reverse()) await restore().catch((e) => errors.push(e))
    if (errors.length > 1)
      throw new AggregateError(errors, '归档中断，请核对 release 与 release-archive 后再试')
    throw error
  }
  console.log('已归档并校验', old.join(', '))
}

export async function restoreRelease(root, v) {
  const summary = await verifyArchive(root, v)
  const parent = join(root, 'rollback')
  await directory(parent, true)
  const dest = join(parent, v)
  await mkdir(dest)
  const { names } = layout(v)
  for (const name of names) {
    const out = join(dest, name)
    await mkdir(dirname(out), { recursive: true })
    await copyFile(join(root, 'release-archive', v, name), out, constants.COPYFILE_EXCL)
  }
  await exactTree(dest, names)
  assert.equal(await inventory(dest, v), summary)
  return dest
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const [action, v, ...rest] = process.argv.slice(2)
  if (action === '--restore' && v && !rest.length) {
    console.log('已核对回退副本', await restoreRelease(root, v))
  } else if (action === '--check' && !v) {
    const history = join(root, 'release-archive')
    if (lstatSync(history, { throwIfNoEntry: false })) {
      await directory(history)
      for (const name of await readdir(history)) {
        if (!versionPattern.test(name)) continue
        await verifyArchive(root, name)
        console.log('归档校验通过', name)
      }
    }
    const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    await rotateReleases(root, version)
    console.log('当前版本校验通过', version)
  } else throw Error('使用 --check 或 --restore 版本号')
}
