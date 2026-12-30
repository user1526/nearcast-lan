// Read-only APK checks using the same build-tools and Java paths as native/android/build.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const { env, platform } = process
const windows = platform === 'win32'
const sdk =
  env.ANDROID_HOME ||
  env.ANDROID_SDK_ROOT ||
  (windows
    ? join(env.LOCALAPPDATA || homedir(), 'Android', 'Sdk')
    : platform === 'darwin'
      ? join(homedir(), 'Library', 'Android', 'sdk')
      : join(homedir(), 'Android', 'Sdk'))
const tools = env.NEARCAST_BUILD_TOOLS || join(sdk, 'build-tools', '35.0.0')
const exe = (name) => name + (windows ? '.exe' : '')
const java = env.JAVA_HOME ? join(env.JAVA_HOME, 'bin', exe('java')) : exe('java')
const run = (file, ...args) => execFileSync(file, args, { encoding: 'utf8', windowsHide: true })

function badging(file, pkg, version) {
  const output = run(join(tools, exe('aapt2')), 'dump', 'badging', file)
  const identity = output.match(/^package: (.+)$/m)?.[1] ?? ''
  assert.equal(identity.match(/\bname='([^']+)'/)?.[1], pkg, file + ' package')
  assert.equal(identity.match(/\bversionName='([^']+)'/)?.[1], version, file + ' versionName')
  assert.equal(
    identity.match(/\bversionCode='(\d+)'/)?.[1],
    version.split('.')[1],
    file + ' versionCode',
  )
  return output
}

function certificate(file) {
  const output = run(
    java,
    '-jar',
    join(tools, 'lib/apksigner.jar'),
    'verify',
    '--verbose',
    '--print-certs',
    file,
  )
  assert.match(output, /^Verified using v2 scheme .*: true$/m, file + ' v2 signature')
  assert.match(output, /^Verified using v3 scheme .*: true$/m, file + ' v3 signature')
  assert.match(output, /^Number of signers: 1$/m, file + ' signer count')
  const digest = output.match(/^Signer #1 certificate SHA-256 digest: ([a-f0-9]{64})$/im)?.[1]
  assert.ok(digest, file + ' signing certificate SHA-256')
  return digest.toLowerCase()
}

export function verifyAndroid(type, version, apkPath) {
  const tv = type === 'TV'
  const pkg = tv ? 'lan.nearcast.tv' : 'lan.nearcast'
  const activity = tv ? 'lan.nearcast.TvRoomActivity' : 'lan.nearcast.RoomActivity'
  const file = apkPath(version)
  const previous = '0.6.0'
  const baseline = apkPath(previous)
  const output = badging(file, pkg, version)
  assert.match(output, /^(?:minSdkVersion|sdkVersion):'26'$/m, file + ' min SDK')
  assert.match(output, /^targetSdkVersion:'35'$/m, file + ' target SDK')
  assert.equal(output.match(/^launchable-activity: name='([^']+)'/m)?.[1], activity, file + ' launcher')
  // Both manifests query Leanback apps. Only the TV activity may advertise that launcher.
  const leanback = output.match(/^leanback-launchable-activity: name='([^']+)'/m)?.[1]
  assert.equal(leanback, tv ? activity : undefined, file + ' Leanback launcher')
  if (tv) assert.match(output, /^ *uses-feature-not-required: name='android\.software\.leanback'/m, file)
  run(join(tools, exe('zipalign')), '-c', '4', file)
  badging(baseline, pkg, previous)
  assert.equal(certificate(file), certificate(baseline), file + ' certificate differs from ' + previous)
  console.log('OK', pkg, previous, '->', version, 'candidate, manifest, alignment, v2/v3, certificate')
}
