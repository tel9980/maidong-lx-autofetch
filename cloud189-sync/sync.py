#!/usr/bin/env python3
"""天翼云盘 → 本地卷 增量同步（用 gowsp/cloud189 CLI）。

只做单向「云盘 → 本地」，默认只补本地缺失的文件，不覆盖服务端已加工的数据。
通过 cloud189 -j ls -R 列出云盘文件，和本地卷按路径+大小比对。

稳定性要点：
- 下载先写 `<目标>.part`，校验大小后再原子 rename，避免断网留下半截文件被当成已完成；
- 每个文件失败自动重试（默认 3 次，指数退避）；
- 多线程并发下载（默认 4 个文件）；
- PRUNE=1 时可清理云盘已删除、本地残留的文件（默认关闭，保护本地数据）；
- 同步结果写入状态文件（默认 /data/sync-status.json），服务端 /api/v1/health 会读出来；
- 可选 webhook 通知（失败必发，成功可选），避免登录过期后静默失败没人知道。
"""
import argparse
import fcntl
import json
import os
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

CLI = os.environ.get("CLOUD189_BIN", "cloud189")
CONFIG = os.environ.get("CLOUD189_CONFIG", "/config/config.json")
FAMILY = os.environ.get("CLOUD189_FAMILY", "")
STATUS_FILE = os.environ.get("SYNC_STATUS_FILE", "/data/sync-status.json")
MANIFEST_DIR = os.environ.get("SYNC_MANIFEST_DIR", str(Path(STATUS_FILE).parent))
WEBHOOK = os.environ.get("SYNC_WEBHOOK_URL", "")
# 单个 cloud189 子进程的超时（秒），防止 CLI 卡死导致整次同步不结束、flock 不释放
CMD_TIMEOUT = int(os.environ.get("SYNC_CMD_TIMEOUT", "1800") or "1800")
# 云盘目录列表（ls -R）结果缓存秒数：0=每次实时拉取；>0 时 TTL 内复用，省掉一次全量 ls
LIST_TTL = int(os.environ.get("SYNC_LIST_TTL", "0") or "0")


def base_cmd():
    cmd = [CLI, "--config", CONFIG]
    if FAMILY:
        cmd += ["-f", FAMILY]
    return cmd


def run(cmd, **kw):
    kw.setdefault("timeout", CMD_TIMEOUT)
    try:
        return subprocess.run(cmd, capture_output=True, text=True, **kw)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"命令超时（{kw['timeout']}s）: {' '.join(map(str, cmd[:3]))}") from None


def _list_cache_path(cloud_dir):
    safe = str(cloud_dir).strip("/").replace("/", "_") or "root"
    return Path(MANIFEST_DIR) / f"cloud-list-{safe}.json"


def cloud_list(cloud_dir):
    """返回 [{rel, path, size}]，rel 相对 cloud_dir。"""
    cache_path = _list_cache_path(cloud_dir)
    if LIST_TTL > 0:
        try:
            if time.time() - cache_path.stat().st_mtime < LIST_TTL:
                return json.loads(cache_path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            pass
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
    if LIST_TTL > 0:
        try:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = cache_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, cache_path)
        except Exception as e:  # noqa: BLE001
            print(f"! 写列表缓存失败: {e}", file=sys.stderr)
    return out


def download(cloud_path, local_file, expected_size, dry_run, retries):
    """原子下载：写 .part → 校验大小 → rename。失败按次数重试。"""
    local_file.parent.mkdir(parents=True, exist_ok=True)
    if dry_run:
        return True, "dry-run"
    part = local_file.with_name(local_file.name + ".part")
    last_msg = ""
    for attempt in range(1, retries + 1):
        try:
            if part.exists():
                part.unlink()
            r = run(base_cmd() + ["dl", "-o", str(part), cloud_path])
            if r.returncode != 0:
                last_msg = (r.stderr.strip() or r.stdout.strip())[:200]
            elif not part.exists() or part.stat().st_size == 0:
                last_msg = "下载结果为空"
            elif expected_size and part.stat().st_size != expected_size:
                last_msg = f"大小不符 期望 {expected_size} 实际 {part.stat().st_size}"
            else:
                os.replace(part, local_file)  # 原子替换，避免半截文件被当成完成
                return True, "ok"
        except Exception as e:  # noqa: BLE001
            last_msg = str(e)[:200]
        finally:
            if part.exists():
                try:
                    part.unlink()
                except OSError:
                    pass
        if attempt < retries:
            time.sleep(min(2 ** (attempt - 1), 8))
    return False, last_msg or "未知错误"


def manifest_path(local_dir):
    safe = str(local_dir).strip("/").replace("/", "_") or "root"
    return Path(MANIFEST_DIR) / f"sync-manifest-{safe}.json"


def load_manifest(local_dir):
    try:
        return set(json.loads(manifest_path(local_dir).read_text(encoding="utf-8")))
    except Exception:  # noqa: BLE001
        return set()


def save_manifest(local_dir, rels):
    try:
        p = manifest_path(local_dir)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(sorted(rels), ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, p)
    except Exception as e:  # noqa: BLE001
        print(f"! 写 manifest 失败: {e}", file=sys.stderr)


def prune_extra(local_root, known_rels, keep_rels, exts):
    """只删除「上次同步记过、这次云盘已没有」的文件。

    本地自己生成的文件（library-index.json、muse.db、live/、lx/ 等）不在 manifest 里，
    永远不会被误删。
    """
    removed = 0
    for rel in sorted(known_rels - keep_rels):
        if exts and not rel.lower().endswith(tuple(exts)):
            continue
        p = local_root / rel
        try:
            if p.is_file():
                p.unlink()
                removed += 1
                print(f"  - 清理 {rel}")
        except OSError as e:
            print(f"  ! 清理失败 {rel}: {e}", file=sys.stderr)
    return removed


def load_evicted(data_dir):
    """读服务端 LRU 淘汰记录（data/evicted.json）：这些文件是本地故意删的缓存，
    同步时跳过，避免「今晚删、明晚又拉回来」。再次点歌后服务端会把它从记录里去掉。"""
    try:
        raw = json.loads((Path(data_dir) / "evicted.json").read_text(encoding="utf-8"))
        files = raw.get("files") if isinstance(raw, dict) else raw
        if isinstance(files, dict):
            return {str(k).replace("\\", "/") for k in files}
    except Exception:  # noqa: BLE001
        pass
    return set()


def sync_pair(cloud_dir, local_dir, overwrite, dry_run, exts, jobs, retries, prune, evicted=None):
    local_root = Path(local_dir)
    local_root.mkdir(parents=True, exist_ok=True)
    result = {"cloud_dir": cloud_dir, "added": 0, "skipped": 0, "failed": 0, "removed": 0, "error": None}
    try:
        entries = cloud_list(cloud_dir)
    except Exception as e:  # noqa: BLE001
        print(f"❌ 列目录失败 {cloud_dir}: {e}", file=sys.stderr)
        result["failed"] = 1
        result["error"] = f"列目录失败: {e}"
        return result

    todo = []
    keep_rels = set()
    for e in entries:
        rel = e["rel"].replace("\\", "/")
        keep_rels.add(rel)
        if exts and not rel.lower().endswith(tuple(exts)):
            continue
        if evicted and rel in evicted:
            # 本地按缓存上限淘汰过它，别拉回来（再点歌时会自动重新缓存）
            result["skipped"] += 1
            continue
        target = local_root / rel
        if target.exists() and not overwrite:
            try:
                if target.stat().st_size > 0:
                    result["skipped"] += 1
                    continue
            except OSError:
                pass
            # 0 字节残留文件视为上次中断，重新下载
        if target.exists() and overwrite and target.stat().st_size == e["size"]:
            result["skipped"] += 1
            continue
        todo.append((rel, e, target))

    if todo:
        # 磁盘预检：算好本次要下的总大小，剩余空间不够就直接终止，避免下载一半把盘写满
        min_free_mb = int(os.environ.get("SYNC_MIN_FREE_MB", "512") or "512")
        try:
            needed = sum(int(e.get("size") or 0) for _, e, _ in todo)
            free = shutil.disk_usage(local_root).free
            if free < needed + min_free_mb * 1024 * 1024:
                msg = (f"磁盘空间不足：需要下载 {needed // 1024 // 1024}MB，"
                       f"剩余 {free // 1024 // 1024}MB，要求保留 {min_free_mb}MB")
                print(f"❌ {msg}", file=sys.stderr)
                result["failed"] = len(todo)
                result["error"] = msg
                return result
        except OSError as e:
            print(f"! 磁盘空间检查失败（忽略）: {e}", file=sys.stderr)
        with ThreadPoolExecutor(max_workers=max(1, jobs)) as pool:
            futures = [
                (rel, e, target, pool.submit(download, e["path"], target, e["size"], dry_run, retries))
                for rel, e, target in todo
            ]
            for rel, e, target, fut in futures:
                ok, msg = fut.result()
                if ok:
                    result["added"] += 1
                    print(f"  + {rel} ({e['size'] // 1024 // 1024}MB)")
                else:
                    result["failed"] += 1
                    print(f"  ! {rel} 下载失败: {msg}", file=sys.stderr)

    known = load_manifest(local_dir)
    if prune:
        if not entries:
            print(f"  ! 云盘目录为空，跳过清理（避免误删本地）", file=sys.stderr)
        else:
            result["removed"] = prune_extra(local_root, known, keep_rels, exts)
    save_manifest(local_dir, keep_rels)

    print(f"[{cloud_dir}] 新增 {result['added']} / 跳过 {result['skipped']} / 失败 {result['failed']} / 清理 {result['removed']}")
    return result


def write_status(status):
    try:
        Path(STATUS_FILE).parent.mkdir(parents=True, exist_ok=True)
        tmp = Path(STATUS_FILE).with_suffix(".json.tmp")
        tmp.write_text(json.dumps(status, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, STATUS_FILE)
    except Exception as e:  # noqa: BLE001
        print(f"! 写状态文件失败: {e}", file=sys.stderr)


def notify(status):
    """可选 webhook 通知：失败必发，成功默认发（SYNC_WEBHOOK_ON_SUCCESS=0 可关）。"""
    if not WEBHOOK:
        return
    ok = status["ok"]
    if ok and os.environ.get("SYNC_WEBHOOK_ON_SUCCESS", "1") != "1":
        return
    text = (
        f"天翼云盘同步{'成功' if ok else '失败'}：新增 {status['added']} / 跳过 {status['skipped']} / "
        f"失败 {status['failed']} / 清理 {status['removed']}"
        + (f"\n错误：{status['error']}" if status.get("error") else "")
    )
    try:
        run(
            [
                "curl", "-fsS", "-m", "10", "-X", "POST",
                "-H", "Content-Type: application/json",
                "-d", json.dumps({"msgtype": "text", "text": {"content": text}, "content": text}, ensure_ascii=False),
                WEBHOOK,
            ]
        )
    except Exception as e:  # noqa: BLE001
        print(f"! webhook 通知失败: {e}", file=sys.stderr)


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
    ap.add_argument("--jobs", type=int, default=int(os.environ.get("SYNC_JOBS", "4")),
                    help="并发下载文件数，默认 4")
    ap.add_argument("--retries", type=int, default=int(os.environ.get("SYNC_RETRIES", "3")),
                    help="单文件下载重试次数，默认 3")
    ap.add_argument("--prune", action="store_true",
                    default=os.environ.get("PRUNE", "0") == "1",
                    help="清理云盘已删除、本地残留的文件（默认关闭）")
    args = ap.parse_args()

    # 单实例互斥：cron 与手动执行撞车时，后到的直接跳过，避免两个进程写同一个 .part 互相覆盖
    lock_path = Path(args.data_dir) / ".sync.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_fh = open(lock_path, "w")
    try:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print(f"⏭  已有同步进程在跑（{lock_path}），本次跳过。")
        sys.exit(0)

    started = datetime.now().astimezone()
    if not Path(CONFIG).exists():
        msg = f"未登录：找不到 {CONFIG}。请先按 README 扫码登录。"
        print(f"❌ {msg}", file=sys.stderr)
        write_status({
            "ok": False, "error": msg,
            "startedAt": started.isoformat(timespec="seconds"),
            "finishedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
            "added": 0, "skipped": 0, "failed": 0, "removed": 0,
        })
        notify({"ok": False, "error": msg, "added": 0, "skipped": 0, "failed": 0, "removed": 0})
        sys.exit(2)

    exts = [x if x.startswith(".") else "." + x for x in args.ext]
    tag = " [DRY-RUN]" if args.dry_run else ""
    print(f"=== 天翼云盘增量同步{tag} ===")
    evicted = set()
    if os.environ.get("SYNC_RESPECT_EVICTED", "1") != "0":
        evicted = load_evicted(args.data_dir)
        if evicted:
            print(f"（跳过 {len(evicted)} 个被本地缓存上限淘汰过的文件）")
    r1 = sync_pair(args.songs, args.music_dir, args.overwrite, args.dry_run, exts,
                   args.jobs, args.retries, args.prune, evicted=evicted)
    r2 = sync_pair(args.data, args.data_dir, args.overwrite, args.dry_run, exts,
                   args.jobs, args.retries, args.prune)
    total_fail = r1["failed"] + r2["failed"]
    status = {
        "ok": total_fail == 0,
        "startedAt": started.isoformat(timespec="seconds"),
        "finishedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
        "added": r1["added"] + r2["added"],
        "skipped": r1["skipped"] + r2["skipped"],
        "failed": total_fail,
        "removed": r1["removed"] + r2["removed"],
        "error": "; ".join(x for x in (r1["error"], r2["error"]) if x) or None,
    }
    print(f"=== 完成：新增 {status['added']} / 跳过 {status['skipped']} / 失败 {total_fail} / 清理 {status['removed']} ===")
    write_status(status)
    notify(status)
    sys.exit(1 if total_fail else 0)


if __name__ == "__main__":
    main()
