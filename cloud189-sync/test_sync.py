"""sync.py 的关键路径单测：原子下载（.part→校验→rename）、manifest 读写、prune 只删清单内文件。

运行：python3 -m unittest discover -s cloud189-sync -p 'test_*.py' -v
不依赖 cloud189 CLI / 网络：所有 subprocess 调用都被 monkeypatch。
"""
import sys
import tempfile
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import sync  # noqa: E402


def fake_run_writing(payload: bytes, returncode: int = 0, write: bool = True):
    def fake_run(cmd, **kw):
        if write and "-o" in cmd:
            Path(cmd[cmd.index("-o") + 1]).write_bytes(payload)
        return types.SimpleNamespace(returncode=returncode, stdout="", stderr="")
    return fake_run


class DownloadTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self._orig_run = sync.run

    def tearDown(self):
        sync.run = self._orig_run
        self._tmp.cleanup()

    def test_atomic_success(self):
        sync.run = fake_run_writing(b"abc")
        target = self.dir / "a.ts"
        ok, msg = sync.download("/x/a.ts", target, 3, False, 1)
        self.assertTrue(ok, msg)
        self.assertEqual(target.read_bytes(), b"abc")
        self.assertFalse((self.dir / "a.ts.part").exists())

    def test_size_mismatch_keeps_no_part_and_no_target(self):
        sync.run = fake_run_writing(b"ab")  # 期望 3 字节，实际 2
        target = self.dir / "a.ts"
        ok, msg = sync.download("/x/a.ts", target, 3, False, 1)
        self.assertFalse(ok)
        self.assertIn("大小不符", msg)
        self.assertFalse(target.exists())
        self.assertFalse((self.dir / "a.ts.part").exists())

    def test_nonzero_exit_leaves_no_part(self):
        sync.run = fake_run_writing(b"", returncode=1, write=False)
        target = self.dir / "a.ts"
        ok, msg = sync.download("/x/a.ts", target, 0, False, 1)
        self.assertFalse(ok)
        self.assertFalse(target.exists())
        self.assertFalse((self.dir / "a.ts.part").exists())

    def test_dry_run_touches_nothing(self):
        sync.run = fake_run_writing(b"abc")
        target = self.dir / "a.ts"
        ok, msg = sync.download("/x/a.ts", target, 3, True, 1)
        self.assertTrue(ok)
        self.assertEqual(msg, "dry-run")
        self.assertFalse(target.exists())


class ManifestPruneTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name) / "music"
        self.root.mkdir()
        self._orig_manifest_dir = sync.MANIFEST_DIR
        sync.MANIFEST_DIR = str(Path(self._tmp.name) / "data")

    def tearDown(self):
        sync.MANIFEST_DIR = self._orig_manifest_dir
        self._tmp.cleanup()

    def test_manifest_roundtrip(self):
        sync.save_manifest(str(self.root), {"a.ts", "b/c.ts"})
        self.assertEqual(sync.load_manifest(str(self.root)), {"a.ts", "b/c.ts"})

    def test_load_missing_manifest_is_empty(self):
        self.assertEqual(sync.load_manifest(str(self.root)), set())

    def test_prune_only_removes_manifest_known_files(self):
        (self.root / "old.ts").write_text("x")
        (self.root / "local.json").write_text("{}")  # 本地生成文件，不在清单里
        removed = sync.prune_extra(self.root, {"old.ts"}, set(), [".ts"])
        self.assertEqual(removed, 1)
        self.assertFalse((self.root / "old.ts").exists())
        self.assertTrue((self.root / "local.json").exists())

    def test_prune_respects_ext_filter(self):
        (self.root / "old.json").write_text("x")
        removed = sync.prune_extra(self.root, {"old.json"}, set(), [".ts"])
        self.assertEqual(removed, 0)
        self.assertTrue((self.root / "old.json").exists())


class EvictedSkipTest(unittest.TestCase):
    """LRU 淘汰过的文件，同步要跳过，别再拉回来。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name) / "music"
        self.root.mkdir()
        self.data = Path(self._tmp.name) / "data"
        self.data.mkdir()
        self._orig_manifest_dir = sync.MANIFEST_DIR
        sync.MANIFEST_DIR = str(self.data)
        self._orig_cloud_list = sync.cloud_list
        self._orig_download = sync.download

    def tearDown(self):
        sync.MANIFEST_DIR = self._orig_manifest_dir
        sync.cloud_list = self._orig_cloud_list
        sync.download = self._orig_download
        self._tmp.cleanup()

    def test_load_evicted_reads_files_map(self):
        (self.data / "evicted.json").write_text('{"files":{"a.mp3":1,"ts/b.ts":2}}', encoding="utf-8")
        self.assertEqual(sync.load_evicted(str(self.data)), {"a.mp3", "ts/b.ts"})

    def test_load_evicted_missing_file_is_empty(self):
        self.assertEqual(sync.load_evicted(str(self.data)), set())

    def test_sync_pair_skips_evicted_files(self):
        sync.cloud_list = lambda cloud_dir: [
            {"rel": "a.mp3", "path": "/a.mp3", "size": 10},
            {"rel": "b.mp3", "path": "/b.mp3", "size": 10},
        ]
        calls = []
        sync.download = lambda *a, **kw: (calls.append(a), (True, "ok"))[1]
        result = sync.sync_pair("/cloud", str(self.root), False, False, [], 1, 1, False,
                                evicted={"a.mp3"})
        self.assertEqual(result["skipped"], 1)
        self.assertEqual(result["added"], 1)
        self.assertEqual([c[0] for c in calls], ["/b.mp3"])


if __name__ == "__main__":
    unittest.main()
