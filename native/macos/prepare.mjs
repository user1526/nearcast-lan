import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const tools = join(import.meta.dirname, '../../artifacts/native-tools/mac-node')
export const stage = join(import.meta.dirname, '../../artifacts/native-0.7')
const dist = 'https://nodejs.org/dist/v24.24.0/'
const zig = 'https://ziglang.org/download/0.14.1/'
export const runtimes = {
  arm64: {
    name: 'node-v24.24.0-darwin-arm64',
    checksum: 'b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960',
    binary: '83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37',
  },
  x64: {
    name: 'node-v24.24.0-darwin-x64',
    checksum: '9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862',
    binary: '2e7ddcf69ddc3c213d7bf1e9d01cfa979e8b2d55473968f74c3f2f8d7de987b1',
  },
}
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function extract(url, file, hash, entries = []) {
  if (!existsSync(join(tools, file))) {
    const curl = process.platform === 'win32' ? 'curl.exe' : '/usr/bin/curl'
    execFileSync(
      curl,
      [
        '--fail',
        '--silent',
        '--show-error',
        '--max-time',
        '240',
        '--retry',
        '2',
        '--output',
        file,
        url + file,
      ],
      { cwd: tools, stdio: 'inherit' },
    )
  }
  if (digest(await readFile(join(tools, file))) !== hash) throw Error('SHA-256 mismatch: ' + file)
  execFileSync(process.platform === 'win32' ? 'tar.exe' : '/usr/bin/tar', ['-xf', file, ...entries], {
    cwd: tools,
    stdio: 'inherit',
  })
}

if (import.meta.main) {
  await mkdir(tools, { recursive: true })
  for (const { name, checksum } of Object.values(runtimes)) {
    await extract(dist, name + '.tar.xz', checksum, [name + '/bin/node', name + '/LICENSE'])
  }
  if (process.platform === 'win32') {
    await extract(
      zig,
      'zig-x86_64-windows-0.14.1.zip',
      '554f5378228923ffd558eac35e21af020c73789d87afeabf4bfd16f2e6feed2c',
    )
  }
}
