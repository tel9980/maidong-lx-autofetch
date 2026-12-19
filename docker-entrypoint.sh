#!/bin/sh
# 入口脚本：默认以 root 运行（保持对 NAS 上 root 属主挂载卷的兼容）；
# 设置 PUID / PGID 后自动创建对应用户并降权运行（非 root）。
set -e

PUID="${PUID:-0}"
PGID="${PGID:-0}"

if [ "$PUID" != "0" ] || [ "$PGID" != "0" ]; then
  [ "$PUID" = "0" ] && PUID=1000
  [ "$PGID" = "0" ] && PGID=1000
  addgroup -g "$PGID" -S app 2>/dev/null || true
  adduser -u "$PUID" -G app -S -D -H app 2>/dev/null || true
  chown -R "$PUID:$PGID" /music /data /mv 2>/dev/null || true
  echo "[entrypoint] 以 uid=$PUID gid=$PGID 运行"
  exec su-exec "$PUID:$PGID" node server.js
fi

exec node server.js
