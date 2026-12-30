// Stage the unified room, Web Audio and Node code used by all released hosts.
// Older published runtimes and signed mobile packages are read-only inputs.
import { build } from 'esbuild'
import { readFile, mkdir, writeFile, readdir, copyFile } from 'node:fs/promises'
import { unzipSync, zipSync } from 'fflate'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const stage = join(root, 'artifacts/native-0.7')
const dist = join(stage, 'dist')
await mkdir(dist, { recursive: true })
for (const name of ['mark.svg', 'live-processor.js'])
  await copyFile(join(root, 'public', name), join(dist, name))
const html = await readFile(join(root, 'public/index.html'), 'utf8')
await writeFile(join(dist, 'index.html'), html)
const common = { absWorkingDir: root, bundle: true, format: 'esm', legalComments: 'eof', metafile: true }
const client = await build({
  ...common,
  entryPoints: { app: 'client/main.tsx', 'receiver-processor': 'client/audio/receiver-processor.ts' },
  outdir: dist,
  target: ['chrome85', 'safari16', 'ios16'],
  platform: 'browser',
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
})
const server = await build({
  ...common,
  entryPoints: ['server/main.ts'],
  platform: 'node',
  target: 'node24',
  outfile: join(stage, 'app/host.mjs'),
  banner: {
    js: "import {createRequire as createNodeRequire} from 'node:module';const require=createNodeRequire(import.meta.url);",
  },
  define: {
    'process.env.WS_NO_BUFFER_UTIL': '"1"',
    'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
  },
})
const entries = {}
const names = new Set()
for (const bundle of [client, server])
  for (const output of Object.values(bundle.metafile.outputs))
    for (const [file, stats] of Object.entries(output.inputs)) {
      const dep = file.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)\//)?.[1]
      if (dep && stats.bytesInOutput > 0) names.add(dep)
    }
let notices = 'Nearcast ' + version + ' — third-party licenses\n'
for (const name of [...names].sort()) {
  const path = join(root, 'node_modules', name)
  const pkg = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'))
  const license = (await readdir(path)).find((n) => /^license(?:\.txt|\.md)?$/i.test(n))
  if (!license) throw new Error('License missing for ' + name)
  notices +=
    '\n----- ' +
    name +
    ' ' +
    pkg.version +
    ' -----\n\n' +
    (await readFile(join(path, license), 'utf8')) +
    '\n'
}
await writeFile(join(stage, 'THIRD-PARTY-NOTICES.txt'), notices)
entries['Nearcast/THIRD-PARTY-NOTICES.txt'] = Buffer.from(notices)
entries['Nearcast/package.json'] = Buffer.from(
  JSON.stringify({ name: 'nearcast-lan', type: 'module', private: true, version }),
)
for (const f of [
  'app/host.mjs',
  'dist/index.html',
  'dist/app.css',
  'dist/app.js',
  'dist/live-processor.js',
  'dist/receiver-processor.js',
  'dist/mark.svg',
])
  entries['Nearcast/' + f] = await readFile(join(stage, f))
if (process.argv.includes('--embed-apks')) {
  const mobile = new Map()
  for (const kind of ['Android', 'TV']) {
    const file = 'nearcast-' + kind.toLowerCase() + '.apk'
    const bytes = await readFile(join(root, 'release', 'Nearcast-' + kind + '-' + version + '.apk'))
    const room = unzipSync(bytes, { filter: (entry) => entry.name.startsWith('assets/room/') })
    for (const [name, resource] of Object.entries(entries)) {
      if (!name.startsWith('Nearcast/dist/')) continue
      const asset = name.replace('Nearcast/dist/', 'assets/room/')
      if (!room[asset] || !resource.equals(room[asset]))
        throw new Error(file + ' is stale. Rebuild both Android packages before embedding ' + asset)
    }
    mobile.set(file, bytes)
  }
  if (mobile.get('nearcast-tv.apk').equals(mobile.get('nearcast-android.apk')))
    throw new Error('Expected separate Android and TV packages')
  for (const [file, bytes] of mobile) {
    await writeFile(join(dist, file), bytes)
    entries['Nearcast/dist/' + file] = bytes
  }
}
await writeFile(
  join(stage, 'Nearcast-native-' + version + '.zip'),
  zipSync(entries, { level: 8, mtime: new Date(2026, 0, 1) }),
)
console.log(
  'Unified room ' +
    version +
    ', ' +
    Object.keys(entries).length +
    ' files, staged in artifacts/native-0.7',
)
