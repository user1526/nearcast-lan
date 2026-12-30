import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile, chmod } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { unzipSync, zipSync } from 'fflate'
import { buildClient } from './build.mjs'
import { checkOutput } from './release-archive.mjs'

export const assets = [
  'index.html',
  'app.js',
  'app.css',
  'mark.svg',
  'live-processor.js',
  'receiver-processor.js',
]
export const launchers = [
  '启动邻享.command',
  '启动邻享-HTTP.command',
  'Start-Nearcast.cmd',
  'Start-Nearcast.sh',
  'Start-Nearcast-HTTP.cmd',
  'Start-Nearcast-HTTP.sh',
  '使用说明.txt',
]

// The suite imports the source allowlist for read-only verification.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await packageProject()

async function packageProject() {
  const meta = JSON.parse(await readFile('package.json', 'utf8'))
  assert.equal(meta.version, '0.7.0', 'Refusing to overwrite a previous release')
  const lock = JSON.parse(await readFile('package-lock.json', 'utf8'))
  assert.equal(lock.version, meta.version)
  assert.equal(lock.packages[''].version, meta.version)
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
  // Leave the previous flat installation, Node runtime and settings intact.
  const root = 'artifacts/native-0.7/web/Nearcast'
  const archive = {}
  const names = new Set()
  const zipOptions = { level: 8, mtime: new Date(2026, 0, 1) }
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
  for (const file of assets) await add('dist/' + file, await readFile('dist/' + file))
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
  const zip = zipSync(archive, zipOptions)
  const target = 'release/Nearcast-' + meta.version + '.zip'
  const webCount = Object.keys(archive).length

  // Keep the baseline Node distribution reproducible without an Android SDK.
  const releases = [target]
  const packages = ['Android', 'TV'].map((flavor) => ({
    flavor,
    apk: 'release/Nearcast-' + flavor + '-' + meta.version + '.apk',
  }))
  const apks = new Map()
  for (const { flavor, apk } of packages) {
    if (!existsSync(apk)) continue
    const bytes = await readFile(apk)
    const embedded = unzipSync(bytes, { filter: (entry) => entry.name.startsWith('assets/room/') })
    for (const asset of assets) {
      const actual = embedded['assets/room/' + asset]
      assert.ok(
        actual && archive['Nearcast/dist/' + asset][0].equals(actual),
        apk + ' contains stale ' + asset + '. Rebuild the room and both APKs first.',
      )
    }
    apks.set(flavor, bytes)
    releases.push(apk)
  }
  if (apks.size === 2) {
    assert.ok(!apks.get('Android').equals(apks.get('TV')), 'Expected separate Android and TV packages')
  }
  await mkdir('release', { recursive: true })
  for (const prefix of ['Nearcast-', 'Nearcast-mobile-', 'Nearcast-source-'])
    await checkOutput('release', prefix + meta.version + '.zip')
  await checkOutput('release', 'SHA256SUMS-' + meta.version + '.txt')
  await writeFile(target, zip)
  console.log(
    '离线运行包 ' + target + ' · ' + webCount + ' 个文件 · ' + Math.round(zip.length / 1024) + ' KiB',
  )
  if (apks.size === 2) {
    for (const [flavor, bytes] of apks)
      await add('dist/nearcast-' + flavor.toLowerCase() + '.apk', bytes)
    const mobile = 'release/Nearcast-mobile-' + meta.version + '.zip'
    await writeFile(mobile, zipSync(archive, zipOptions))
    releases.push(mobile)
    console.log('含手机和电视 APK 的离线运行包 ' + mobile)
  } else {
    console.log('未同时找到本版手机与电视 APK，未生成 mobile 包。以本次校验清单为准。')
  }

  // Keep the editable project separate. Avoid including test artifacts, caches and local credentials.
  const source = {}
  const paths = await sourcePaths(process.cwd())
  for (const file of paths) {
    source['Nearcast-source/' + file] = archiveEntry(
      await readFile(file),
      /\.(?:sh|command)$/.test(file),
    )
  }
  // Keep the existing iOS project in source without publishing a new iOS package.
  const sourceZip = zipSync(source, zipOptions)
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
  releases.push(sourceTarget)
  const sums = []
  for (const name of releases.sort()) {
    const digest = createHash('sha256')
      .update(await readFile(name))
      .digest('hex')
    sums.push(digest + '  ' + name.slice('release/'.length))
  }
  await writeFile('release/SHA256SUMS-' + meta.version + '.txt', sums.join('\n') + '\n')
}

export async function sourcePaths(root) {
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
    for (const entry of await readdir(join(root, folder), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const file = relative(root, join(entry.parentPath, entry.name)).split(sep).join('/')
      if (
        file
          .split('/')
          .some(
            (part) =>
              part.startsWith('.') ||
              ['node_modules', 'build', 'bin', 'obj', 'xcuserdata', 'DerivedData', 'outputs'].includes(
                part,
              ),
          )
      )
        continue
      if (
        /\.(?:tsx?|css|mjs|md|svg|html)$/.test(file) ||
        file === 'public/live-processor.js' ||
        (/^native\/android\//.test(file) && /\.(java|xml|gradle|sh|ps1|png)$/.test(file)) ||
        (/^native\/windows\//.test(file) && /\.(cs|ps1|csproj|manifest|config|ico|cmd)$/.test(file)) ||
        (/^native\/macos\//.test(file) &&
          /\.(c|h|m|mm|js|swift|plist|command|sh|json|png|icns)$/.test(file)) ||
        file === 'native/android/app/src/main/assets/THIRD-PARTY-NOTICES.txt' ||
        (/^native\/ios\//.test(file) &&
          /\.(swift|pbxproj|xcconfig|plist|entitlements|xcscheme)$/.test(file)) ||
        file === 'docs/first-https.png' ||
        file === 'docs/使用说明-0.7.txt' ||
        file === 'docs/windows-home.png' ||
        file === 'docs/windows-outputs.png' ||
        file === 'docs/android-speakers.png' ||
        file === 'docs/tv-speakers.png' ||
        file === 'docs/tv-outputs.png' ||
        file === 'docs/preview.png' ||
        file === 'docs/playlist.png' ||
        file === 'docs/viewer-timing.png' ||
        launchers.some((name) => file === 'scripts/launchers/' + name)
      )
        paths.push(file)
    }
  }
  return paths.sort()
}
