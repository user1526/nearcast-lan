// Reproducible standalone Android build. Requires JDK 17+, Android 35 and the project's npm dependencies.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile, readdir, copyFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, delimiter, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync, zipSync } from 'fflate'

const root = fileURLToPath(new URL('../../', import.meta.url))
const android = join(root, 'native', 'android')
const local = join(root, '.local', 'android')
const main = join(android, 'app', 'src', 'main')
const television = join(android, 'app', 'src', 'tv')
const { env } = process
const { version: current } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const version = env.NEARCAST_NATIVE_VERSION || current
if (!/^\d+\.\d+\.\d+$/.test(version) || !['0.4.0', '0.5.0', '0.6.0', '0.7.0', current].includes(version))
  throw new Error('不支持的 Android 客户端版本')
const preview = version !== '0.4.0'
const stage = 'artifacts/native-' + version.split('.').slice(0, 2).join('.')
const bundled = join(root, preview ? stage + '/dist' : 'dist')
// Keep rebuilds separate from both the archived originals and the current release.
const candidate = version !== current || env.NEARCAST_QA_CANDIDATE === '1'
const output = join(root, candidate ? stage + '/candidate' : 'release')
const assets = [
  'index.html',
  'app.js',
  'app.css',
  'mark.svg',
  'receiver-processor.js',
  'live-processor.js',
]
for (const asset of assets) {
  if (!existsSync(join(bundled, asset))) throw new Error('请先生成对应版本的原生页面 ' + asset)
}
const windows = process.platform === 'win32'
const sdk =
  env.ANDROID_HOME ||
  env.ANDROID_SDK_ROOT ||
  (windows
    ? join(env.LOCALAPPDATA, 'Android', 'Sdk')
    : process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Android', 'sdk')
      : join(homedir(), 'Android', 'Sdk'))
const bt = env.NEARCAST_BUILD_TOOLS || join(sdk, 'build-tools', '35.0.0')
const api = env.NEARCAST_ANDROID_JAR || join(sdk, 'platforms', 'android-35', 'android.jar')
const deps = env.NEARCAST_JARS || join(local, 'jars')
const exe = (name) => name + (windows ? '.exe' : '')
const bin = (tool) => (env.JAVA_HOME ? join(env.JAVA_HOME, 'bin', exe(tool)) : exe(tool))
const targets = process.argv.slice(2)
if (targets.some((t) => !['phone', 'tv'].includes(t)))
  throw new Error('用法 node native/android/build.mjs [phone] [tv]')
if (!existsSync(api) || !existsSync(join(bt, exe('aapt2'))))
  throw new Error('请配置 ANDROID_HOME 并安装 Android 35 和 build-tools 35.0.0')
function run(file, ...args) {
  execFileSync(file, args, { stdio: 'inherit', windowsHide: true, cwd: android })
}
const digest = (b) => createHash('sha256').update(b).digest('hex')
const dependencies = [
  [
    'com/squareup/okhttp3/okhttp/4.12.0/okhttp-4.12.0.jar',
    'b1050081b14bb7a3a7e55a4d3ef01b5dcfabc453b4573a4fc019767191d5f4e0',
  ],
  [
    'com/squareup/okio/okio-jvm/3.6.0/okio-jvm-3.6.0.jar',
    '67543f0736fc422ae927ed0e504b98bc5e269fda0d3500579337cb713da28412',
  ],
  [
    'org/jetbrains/kotlin/kotlin-stdlib/1.9.25/kotlin-stdlib-1.9.25.jar',
    'f9cdcdbff1f5de85380ae526977e683726c2aa42db1ed6e6e50ae89e496e95fd',
  ],
  [
    'org/jetbrains/annotations/13.0/annotations-13.0.jar',
    'ace2a10dc8e2d5fd34925ecac03e4988b2c0f851650c94b8cef49ba1bd111478',
  ],
]
const jars = []
for (const dir of [local, deps, output]) await mkdir(dir, { recursive: true, mode: 0o700 })
for (const [part, hash] of dependencies) {
  const path = join(deps, part.split('/').at(-1))
  if (!existsSync(path)) {
    const response = await fetch('https://repo.maven.apache.org/maven2/' + part)
    if (!response.ok) throw new Error('依赖下载失败 ' + part)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (digest(bytes) !== hash) throw new Error('依赖校验失败 ' + part)
    await writeFile(path, bytes, { flag: 'wx' })
  }
  if (digest(await readFile(path)) !== hash) throw new Error('本机依赖校验失败 ' + part)
  jars.push(path)
}
// A developer-supplied signing identity must already exist. Never create or replace it.
const development = !env.NEARCAST_KEYSTORE
const key = development ? join(local, 'debug.keystore') : resolve(env.NEARCAST_KEYSTORE)
const alias = development ? 'nearcast' : env.NEARCAST_KEY_ALIAS
if (!development && (!existsSync(key) || !alias || !env.NEARCAST_KEYSTORE_PASSWORD))
  throw new Error('请检查签名配置')
if (development && !existsSync(key)) {
  run(
    bin('keytool'),
    '-genkeypair',
    '-keystore',
    key,
    '-alias',
    alias,
    '-keyalg',
    'RSA',
    '-keysize',
    '3072',
    '-validity',
    '3650',
    '-dname',
    'CN=Nearcast Local Debug',
    '-storepass',
    'android',
    '-keypass',
    'android',
    '-noprompt',
  )
}
const secret = development
  ? ['--ks-pass', 'pass:android']
  : [
      '--ks-pass',
      'env:NEARCAST_KEYSTORE_PASSWORD',
      ...(env.NEARCAST_KEY_PASSWORD ? ['--key-pass', 'env:NEARCAST_KEY_PASSWORD'] : []),
    ]
const sources = async (dir) =>
  (await readdir(dir, { recursive: true }))
    .filter((f) => f.endsWith('.java'))
    .sort()
    .map((f) => join(dir, f))
async function build(tv) {
  const work = await mkdtemp(join(local, 'work-'))
  const file = (name) => join(work, name)
  try {
    const aapt = join(bt, exe('aapt2')),
      align = join(bt, exe('zipalign'))
    const flavor = tv ? 'TV' : 'Android'
    for (const folder of ['gen', 'classes', 'dex']) await mkdir(file(folder))
    run(
      bin('java'),
      '-Dfile.encoding=UTF-8',
      join(android, 'tools', 'MergeManifest.java'),
      join(main, 'AndroidManifest.xml'),
      file('AndroidManifest.xml'),
      ...(tv ? [join(television, 'AndroidManifest.xml')] : []),
    )
    run(aapt, 'compile', '--dir', join(main, 'res'), '-o', file('base.zip'))
    if (tv) run(aapt, 'compile', '--dir', join(television, 'res'), '-o', file('tv.zip'))
    run(
      aapt,
      'link',
      '-I',
      api,
      '--manifest',
      file('AndroidManifest.xml'),
      '--min-sdk-version',
      '26',
      '--target-sdk-version',
      '35',
      '--version-code',
      version.split('.')[1],
      '--version-name',
      version,
      '--java',
      file('gen'),
      '-A',
      join(main, 'assets'),
      '-o',
      file('base.apk'),
      file('base.zip'),
      ...(tv
        ? ['--rename-manifest-package', 'lan.nearcast.tv', '--auto-add-overlay', '-R', file('tv.zip')]
        : []),
    )
    run(
      bin('javac'),
      '-encoding',
      'UTF-8',
      '--release',
      '8',
      '-Xlint:-options',
      '-cp',
      [api, ...jars].join(delimiter),
      '-d',
      file('classes'),
      ...(await sources(file('gen'))),
      ...(await sources(join(main, 'java'))),
      ...(tv ? await sources(join(television, 'java')) : []),
    )
    const activity = tv ? 'TvRoomActivity' : 'RoomActivity'
    for (const name of [
      activity,
      'RoomActivity',
      'MainActivity',
      'RoomPlaybackService',
      'ProjectionService',
    ]) {
      if (!existsSync(file('classes/lan/nearcast/' + name + '.class'))) throw new Error('未编译 ' + name)
    }
    run(bin('jar'), 'cf', file('app.jar'), '-C', file('classes'), '.')
    if (!['0.4.0', '0.5.0'].includes(version) && env.NEARCAST_VERIFY_ANDROID === '1') {
      // JVM-only assertions live in a separate directory. No tests or host
      // replacements for Android's org.json should ever be shipped in DEX.
      const json = join(deps, 'json-20250517.jar')
      if (
        digest(await readFile(json)) !==
        '3ea61b2a06e31edf1c91134fe9106b0ebb16628be169f3db75bc7a2b06b45796'
      )
        throw new Error('本机测试依赖校验失败 json-20250517.jar')
      const classpath = [file('classes'), json, ...jars, api]
      const checks = ['CinemaPickerChecks', 'LiveAudienceChecks', 'MonitorChecks']
      await mkdir(file('checks'))
      run(
        bin('javac'),
        '-encoding',
        'UTF-8',
        '--release',
        '8',
        '-Xlint:-options',
        '-cp',
        classpath.join(delimiter),
        '-d',
        file('checks'),
        ...checks.map((name) => join(android, 'tests', name + '.java')),
      )
      for (const name of checks) {
        run(
          bin('java'),
          '-Djava.awt.headless=true',
          '-cp',
          [file('checks'), ...classpath].join(delimiter),
          'lan.nearcast.' + name,
        )
        console.log('PASS ' + flavor + ' ' + name)
      }
    }
    run(
      bin('java'),
      '-cp',
      join(bt, 'lib', 'd8.jar'),
      'com.android.tools.r8.D8',
      '--release',
      '--min-api',
      '26',
      '--lib',
      api,
      '--output',
      file('dex'),
      file('app.jar'),
      ...jars,
    )
    const entries = unzipSync(await readFile(file('base.apk')))
    // Add just the six signed entry points, with ZIP separators independent of the host OS.
    // A distribution folder can itself contain executable installers.
    for (const asset of assets) entries['assets/room/' + asset] = await readFile(join(bundled, asset))
    for (const name of await readdir(file('dex')))
      if (/^classes\d*\.dex$/.test(name)) entries[name] = await readFile(join(file('dex'), name))
    if (!entries['classes.dex']) throw new Error('未生成 DEX')
    // Android 11+ requires an uncompressed, aligned resources.arsc.
    entries['resources.arsc'] = [entries['resources.arsc'], { level: 0 }]
    await writeFile(file('unsigned.apk'), zipSync(entries, { level: 8 }))
    run(align, '-f', '4', file('unsigned.apk'), file('aligned.apk'))
    const sign = (...args) => run(bin('java'), '-jar', join(bt, 'lib', 'apksigner.jar'), ...args)
    sign(
      'sign',
      '--ks',
      key,
      '--ks-key-alias',
      alias,
      ...secret,
      '--out',
      file('app.apk'),
      file('aligned.apk'),
    )
    sign('verify', '--verbose', '--print-certs', file('app.apk'))
    run(align, '-c', '4', file('app.apk'))
    const packaged = unzipSync(await readFile(file('app.apk')))
    for (const asset of assets) {
      const data = packaged['assets/room/' + asset]
      if (!data || digest(data) !== digest(await readFile(join(bundled, asset))))
        throw new Error('APK 页面校验失败 ' + asset)
    }
    const badging = execFileSync(aapt, ['dump', 'badging', file('app.apk')], {
      encoding: 'utf8',
      windowsHide: true,
    })
    const pkg = tv ? 'lan.nearcast.tv' : 'lan.nearcast'
    if (
      !badging.includes("package: name='" + pkg + "'") ||
      !badging.includes("launchable-activity: name='lan.nearcast." + activity + "'") ||
      !/(?:minSdkVersion|sdkVersion):'26'/.test(badging) ||
      !badging.includes("targetSdkVersion:'35'")
    )
      throw new Error('安装入口或 SDK 配置不正确\\n' + badging.slice(0, 2200))
    const target = join(output, 'Nearcast-' + flavor + '-' + version + '.apk')
    await copyFile(file('app.apk'), target)
    console.log(
      flavor,
      development ? '本地开发签名' : '指定签名',
      pkg,
      activity,
      digest(await readFile(target)),
      target,
    )
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
if (!targets.length || targets.includes('phone')) await build(false)
if (!targets.length || targets.includes('tv')) await build(true)
