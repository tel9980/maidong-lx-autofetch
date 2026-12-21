#!/usr/bin/env bash
# 一键部署：检查 docker → 生成 .env（含随机密钥）→ 建目录 → 启动容器
# 用法：./setup.sh [--no-start]
#   --no-start  只生成 .env 和目录，不执行 docker compose up
set -euo pipefail
cd "$(dirname "$0")"

NO_START=0
for arg in "$@"; do
  case "$arg" in
    --no-start) NO_START=1 ;;
    -h|--help) echo "用法: ./setup.sh [--no-start]"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 1 ;;
  esac
done

if [ ! -f .env ]; then
  cp .env.example .env
  echo "==> 已生成 .env（可在里面改端口、目录、ACCESS_TOKEN）"
  # 随机生成直播反代签名密钥
  if command -v openssl >/dev/null 2>&1; then
    secret="$(openssl rand -hex 16)"
  else
    secret="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
  sed -i.bak "s/^LIVE_PROXY_SECRET=.*/LIVE_PROXY_SECRET=${secret}/" .env && rm -f .env.bak
  # 填当前用户 UID/GID（非 root 运行；NAS 上可手动改成挂载卷属主）
  if [ "$(id -u)" != "0" ]; then
    sed -i.bak -e "s/^PUID=.*/PUID=$(id -u)/" -e "s/^PGID=.*/PGID=$(id -g)/" .env && rm -f .env.bak
  fi
else
  echo "==> .env 已存在，沿用现有配置"
fi

# 建目录（compose 会以这里的路径做 bind mount）
for d in music data mv backup cloud189-config; do
  mkdir -p "$d"
done
echo "==> 目录就绪：music data mv backup cloud189-config"

if [ "$NO_START" = "1" ]; then
  echo "==> 已跳过启动（--no-start）"
  exit 0
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "❌ 未找到 docker，请先安装 Docker（NAS 上可用 Docker 套件/Dockge）" >&2
  exit 1
fi

# 让 Docker 服务本身开机自启（容器 restart 策略只管容器，不管 Docker 服务）。
# 普通 Linux 主机用 systemd；NAS 的 Docker 套件一般自带开机自启，探测不到就跳过、不报错。
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files docker.service >/dev/null 2>&1; then
  if systemctl is-enabled --quiet docker.service 2>/dev/null; then
    echo "==> Docker 服务已是开机自启"
  elif systemctl enable docker.service >/dev/null 2>&1; then
    echo "==> 已开启 Docker 服务开机自启"
  else
    echo "⚠️  无法自动开启 Docker 自启（可能需要 sudo），请手动执行：sudo systemctl enable docker" >&2
  fi
else
  echo "==> 未检测到 systemd（NAS/Dockge 一般自带开机自启），跳过 Docker 自启设置"
fi

echo "==> 启动服务（首次会拉镜像，稍等）"
docker compose up -d
echo
echo "✅ 已启动。访问："
ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
[ -n "${ip:-}" ] && echo "   电视端  http://${ip}:8080/tv" && echo "   手机端  http://${ip}:8080/m"
echo "   检查    docker logs -f maidong-lx"
echo
echo "天翼云盘同步（cloud189-sync）已一起启动，首次需扫码登录一次："
echo "   docker exec -it cloud189-sync cloud189 --config /config/config.json qrlogin"
