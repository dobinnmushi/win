#!/usr/bin/env python3
"""閉じるときの確認（lib/win/win/closeprompt.py）の、別プロセスで読む仕組みの単体試験。
確認を出すアプリは使わない（本物の確認は、画面なしの LibreOffice Calc・GTK で、または実機で確かめる）。
- 存在しないプロセスの確認: 読めないことを、すぐに返す
- 上限の時間を超えたら、子プロセスを止めて None を返す（補助プロセスを待たせない）
- 補助プロセスの依頼（closeprompt・closepress）が、別プロセスの結果を答えにする"""
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "lib", "win"))
from win import closeprompt             # noqa: E402

fails = 0


def check(label, got, want):
    global fails
    ok = got == want
    fails += not ok
    print(("ok  " if ok else "NG  ") + label + ("" if ok else f": {got!r} != {want!r}"))


NOPID = 2 ** 22 + 12345                 # どのプロセスの番号でもない
t0 = time.monotonic()
# アクセシビリティのバスがない環境では、AT-SPI が子プロセスごと落ちる（dbind-ERROR）。そのときも None が返り、補助プロセスは落ちない
r = closeprompt.run_isolated({"op": "find", "pid": NOPID, "title": None})
check("ない窓の確認は読めない（prompt は None。バスがなく子が落ちたら None）", r in ({"prompt": None}, None), True)
r = closeprompt.run_isolated({"op": "press", "pid": NOPID, "title": None, "index": 0, "label": "x"})
check("ない窓の確認は押せない", r in ({"ok": False}, None), True)
check("上限より早く戻る", time.monotonic() - t0 < 2 * closeprompt.HARD_LIMIT, True)

t0 = time.monotonic()
check("上限を超えたら None", closeprompt.run_isolated({"op": "find", "pid": NOPID, "title": None}, limit=0.001), None)
check("打ち切りは待たない", time.monotonic() - t0 < 1.0, True)
left = subprocess.run(["pgrep", "-f", "win.closeprompt"], capture_output=True, text=True).stdout.strip()
check("打ち切った子プロセスは残らない", left, "")

from win import cmdline                 # noqa: E402
cl = cmdline.CmdLine.__new__(cmdline.CmdLine)
cl.monitor = None
check("closeprompt の依頼", cl.handle({"op": "closeprompt", "pid": NOPID, "title": None}), {"prompt": None})
check("closepress の依頼", cl.handle({"op": "closepress", "pid": NOPID, "title": None, "index": 0, "label": "x"}), {"ok": False})
check("読み書きの間も slots は待たずに答える", "slots" in cmdline.READ_DURING_RUN and "closeprompt" in cmdline.ANSWER_ASIDE, True)
print(f"失敗 {fails}")
sys.exit(1 if fails else 0)
