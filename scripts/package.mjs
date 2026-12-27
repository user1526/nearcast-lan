import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile, chmod } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { zipSync } from 'fflate'
import { buildClient } from './build.mjs'

const meta = JSON.parse(await readFile('package.json', 'utf8'))
const client = await buildClient()
const server = await build({
  entryPoints: ['server/main.ts'],
  target: 'node24',
  platform: 'node',
  bundle: true,
  format: 'esm',
  outfile: 'host.mjs',
  write: false,
  metafile: true,
  minify: false,
  legalComments: 'eof',
  banner: {
    js: "import {createRequire as createNodeRequire} from 'node:module';const require=createNodeRequire(import.meta.url);",
  },
  define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
})
const root = 'release/Nearcast'
const archive = {}
const names = new Set()
const launchers = [
  '启动邻享.command',
  '启动邻享-HTTP.command',
  'Start-Nearcast.cmd',
  'Start-Nearcast.sh',
  'Start-Nearcast-HTTP.cmd',
  'Start-Nearcast-HTTP.sh',
  '使用说明.txt',
]
function archiveEntry(data, executable) {
  const mode = executable ? 0o100755 : 0o100644
  return [data, { os: 3, attrs: mode * 65536 }]
}
async function add(file, content, executable = false) {
  const fullPath = join(root, file)
  await mkdir(dirname(fullPath), { recursive: true })
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content)
  await writeFile(fullPath, data)
  if (executable) await chmod(fullPath, 0o755)
  archive['Nearcast/' + file] = archiveEntry(data, executable)
}
// Explicit allowlist. Never include configuration, certificates, tests, screenshots, or a previous build's leftovers.
for (const file of ['index.html', 'app.js', 'app.css', 'mark.svg', 'live-processor.js'])
  await add('dist/' + file, await readFile('dist/' + file))
await add('app/host.mjs', server.outputFiles[0].contents)
for (const file of launchers) {
  let content = await readFile('scripts/launchers/' + file, 'utf8')
  if (file.endsWith('.cmd')) content = content.replace(/\r?\n/g, '\r\n')
  await add(file, content, file.endsWith('.command') || file.endsWith('.sh'))
}
await add(
  'package.json',
  JSON.stringify(
    {
      name: meta.name,
      private: true,
      version: meta.version,
      engines: meta.engines,
      scripts: {
        start: 'node app/host.mjs',
        lan: 'node app/host.mjs --lan --local-https',
        'lan:http': 'node app/host.mjs --lan',
        'lan:https': 'node app/host.mjs --lan --local-https',
      },
    },
    null,
    2,
  ) + '\n',
)
for (const bundle of [client, server]) {
  for (const output of Object.values(bundle.metafile.outputs)) {
    for (const [file, stats] of Object.entries(output.inputs)) {
      const dep = file.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)\//)?.[1]
      if (dep && stats.bytesInOutput > 0) names.add(dep)
    }
  }
}
let licenses = 'Nearcast ' + meta.version + ' — third-party licenses\n'
for (const name of [...names].sort()) {
  const folder = 'node_modules/' + name
  const { version } = JSON.parse(await readFile(folder + '/package.json', 'utf8'))
  const file = (await readdir(folder)).find((value) => /^license(?:\.txt|\.md)?$/i.test(value))
  if (!file) throw new Error('Missing license for ' + name)
  licenses +=
    '\n----- ' +
    name +
    ' ' +
    version +
    ' -----\n\n' +
    (await readFile(join(folder, file), 'utf8')) +
    '\n'
}
await add('THIRD-PARTY-NOTICES.txt', licenses)
const zip = zipSync(archive, { level: 8 })
const target = 'release/Nearcast-' + meta.version + '.zip'
await writeFile(target, zip)
console.log(
  '离线运行包 ' +
    target +
    ' · ' +
    Object.keys(archive).length +
    ' 个文件 · ' +
    Math.round(zip.length / 1024) +
    ' KiB',
)

// Keep the baseline Node distribution reproducible without an Android SDK.
const apk = 'release/Nearcast-Android-' + meta.version + '.apk'
const releases = [target]
if (existsSync(apk)) {
  const bytes = await readFile(apk)
  await add('dist/nearcast-android.apk', bytes)
  const mobile = 'release/Nearcast-mobile-' + meta.version + '.zip'
  await writeFile(mobile, zipSync(archive, { level: 8 }))
  releases.push(apk, mobile)
  console.log('含 Android 发送端的离线运行包 ' + mobile)
}

// Keep the editable project separate. Avoid including test artifacts, caches and local credentials.
const source = {}
const paths = [
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  '.nvmrc',
  '.prettierrc.json',
  'README.md',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
]
for (const folder of ['client', 'server', 'shared', 'public', 'docs', 'scripts', 'tests', 'native']) {
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = relative(process.cwd(), join(entry.parentPath, entry.name)).split(sep).join('/')
    if (
      file
        .split('/')
        .some(
          (part) =>
            part.startsWith('.') ||
            ['node_modules', 'build', 'xcuserdata', 'DerivedData', 'outputs'].includes(part),
        )
    )
      continue
    if (
      /\.(?:tsx?|css|mjs|md|svg|html)$/.test(file) ||
      file === 'public/live-processor.js' ||
      (/^native\/android\//.test(file) && /\.(java|xml|gradle|sh)$/.test(file)) ||
      file === 'native/android/app/src/main/assets/THIRD-PARTY-NOTICES.txt' ||
      (/^native\/ios\//.test(file) &&
        /\.(swift|pbxproj|xcconfig|plist|entitlements|xcscheme)$/.test(file)) ||
      file === 'docs/first-https.png' ||
      file === 'docs/preview.png' ||
      file === 'docs/playlist.png' ||
      file === 'docs/viewer-timing.png' ||
      launchers.some((name) => file === 'scripts/launchers/' + name)
    )
      paths.push(file)
  }
}
for (const file of paths.sort()) {
  source['Nearcast-source/' + file] = archiveEntry(await readFile(file), /\.(?:sh|command)$/.test(file))
}
// Standalone editable Xcode targets, without local team data, developer keys or Node test fixtures.
const ios = {}
for (const file of paths) {
  if (
    (file.startsWith('native/ios/') && !file.startsWith('native/ios/Tests/')) ||
    file === 'docs/ios.md'
  ) {
    ios['Nearcast-iOS/' + file] = source['Nearcast-source/' + file]
  }
}
const iosTarget = 'release/Nearcast-iOS-' + meta.version + '.zip'
await writeFile(iosTarget, zipSync(ios, { level: 8 }))
console.log('iOS 发送端 Xcode 工程 ' + iosTarget)
const sourceZip = zipSync(source, { level: 8 })
const sourceTarget = 'release/Nearcast-source-' + meta.version + '.zip'
await writeFile(sourceTarget, sourceZip)
console.log(
  '项目源码包 ' +
    sourceTarget +
    ' · ' +
    paths.length +
    ' 个文件 · ' +
    Math.round(sourceZip.length / 1024) +
    ' KiB',
)
releases.push(iosTarget, sourceTarget)
const sums = []
for (const name of releases.sort()) {
  const digest = createHash('sha256')
    .update(await readFile(name))
    .digest('hex')
  sums.push(digest + '  ' + name.slice('release/'.length))
}
await writeFile('release/SHA256SUMS-' + meta.version + '.txt', sums.join('\n') + '\n')
