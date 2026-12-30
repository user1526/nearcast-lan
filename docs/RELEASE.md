# 邻享 Nearcast 0.7.0 构建与交付

**整套分发选 `Nearcast-All-0.7.0.zip`。** 只给一台设备安装时，按下表选择对应文件。升级前保存旧房间里的文件并关闭房间，把新版本解压到单独目录。主机与客户端尽量统一用 0.7.0。

[平台下载](RELEASE-0.7.md) · [升级与回退](ROLLBACK.md) · [快速开始](../README.md) · [同播与后台收听](requirements-0.7.md) · [本版验证记录](native-0.7-qa.md) · [0.4.0 发布说明存档](RELEASE-0.4.md)

## 选取文件

下表路径相对项目的 `release/` 目录。整套 ZIP 解压后进入 `Nearcast-0.7.0/`，其中 Windows 单文件版直接放在该目录下。

| 文件                                           | 用途                                                                                                     | 整套 ZIP 内 |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------- |
| `windows-0.7.0/Nearcast-Windows-x64-0.7.0.exe` | [Windows 10/11 x64](windows-native-0.7.md)，内含 Node.js，需 .NET Framework 4.8 和 Edge WebView2 Runtime | 有          |
| `windows-0.7.0/Nearcast-Windows-x64-0.7.0.zip` | 同一客户端的目录版，完整解压后运行 `Nearcast/Nearcast.exe`                                               | 单独提供    |
| `Nearcast-macOS-arm64-0.7.0.zip`               | [苹果 M 系列 Mac](macos-0.7.md)，macOS 13.5 起，解压后打开 Nearcast.app                                  | 有          |
| `Nearcast-macOS-x64-0.7.0.zip`                 | Intel Mac，系统要求相同。两款 Mac 应用都内含 Node.js                                                     | 有          |
| `Nearcast-Android-0.7.0.apk`                   | [安卓手机](android-background-0.7.md)，包名 `lan.nearcast`                                               | 有          |
| `Nearcast-TV-0.7.0.apk`                        | 电视与盒子，包名 `lan.nearcast.tv`，支持遥控器                                                           | 有          |
| `Nearcast-mobile-0.7.0.zip`                    | 网页主机与两款 APK，可从房间下载。主机另装 Node.js 24+                                                   | 有          |
| `Nearcast-0.7.0.zip`                           | 同一网页主机，不带 APK。加入已有房间的浏览器无需安装 Node.js                                             | 单独提供    |
| `Nearcast-source-0.7.0.zip`                    | 可编辑项目、锁文件、测试和文档。保留原有 iOS 工程，本版未提供 IPA                                        | 单独提供    |
| `邻享-0.7.0-使用说明.txt`                      | 连接、音乐同播、锁屏收听与观影操作                                                                       | 有          |
| `Nearcast-AV-check.mp4`                        | 两分钟音画校准片，先检查左右声道，再对齐闪光与短音                                                       | 有          |

Windows 程序未做发行者签名。Mac 应用未做 Developer ID 签名或公证，尚未在 Mac 真机验证启动、授权和出声。手机与电视 APK 使用本地开发签名，需 Android 8.0+ 和兼容的 WebView。覆盖安装还需包名与签名证书一致。不要为安装而停用系统防护。

## 核对交付文件

从可信渠道取得对应的 SHA-256 清单。只拿到整套 ZIP 时，先比对外部清单中的 ZIP 摘要，解压后再用内部清单检查 8 份文件。

| 清单                                          | 核对范围                                                        |
| --------------------------------------------- | --------------------------------------------------------------- |
| `SHA256SUMS-all-0.7.0.txt`                    | 上表 11 份文件及整套 ZIP，共 12 项                              |
| 整套 ZIP 内的 `Nearcast-0.7.0/SHA256SUMS.txt` | 上表标为「有」的 8 份文件                                       |
| `SHA256SUMS-0.7.0.txt`                        | 网页包、源码包及已找到的 APK。两款 APK 齐备时还包括 mobile 包   |
| `windows-0.7.0/SHA256SUMS-Windows-0.7.0.txt`  | Windows 单文件 EXE、目录 ZIP 和解压后的 `Nearcast/Nearcast.exe` |
| `SHA256SUMS-native-0.7.0.txt`                 | Windows EXE、Windows ZIP 和两款独立 APK，不含 Mac               |

在 `release/` 中用 PowerShell 计算所选文件的摘要，与清单中相应行的 64 个十六进制字符逐一核对，大小写可忽略。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\Nearcast-All-0.7.0.zip
Get-FileHash -Algorithm SHA256 -LiteralPath .\windows-0.7.0\Nearcast-Windows-x64-0.7.0.exe
```

拿到整套 ZIP 的内部文件后，在解压出的 `Nearcast-0.7.0/` 中，macOS 执行 `shasum -a 256 -c SHA256SUMS.txt`，Linux 执行 `sha256sum -c SHA256SUMS.txt`。摘要不符时停止使用，重新取得可信副本。加入房间时仍需另行[核对主机证书](HTTPS.md)。

## 从源码构建

以下命令都在包含 `package.json` 的项目根目录执行。使用 Node.js 24 和 npm，先运行 `npm ci` 与 `npm run check`。检查各步退出码，失败时停止并排查，避免后续步骤拾取旧产物。`release/` 留给发布文件。运行软件时请另选目录，避免生成本地身份、证书和设备授权记录。

### 只生成网页与源码包

```sh
npm run package
npm run test:package
npm run test:source
```

无需 Android SDK。打包脚本读取 `release/` 内同版本 APK，校对其内嵌页面，手机和电视齐备才生成 mobile 包。若页面过期，先按下一节重建房间与两款 APK。只做纯网页构建时可用独立的干净源码目录。以本次生成的清单为准。

`test:source` 在独立临时目录按锁文件安装依赖、检查格式、编译测试、重建网页包和源码包，并比对包内文件。如需覆盖更多浏览器场景可运行 `npm run test:source -- --full`，需本机浏览器及测试环境。

### 构建全套 0.7.0

以下按 Windows x64 与 PowerShell 举例。本次操作会更新对应的 0.7.0 文件。先固定原生目标版本，避免终端中残留的旧版本设置影响输出。网页包、源码包和原生包分别生成，最后统一校验。

**1. 生成房间与 APK。** 配好 JDK 17+、Android SDK Platform 35 和 Build Tools 35.0.0。首次构建会取得并核对依赖。保留原有签名密钥，切勿将 `.local/` 或密钥文件打包。下面先生成两款候选 APK，确认构建通过后把同一批文件复制到发布目录，保留候选供后续比对。

```powershell
$env:NEARCAST_NATIVE_VERSION = '0.7.0'
npm run build:room
$env:NEARCAST_QA_CANDIDATE = '1'
npm run build:android
if ($LASTEXITCODE) { throw 'Android build failed' }
Remove-Item Env:NEARCAST_QA_CANDIDATE
New-Item -ItemType Directory -Force -Path .\release | Out-Null
foreach ($kind in 'Android', 'TV') {
  $file = "Nearcast-$kind-0.7.0.apk"
  Copy-Item -LiteralPath ".\artifacts\native-0.7\candidate\$file" -Destination ".\release\$file" -ErrorAction Stop
}
npm run build:room -- --embed-apks
```

第二次生成的 `artifacts/native-0.7/Nearcast-native-0.7.0.zip` 含两款 APK。改动网页资源后须从第一步重新开始，避免新旧房间混用。

**2. 构建 Windows 客户端。** 准备 .NET SDK 6+、.NET Framework 4.8 和 Microsoft.Web.WebView2 SDK 1.0.4314.35。[构建脚本](../native/windows/build.ps1)默认从 `artifacts/native-tools/windows-node/` 读取 x64 Node.js 24+ 的 `node.exe` 与 `NODE-LICENSE.txt`。干净源码目录可用 `-NodeDirectory` 指向含这两个文件的目录，用 `-WebView2Sdk` 指定 SDK 位置。

```powershell
pwsh -NoProfile -File .\native\windows\build.ps1 -Publish
pwsh -NoProfile -File .\native\windows\test.ps1 -Published
node scripts/native-verify.mjs --write
```

`-Publish` 在本地生成 `release/windows-0.7.0/`。测试会核对两层 EXE、ZIP、网页资源和 APK，并启动隔离自检。`--write` 在校验通过后写入四项原生清单。若工作区在 `release-archive/` 按版本保留 0.3 至 0.6 的历史交付物，可再运行 `node scripts/native-verify.mjs --android --baseline`，检查旧版清单、候选与交付 APK、安装入口、对齐及签名证书是否延续自 0.6.0。源码包不含这些历史交付物。

**3. 构建双架构 Mac 包。** [准备脚本](../native/macos/prepare.mjs)用 curl 和 tar 取得并校验两种架构的 Node.js 24.24.0，Windows 上另取 Zig 0.14.1。Mac 本机编译使用 Xcode 命令行工具。产物暂存在 `artifacts/native-0.7/mac-release/`。

```sh
node native/macos/prepare.mjs
node native/macos/compile.mjs --check
npm run build:mac
npm run test:mac
```

这些检查包括 Mach-O 架构和可执行文件完整性、归档内容与权限、房间管理及 Chrome 测试。系统权限、扬声器输出和 Gatekeeper 行为仍需在目标 Mac 验证。

**4. 汇总并复核。** 先确认 `release/Nearcast-AV-check.mp4` 已从[发布附件](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-AV-check.mp4)或可信的历史交付物取得。脚本会校验该片的固定摘要，源码包不附带视频。

```sh
npm run package
npm run test:package
npm run test:package-mobile
npm run test:source
npm run package:suite
npm run test:suite
npm run release:check
```

`package:suite` 校验源码与工作区、网页与原生房间、两款 APK、Windows 嵌入资源及双架构 Mac 暂存包，再复制 Mac 包与中文说明、生成整套 ZIP 和总清单。复读通过后将旧版交付物按版本移入 `release-archive/`，同时保留共享的校准片。`test:suite` 只读复核，需保留工作区和暂存产物。改动文档或源码后，重建受影响的平台包，再执行本节全部命令。以上步骤均用于本地交付，不上传文件。

**5. 准备 GitHub Releases。** `npm run package:github` 复核当前版，按总清单在 `artifacts/github-assets/0.7.0/` 生成 12 个平铺的附件和 `SHA256SUMS-GitHub-0.7.0.txt`。Windows 文件不再带目录前缀，中文说明改名为 `Nearcast-Guide-0.7.0.txt`。文件内容不变。GitHub 清单按下载时的名称核对。先发布对应源码提交，再从该提交建立版本标签和发行草稿，上传这 13 份文件。确认远端摘要、版本标签和下载链接后再公开。历史包、开发环境和本机数据均留在本地。

在终端进入附件目录，macOS 可运行 `shasum -a 256 -c SHA256SUMS-GitHub-0.7.0.txt`，Linux 用 `sha256sum -c SHA256SUMS-GitHub-0.7.0.txt`。只下载单个附件时，在 PowerShell 运行 `Get-FileHash -Algorithm SHA256 -LiteralPath .\Nearcast-All-0.7.0.zip`，按实际下载的文件替换文件名。

专项回归可运行 `npm run test:music`、`npm run test:music-browser`、`npm run test:cinema-browser` 和 `node native/android/tests/cinema.mjs`。实际音响同步、后台持续收听和播放器原声恢复按[验收条件](requirements-0.7.md)在目标设备复测。
