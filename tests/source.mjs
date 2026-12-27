// Recreate an independent checkout. Compare file contents, ignoring ZIP container timestamps.
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import { unzipSync } from 'fflate'

const full = process.argv.includes('--full')
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const source = unzipSync(await readFile('release/Nearcast-source-' + version + '.zip'))
const root = await mkdtemp(join(tmpdir(), 'Nearcast 源码验收-'))
const env = { ...process.env }
delete env.NODE_PATH
delete env.NODE_OPTIONS
const run = (...args) =>
  execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
    cwd: root,
    env,
    stdio: 'inherit',
    timeout: args[1] === 'verify' ? 900_000 : 180_000,
  })
try {
  for (const [name, bytes] of Object.entries(source)) {
    assert.match(name, /^Nearcast-source\//)
    const file = name.slice('Nearcast-source/'.length)
    assert.ok(
      file &&
        !file
          .split('/')
          .some(
            (part) =>
              !part || part === '.' || part === '..' || part.includes('\\') || part.includes(':'),
          ),
    )
    assert.ok((await readFile(file)).equals(bytes), file + ' 与工作区不一致，请重新打包')
    const target = join(root, file)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
  run('ci', '--no-audit', '--no-fund', '--prefer-offline')
  if (full) {
    // Exercise the distributed source in isolation. In particular a checkout
    // without the optional Android APK must still pass all browser scenarios.
    run('run', 'verify')
  } else {
    run('run', 'format:check')
    run('run', 'check')
    run('run', 'package')
    run('run', 'test:package')
  }
  for (const artifact of ['Nearcast', 'Nearcast-source', 'Nearcast-iOS']) {
    const file = 'release/' + artifact + '-' + version + '.zip'
    const rebuilt = unzipSync(await readFile(join(root, file)))
    const expected = unzipSync(await readFile(file))
    assert.deepEqual(Object.keys(rebuilt).sort(), Object.keys(expected).sort())
    for (const [key, bytes] of Object.entries(expected))
      assert.ok(Buffer.from(bytes).equals(rebuilt[key]), key + ' 重建不一致')
  }
  console.log('PASS · 独立中文路径解压，按锁文件安装、编译、测试和重建，三份包内所有文件逐字节相同')
} finally {
  await rm(root, { recursive: true, force: true })
}
