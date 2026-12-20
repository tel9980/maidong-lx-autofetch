#!/bin/sh
# 免改镜像方案：NAS 定时任务里跑这个脚本，通过现有 API 热更新音源（不重启容器）。
# 用法：sh lx-refresh.sh
LX_URLS="${LX_URLS:-https://hy.663.de5.net/lx/lx.js,https://raw.githubusercontent.com/tel9980/LunaTV-config/main/lx.js}"
API="${API:-http://127.0.0.1:8080/api/v1/lx/import}"
# 从同目录 .env 或环境变量读取 ACCESS_TOKEN（导入接口现在强制鉴权）
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
[ -f "$SCRIPT_DIR/.env" ] && . "$SCRIPT_DIR/.env"
ACCESS_TOKEN="${ACCESS_TOKEN:-}"
tmp="$(mktemp)"
ok=0
oldIFS="$IFS"
IFS=','
for u in $LX_URLS; do
  IFS="$oldIFS"
  u="$(echo "$u" | xargs)"
  echo "拉取 $u ..."
  if curl -fsSL --max-time 60 "$u" -o "$tmp" && [ -s "$tmp" ]; then
    ok=1
    break
  fi
  IFS=','
done
IFS="$oldIFS"
if [ "$ok" -ne 1 ]; then
  echo "所有地址拉取失败，保留现有音源"
  rm -f "$tmp"
  exit 1
fi
python3 - "$tmp" "$API" "$ACCESS_TOKEN" <<'PY'
import json, sys, urllib.request
script = open(sys.argv[1], encoding='utf-8').read()
token = sys.argv[3]
headers = {'Content-Type': 'application/json'}
if token:
    headers['X-Access-Token'] = token
req = urllib.request.Request(
    sys.argv[2],
    data=json.dumps({'script': script}).encode('utf-8'),
    headers=headers,
)
resp = urllib.request.urlopen(req, timeout=180)
print(resp.status, resp.read().decode('utf-8', 'replace')[:500])
PY
rc=$?
rm -f "$tmp"
exit $rc
