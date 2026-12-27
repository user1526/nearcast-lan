#!/bin/zsh
set -eu
cd -- "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1 || ! node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"; then
  print "启动邻享需要 Node.js 24 或更新版本。安装后请重新打开本文件。"
  read -r '?按回车退出…'
  exit 1
fi
exec node app/host.mjs --lan --local-https --open
