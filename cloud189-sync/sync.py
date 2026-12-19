#!/usr/bin/env python3
"""天翼云盘 → 本地卷 增量同步（用 gowsp/cloud189 CLI）。

只做单向「云盘 → 本地」，只补本地缺失的文件，不覆盖服务端已加工的数据。
通过 cloud189 -j ls -R 列出云盘文件，和本地卷按路径+大小比对。
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

CLI = os.environ.get("CLOUD189_BIN", "cloud189")
CONFIG = os.environ.get("CLOUD189_CONFIG", "/config/config.json")
FAMILY = os.environ.get("CLOUD189_FAMILY", "")


def base_cmd():
    cmd = [CLI, "--config", CONFIG]
    if FAMILY:
        cmd += ["-f", FAMILY]
    return cmd


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def cloud_list(cloud_dir):
    """返回 [{rel, path, size}]，rel 相对 cloud_dir。"""
    r = run(base_cmd() + ["-j", "ls", "-R", cloud_dir])
    if r.returncode != 0:
        raise RuntimeError(f"ls 失败: {r.stderr.strip() or r.stdout.strip()}")
    data = json.loads(r.stdout)
    out = []
    for e in data:
        if e.get("is_dir"):
            continue
        rel = (e.get("relative_path") or e.get("path") or "").lstrip("/")
        if not rel:
            continue
        out.append({"rel": rel, "path": e["path"], "size": int(e.get("size") or 0)})
    return out


def download(cloud_path, local_file, dry_run):
    local_file.parent.mkdir(parents=True, exist_ok=True)
    if dry_run:
        return True, "dry-run"
    r = run(base_cmd() + ["dl", "-o", str(local_file), cloud_path])
    if r.returncode != 0:
        return False, (r.stderr.strip() or r.stdout.strip())[:200]
    return True, "ok"


def sync_pair(cloud_dir, local_dir, overwrite, dry_run, exts):
    local_root = Path(local_dir)
    local_root.mkdir(parents=True, exist_ok=True)
    try:
        entries = cloud_list(cloud_dir)
    except Exception as e:
        print(f"❌ 列目录失败 {cloud_dir}: {e}", file=sys.stderr)
        return 0, 0, 1

    added = skipped = failed = 0
    for e in entries:
        rel = e["rel"].replace("\\", "/")
        if exts and not rel.lower().endswith(tuple(exts)):
            continue
        target = local_root / rel
        if target.exists() and not overwrite:
            skipped += 1
            continue
        if target.exists() and overwrite and target.stat().st_size == e["size"]:
            skipped += 1
            continue
        ok, msg = download(e["path"], target, dry_run)
        if ok:
            added += 1
            print(f"  + {rel} ({e['size'] // 1024 // 1024}MB)")
        else:
            failed += 1
            print(f"  ! {rel} 下载失败: {msg}", file=sys.stderr)
    print(f"[{cloud_dir}] 新增 {added} / 跳过 {skipped} / 失败 {failed}")
    return added, skipped, failed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--songs", default=os.environ.get("CLOUD_SONGS_DIR", "/K歌歌曲"),
                    help="云盘歌曲目录")
    ap.add_argument("--data", default=os.environ.get("CLOUD_DATA_DIR", "/ktv-data"),
                    help="云盘音源/索引目录")
    ap.add_argument("--music-dir", default=os.environ.get("MUSIC_DIR", "/music"))
    ap.add_argument("--data-dir", default=os.environ.get("DATA_DIR", "/data"))
    ap.add_argument("--overwrite", action="store_true",
                    default=os.environ.get("OVERWRITE", "0") == "1",
                    help="本地已存在但大小不一致时重新下载（默认跳过，保护本地加工数据）")
    ap.add_argument("--dry-run", action="store_true",
                    default=os.environ.get("DRY_RUN", "0") == "1")
    ap.add_argument("--ext", action="append", default=[],
                    help="只同步这些扩展名，可多次传；默认全部")
    args = ap.parse_args()

    if not Path(CONFIG).exists():
        print(f"❌ 未登录：找不到 {CONFIG}。请先按 README 扫码登录。", file=sys.stderr)
        sys.exit(2)

    exts = [x if x.startswith(".") else "." + x for x in args.ext]
    tag = " [DRY-RUN]" if args.dry_run else ""
    print(f"=== 天翼云盘增量同步{tag} ===")
    a1, s1, f1 = sync_pair(args.songs, args.music_dir, args.overwrite, args.dry_run, exts)
    a2, s2, f2 = sync_pair(args.data, args.data_dir, args.overwrite, args.dry_run, exts)
    total_fail = f1 + f2
    print(f"=== 完成：新增 {a1 + a2} / 跳过 {s1 + s2} / 失败 {total_fail} ===")
    sys.exit(1 if total_fail else 0)


if __name__ == "__main__":
    main()
