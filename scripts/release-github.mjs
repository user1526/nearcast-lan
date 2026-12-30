// Run after test:suite. No implicit upload, no directory-wide globbing.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rotateReleases } from './release-archive.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const { version: v } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
await rotateReleases(root, v)
const live = join(root, 'release')
const sha = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
const github = 'SHA256SUMS-GitHub-' + v + '.txt'
const names = new Map()
const rows = await readFile(join(live, 'SHA256SUMS-all-' + v + '.txt'), 'utf8')
for (const row of rows.trimEnd().split(/\r?\n/)) {
  const [, hash, path] = /^([a-f0-9]{64})  (.+)$/.exec(row) ?? []
  assert.ok(path && !path.includes('..') && !path.includes('\\'))
  const name = basename(path)
  const guide = path === '邻享-' + v + '-使用说明.txt'
  const file = guide ? 'Nearcast-Guide-' + v + '.txt' : name
  assert.ok(/^Nearcast-[A-Za-z0-9.-]+$/.test(file) && !names.has(file))
  assert.ok(path === name || path === 'windows-' + v + '/' + name)
  const src = join(live, path)
  assert.equal(await sha(src), hash, path)
  names.set(file, { src, hash })
}
assert.equal(names.size, 12)
let out = root
for (const part of ['artifacts', 'github-assets', v]) {
  out = join(out, part)
  await mkdir(out).catch((e) => {
    if (e.code !== 'EEXIST') throw e
  })
  assert.ok((await lstat(out)).isDirectory(), '非普通输出目录 ' + out)
}
const files = [...names.keys()].sort()
const text = files.map((file) => names.get(file).hash + '  ' + file + '\n').join('')
const existing = await readdir(out)
for (const name of existing) {
  const path = join(out, name)
  assert.ok((await lstat(path)).isFile(), '拒绝链接或目录 ' + name)
  if (name === github)
    assert.equal(await readFile(path, 'utf8'), text, '上次暂存清单不同，请保留旧目录后重新准备')
  else
    assert.ok(
      names.has(name) && (await sha(path)) === names.get(name).hash,
      '暂存目录包含意外文件或内容已变化 ' + name,
    )
}
for (const [name, { src, hash }] of names) {
  const dest = join(out, name)
  if (!existing.includes(name)) await copyFile(src, dest, constants.COPYFILE_EXCL)
  assert.equal(await sha(dest), hash)
}
if (!existing.includes(github)) await writeFile(join(out, github), text, { flag: 'wx' })
assert.equal(await readFile(join(out, github), 'utf8'), text)
console.log('已准备 GitHub 发布附件，未上传', out, files.length + 1)
