// A normal macOS build uses Apple's SDK. For the Windows build, Zig's Darwin
// C library declarations and a short list of stable, public Cocoa symbols are
// sufficient. No SDK files, framework code or linker stubs ship with the app.
import { mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const src = fileURLToPath(new URL('./', import.meta.url))
const build = join(src, '../../artifacts/native-0.7/mac-build')
const tools = join(src, '../../artifacts/native-tools/mac-node')
const zig = join(tools, 'zig-x86_64-windows-0.14.1/zig.exe')
await mkdir(build, { recursive: true })
const env = {
  ...process.env,
  ZIG_GLOBAL_CACHE_DIR: join(tools, 'zig-cache'),
  ZIG_LOCAL_CACHE_DIR: join(tools, 'zig-local-cache'),
}
const run = (tool, args) => execFileSync(tool, args, { cwd: build, stdio: 'inherit', env })
if (process.argv.includes('--check')) {
  const windows = process.platform === 'win32'
  const output = join(build, windows ? 'tap-tests.exe' : 'tap-tests')
  run(windows ? zig : '/usr/bin/xcrun', [
    windows ? 'cc' : 'clang',
    '-Wall',
    '-Werror',
    '-O1',
    '-UNDEBUG',
    join(src, 'tap-tests.c'),
    '-o',
    output,
  ])
  run(output, [])
}
const symbols = {
  Foundation: [
    '_NSHomeDirectory',
    '_NSClassFromString',
    '_OBJC_CLASS_$_NSUUID',
    '_OBJC_CLASS_$_NSNumber',
    '_OBJC_CLASS_$_NSArray',
    '_OBJC_CLASS_$_NSDictionary',
    '_OBJC_CLASS_$_NSData',
    '_OBJC_CLASS_$_NSJSONSerialization',
    '_OBJC_CLASS_$_NSURL',
    '_OBJC_CLASS_$_NSObject',
    '_OBJC_METACLASS_$_NSObject',
    '_OBJC_CLASS_$_NSString',
    '_OBJC_CLASS_$_NSBundle',
    '_OBJC_CLASS_$_NSTimer',
    '_OBJC_CLASS_$_NSRunLoop',
    '_NSRunLoopCommonModes',
  ],
  CoreFoundation: ['___CFConstantStringClassReference', '_CFGetTypeID', '_CFBooleanGetTypeID'],
  Security: [
    '_SecItemCopyMatching',
    '_SecItemAdd',
    '_SecItemUpdate',
    '_SecItemDelete',
    '_kSecClass',
    '_kSecClassGenericPassword',
    '_kSecAttrAccount',
    '_kSecAttrService',
    '_kSecReturnData',
    '_kSecValueData',
  ],
  AppKit: [
    'NSAlert',
    'NSApplication',
    'NSButton',
    'NSColor',
    'NSFont',
    'NSImageView',
    'NSMenu',
    'NSPopUpButton',
    'NSTextField',
    'NSWindow',
    'NSRunningApplication',
    'NSWorkspace',
  ].map((name) => '_OBJC_CLASS_$_' + name),
  objc: [
    '__objc_empty_cache',
    '_objc_alloc',
    '_objc_alloc_init',
    '_objc_autoreleasePoolPop',
    '_objc_autoreleasePoolPush',
    '_objc_msgSend',
    '_objc_release',
    '_objc_retain',
    '_objc_retainAutoreleasedReturnValue',
    '_objc_retainAutoreleaseReturnValue',
    '_objc_unsafeClaimAutoreleasedReturnValue',
    '_objc_storeStrong',
    '_objc_retainAutorelease',
    '_objc_opt_new',
    '_objc_opt_class',
    '_objc_opt_isKindOfClass',
    '_objc_opt_respondsToSelector',
    '_objc_autoreleaseReturnValue',
  ],
}
for (const [name, list] of Object.entries(symbols)) {
  const path =
    name === 'objc'
      ? '/usr/lib/libobjc.A.dylib'
      : '/System/Library/Frameworks/' +
        name +
        '.framework/Versions/' +
        (name === 'CoreFoundation' || name === 'Security' ? 'A' : 'C') +
        '/' +
        name
  const tbd = [
    '--- !tapi-tbd',
    'tbd-version: 4',
    'targets: [ x86_64-macos, arm64-macos ]',
    'install-name: ' + path,
    'exports:',
    '  - targets: [ x86_64-macos, arm64-macos ]',
    '    symbols: [ ' + list.join(', ') + ' ]',
    '...',
    '',
  ].join('\n')
  await writeFile(join(build, 'lib' + name + '.tbd'), tbd)
}
for (const arch of ['arm64', 'x64']) {
  const mac = process.platform === 'darwin'
  const cpu = arch === 'x64' ? 'x86_64' : mac ? 'arm64' : 'aarch64'
  const target = mac
    ? [
        'clang',
        '-arch',
        cpu,
        '-mmacosx-version-min=13.5',
        '-framework',
        'Cocoa',
        '-framework',
        'Security',
      ]
    : [
        'cc',
        '-target',
        cpu + '-macos.13.5',
        '-DNEARCAST_CROSS',
        '-L.',
        '-lFoundation',
        '-lCoreFoundation',
        '-lSecurity',
        '-lAppKit',
        '-lobjc',
      ]
  run(mac ? '/usr/bin/xcrun' : zig, [
    ...target,
    '-fobjc-arc',
    '-Oz',
    '-Wall',
    '-Wno-undeclared-selector',
    join(src, 'Nearcast.m'),
    join(src, 'keychain.m'),
    join(src, 'tap.m'),
    '-o',
    'Nearcast-' + arch,
  ])
}
