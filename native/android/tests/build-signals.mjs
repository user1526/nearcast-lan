// Test-only apps with independent Android UIDs. No network permissions and no device access.
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipSync, unzipSync } from 'fflate'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
const tests = fileURLToPath(new URL('./', import.meta.url))
const local = join(tests, '../../../.local/android')
const { ANDROID_HOME, ANDROID_SDK_ROOT, NEARCAST_ANDROID_JAR, NEARCAST_BUILD_TOOLS, JAVA_HOME } =
  process.env
const sdk = ANDROID_HOME || ANDROID_SDK_ROOT
assert.ok(sdk || (NEARCAST_ANDROID_JAR && NEARCAST_BUILD_TOOLS), '请配置 ANDROID_HOME')
const api = NEARCAST_ANDROID_JAR || join(sdk, 'platforms/android-35/android.jar')
const bt = NEARCAST_BUILD_TOOLS || join(sdk, 'build-tools/35.0.0')
const exe = (name) => name + (process.platform === 'win32' ? '.exe' : '')
const bin = (name) => (JAVA_HOME ? join(JAVA_HOME, 'bin', exe(name)) : exe(name))
const runner = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit', windowsHide: true })
const java = (...args) => runner(bin('java'), ...args)
const key = join(local, 'debug.keystore')
assert.ok(existsSync(key), '请先进行一次开发签名构建。测试应用只使用本地测试密钥。')
const work = await mkdtemp(join(local, 'signal-'))
const path = (file) => join(work, file)
try {
  for (const dir of ['classes', 'dex']) await mkdir(path(dir))
  runner(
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
    join(tests, 'SignalActivity.java'),
  )
  runner(bin('jar'), 'cf', path('signal.jar'), '-C', path('classes'), '.')
  java(
    '-cp',
    join(bt, 'lib/d8.jar'),
    'com.android.tools.r8.D8',
    '--release',
    '--min-api',
    '29',
    '--lib',
    api,
    '--output',
    path('dex'),
    path('signal.jar'),
  )
  for (const color of ['green', 'blue']) {
    await writeFile(
      path('AndroidManifest.xml'),
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="lan.nearcast.fixture.${color}">
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />
    <application android:allowAudioPlaybackCapture="true" android:allowBackup="false"
        android:theme="@android:style/Theme.Material.Light.NoActionBar" android:label="NC-${color}">
        <service android:name="lan.nearcast.fixture.SignalActivity$Background"
            android:foregroundServiceType="mediaPlayback" android:exported="false" />
        <activity android:name="lan.nearcast.fixture.SignalActivity" android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN"/>
                <category android:name="android.intent.category.LAUNCHER"/>
            </intent-filter>
        </activity>
    </application>
</manifest>`,
    )
    runner(
      join(bt, exe('aapt2')),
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
      '1',
      '-o',
      path('base.apk'),
    )
    const entries = unzipSync(await readFile(path('base.apk')))
    entries['classes.dex'] = await readFile(path('dex/classes.dex'))
    await writeFile(path('unsigned.apk'), zipSync(entries, { level: 0 }))
    runner(join(bt, exe('zipalign')), '-f', '4', path('unsigned.apk'), path('aligned.apk'))
    const sign = (...args) => java('-jar', join(bt, 'lib/apksigner.jar'), ...args)
    const out = join(local, 'fixture-' + color + '.apk')
    sign(
      'sign',
      '--ks',
      key,
      '--ks-key-alias',
      'nearcast',
      '--ks-pass',
      'pass:android',
      '--out',
      out,
      path('aligned.apk'),
    )
    sign('verify', out)
    console.log('PASS · NC-' + color)
  }
} finally {
  await rm(work, { recursive: true, force: true })
}
