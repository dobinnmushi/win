#!/usr/bin/env python3
"""段の計算（lib/win/win/stages.py）の単体試験。窓も D-Bus も使わない。"""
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


def names(state, mon="0"):
    """モニタの段の名前（式。式がなければタイルの枚数と t）を、名前の順に。段どうしに親子はない。"""
    return sorted(st["expr"] or f"{len(st['tiles'])}t" for st in state["mons"][mon]["stages"])


def front(state, mon="0"):
    m = state["mons"][mon]
    n = S._front(m)
    return n["expr"] or [rnd(t) for t in n["tiles"]]


def front_wins(state, mon="0", out=()):
    return [t["wins"] for t in S.view(state, mon, out)["tiles"]]


L, R = (0, 0, .5, 1), (.5, 0, 1, 1)
LT, LB, RT, RB = (0, 0, .5, .5), (0, .5, .5, 1), (.5, 0, 1, .5), (.5, .5, 1, 1)
T1, T2, T3 = (0, 0, 1 / 3, 1), (1 / 3, 0, 2 / 3, 1), (2 / 3, 0, 1, 1)
C = [(k / 4, 0, (k + 1) / 4, 1) for k in range(4)]

# ---- 同じ形
check("同じ並び（許容差の中）は同じ形", S.same_shape([L, R], [(.01, .01, .49, .99), (.51, .01, .99, .99)]), True)
check("並びの順が違っても同じ形", S.same_shape([L, R], [R, L]), True)
check("枚数が違えば別の形", S.same_shape([L, R], [L, RT, RB]), False)

# ---- 佐藤さんの手順: lr → 1,(1/1) → quad → thirds。段は親子なしに並ぶ
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [L, RT, RB], [None, 3, 4], "1,(1/1)")
st = place(st, [LT, LB, RT, RB], [5, 6, None, None], "quad")
check("lr → 1,(1/1) → quad: 3 つの段", names(st), ["1,(1/1)", "lr", "quad"])
check("前面は最後に置いた quad", front(st), "quad")
v = S.view(st, "0")["tree"]["stages"]
check("view: 段は使った順（新しい順）。親子の印はない", [(s["expr"], sorted(s)) for s in v],
      [(e, ["cells", "expr", "key", "wins"]) for e in ("quad", "1,(1/1)", "lr")])
check("同じ位置のタイルは共有: lr の左には窓 1、quad の右上は 1,(1/1) と同じ窓 3",
      [c["wins"] for c in v[2]["cells"]] + [front_wins(st)[2]], [[1], [2], [3]])
st = place(st, [T1, T2, T3], [7, 8, 9], "thirds")
check("→ thirds: 段が 1 つ増えるだけ", names(st), ["1,(1/1)", "lr", "quad", "thirds"])

# ---- 互いの細分でない段も、ひし形になる段も、ただ並ぶ（仮想の段は作らない）
st = place(S.empty_state(), [LT, LB, R], [1, 2, 3], "(1/1),1")
st = place(st, [L, RT, RB], [4, 5, 6], "1,(1/1)")
st = place(st, [LT, LB, RT, RB], [7, 8, 9, 10], "quad")
check("(1/1),1・1,(1/1)・quad: 記録の段だけ", names(st), ["(1/1),1", "1,(1/1)", "quad"])
k = next(s["key"] for s in S.view(st, "0")["tree"]["stages"] if s["expr"] == "(1/1),1")
st2 = S.raise_stage(st, k)
check("raise_stage: (1/1),1 を前面にして、使った順も新しくする", (front(st2), S.view(st2, "0")["tree"]["stages"][0]["expr"]), ("(1/1),1", "(1/1),1"))
check("raise_stage: 左は quad で置いた窓 7・8 のスタック", front_wins(st2), [[1, 7], [2, 8], [3]])

# ---- 子を先に置いてから、粗い段を置く
st = place(S.empty_state(), [LT, LB, RT, RB], [1, 2, 3, 4], "quad")
st = place(st, [L, R], [5, 6], "lr")
check("quad → lr: 2 つの段", names(st), ["lr", "quad"])

# ---- 範囲を決めた layout: thirds の左に半分を置く
st = place(S.empty_state(), [T1, T2, T3], [1, 2, 3], "thirds")
st = place(st, [L], [4], area=L)
tl = S.view(st, "0")["tiles"]
check("thirds に左半分を置く: 新しい段は左半分（窓 4）、またいだタイルの残り（空）、右の列", [(rnd(t["rect"]), t["wins"]) for t in tl],
      [(rnd(L), [4]), ((.5, 0, .667, 1), []), (rnd(T3), [3])])
check("左半分の段と thirds の 2 つ", names(st), ["3t", "thirds"])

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
check("lr の左の窓を閉じると、lr に残るのは前面の段と共有の窓 2 だけなので、lr は消える", names(st), ["(1/1),1"])
st, out = S.reconcile(st, wins_at(st, [(LT, [3])]))
check("右の窓も閉じても、前面の段は残る", names(st), ["(1/1),1"])
st, out = S.reconcile(st, {})
check("窓を全部閉じても、モニタの最後の 1 段は形を残す", (names(st), front_wins(st)), (["(1/1),1"], [[], [], []]))

# ---- 段が消える条件: その段にしかいない窓がない段（前面の段は除く）
# 画面の例: 1,(1/1) の右上の窓 2 を lr の右へ置き直すと、1,(1/1) に残るのは lr と共有の左の窓 1 だけ → 1,(1/1) は消える
st = place(S.empty_state(), [L, RT, RB], [1, 2, None], "1,(1/1)")
st = place(st, [L, R], [1, 2], "lr")
st, out = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2])]))
check("共有の窓しかない 1,(1/1) は消える", names(st), ["lr"])
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [L, RT, RB], [1, None, None], "1,(1/1)")
st, out = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2])]))
check("共有の窓だけで型を当てた直後は、前面の段なので消さない", names(st), ["1,(1/1)", "lr"])
st = S.raise_stage(st, next(x["key"] for x in st["mons"]["0"]["stages"] if x["expr"] == "lr"))
st, out = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2])]))
check("lr に切り替えると、共有の窓しかない 1,(1/1) は消える", names(st), ["lr"])
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [L, RT, RB], [1, None, None], "1,(1/1)")
st, out = S.reconcile(st, wins_at(st, [(L, [1]), (R, [2])]))
st = S.follow_z(st, {1: 0, 2: 1})
check("win mode の外で lr の窓を前に出すと、重なり順で lr が前面になり", front(st), "lr")
st = S.prune(st)
check("prune で、共有の窓しかない 1,(1/1) は消える", (names(st), st["mons"]["0"]["zorder"]), (["lr"], [st["mons"]["0"]["stages"][0]["key"]]))
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [LT, LB, R], [3, 4, 2], "(1/1),1")
st = place(st, [T1, T2, T3], [5, 6, 7], "thirds")
st, out = S.reconcile(st, wins_at(st, [(L, [1]), (LT, [3]), (LB, [4]), (R, [2]), (T1, [5]), (T2, [6]), (T3, [7])]))
check("その段だけの窓（lr の左の窓 1）があれば、前面でなくても残る", names(st), ["(1/1),1", "lr", "thirds"])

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
check("follow_z: zorder は手前の窓の順", [k for k in S.follow_z(st, z)["mons"]["0"]["zorder"]], [st["mons"]["0"]["stages"][0]["key"], st["mons"]["0"]["stages"][1]["key"]])
st = place(S.empty_state(), [L, R], [1, 2], "lr")
st = place(st, [L, RT, RB], [None, 3, 4], "1,(1/1)")
check("2 つの段が共有する窓 1 が手前: 今の前面を保つ", front(S.follow_z(st, {3: 0, 4: 1, 2: 2, 1: 3})), "1,(1/1)")
check("右の窓 2 が手前なら、それを持つ lr", front(S.follow_z(st, {3: 0, 4: 1, 1: 2, 2: 3})), "lr")
check("stage_of_window: 前面の段にいればその段", [S.stage_of_window(st, w) == st["mons"]["0"]["front"] for w in (1, 3)], [True, True])
check("stage_of_window: 前面の段にいなければ、それを持つ段", S.stage_of_window(st, 2), st["mons"]["0"]["stages"][0]["key"])

# ---- 段を選ぶ
check("知らない段の名前では、記録を変えない", S.raise_stage(st, "nope") == st, True)
check("段がないモニタは tree が None", S.view(S.empty_state(), "0")["tree"], None)

# ---- 記録がないとき（Shell の再起動のあと）
st = S.from_inferred("0", [(L, [1]), (R, [2, 7])], "lr")
check("配置から読み直す: 1 段、スタックもそのまま", (names(st), front_wins(st)), (["lr"], [[1], [2, 7]]))
st = S.with_empty(S.empty_state(), "0")
check("窓のないモニタ: 空のタイル 1 枚の段", front_wins(st), [[]])

# ---- 記録は JSON にできる
st = place(S.from_inferred("0", [(L, [1]), (R, [2])], "lr"), [T1, T2, T3], [3, 4, 5], "thirds")
check("記録は JSON にできて、読み戻しても同じ", json.loads(json.dumps(st)) == st, True)

print("失敗", fails)
sys.exit(1 if fails else 0)
