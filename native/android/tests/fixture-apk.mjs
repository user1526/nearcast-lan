// Produces a one-use APK and signing identity in a new private temporary directory.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync, zipSync } from 'fflate'

export const provider = 'lan.nearcast.fixture.getcontent'
export const focusPackage = 'lan.nearcast.fixture.focus'

export function withProviderApk(bytes, run) {
  return withFixtureApk('provider', provider, 'Picker.java', bytes, run)
}

export function withFocusApk(run) {
  return withFixtureApk('focus', focusPackage, 'Focus.java', null, run)
}

async function withFixtureApk(kind, pkg, source, bytes, run) {
  const src = fileURLToPath(new URL('./' + kind + '-fixture/', import.meta.url))
  const { ANDROID_HOME, ANDROID_SDK_ROOT, NEARCAST_ANDROID_JAR, NEARCAST_BUILD_TOOLS, JAVA_HOME } =
    process.env
  const sdk = ANDROID_HOME || ANDROID_SDK_ROOT
  assert.ok(sdk || (NEARCAST_ANDROID_JAR && NEARCAST_BUILD_TOOLS), '请配置 Android 35 构建工具')
  const api = NEARCAST_ANDROID_JAR || join(sdk, 'platforms/android-35/android.jar')
  const tools = NEARCAST_BUILD_TOOLS || join(sdk, 'build-tools/35.0.0')
  const exe = (name) => name + (process.platform === 'win32' ? '.exe' : '')
  const bin = (name) => (JAVA_HOME ? join(JAVA_HOME, 'bin', exe(name)) : exe(name))
  const version = randomBytes(16).toString('hex')
  const label = 'NC' + version.slice(0, 8)
  const file = label + '.mp4'
  const root = resolve(tmpdir())
  const work = await mkdtemp(join(root, 'nearcast-qa-' + kind + '-'))
  const path = (name) => join(work, name)
  const exec = (cmd, ...args) =>
    execFileSync(cmd, args, { cwd: work, windowsHide: true, stdio: 'inherit', timeout: 60000 })
  try {
    for (const dir of ['classes', 'dex']) await mkdir(path(dir))
    exec(
      bin('javac'),
      '--release',
      '8',
      '-Xlint:-options',
      '-encoding',
      'UTF-8',
      '-cp',
      api,
      '-d',
      path('classes'),
      join(src, source),
    )
    exec(bin('jar'), 'cf', path('fixture.jar'), '-C', path('classes'), '.')
    exec(
      bin('java'),
      '-cp',
      join(tools, 'lib/d8.jar'),
      'com.android.tools.r8.D8',
      '--release',
      '--min-api',
      '29',
      '--lib',
      api,
      '--output',
      path('dex'),
      path('fixture.jar'),
    )
    const manifest = await readFile(join(src, 'AndroidManifest.xml'), 'utf8')
    assert.ok(manifest.includes('package="' + pkg + '"') && !manifest.includes('uses-permission'))
    await writeFile(path('AndroidManifest.xml'), manifest.replace('QA_LABEL', label), { flag: 'wx' })
    exec(
      join(tools, exe('aapt2')),
      'link',
      '-I',
      api,
      '--manifest',
      path('AndroidManifest.xml'),
      '--min-sdk-version',
      '29',
      '--target-sdk-version',
      '35',
      '--version-code',
      '1',
      '--version-name',
      version,
      '-o',
      path('base.apk'),
    )
    const entries = unzipSync(await readFile(path('base.apk')))
    entries['classes.dex'] = await readFile(path('dex/classes.dex'))
    // AssetManager.openFd needs an uncompressed entry. No file lives on shared storage.
    if (bytes) entries['assets/' + file] = bytes
    await writeFile(path('unsigned.apk'), zipSync(entries, { level: 0 }), { flag: 'wx' })
    exec(join(tools, exe('zipalign')), '4', path('unsigned.apk'), path('aligned.apk'))
    const key = path('fixture.p12')
    const apk = path('fixture.apk')
    const signer = (...args) => exec(bin('java'), '-jar', join(tools, 'lib/apksigner.jar'), ...args)
    exec(
      bin('keytool'),
      '-genkeypair',
      '-keystore',
      key,
      '-storetype',
      'PKCS12',
      '-alias',
      'fixture',
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      '2',
      '-dname',
      'CN=Temporary QA Fixture',
      '-storepass',
      'temporary-fixture',
      '-noprompt',
    )
    signer('sign', '--ks', key, '--ks-pass', 'pass:temporary-fixture', '--out', apk, path('aligned.apk'))
    signer('verify', apk)
    await run({ apk, label, file, version })
  } finally {
    assert.equal(dirname(work), root)
    assert.match(basename(work), /^nearcast-qa-(provider|focus)-[0-9A-Za-z]{6}$/)
    await rm(work, { recursive: true, force: true, maxRetries: 3 })
  }
}
