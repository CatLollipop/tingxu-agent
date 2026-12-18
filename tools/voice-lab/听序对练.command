#!/bin/zsh
# 只在本机打开。已有对练服务时不创建新进程。
set -e
cd "$(dirname "$0")/../.."
url=http://127.0.0.1:18763/
ready() { curl --noproxy '*' --max-time 1 -fs "$url" | grep -q '<title>听序 · 实时外呼对练</title>'; }
if ready; then
  open "$url"
  exit 0
fi
if ! command -v node >/dev/null && [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  source "$HOME/.nvm/nvm.sh"
fi
if ! command -v node >/dev/null || [[ ! -f node_modules/ws/package.json || ! -f node_modules/undici/package.json || ! -f node_modules/yaml/package.json ]]; then
  echo '需要 Node.js 20 或以上，并在听序目录执行一次 npm ci。'
  exit 1
fi
(
  for i in {1..24}; do
    sleep 0.5
    if ready; then open "$url"; exit 0; fi
  done
) &
echo '对练时请保留这个窗口，按 Control+C 停止服务。'
exec node tools/voice-lab/server.js
