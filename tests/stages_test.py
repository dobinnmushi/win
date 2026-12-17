#!/usr/bin/env python3
"""段の計算（lib/win/win/stages.py）の単体試験。窓も D-Bus も使わない。設計の文書の「段の作り方」の表の例をそのまま使う。"""
import importlib.util
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_spec = importlib.util.spec_from_file_location("stages", os.path.join(ROOT, "lib", "win", "win", "stages.py"))
S = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(S)                                    # win パッケージの __init__（D-Bus を引く）を通さずに読む

fails = 0


def check(label, got, want):
    global fails
    ok = got == want
    fails += not ok
    print(f"{'OK ' if ok else 'NG '} {label}: {got!r}" + ("" if ok else f"（期待 {want!r}）"))


def rnd(r):
    return tuple(round(v, 3) for v in r)


def place(state, tiles, wins, area=S.FULL, expr=None, mon="0"):
    return S.apply_placement(state, {"mon": mon, "area": area, "expr": expr, "tiles": tiles, "wins": wins})


def wins_at(state, tiles_wins, mon="0"):
    """windows を、窓がそれぞれのタイルの位置にいるとして作る。"""
    return {w: {"mon": mon, "rect": r} for r, ws in tiles_wins for w in ws}


def shape(node):
    """節を、比べやすい形に: (rect, [段の [マス, ...], ...])。マスはタイルの (rect, wins) か、子の節。"""
    return (rnd(node["rect"]), [[(rnd(c["tile"]), tuple(c["wins"])) if "tile" in c else shape(c["node"]) for c in st["cells"]]
                                for st in node["stages"]])


L, R = (0, 0, .5, 1), (.5, 0, 1, 1)
LT, LB = (0, 0, .5, .5), (0, .5, .5, 1)
T1, T2, T3 = (0, 0, 1 / 3, 1), (1 / 3, 0, 2 / 3, 1), (2 / 3, 0, 1, 1)
C = [(k / 4, 0, (k + 1) / 4, 1) for k in range(4)]

# ---- 領域の求め方（表の 4 例）
check("例1 lr → thirds は画面全体", rnd(S.region_between([L, R], [T1, T2, T3])), (0, 0, 1, 1))
check("例2 lr → 左半分だけ上下に割る は左半分", rnd(S.region_between([L, R], [LT, LB, R])), (0, 0, .5, 1))
check("例3 4 列 → 中の 2 列をまとめる は中央の半分", rnd(S.region_between(C, [C[0], (.25, 0, .75, 1), C[3]])), (.25, 0, .75, 1))
RT, BOT = (.5, 0, 1, .5), (0, .5, 1, 1)
check("例4 左上・左下・右 → 左上・右上・下全体 は画面全体（L 字）", rnd(S.region_between([LT, LB, R], [LT, RT, BOT])), (0, 0, 1, 1))
check("同じ形（lr と v(1,1)）は違うタイルがない", S.region_between([L, R], [(0, 0, .5, 1), (.5, 0, 1, 1)]), None)
check("タイルの隙間（許容差の中）は同じとみなす", S.region_between([L, R], [(.01, .01, .49, .99), (.51, .01, .99, .99)]), None)

# ---- 段の木
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [T1, T2, T3], [3, 4, 5], expr="thirds")
root = st["mons"]["0"]
check("lr → thirds: 画面全体に二段、最上段は thirds", [s["expr"] for s in root["stages"]][:2], ["thirds", "lr"])
st2, out = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2]), (T1, [3]), (T2, [4]), (T3, [5])]))
check("lr → thirds: 窓のない最初の段は消え、二段が残る", shape(st2["mons"]["0"]),
      ((0, 0, 1, 1), [[(rnd(T1), (3,)), (rnd(T2), (4,)), (rnd(T3), (5,))], [(rnd(L), (1,)), (rnd(R), (2,))]]))
check("lr → thirds: 段の外の窓はない", out, {"0": []})
check("lr → thirds: 見えているタイルは thirds の 3 つ", [rnd(t["rect"]) for t in S.view(st2, "0")["tiles"]], [rnd(T1), rnd(T2), rnd(T3)])

# 例2: 左半分だけ（画面全体の layout で、右は同じ窓のまま）
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [LT, LB, R], [3, 4, 2], expr="v(h(1,1),1)")
st, _ = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2]), (LT, [3]), (LB, [4])]))
check("lr → 左を上下に: 二段は左半分の子の節だけ、右はそのまま", shape(st["mons"]["0"]),
      ((0, 0, 1, 1), [[((0, 0, .5, 1), [[(rnd(LT), (3,)), (rnd(LB), (4,))], [(rnd(L), (1,))]]), (rnd(R), (2,))]]))

# 例2 を visual mode の範囲（左半分）で
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [LT, LB], [3, 4], area=L, expr="h(1,1)")
st, _ = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2]), (LT, [3]), (LB, [4])]))
check("範囲を決めた layout でも同じ木になる", shape(st["mons"]["0"]),
      ((0, 0, 1, 1), [[((0, 0, .5, 1), [[(rnd(LT), (3,)), (rnd(LB), (4,))], [(rnd(L), (1,))]]), (rnd(R), (2,))]]))
check("範囲を決めた layout の段は式を持つ", st["mons"]["0"]["stages"][0]["cells"][0]["node"]["stages"][0]["expr"], "h(1,1)")

# 例3: 4 列 → 中の 2 列をまとめる
st = place(S.empty_state(), C, [1, 2, 3, 4])
st = place(st, [(.25, 0, .75, 1)], [5], area=(.25, 0, .75, 1))
st, _ = S.reconcile(st, wins_at(st, [(C[0], [1]), (C[1], [2]), (C[2], [3]), (C[3], [4]), ((.25, 0, .75, 1), [5])]))
check("4 列 → 中をまとめる: 中央の半分が子の節（式の木にない領域）", shape(st["mons"]["0"]),
      ((0, 0, 1, 1), [[(rnd(C[0]), (1,)), ((.25, 0, .75, 1), [[((.25, 0, .75, 1), (5,))], [(rnd(C[1]), (2,)), (rnd(C[2]), (3,))]]),
                       (rnd(C[3]), (4,))]]))

# 例4: L 字。左上は両方で同じだが領域に入る。画面全体の layout なので左上の窓も置き直される
st = place(S.empty_state(), [LT, LB, R], [1, 2, 3])
st = place(st, [LT, RT, BOT], [1, 4, 5])
st, _ = S.reconcile(st, wins_at(st, [(LT, [1]), (LB, [2]), (R, [3]), (RT, [4]), (BOT, [5])]))
check("L 字: 画面全体に二段。左上の窓は新しい段だけにいる", shape(st["mons"]["0"]),
      ((0, 0, 1, 1), [[(rnd(LT), (1,)), (rnd(RT), (4,)), (rnd(BOT), (5,))], [(rnd(LT), ()), (rnd(LB), (2,)), (rnd(R), (3,))]]))

# 仮想の親: (1/1/1),1 と (1/1),1
H3 = [(0, k / 3, .5, (k + 1) / 3) for k in range(3)]
st = place(S.empty_state(), H3 + [R], [1, 2, 3, 4], expr="v(h(1,1,1),1)")
st = place(st, [LT, LB, R], [5, 6, 4], expr="v(h(1,1),1)")
st, _ = S.reconcile(st, wins_at(st, [(H3[0], [1]), (H3[1], [2]), (H3[2], [3]), (R, [4]), (LT, [5]), (LB, [6])]))
root = st["mons"]["0"]
check("仮想の親: 二段は左の列で、親は「(左の領域),1」の段", shape(root),
      ((0, 0, 1, 1), [[((0, 0, .5, 1), [[(rnd(LT), (5,)), (rnd(LB), (6,))], [(rnd(H3[0]), (1,)), (rnd(H3[1]), (2,)), (rnd(H3[2]), (3,))]]),
                       (rnd(R), (4,))]]))

# 同じ形の当て直しはスタック
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [L, R], [3, 4], expr="v(1,1)")
st, _ = S.reconcile(st, wins_at(st, [(L, [1, 3]), (R, [2, 4])]))
check("同じ形の当て直しは段を作らずスタック", shape(st["mons"]["0"]), ((0, 0, 1, 1), [[(rnd(L), (1, 3)), (rnd(R), (2, 4))]]))

# ---- 窓が動いた・閉じた
st0 = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st0 = place(st0, [LT, LB], [3, 4], area=L)
alive = wins_at(st0, [(L, [1]), (R, [2]), (LT, [3]), (LB, [4])])

w = dict(alive)
del w[3]
st, out = S.reconcile(st0, w)
check("(1/1),1 の左上を閉じる: 空のタイルが残り、lr にはならない", shape(st["mons"]["0"]),
      ((0, 0, 1, 1), [[((0, 0, .5, 1), [[(rnd(LT), ()), (rnd(LB), (4,))], [(rnd(L), (1,))]]), (rnd(R), (2,))]]))

w = dict(alive)
del w[1]
st, out = S.reconcile(st0, w)
check("lr の左の窓を閉じる: lr の左の段が消え、分けた段は lr の子の節として残る", shape(st["mons"]["0"]),
      ((0, 0, 1, 1), [[((0, 0, .5, 1), [[(rnd(LT), (3,)), (rnd(LB), (4,))]]), (rnd(R), (2,))]]))

w = {k: v for k, v in alive.items() if k == 2}
st, out = S.reconcile(st0, w)
check("左の窓を全部閉じる: 左は空の形を 1 段残す（子の節のまま）", shape(st["mons"]["0"]),
      ((0, 0, 1, 1), [[((0, 0, .5, 1), [[(rnd(LT), ()), (rnd(LB), ())]]), (rnd(R), (2,))]]))

w = dict(alive)
w[4] = {"mon": "0", "rect": (.1, .55, .45, .9)}
st, out = S.reconcile(st0, w)
check("ドラッグで動いた窓は段の外へ", out, {"0": [4]})
check("ドラッグで動いた窓のタイルは空になる", [t["wins"] for t in S.view(st, "0", out["0"])["tiles"]], [[3], [], [2]])
check("段の外の窓は棚（shelf）に出る", S.view(st, "0", out["0"])["shelf"], [4])

w = dict(alive)
w[9] = {"mon": "0", "rect": R}
w[8] = {"mon": "0", "rect": (.2, .2, .7, .7)}
st, out = S.reconcile(st0, w)
check("記録にない窓: 見えているタイルと同じ位置ならスタックに入る", S.view(st, "0")["tiles"][-1]["wins"], [2, 9])
check("記録にない窓: タイルに合わなければ段の外", out, {"0": [8]})

# keep: 置いた直後でまだ動いている窓は、位置を見ずに記録のタイルにいるものとする
st, out = S.reconcile(st0, {**alive, 3: {"mon": "0", "rect": (.3, .3, .4, .4)}}, keep={3})
check("keep の窓は動いていても段の外へ出さない", (out, S.view(st, "0")["tiles"][0]["wins"]), ({"0": []}, [3]))

# mons: ほかのデスクトップの木は触らない
st = place(S.empty_state(), [L, R], [1, 2], mon="1:A")
st = place(st, [L, R], [3, 4], mon="2:A")
st, out = S.reconcile(st, {3: {"mon": "2:A", "rect": L}, 4: {"mon": "2:A", "rect": R}}, mons={"2:A"})
check("mons の外の木（窓が見えないデスクトップ）は、そのまま", [t["wins"] for t in S.view(st, "1:A")["tiles"]], [[1], [2]])

# win のコマンドで動いた窓: 元のタイルを空にして、新しい配置として扱う
st = place(st0, [R], [1], area=R)
st, out = S.reconcile(st, {**alive, 1: {"mon": "0", "rect": R}})
check("here で右へ動かした窓: 元のタイルから消え、右のタイルのスタックに入る", S.view(st, "0")["tiles"][-1]["wins"], [2, 1])
check("元の lr の左の段は窓がなくなって消える（分けた段は子の節に残る）", shape(st["mons"]["0"]),
      ((0, 0, 1, 1), [[((0, 0, .5, 1), [[(rnd(LT), (3,)), (rnd(LB), (4,))]]), (rnd(R), (2, 1))]]))

# 一部だけ重なる領域: 子の節を含む最小の領域にまとめ直す
st = place(S.empty_state(), C, [1, 2, 3, 4])
st = place(st, [(.25, 0, .75, 1)], [5], area=(.25, 0, .75, 1))
key_cols = st["mons"]["0"]["stages"][0]["cells"][1]["node"]["stages"][1]["key"]
st = S.raise_stage(st, key_cols)                                # 中央を 2 列の段に戻す
check("raise_stage: 中央の節の最上段が 2 列になる", [rnd(t["rect"]) for t in S.view(st, "0")["tiles"]], [rnd(c) for c in C])
st = place(st, [(.5, 0, 1, 1)], [6], area=(.5, 0, 1, 1))     # 3・4 列目をまとめる（中央の節と一部だけ重なる）
child = st["mons"]["0"]["stages"][0]["cells"][1]["node"]
check("一部だけ重なる: 子の節と新しい領域を含む最小の領域にまとめ直す", rnd(child["rect"]), (.25, 0, 1, 1))
check("まとめ直した節の二段目は、元の中央の節と 4 列目", [("node" if "node" in c else rnd(c["tile"])) for c in child["stages"][1]["cells"]],
      ["node", rnd(C[3])])

# 範囲をまたぐタイル: 範囲の外に残る部分は空のタイル
st = place(S.empty_state(), [T1, T2, T3], [1, 2, 3])
st = place(st, [L], [4], area=L)
node = st["mons"]["0"]["stages"][0]["cells"][0]["node"]
check("thirds に左半分を置く: 領域は 1・2 列目", rnd(node["rect"]), (0, 0, .667, 1))
check("thirds に左半分を置く: 新しい段は左半分と、またいだタイルの残り（空）", [(rnd(c["tile"]), tuple(c["wins"])) for c in node["stages"][0]["cells"]],
      [(rnd(L), (4,)), ((.5, 0, .667, 1), ())])

# ---- 段の並び（選んだ段が上、残りは前の順）
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [T1, T2, T3], [3, 4, 5], expr="thirds")
st = place(st, [S.FULL], [6], expr="full")
st, _ = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2]), (T1, [3]), (T2, [4]), (T3, [5]), (S.FULL, [6])]))
exprs = lambda s: [x["expr"] for x in s["mons"]["0"]["stages"]]
check("段の並び: 新しい段ほど上", exprs(st), ["full", "thirds", "lr"])
lr_key = st["mons"]["0"]["stages"][2]["key"]
st = S.raise_stage(st, lr_key)
check("段の並び: lr を選ぶと lr が上、残りは前の順", exprs(st), ["lr", "full", "thirds"])
check("stage_of_window: 窓 4 は thirds の段", S.stage_of_window(st, 4), st["mons"]["0"]["stages"][2]["key"])

# 入れ子の段を選ぶと、たどる親の段も上になる
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [LT, LB], [3, 4], area=L)
st = place(st, [S.FULL], [5], expr="full")
st, _ = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2]), (LT, [3]), (LB, [4]), (S.FULL, [5])]))
k = S.stage_of_window(st, 1)
st = S.raise_stage(st, k)
check("入れ子の段を選ぶ: 親の段も上になり、その段が見える", [t["wins"] for t in S.view(st, "0")["tiles"]], [[1], [2]])

# ---- モニタごと
st = place(S.empty_state(), [L, R], [1, 2], mon="A")
st = place(st, [S.FULL], [2], mon="B")
st, out = S.reconcile(st, {1: {"mon": "A", "rect": L}, 2: {"mon": "B", "rect": S.FULL}})
check("別のモニタへ送った窓は元のモニタのタイルから消える", [t["wins"] for t in S.view(st, "A")["tiles"]], [[1], []])
check("モニタごとに木を持つ", sorted(st["mons"]), ["A", "B"])

# ---- 佐藤さんの手順: 1,1 を置き、左の窓をそのまま使って (1/1),1 を置く
st = place(S.empty_state(), [L, R], [1, 2], expr="1,1")
st = place(st, [LT, LB, R], [1, 3, 2], expr="(1/1),1")
st, _ = S.reconcile(st, {1: {"mon": "0", "rect": LT}, 3: {"mon": "0", "rect": LB}, 2: {"mon": "0", "rect": R}})
check("1,1 → (1/1),1（左の窓を使い回す）: 1,1 の段の子に、左を分けた段が残る", shape(st["mons"]["0"]),
      ((0, 0, 1, 1), [[((0, 0, .5, 1), [[(rnd(LT), (1,)), (rnd(LB), (3,))]]), (rnd(R), (2,))]]))
check("段の名前は 1,1 のまま（左の分け方は子の段）", st["mons"]["0"]["stages"][0]["expr"], "1,1")

# ---- 前面でない段とも比べる: lr・thirds の順に置き、thirds が前のまま (1/1),1 を置く
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [T1, T2, T3], [3, 4, 5], expr="thirds")
st = place(st, [LT, LB, R], [6, 7, 8], expr="(1/1),1")
S._prune(st["mons"]["0"])                              # 窓のいない、最初の空の段を消す（reconcile と同じ）
root = st["mons"]["0"]
check("前面でない lr とも比べる: 根の段は lr と thirds の 2 つ（(1/1),1 は兄弟にならない）", [x["expr"] for x in root["stages"]], ["lr", "thirds"])
check("(1/1),1 は lr の左の子（左半分の範囲に、分けた段と元の左）", shape(root["stages"][0]["cells"][0]["node"]),
      ((0, 0, .5, 1), [[(rnd(LT), (6,)), (rnd(LB), (7,))], [(rnd(L), (1,))]]))
check("lr の右のタイルに、同じ位置に置いた窓 8 が重なる", root["stages"][0]["cells"][1]["wins"], [2, 8])
st = place(st, [L, R], [9, 10], expr="lr")
S._prune(st["mons"]["0"])
check("後ろにある段と同じ形を置き直すと、その段のスタックになる（段は増えない）", len(st["mons"]["0"]["stages"]), 2)
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [S.FULL], [3], expr="full")
S._prune(st["mons"]["0"])
check("どの段とも同じでなければ、今の前面と比べる（full と lr は兄弟）", [x["expr"] for x in st["mons"]["0"]["stages"]], ["full", "lr"])

# ---- 段の並びを重なり順に合わせる（follow_z）
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [T1, T2, T3], [3, 4, 5], expr="thirds")
st, _ = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2]), (T1, [3]), (T2, [4]), (T3, [5])]))
check("follow_z: 記録の最上段は thirds", [s["expr"] for s in st["mons"]["0"]["stages"]], ["thirds", "lr"])
z = {3: 0, 4: 1, 5: 2, 2: 3, 1: 4}                            # lr の窓が手前
check("follow_z: lr の窓が手前なら lr が最上段", [s["expr"] for s in S.follow_z(st, z)["mons"]["0"]["stages"]], ["lr", "thirds"])
check("follow_z: 元の記録は変えない", [s["expr"] for s in st["mons"]["0"]["stages"]], ["thirds", "lr"])
check("follow_z: 浮かせた窓は数えない", [s["expr"] for s in S.follow_z(st, z, ignore=[1, 2])["mons"]["0"]["stages"]], ["thirds", "lr"])
check("follow_z: 手前の窓が同じなら前の順のまま", [s["expr"] for s in S.follow_z(st, {})["mons"]["0"]["stages"]], ["thirds", "lr"])
st = place(S.empty_state(), [L, R], [1, 2], expr="lr")
st = place(st, [LT, LB], [3, 4], area=L, expr="h(1,1)")
st, _ = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2]), (LT, [3]), (LB, [4])]))
z = {3: 0, 4: 1, 2: 2, 1: 3}
check("follow_z: 子の節の中も並べ直す", [s["expr"] for s in S.follow_z(st, z)["mons"]["0"]["stages"][0]["cells"][0]["node"]["stages"]], [None, "h(1,1)"])

# ---- 記録がないとき（Shell の再起動のあと）
st = S.from_inferred("0", [(L, [1]), (R, [2, 7])], expr="lr")
st, out = S.reconcile(st, {1: {"mon": "0", "rect": L}, 2: {"mon": "0", "rect": R}, 7: {"mon": "0", "rect": R},
                           8: {"mon": "0", "rect": (.3, .3, .6, .6)}})
check("配置から読み直す: 1 段、スタックもそのまま", shape(st["mons"]["0"]), ((0, 0, 1, 1), [[(rnd(L), (1,)), (rnd(R), (2, 7))]]))
check("配置から読み直す: 並びの木から外れた窓は段の外", out, {"0": [8]})

# ---- 記録は JSON にできる
import json  # noqa: E402
check("記録は JSON にできて、読み戻しても同じ", json.loads(json.dumps(st)) == st, True)

print("失敗", fails)
sys.exit(1 if fails else 0)
