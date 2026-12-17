#!/usr/bin/env python3
"""段の計算（lib/win/win/stages.py）の単体試験。窓も D-Bus も使わない。設計の文書の「段の木（細分）」の表の例をそのまま使う。"""
import importlib.util
import json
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


def place(state, tiles, wins, expr=None, area=S.FULL, mon="0"):
    return S.apply_placement(state, {"mon": mon, "area": area, "expr": expr, "tiles": tiles, "wins": wins})


def wins_at(state, tiles_wins, mon="0"):
    """windows を、窓がそれぞれのタイルの位置にいるとして作る。"""
    return {w: {"mon": mon, "rect": r} for r, ws in tiles_wins for w in ws}


def tree(state, mon="0"):
    """段の木を、比べやすい形に: 名前（仮想は v と枚数）と子の組。"""
    def name(n):
        return n["expr"] if n["expr"] else (f"v{len(n['tiles'])}" if n["virtual"] else f"{len(n['tiles'])}t")

    def go(n):
        return (name(n), [go(c) for c in sorted(n["children"], key=lambda c: (name(c)))]) if n["children"] else name(n)
    return go(S.build_tree(state["mons"][mon]))


def front(state, mon="0"):
    m = state["mons"][mon]
    n = S._front(m, S.build_tree(m))
    return n["expr"] or [rnd(t) for t in n["tiles"]]


def front_wins(state, mon="0", out=()):
    return [t["wins"] for t in S.view(state, mon, out)["tiles"]]


L, R = (0, 0, .5, 1), (.5, 0, 1, 1)
LT, LB, RT, RB = (0, 0, .5, .5), (0, .5, .5, 1), (.5, 0, 1, .5), (.5, .5, 1, 1)
T1, T2, T3 = (0, 0, 1 / 3, 1), (1 / 3, 0, 2 / 3, 1), (2 / 3, 0, 1, 1)
C = [(k / 4, 0, (k + 1) / 4, 1) for k in range(4)]

# ---- 細分と、共通の粗い分け方
check("quad は lr の細分", S.refines([LT, LB, RT, RB], [L, R]), True)
check("lr は quad の細分ではない", S.refines([L, R], [LT, LB, RT, RB]), False)
check("thirds と lr はどちらの細分でもない", (S.refines([T1, T2, T3], [L, R]), S.refines([L, R], [T1, T2, T3])), (False, False))
check("同じ並び（許容差の中）は同じ形", S.same_shape([L, R], [(.01, .01, .49, .99), (.51, .01, .99, .99)]), True)
check("lr と thirds の共通の粗い分け方は画面全体", [rnd(t) for t in S.join([L, R], [T1, T2, T3])], [(0, 0, 1, 1)])
check("(1/1),1 と 1,(1/1) の共通の粗い分け方は lr", sorted(rnd(t) for t in S.join([LT, LB, R], [L, RT, RB])), [rnd(L), rnd(R)])
check("4 列と、中をまとめた 3 列の共通の粗い分け方は 3 列", sorted(rnd(t) for t in S.join(C, [C[0], (.25, 0, .75, 1), C[3]])),
      [rnd(C[0]), (.25, 0, .75, 1), rnd(C[3])])

# ---- 佐藤さんの手順: lr → 1,(1/1) → quad は一本の親子
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [L, RT, RB], [None, 3, 4], "1,(1/1)")
check("lr → 1,(1/1): 1,(1/1) は lr の子", tree(st), ("lr", ["1,(1/1)"]))
st = place(st, [LT, LB, RT, RB], [5, 6, None, None], "quad")
check("→ quad: quad は 1,(1/1) の子（lr の孫）", tree(st), ("lr", [("1,(1/1)", ["quad"])]))
check("前面は最後に置いた quad", front(st), "quad")
check("同じ位置のタイルは共有: lr の左には窓 1、quad の右上は 1,(1/1) と同じ窓 3",
      [c["wins"] for c in S.view(st, "0")["tree"]["stages"][0]["cells"]] + [front_wins(st)[2]], [[1], [2], [3]])
st = place(st, [T1, T2, T3], [7, 8, 9], "thirds")
check("→ thirds: 仮想の画面全体の下に、lr の系統と thirds が兄弟", tree(st), ("v1", [("lr", [("1,(1/1)", ["quad"])]), "thirds"]))

# ---- 仮想の親: (1/1),1 と 1,(1/1) は、共通の粗い分け方 lr を仮想の親にする
st = place(S.empty_state(), [LT, LB, R], [1, 2, 3], "(1/1),1")
st = place(st, [L, RT, RB], [4, 5, 6], "1,(1/1)")
check("(1/1),1 と 1,(1/1): 仮想の lr の下の兄弟", tree(st), ("v2", ["(1/1),1", "1,(1/1)"]))
st = place(st, [LT, LB, RT, RB], [7, 8, 9, 10], "quad")
check("quad は、親の候補のうち後に置いた 1,(1/1) の子", tree(st), ("v2", ["(1/1),1", ("1,(1/1)", ["quad"])]))
k = S.view(st, "0")["tree"]["stages"]
k = next(s["key"] for s in k if s["expr"] == "(1/1),1")
st2 = S.raise_stage(st, k)
check("(1/1),1 を選び直すと、quad はそちらの子になる（後に使ったほう）", tree(st2), ("v2", [("(1/1),1", ["quad"]), "1,(1/1)"]))
st3 = place(st, [L, R], [11, 12], "lr")
check("あとから lr を置くと、仮想の親が記録の lr に置き換わる", tree(st3), ("lr", ["(1/1),1", ("1,(1/1)", ["quad"])]))

# ---- 子を先に置いてから、粗い段を置く
st = place(S.empty_state(), [LT, LB, RT, RB], [1, 2, 3, 4], "quad")
st = place(st, [L, R], [5, 6], "lr")
check("quad → lr: lr が親になり、quad はその子", tree(st), ("lr", ["quad"]))

# ---- 範囲を決めた layout: thirds の左に半分を置く
st = place(S.empty_state(), [T1, T2, T3], [1, 2, 3], "thirds")
st = place(st, [L], [4], area=L)
tl = S.view(st, "0")["tiles"]
check("thirds に左半分を置く: 新しい段は左半分（窓 4）、またいだタイルの残り（空）、右の列", [(rnd(t["rect"]), t["wins"]) for t in tl],
      [(rnd(L), [4]), ((.5, 0, .667, 1), []), (rnd(T3), [3])])
check("左半分の段と thirds は、仮想の 2 列（左 2/3・右 1/3）の下の兄弟", tree(st), ("v2", ["3t", "thirds"]))

# ---- 同じ形の当て直しはスタック
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [L, R], [3, 4], "lr")
check("同じ形の当て直しは段を作らずスタック", (len(st["mons"]["0"]["stages"]), front_wins(st)), (1, [[1, 3], [2, 4]]))
st = place(st, [T1, T2, T3], [5, 6, 7], "thirds")
st = place(st, [L, R], [8, 9], "lr")
check("後ろにある段と同じ形も、その段のスタックになり前面へ", (len(st["mons"]["0"]["stages"]), front(st), front_wins(st)),
      (2, "lr", [[1, 3, 8], [2, 4, 9]]))

# ---- 窓が閉じた・動いた
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [LT, LB, R], [3, 4, None], "(1/1),1")
st, out = S.reconcile(st, wins_at(st, [(L, [1]), (LT, [3]), (R, [2])]))
check("(1/1),1 の左下を閉じる: 空のタイルが残り、形はそのまま", front_wins(st), [[3], [], [2]])
st, out = S.reconcile(st, wins_at(st, [(LT, [3]), (R, [2])]))
check("lr の左の窓を閉じても、右の窓 2 を共有しているので lr は残る", tree(st), ("lr", ["(1/1),1"]))
st, out = S.reconcile(st, wins_at(st, [(LT, [3])]))
check("右の窓も閉じると、窓のない lr は消える（今のまま消す）", tree(st), "(1/1),1")
st, out = S.reconcile(st, {})
check("窓を全部閉じても、モニタの最後の 1 段は形を残す", (tree(st), front_wins(st)), ("(1/1),1", [[], [], []]))

st = place(S.empty_state(), [T1, T2, T3], [1, 2, 3], "thirds")
w = wins_at(st, [(T1, [1]), (T3, [3])])
w[2] = {"mon": "0", "rect": (.4, .3, .6, .5)}
st, out = S.reconcile(st, w)
check("ドラッグで動いた窓は段の外へ", out, {"0": [2]})
check("ドラッグで動いた窓のタイルは空になる", front_wins(st), [[1], [], [3]])
check("段の外の窓は棚（shelf）に出る", S.view(st, "0", out["0"])["shelf"], [2])
w = wins_at(st, [(T1, [1]), (T3, [3, 9])])
w[8] = {"mon": "0", "rect": (.1, .1, .2, .2)}
st, out = S.reconcile(st, w)
check("記録にない窓: 前面の段のタイルと同じ位置ならスタックに入る", front_wins(st)[2], [3, 9])
check("記録にない窓: タイルに合わなければ段の外", out, {"0": [8]})
w = wins_at(st, [(T3, [3, 9])])
w[1] = {"mon": "0", "rect": (.4, .4, .5, .5)}
st, out = S.reconcile(st, w, keep=[1])
check("keep の窓（置いた直後で、まだ動いている）は段の外へ出さない", (out, front_wins(st)[0]), ({"0": []}, [1]))
st2 = place(st, [L, R], [11, 12], "lr", mon="1:A")
st3, out = S.reconcile(st2, wins_at(st2, [(T1, [1])]), mons=["0"])
check("mons の外の記録（窓が見えないデスクトップ）は、そのまま", front_wins(st3, "1:A"), [[11], [12]])

# ---- win のコマンドで動いた窓: 元のタイルから消え、新しい配置として扱う
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [R], [1], area=R)
check("here で右へ動かした窓: 元のタイルから消え、右のタイルのスタックに入る", front_wins(st), [[], [2, 1]])
check("同じ形なので段は増えない", len(st["mons"]["0"]["stages"]), 1)
st = place(st, [L], [2], mon="1:A")
check("別のモニタへ送った窓は元のモニタのタイルから消える", (front_wins(st), sorted(st["mons"])), ([[], [1]], ["0", "1:A"]))

# ---- 前面の段（重なり順）
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [T1, T2, T3], [3, 4, 5], "thirds")
check("前面は最後に置いた thirds", front(st), "thirds")
z = {3: 0, 4: 1, 5: 2, 1: 3, 2: 4}
check("follow_z: lr の窓が手前なら lr が前面", front(S.follow_z(st, z)), "lr")
check("follow_z: 元の記録は変えない", front(st), "thirds")
check("follow_z: 浮かせた窓は数えない", front(S.follow_z(st, z, ignore=[1, 2])), "thirds")
check("follow_z: 重なり順がなければ今のまま", front(S.follow_z(st, {})), "thirds")
check("follow_z: 兄弟の並び（zorder）は手前の窓の順", [s["expr"] for s in S.view(S.follow_z(st, z), "0")["tree"]["stages"]], [None, "lr", "thirds"])
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [L, RT, RB], [None, 3, 4], "1,(1/1)")
check("親と子が共有する窓 1 が手前: 今の前面（子）を保つ", front(S.follow_z(st, {3: 0, 4: 1, 2: 2, 1: 3})), "1,(1/1)")
check("右の窓 2 が手前なら、それを持つ lr", front(S.follow_z(st, {3: 0, 4: 1, 1: 2, 2: 3})), "lr")
check("stage_of_window: 前面の段にいればその段", [S.stage_of_window(st, w) == st["mons"]["0"]["front"] for w in (1, 3)], [True, True])
check("stage_of_window: 前面の段にいなければ、それを持つ段", S.stage_of_window(st, 2), st["mons"]["0"]["stages"][0]["key"])

# ---- 仮想の段も選べる
st = place(S.empty_state(), [LT, LB, R], [1, 2, 3], "(1/1),1")
st = place(st, [L, RT, RB], [4, 5, 6], "1,(1/1)")
v = S.view(st, "0")["tree"]
check("view: 木は根から深さ優先、親の key と仮想の印", [(s["virtual"], s["parent"] is None) for s in v["stages"]], [(True, True), (False, False), (False, False)])
check("view: 仮想の段のマスは、そのタイルの窓（共有のマス）", v["stages"][0]["cells"][1]["wins"], [3])
st2 = S.raise_stage(st, v["stages"][0]["key"])
check("仮想の lr を前面にできる（左は 1,(1/1) で置いた窓 4）", (front(st2), front_wins(st2)), ([rnd(L), rnd(R)], [[4], [3]]))
check("知らない段の名前では、記録を変えない", S.raise_stage(st, "nope") == st, True)

# ---- 記録がないとき（Shell の再起動のあと）
st = S.from_inferred("0", [(L, [1]), (R, [2, 7])], "lr")
check("配置から読み直す: 1 段、スタックもそのまま", (tree(st), front_wins(st)), ("lr", [[1], [2, 7]]))
st = S.with_empty(S.empty_state(), "0")
check("窓のないモニタ: 空のタイル 1 枚の段", front_wins(st), [[]])

# ---- 記録は JSON にできる
st = place(S.from_inferred("0", [(L, [1]), (R, [2])], "lr"), [T1, T2, T3], [3, 4, 5], "thirds")
check("記録は JSON にできて、読み戻しても同じ", json.loads(json.dumps(st)) == st, True)

print("失敗", fails)
sys.exit(1 if fails else 0)
