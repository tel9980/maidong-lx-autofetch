#!/usr/bin/env python3
"""把音源自动拉取接入 maidong-ktv 的 server.js（幂等，可重复运行）。

用法：
    python3 patch_server.py /path/to/maidong-ktv/server.js

做两件事：
  1. 把 const VERSION 升到 1.1.1（便于 /api/v1/health 确认新代码生效）；
  2. 用 startLxAutoFetch 替换原来的「启动时恢复已导入的脚本」代码块。

改动前会备份为 server.js.bak-autofetch；已经打过补丁则不会重复改。
"""
import sys
import shutil
from pathlib import Path

OLD_RESTORE = """// 启动时恢复已导入的脚本
(async () => {
  const scriptPath = path.join(LX_DIR, 'script.js');
  if (fs.existsSync(scriptPath)) {
    try {
      const text = fs.readFileSync(scriptPath, 'utf8');
      const result = await sandbox.load(text);
      console.log(`[lx] 恢复音源脚本: ${result.ok ? '成功 ' + (result.name || '') : '失败 ' + result.error}`);
    } catch (e) {
      console.error('[lx] 恢复音源脚本异常:', e.message);
    }
  }
})();"""

NEW_RESTORE = """// 启动时恢复音源：配置了 LX_SOURCE_URL 就先远程拉取（失败自动回退本地 script.js），并按间隔定时刷新
const { startLxAutoFetch } = require('./src/lx-autofetch');
startLxAutoFetch({ sandbox, LX_DIR, persistLx }).catch((e) => {
  console.error('[lx] 音源初始化异常:', e.message);
});"""


def main() -> int:
    if len(sys.argv) < 2:
        print("用法: python3 patch_server.py /path/to/maidong-ktv/server.js", file=sys.stderr)
        return 2
    p = Path(sys.argv[1]).resolve()
    if not p.is_file():
        print(f"找不到文件: {p}", file=sys.stderr)
        return 2
    src = p.read_text(encoding="utf-8")

    if "startLxAutoFetch" in src:
        print("已打过补丁，跳过（幂等）。")
        return 0
    if OLD_RESTORE not in src:
        print("未找到预期的「启动时恢复已导入的脚本」代码块，拒绝修改。请确认 server.js 版本。", file=sys.stderr)
        return 1

    shutil.copy2(p, str(p) + ".bak-autofetch")
    src = src.replace("const VERSION = '1.1.0';", "const VERSION = '1.1.1';", 1)
    src = src.replace(OLD_RESTORE, NEW_RESTORE, 1)
    p.write_text(src, encoding="utf-8")
    print(f"已打补丁: {p}")
    print(f"备份: {p}.bak-autofetch")
    print("下一步：把 src/lx-autofetch.js 复制到项目的 src/ 目录，并在 compose 里加 LX_SOURCE_URL 环境变量。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
