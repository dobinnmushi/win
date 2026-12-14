#!/usr/bin/env python3
"""配置・移動の命令の速さを、win mode と同じ道筋（常駐の補助プロセス win _cmdline）で測る。実機で前後を比べるための道具。

  python3 tests/timing.py                  # 既定の命令（下の DEFAULT）を 5 回ずつ
  python3 tests/timing.py -n 3 "layout lr @focused @prev" "undo"
  python3 tests/timing.py --cli            # 比較用: 命令ごとに win を起動する道筋（GNOME のショートカットと同じ）

注意: 実際に窓を動かす（既定の命令は、動かしたあと undo・send prev で戻す組）。
元に戻す記録・履歴・使用の記録は一時ディレクトリに書くので、普段の undo の記録は変えない。
測るもの:
  run   … 命令を頼んでから答えが返るまで（win mode で、命令のあと次のキーが効くまでの時間にあたる）
  slots … 命令を頼んだ 60 ミリ秒後に「いまの並び」を頼み、その答えが返るまで（命令の実行中に、画面の枠を描き直せるまでの時間）
D-Bus の代役（tests の外の mockshell）が動いていれば、命令ごとの D-Bus の呼び出し回数も出す。
"""
import argparse
import json
import os
import statistics
import subprocess
import sys
import tempfile
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WIN = os.path.join(ROOT, "bin", "win")
DEFAULT = ["layout lr @focused @prev", "undo", "send next", "send prev", "here @prev", "undo"]


class Helper:
    def __init__(self, env):
        self.p = subprocess.Popen([sys.executable, WIN, "_cmdline"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  text=True, env=env, bufsize=1)
        self.n, self.lock, self.waiters, self.got = 0, threading.Lock(), {}, {}
        threading.Thread(target=self._reader, daemon=True).start()

    def _reader(self):
        for line in self.p.stdout:
            msg = json.loads(line)
            ev = self.waiters.get(msg.get("id"))
            self.got[msg.get("id")] = (time.perf_counter(), msg)
            if ev:
                ev.set()

    def send(self, obj):
        with self.lock:
            self.n += 1
            rid = self.n
            self.waiters[rid] = threading.Event()
            self.p.stdin.write(json.dumps({**obj, "id": rid}) + "\n")
            self.p.stdin.flush()
        return rid, time.perf_counter()

    def wait(self, rid, timeout=60):
        if not self.waiters[rid].wait(timeout):
            raise TimeoutError(rid)
        return self.got[rid]

    def close(self):
        self.p.stdin.close()
        self.p.wait(5)


def mock_stats(reset=False):
    try:
        from gi.repository import Gio
        bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        r = bus.call_sync("org.gnome.Shell", "/org/local/Mock", "org.local.Mock", "Reset" if reset else "Stats",
                          None, None, 0, 1000, None)
        return None if reset else json.loads(r.unpack()[0])
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("lines", nargs="*", help="測る win の命令（win は省く）。省くと既定の組")
    ap.add_argument("-n", type=int, default=5, help="繰り返す回数（既定 5）")
    ap.add_argument("--cli", action="store_true", help="補助プロセスでなく、命令ごとに win を起動して測る")
    ap.add_argument("--no-slots", action="store_true", help="実行中の slots の測定をしない")
    a = ap.parse_args()
    lines = a.lines or DEFAULT
    tmp = tempfile.mkdtemp(prefix="win-timing-")
    env = dict(os.environ, XDG_STATE_HOME=tmp, WIN_UNDO=os.path.join(tmp, "undo.json"), WIN_USAGE=os.path.join(tmp, "usage.log"))
    runs = {l: [] for l in lines}
    slots = {l: [] for l in lines}
    calls = {}
    h = None if a.cli else Helper(env)
    if h:
        h.wait(h.send({"op": "slots"})[0])                # 起動と読み込みを済ませておく（win mode では、モードに入ったとき裏で起こす）
    for _ in range(a.n):
        for line in lines:
            mock_stats(reset=True)
            if a.cli:
                t0 = time.perf_counter()
                p = subprocess.run([sys.executable, WIN, *line.split()], env=env, capture_output=True, text=True)
                runs[line].append((time.perf_counter() - t0) * 1000)
                if p.returncode:
                    print(f"  {line}: rc={p.returncode} {p.stderr.strip()[:200]}", file=sys.stderr)
            else:
                rid, t0 = h.send({"op": "run", "line": line})
                sid = None
                if not a.no_slots:
                    time.sleep(0.06)
                    sid, s0 = h.send({"op": "slots"})
                t1, msg = h.wait(rid)
                runs[line].append((t1 - t0) * 1000)
                if msg.get("kind") == "error":
                    print(f"  {line}: {msg.get('text', '')[:200]}", file=sys.stderr)
                if sid:
                    s1, _m = h.wait(sid)
                    slots[line].append((s1 - s0) * 1000)
            st = mock_stats()
            if st is not None:
                calls[line] = st
            time.sleep(0.3)
    if h:
        h.close()
    print(f"{'命令':<28} {'run 中央値':>10} {'最小':>7} {'最大':>7}" + ("" if a.cli or a.no_slots else f" {'slots 中央値':>12}"))
    for line in lines:
        r = runs[line]
        row = f"{line:<28} {statistics.median(r):>9.0f}ms {min(r):>5.0f}ms {max(r):>5.0f}ms"
        if slots[line]:
            row += f" {statistics.median(slots[line]):>11.0f}ms"
        print(row)
    if calls:
        print("\nD-Bus の呼び出し（最後の 1 回）:")
        for line in lines:
            c = calls.get(line, {})
            print(f"  {line:<26} 計 {sum(c.values()):>3}  " + " ".join(f"{k}={v}" for k, v in sorted(c.items())))
    return 0


if __name__ == "__main__":
    sys.exit(main())
