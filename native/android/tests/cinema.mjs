// Offline JVM checks. HTTP is intercepted before any socket, DNS lookup or real SSDP discovery.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const app = join(root, 'native/android/app/src/main/java/lan/nearcast')
const tools = join(root, 'artifacts/native-tools/jars')
const jars = process.env.NEARCAST_JARS || (existsSync(tools) ? tools : join(root, '.local/android/jars'))
const deps = ['okhttp-4.12.0', 'okio-jvm-3.6.0', 'kotlin-stdlib-1.9.25', 'annotations-13.0'].map((jar) =>
  join(jars, jar + '.jar'),
)
const bin = (name) => (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', name) : name)
const work = await mkdtemp(join(tmpdir(), 'nearcast-cinema-'))
const run = (name, args) => execFileSync(bin(name), args, { stdio: 'inherit', windowsHide: true })
try {
  run('javac', [
    '-encoding',
    'UTF-8',
    '--release',
    '8',
    '-Xlint:-options',
    '-cp',
    deps.join(delimiter),
    '-d',
    work,
    ...[
      'RoomAddress',
      'CinemaPcm',
      'CinemaTimeline',
      'CinemaReads',
      'CinemaRange',
      'CinemaDirectory',
      'CinemaNetwork',
      'PcmMixer',
      'PlaybackInputs',
      'CaptureSignal',
    ].map((name) => join(app, name + '.java')),
    join(root, 'native/android/tests/CinemaChecks.java'),
    join(root, 'native/android/tests/CinemaPcmBulkChecks.java'),
    join(root, 'native/android/tests/PlaybackInputsChecks.java'),
    join(root, 'native/android/tests/CaptureSignalChecks.java'),
  ])
  run('java', ['-cp', [work, ...deps].join(delimiter), 'lan.nearcast.CinemaChecks'])
  run('java', ['-cp', [work, ...deps].join(delimiter), 'lan.nearcast.CinemaPcmBulkChecks'])
  run('java', ['-cp', [work, ...deps].join(delimiter), 'lan.nearcast.PlaybackInputsChecks'])
  run('java', ['-cp', [work, ...deps].join(delimiter), 'lan.nearcast.CaptureSignalChecks'])
} finally {
  await rm(work, { recursive: true, force: true })
}
