#!/bin/sh
# 天翼云盘 → NAS 本地卷 增量同步
# ------------------------------------------------------------------
# 前提（重要）：本脚本不直接从"云盘 App"搬文件。DSH 的网盘桥接只有
#   list/read/search/upload/write 五个端点，read 对二进制(歌曲/视频)只
#   返回占位文本，无法下载大文件。所以正确链路是：
#
#   天翼云盘 --(WebDAV 挂载 / 官方客户端同步)--> NAS 本地目录 --rsync--> 本服务卷
#
#   1) 在天翼云盘或 NAS 上把云盘挂成一个本地目录（任选其一）：
#      - 群晖/绿联：控制面板 → "挂载远端文件夹"/Cloud Sync，填天翼 WebDAV
#      - 或直接跑天翼云盘 Linux 客户端，把同步目录设为 CLOUD_MOUNT
#   2) 把 CLOUD_MOUNT 指向那个本地目录，再跑本脚本。
#
# 用法：
#   CLOUD_MOUNT=/volume1/cloud/tianyi sh cloud-sync.sh --dry-run   # 预览
#   CLOUD_MOUNT=/volume1/cloud/tianyi sh cloud-sync.sh             # 实际同步
#
# 可通过环境变量覆盖：
#   CLOUD_MOUNT   云盘挂载根目录（必填）
#   SONGS_SUBDIR  歌曲在云盘里的相对目录，默认 "K歌歌曲"
#   DATA_SUBDIR   音源/索引在云盘里的相对目录，默认 "ktv-data"
#   MUSIC_DIR     本机服务歌曲卷，默认 /music
#   DATA_DIR      本机服务数据卷，默认 /data
# ------------------------------------------------------------------

set -e

CLOUD_MOUNT=${CLOUD_MOUNT:-}
SONGS_SUBDIR=${SONGS_SUBDIR:-K歌歌曲}
DATA_SUBDIR=${DATA_SUBDIR:-ktv-data}
MUSIC_DIR=${MUSIC_DIR:-/music}
DATA_DIR=${DATA_DIR:-/data}
DRY_RUN=

for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=--dry-run ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "未知参数: $a" >&2; exit 2 ;;
  esac
done

if [ -z "$CLOUD_MOUNT" ]; then
  echo "❌ 请先设置 CLOUD_MOUNT（天翼云盘在本机挂载的目录）" >&2
  echo "   例：CLOUD_MOUNT=/volume1/cloud/tianyi sh cloud-sync.sh --dry-run" >&2
  exit 1
fi
if [ ! -d "$CLOUD_MOUNT" ]; then
  echo "❌ CLOUD_MOUNT 不是目录或不存在: $CLOUD_MOUNT" >&2
  exit 1
fi
if ! command -v rsync >/dev/null 2>&1; then
  echo "❌ 缺少 rsync，请先安装（群晖：apt install rsync；绿联：opkg install rsync）" >&2
  exit 1
fi
for d in "$MUSIC_DIR" "$DATA_DIR"; do
  [ -d "$d" ] || { echo "❌ 目标卷不存在: $d（docker compose up 一次会自动建）" >&2; exit 1; }
done

sync_one() {
  src=$1; dst=$2; label=$3
  if [ ! -d "$src" ]; then
    echo "⚠️  跳过 $label：云盘里没有 $src"
    return 0
  fi
  echo "→ 同步 $label: $src  =>  $dst"
  # --ignore-existing: 只补新文件，不覆盖本地已下载/已加工的；--info=progress2 显示进度
  rsync -av --ignore-existing $DRY_RUN --info=progress2 "$src/" "$dst/"
}

echo "============================================"
echo " 云盘同步 $( [ -n "$DRY_RUN" ] && echo '[预览 dry-run]' || echo '[实际执行]')"
echo " 挂载点 : $CLOUD_MOUNT"
echo " 歌曲   : $CLOUD_MOUNT/$SONGS_SUBDIR  →  $MUSIC_DIR"
echo " 数据   : $CLOUD_MOUNT/$DATA_SUBDIR  →  $DATA_DIR"
echo "============================================"

sync_one "$CLOUD_MOUNT/$SONGS_SUBDIR" "$MUSIC_DIR" "歌曲"
sync_one "$CLOUD_MOUNT/$DATA_SUBDIR" "$DATA_DIR" "音源/索引"

echo "✅ 完成。同步后到电视端刷新曲库即可看到新歌。"
echo "   提示：装在 Docker 里跑时，卷名要和 docker-compose.yml 的 volumes 一致。"
