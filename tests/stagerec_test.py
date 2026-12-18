#!/usr/bin/env python3
"""段の記録の出し入れ（lib/win/win/stagerec.py）と、undo との組み合わせの試験。Shell も D-Bus も使わず、
窓（Window Calls）と win-helper@local の記録を模擬に差し替える。"""
import json
import os
import sys
import tempfile
import warnings

warnings.filterwarnings("ignore")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
tmp = tempfile.mkdtemp(prefix="win-stagerec-")
os.environ["WIN_UNDO"] = os.path.join(tmp, "undo.json")
os.environ["XDG_CONFIG_HOME"] = tmp
sys.path.insert(0, os.path.join(ROOT, "lib", "win"))
from win import screen, stagerec, stages, undo  # noqa: E402

fails = 0


def check(label, got, want):
    global fails
    ok = got == want
    fails += not ok
    print(f"{'OK ' if ok else 'NG '} {label}: {got!r}" + ("" if ok else f"（期待 {want!r}）"))


class FakeHelper:
    """win-helper@local の段の記録（StagesGet・StagesSet・StagesSnapshot・StagesRestore）と同じ働き。"""

    def __init__(self):
        self.json, self.snaps, self.next = "", {}, 0

    def __call__(self, method, fmt=None, *args):
        if method == "StagesGet":
            return (self.json,)
        if method == "StagesSet":
            self.json = args[0]
            return (True,)
        if method == "StagesSnapshot":
            self.next += 1
            self.snaps[self.next] = self.json
            return (self.next, self.json)
        if method == "StagesRestore":
            if args[0] not in self.snaps:
                return (False,)
            self.json = self.snaps[args[0]]
            return (True,)
        raise AssertionError(method)


class FakeWC:
    """Window Calls の模擬。窓は {ID: [x, y, w, h]}（並べた順が重なり順。下 → 上）。"""

    def __init__(self, wins):
        self.wins = dict(wins)

    def list(self):
        return [{"id": i, "window_type": 0, "wm_class": f"app{i}", "in_current_workspace": True, "workspace": 0,
                 "focus": k == len(self.wins) - 1} for k, i in enumerate(self.wins)]

    def details(self, wid):
        x, y, w, h = self.wins[wid]
        return {"x": x, "y": y, "width": w, "height": h, "minimized": False}

    def rect(self, wid):
        return tuple(self.wins[wid])

    def move(self, wid, rect):
        self.wins[wid] = list(rect)
        self.wins[wid] = self.wins.pop(wid)                    # 動かした窓は前面へ


helper = FakeHelper()
stagerec._call = helper
SCREEN = screen.Screen((0, 0, 1000, 1000), True, "A")
screen.all_screens = lambda: [SCREEN]
_load = screen.load_config
screen.load_config = lambda: dict(_load(), insets={"top": 0, "bottom": 0, "left": 0, "right": 0})

L, R = (0, 0, 500, 1000), (500, 0, 500, 1000)
T = [(0, 0, 333, 1000), (333, 0, 334, 1000), (667, 0, 333, 1000)]
wc = FakeWC({3: (100, 100, 300, 300), 1: L, 2: R})


def tiles():
    st, out, _w, _ws = stagerec.current(wc, screen.load_config())
    v = stages.view(st, "0:A", out.get("0:A", []))
    return [t["wins"] for t in v["tiles"]], v["shelf"], [s["expr"] for s in v["tree"]["stages"]]


# 記録がないときは、今の配置から逆算した 1 段
check("記録がないとき: 今の配置から 1 段。重なって外れた窓（下にあるもの）は段の外", tiles(), ([[1], [2]], [3], ["v(1,1)"]))
check("読むだけでは、Shell の記録を書かない", helper.json, "")

# layout thirds（窓 3・1・2 を置く）
ent = undo.begin(wc, "layout thirds")
ent.add(wc, [1, 2, 3])
ent.commit()
check("動かす前に、記録のないモニタを今の配置から読み直して覚える", sorted(json.loads(helper.json)["mons"]), ["0:A"])
for wid, r in zip([3, 1, 2], T):
    wc.move(wid, r)
ent.placed([(r, w) for r, w in zip(T, [3, 1, 2])], (0, 0, 1000, 1000), "thirds")
check("thirds を置いたあと: 最上段は thirds。lr の段は窓がいなくなって消える", tiles(), ([[3], [1], [2]], [], ["thirds"]))

# 窓 4 を開いて、左の半分に place（今の並びにない枠）
wc.wins[4] = [200, 200, 100, 100]
ent = undo.begin(wc, "place")
ent.add(wc, [4])
ent.commit()
wc.move(4, L)
ent.placed([(L, 4)])
st, out, _w, _ws = stagerec.current(wc, screen.load_config())
v = stages.view(st, "0:A")
check("thirds の左に半分を置く: 新しい段は左半分（窓 4）、またいだタイルの残り（空）、右の列（窓 2）", [t["wins"] for t in v["tiles"]], [[4], [], [2]])
check("段は左半分の段と thirds の 2 つ（使った順）", [s["expr"] for s in v["tree"]["stages"]], [None, "thirds"])

# undo で、記録も動かす前の写しに戻る
saved = helper.json
data = undo._read()
check("undo の記録に、段の写しの番号が入る", "stages" in data[-1], True)
stagerec.restore(data[-1]["stages"])
wc.move(4, (200, 200, 100, 100))
check("写しに戻すと、thirds だけの記録に戻る", tiles(), ([[3], [1], [2]], [4], ["thirds"]))
check("写しが消えていたら（Shell の再起動）、記録を空にして配置から読み直させる", (stagerec.restore(9999), helper.json), (None, ""))
check("記録が空なら、また今の配置から 1 段（前面の小さな窓 4 に重なった窓 3 が外れる。今の逆算と同じ）", tiles()[:2], ([[4], [1], [2]], [3]))

# send などで同じコマンドの中で続けて置く
helper.json = saved
ent = undo.begin(wc, "send")
wc.move(1, (0, 0, 333, 500))
ent.placed([((0, 0, 333, 500), 1)])
wc.move(2, (0, 500, 333, 500))
ent.placed([((0, 500, 333, 500), 2)])
st, out, _w, _ws = stagerec.current(wc, screen.load_config())
check("続けて置いた 2 つは、どちらも記録に残る", stages.stage_of_window(st, 1) is not None and stages.stage_of_window(st, 2) is not None, True)

# set の再現（位置がばらばらな窓）: 重ならない並びにし、重なった窓は段の外
helper.json = ""
wc = FakeWC({3: (100, 100, 300, 300), 1: L, 2: R})
ent = undo.begin(wc, "set")
ent.placed_rects([((100, 100, 300, 300), 3), (L, 1), (R, 2)], (0, 0, 1000, 1000))
check("set: 重ならない並び（lr）が段になり、重なった窓 3 は段の外", tiles()[:2], ([[1], [2]], [3]))

# win mode の番号（tile_stacks）: 最上段のタイル（空のタイルも番号を持つ）、続きは段の外の窓の棚
from win import appstate  # noqa: E402
appstate.default_screen = lambda: SCREEN
appstate.load_config = screen.load_config
helper.json = ""
wc = FakeWC({1: T[0], 2: T[1], 3: T[2]})
ent = undo.begin(wc, "layout thirds")
ent.placed([(r, w) for r, w in zip(T, [1, 2, 3])], (0, 0, 1000, 1000), "thirds")
wc.wins[4] = list(L)
ent = undo.begin(wc, "place")
ent.placed([(L, 4)])
wc.wins[5] = [100, 100, 300, 300]
sts = appstate.tile_stacks(wc, SCREEN)
check("最上段: 左半分（窓 4）、またいだ残り（空）、右の列（窓 3）", [(t["index"], [w["id"] for w in t["layers"]], t["top"], t["empty"]) for t in sts],
      [(1, [4], 4, False), (2, [], None, True), (3, [3], 3, False)])
check("空のタイルの枠は、タイルそのもの", sts[1]["rect"], (500, 0, 167, 1000))
ex = appstate.extra_stacks(wc, sts, SCREEN)
check("段の外の窓（記録のない窓 5）は棚。番号はタイルの続き", [(t["index"], t["top"], t.get("shelf")) for t in ex], [(4, 5, True)])
check("段の一覧: 左半分の段と thirds。式のない段は、名前つきの型か、形から求めた式で呼ぶ",
      [(s["expr"], len(s["cells"])) for s in sts.stages["stages"]], [("v(3,1,2)", 3), ("thirds", 3)])
check("段の一覧の前面は、左半分の段", sts.stages["front"], sts.stages["stages"][0]["key"])
from win import dbus as wdbus  # noqa: E402
check("@slot:2 は空のタイル（窓なし）、@slot:4 は棚の窓 5", ([w["id"] for w in wdbus.at_windows(wc, "@slot:2")], [w["id"] for w in wdbus.at_windows(wc, "@slot:4")]), ([], [5]))

# 段の切り替え（補助プロセスの stage の依頼）: 後ろの thirds を前面にする
low = sts.stages["stages"][1]["key"]
check("段を最上段として記録できる", stagerec.raise_stage(low), True)
for i in (1, 2):                                            # 拡張は切り替えるとき、その段の窓を前面へ出す
    wc.wins[i] = wc.wins.pop(i)
check("切り替えたあと: 最上段は thirds の 3 列（窓は動かしていない）", [[w["id"] for w in t["layers"]] for t in appstate.tile_stacks(wc, SCREEN)], [[1], [2], [3]])
check("窓 4 は下の段に残る（棚には出ない）", [t["top"] for t in appstate.extra_stacks(wc, appstate.tile_stacks(wc, SCREEN), SCREEN)], [5])
wc.wins[4] = wc.wins.pop(4)                                 # win mode を通さずに窓 4 を前面へ（Alt+Tab など）
check("記録より重なり順を見る: 前面に出た窓 4 の段が最上段", [[w["id"] for w in t["layers"]] for t in appstate.tile_stacks(wc, SCREEN)], [[4], [], [3]])
check("浮かせた窓は数えない: 窓 4 を除けば thirds の窓が手前", [[w["id"] for w in t["layers"]] for t in appstate.tile_stacks(wc, SCREEN, floating=[4])], [[1], [2], [3]])
for i in (1, 2):
    wc.wins[i] = wc.wins.pop(i)
before = helper.json
stagerec.raise_stage("nope")
check("知らない段の名前では、記録の中身を変えない", json.loads(helper.json) == json.loads(before), True)

# visual mode の範囲（--area）: 書き方の読み取り、place・here の置き先、layout の分け方、補助プロセスの layouts
check("--area を読む", screen.parse_area("10,20,300.4,400"), (10, 20, 300, 400))
for bad in ("1,2,3", "a,b,c,d", "0,0,0,10"):
    try:
        screen.parse_area(bad)
        check(f"読めない範囲 {bad} は失敗", "通った", "WinError")
    except screen.WinError:
        check(f"読めない範囲 {bad} は失敗", "WinError", "WinError")
from win import cli, overlay, layouts as wlayouts  # noqa: E402
par = cli.build_parser()[0]
check("here・place・layout が --area を受け取る",
      [par.parse_args(["here", "--area", "0,0,10,10"]).area, par.parse_args(["place", "--area", "0,0,10,10", "1"]).area,
       par.parse_args(["layout", "--area", "0,0,10,10", "lr"]).area], ["0,0,10,10"] * 3)
t = overlay.area_target((0, 0, 500, 1000), SCREEN)
check("範囲の置き先は、その枠に置く（空きと同じ扱い）", (t["id"], t["free"], t["area"], t["abs"]), (None, True, True, (0, 0, 500, 1000)))
from win.cmdline import CmdLine  # noqa: E402
cl = CmdLine.__new__(CmdLine)                   # D-Bus に繋がない（範囲を渡せば、モニタを尋ねない）
lr = next(x for x in cl.layouts([0, 0, 1000, 500])["layouts"] if x["name"] == "lr")
check("layouts に範囲を添えると、その範囲を分ける", [r[0] + r[2] <= 1000 and r[3] == 500 for r in lr["rects"]], [True, True])
check("layout_expr も同じ", cl.layout_expr("1,1", [100, 0, 400, 300])["rects"][0][:2], [100, 0])

# モニタの見分け方（段の記録の鍵）。GNOME と同じ規則: EDID がそろえば EDID、どれか分からなければ差し口の名前
check("EDID がそろったモニタ", screen.monitor_ident(("DP-1", "LEN", "E27Q-40", "V1")), "EDID:LEN:E27Q-40:V1")
check("シリアルが分からないモニタは差し口の名前", screen.monitor_ident(("eDP-1", "BOE", "0x0b9a", "unknown")), "CONNECTOR:eDP-1")
check("空のシリアルも同じ", screen.monitor_ident(("HDMI-1", "GSM", "LG", "")), "CONNECTOR:HDMI-1")
DOCK = screen.Screen((0, 0, 1000, 1000), True, "DP-5", "EDID:LEN:E27Q-40:V1")
check("鍵は差し口の名前ではなくモニタそのもの", stagerec.mon_key(0, DOCK), "0:EDID:LEN:E27Q-40:V1")
check("見分け方のない Screen は、これまでどおり差し口の名前", stagerec.mon_key(0, SCREEN), "0:A")
old_rec = {"version": 2, "next": 1, "mons": {"0:DP-5": {"stages": [], "cells": [], "front": None, "zorder": []},
                                              "1:DP-5": {"stages": [], "cells": [], "front": None, "zorder": []}}}
moved = stagerec.ensure(wc, screen.load_config(), old_rec, [DOCK], 0)
check("差し口の名前で記録していたものは、新しい鍵へ移す（ほかのデスクトップのものはそのまま）", sorted(moved["mons"]), ["0:EDID:LEN:E27Q-40:V1", "1:DP-5"])
check("移したものは中身を変えない", moved["mons"]["0:EDID:LEN:E27Q-40:V1"], old_rec["mons"]["0:DP-5"])

# 拡張がない（古い）ときは何もしない
def missing(*a):
    raise stagerec.WinError("no helper")
stagerec._call = missing
ent = undo.begin(wc, "layout lr")
ent.placed([(L, 1)])
check("拡張がないとき: undo の記録に写しの番号を入れず、コマンドも止めない", ("stages" in ent.record(), ent.stages.ok), (False, False))

print("失敗", fails)
sys.exit(1 if fails else 0)
