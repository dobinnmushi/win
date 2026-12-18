"""段（win mode の段の設計）を求める計算。窓は動かさない、純粋な関数だけを置く。

言葉（docs/win-mode-design.md の「段」の節）:
  型      layout の式が表すタイルの並び
  タイル  型の中の長方形 1 つ。窓（スタックなら複数）がいるか、空
  段      モニタ全体を隙間なく埋めるタイルの並び 1 つ（画面の一部に型を当てたときは、残りは前面の段のタイルのまま）
  段どうしに親子はない。win mode の一覧（z）は、段をタイルの数ごとの行に並べるだけ（並べ方は拡張の stages.js）
  マス    タイル 1 枚の位置と、そこにいる窓。同じ位置のタイルは、どの段でも同じマス（窓は 1 か所にしかいない）

座標は、モニタの作業領域を (0, 0, 1, 1) とした (x0, y0, x1, y1)。同じかどうかは許容差 tol（既定は appstate.SET_TOL）の中で比べる。

記録（state）は JSON にできる dict で、Shell（win-helper@local）が覚えておく:
  {"version": 2, "next": 次の段の番号, "seq": 使った順の番号, "mons": {モニタ: モニタの記録}}
  モニタの記録 = {"stages": [段, ...], "cells": [マス, ...], "front": 前面の段の key か None, "zorder": [key, ...]}
  段   = {"key": "s3", "expr": 式 か None, "tiles": [[x0, y0, x1, y1], ...], "used": 最後に置いた・選んだ順の番号}
  マス = {"tile": [x0, y0, x1, y1], "wins": [窓の ID, ...]}

置いた組（placement）= {"mon": モニタ, "area": 型を当てた範囲, "expr": 式, "tiles": [矩形, ...], "wins": [窓の ID か None か ID の列, ...]}
今の窓（windows）    = {窓の ID: {"mon": モニタ, "rect": 矩形}}（閉じた窓は入れない）
"""
import copy

DEFAULT_TOL = 0.03          # appstate.SET_TOL と同じ（ここで appstate を読み込むと D-Bus まで引くので、値だけ持つ）
FULL = (0.0, 0.0, 1.0, 1.0)


# ---------------------------------------------------------------- 矩形

def _r(rect):
    return tuple(float(v) for v in rect)


def same(a, b, tol=DEFAULT_TOL):
    return all(abs(p - q) <= tol for p, q in zip(a, b))


def contains(outer, inner, tol=DEFAULT_TOL):
    """inner が outer の中にある（許容差つき）。"""
    return (inner[0] >= outer[0] - tol and inner[1] >= outer[1] - tol
            and inner[2] <= outer[2] + tol and inner[3] <= outer[3] + tol)


def overlaps(a, b, tol=DEFAULT_TOL):
    return min(a[2], b[2]) - max(a[0], b[0]) > tol and min(a[3], b[3]) - max(a[1], b[1]) > tol


def crosses(t, region, tol=DEFAULT_TOL):
    """t が region の境界をまたぐ（一部が中、一部が外）。"""
    return overlaps(t, region, tol) and not contains(region, t, tol)


def outside(t, region, tol=DEFAULT_TOL):
    return not overlaps(t, region, tol)


def bbox(rects):
    rects = list(rects)
    return (min(r[0] for r in rects), min(r[1] for r in rects), max(r[2] for r in rects), max(r[3] for r in rects))


def subtract(t, area, tol=DEFAULT_TOL):
    """t から area を除いた残りを、長方形（最大 4 つ）で。細すぎるものは捨てる。"""
    if outside(t, area, tol):
        return [t]
    x0, y0, x1, y1 = t
    ax0, ay0, ax1, ay1 = max(area[0], x0), max(area[1], y0), min(area[2], x1), min(area[3], y1)
    pieces = [(x0, y0, ax0, y1), (ax1, y0, x1, y1), (ax0, y0, ax1, ay0), (ax0, ay1, ax1, y1)]
    return [p for p in pieces if p[2] - p[0] > tol and p[3] - p[1] > tol]


def closure(diff, tiles, tol=DEFAULT_TOL):
    """違うタイル diff を囲む最小の長方形から始め、tiles のどれかが境界をまたぐあいだ広げる（段の作り方の手順 2〜4）。"""
    region = bbox(diff)
    changed = True
    while changed:
        changed = False
        for t in tiles:
            if crosses(t, region, tol):
                region = bbox([region, t])
                changed = True
    return region


def region_between(old, new, tol=DEFAULT_TOL):
    """2 つの並び（タイルの矩形の列）で、外側が同じになる最小の長方形。違うタイルがなければ None（同じ形）。"""
    diff = [t for t in old if not any(same(t, u, tol) for u in new)]
    diff += [t for t in new if not any(same(t, u, tol) for u in old)]
    if not diff:
        return None
    return closure(diff, list(old) + list(new), tol)


# ---------------------------------------------------------------- 並び（タイルの列）どうし

def same_shape(a, b, tol=DEFAULT_TOL):
    a, b = [_r(t) for t in a], [_r(t) for t in b]
    return len(a) == len(b) and all(any(same(t, u, tol) for u in b) for t in a) and all(any(same(t, u, tol) for u in a) for t in b)


def _sorted_tiles(tiles):
    return sorted((_r(t) for t in tiles), key=lambda t: (round(t[1], 3), round(t[0], 3)))


# ---------------------------------------------------------------- 記録の形

def empty_state():
    return {"version": 2, "next": 1, "seq": 0, "mons": {}}


def _new_key(state):
    n = state.get("next", 1)
    state["next"] = n + 1
    return f"s{n}"


def _tick(state):
    state["seq"] = state.get("seq", 0) + 1
    return state["seq"]


def _mon(state, mon):
    return state["mons"].setdefault(str(mon), {"stages": [], "cells": [], "front": None, "zorder": []})


def _cell(m, rect, tol=DEFAULT_TOL, create=True):
    rect = _r(rect)
    c = next((c for c in m["cells"] if same(_r(c["tile"]), rect, tol)), None)
    if c is None and create:
        c = {"tile": list(rect), "wins": []}
        m["cells"].append(c)
    return c


def _as_list(w):
    if w is None:
        return []
    return list(w) if isinstance(w, (list, tuple)) else [w]


def _remove_windows(state, ids):
    for m in state["mons"].values():
        for c in m["cells"]:
            c["wins"] = [w for w in c["wins"] if w not in ids]


def _wins_of(m, tiles, tol=DEFAULT_TOL):
    out = []
    for t in tiles:
        c = _cell(m, t, tol, create=False)
        if c:
            out += c["wins"]
    return out


# ---------------------------------------------------------------- 前面の段・使った順

def _used(st):
    return st.get("used", 0)


def _front(m):
    """前面の段。記録の front がなければ（消えた段など）、最後に使った段。段がなければ None。"""
    st = next((st for st in m["stages"] if st["key"] == m.get("front")), None)
    return st or max(m["stages"], key=_used, default=None)


def visible_tiles(m, tol=DEFAULT_TOL):
    """前面の段のタイルのマス（タイルの順）。"""
    n = _front(m)
    return [_cell(m, t, tol) for t in n["tiles"]] if n else []


# ---------------------------------------------------------------- 置いた組を当てる

def apply_placement(state, placement, tol=DEFAULT_TOL):
    """置いた組を記録に当てた、新しい記録を返す（元は変えない）。窓は元のタイルから消える（そのタイルは空になる）。
    新しい段は、前面の段の、範囲の外のタイル（範囲をまたぐタイルは外に残る部分）と、置いたタイルを合わせた並び。
    同じ並びの段がもうあれば、段は増えず、窓はそのタイルのスタックに加わる（その段が前面になる）。"""
    state = copy.deepcopy(state)
    area = _r(placement.get("area") or FULL)
    ptiles = [_r(t) for t in placement["tiles"]]
    pwins = [_as_list(w) for w in placement.get("wins", [])] + [[] for _ in range(len(ptiles) - len(placement.get("wins", [])))]
    if not ptiles:
        return state
    _remove_windows(state, {w for ws in pwins for w in ws})
    m = _mon(state, placement["mon"])
    front = _front(m)
    old = [_r(t) for t in front["tiles"]] if front else [FULL]
    kept = []
    for t in old:
        if outside(t, area, tol):
            kept.append(t)
        elif not contains(area, t, tol):                       # 範囲をまたぐタイル: 範囲の外に残る部分を、空のタイルにする
            kept += subtract(t, area, tol)
    tiles = kept + [t for t in ptiles if not any(same(t, k, tol) for k in kept)]
    if kept:
        tiles = _sorted_tiles(tiles)                           # 置いた組以外が混じる: 上から下・左から右
    seq = _tick(state)
    st = next((st for st in m["stages"] if same_shape(st["tiles"], tiles, tol)), None)
    if st is None:
        st = {"key": _new_key(state), "expr": placement.get("expr") if same(area, FULL, tol) else None,
              "tiles": [list(t) for t in tiles], "used": seq}
        m["stages"].append(st)
    st["used"] = seq
    if placement.get("expr") and same(area, FULL, tol):          # 同じ形を名前つきで置き直した: 名前を新しくする
        st["expr"] = placement["expr"]
    for t in tiles:
        _cell(m, t, tol)
    for t, ws in zip(ptiles, pwins):
        c = _cell(m, t, tol)
        c["wins"] += [w for w in ws if w not in c["wins"]]
    m["front"] = st["key"]
    return state


# ---------------------------------------------------------------- 今の窓に合わせる

def reconcile(state, windows, tol=DEFAULT_TOL, keep=(), mons=None):
    """今の窓に合わせた記録と、段の外の窓を返す: (記録, {モニタ: [窓の ID, ...]})。
    keep の窓は、位置を見ずに記録のマスにいるものとする（置いた直後で、まだ動いている窓）。mons を渡すと、そのモニタだけを合わせる
    （ほかのデスクトップの記録は、窓が見えないので触らない）。
      閉じた窓     → そのタイルを空にし、段の形は保つ
      動いた窓     → （ドラッグなど、置いた組の知らせがない動き）段の外へ追い出す
      記録にない窓 → 前面の段のタイルと同じ位置ならそのスタックに入れ、ほかは段の外
      その段にしかいない窓がない段 → 消す（前面の段と、モニタの最後の 1 段は消さない。_prune）"""
    state = copy.deepcopy(state)
    keep = set(keep)
    todo = {mon: m for mon, m in state["mons"].items() if mons is None or mon in mons}
    placed = set()
    for mon, m in todo.items():
        for c in m["cells"]:
            stay = []
            for w in c["wins"]:
                info = windows.get(w)
                if w in placed or info is None:
                    continue
                if w in keep or (str(info["mon"]) == mon and same(_r(info["rect"]), _r(c["tile"]), tol)):
                    stay.append(w)
                    placed.add(w)
            c["wins"] = stay
    out = {mon: [] for mon in todo}
    for w, info in sorted(windows.items(), key=lambda kv: (_r(kv[1]["rect"])[1], _r(kv[1]["rect"])[0], str(kv[0]))):
        if w in placed:
            continue
        mon = str(info["mon"])
        if mons is not None and mon not in mons:
            continue
        m = state["mons"].get(mon)
        cell = next((c for c in visible_tiles(m, tol) if same(_r(c["tile"]), _r(info["rect"]), tol)), None) if m else None
        if cell is not None:
            cell["wins"].append(w)
        else:
            out.setdefault(mon, []).append(w)
    for m in todo.values():
        _prune(m, tol)
    return state, out


def _prune(m, tol=DEFAULT_TOL):
    """段が消える条件。その段にしかいない窓が 1 つもない段は消す（窓がすべて、ほかに残る段との共有のタイルにいる段も）。
    ただし前面の段は消さない（共有の窓だけで型を当て直した直後など）。消すと、ほかの段の窓がその段だけの窓になることがあるので、
    1 つ消すたびに数え直す（古く使った段から見る）。モニタの最後の 1 段は、形を残すために消さない。"""
    alive = [st for st in m["stages"] if _wins_of(m, st["tiles"], tol)]
    if not alive and m["stages"]:
        alive = [next((st for st in m["stages"] if st["key"] == m.get("front")), max(m["stages"], key=_used))]
    front = next((st for st in alive if st["key"] == m.get("front")), None) or max(alive, key=_used, default=None)
    gone = True
    while gone and len(alive) > 1:
        gone = False
        for st in sorted(alive, key=_used):
            if st is front:
                continue
            others = {w for o in alive if o is not st for w in _wins_of(m, o["tiles"], tol)}
            if not set(_wins_of(m, st["tiles"], tol)) - others:
                alive.remove(st)
                gone = True
                break
    m["stages"] = alive
    m["cells"] = [c for c in m["cells"] if any(any(same(_r(c["tile"]), _r(t), tol) for t in st["tiles"]) for st in alive)]
    if not any(st["key"] == m.get("front") for st in alive):
        m["front"] = None
    keys = {st["key"] for st in alive}
    m["zorder"] = [k for k in m.get("zorder", []) if k in keys]


def prune(state, mons=None, tol=DEFAULT_TOL):
    """段が消える条件（_prune）を当て直した記録（元は変えない）。mons を渡すと、そのモニタだけ。
    重なり順で前面の段を決めた（follow_z）あとに呼ぶと、今見えている段を前面として数える。"""
    state = copy.deepcopy(state)
    for mon, m in state["mons"].items():
        if mons is None or mon in mons:
            _prune(m, tol)
    return state


# ---------------------------------------------------------------- 前面の段

def follow_z(state, z, ignore=(), tol=DEFAULT_TOL):
    """前面の段を、今の窓の重なり順に合わせた記録（元は変えない）。z は {窓の ID: 重なり順（大きいほど手前）}。
    いちばん手前の窓を持つ段を前面にする（win mode の外で窓を前に出したら、その窓の段が前面になる）。
    その窓を持つ段が複数（同じ位置のタイルを共有する段）なら、今の前面を保ち、なければ後に使った段。
    ignore の窓（Shift 付きの札で浮かせた窓）は数えない。zorder は段を、手前の窓・使った順に並べたもの。"""
    state = copy.deepcopy(state)
    ignore = set(ignore)
    for m in state["mons"].values():
        if not m["stages"]:
            continue
        top = {st["key"]: max((z[w] for w in _wins_of(m, st["tiles"], tol) if w in z and w not in ignore), default=-1) for st in m["stages"]}
        best = max(top.values())
        cands = [st for st in m["stages"] if top[st["key"]] == best]
        cur = next((st for st in cands if st["key"] == m.get("front")), None)
        if best >= 0:
            m["front"] = (cur or max(cands, key=_used))["key"]
        elif _front(m) is not None:
            m["front"] = _front(m)["key"]
        m["zorder"] = [st["key"] for st in sorted(m["stages"], key=lambda st: (-top[st["key"]], -_used(st)))]
    return state


def raise_stage(state, key):
    """段 key を前面にした記録（使った順も新しくする）。"""
    state = copy.deepcopy(state)
    for m in state["mons"].values():
        st = next((st for st in m["stages"] if st["key"] == key), None)
        if st is None:
            continue
        m["front"] = key
        st["used"] = _tick(state)
        break
    return state


def stage_of_window(state, wid):
    """窓 wid がいる段の key（前面の段にいればそれ、なければ後に使った段。なければ None）。"""
    for m in state["mons"].values():
        cell = next((c for c in m["cells"] if wid in c["wins"]), None)
        if cell is None or not m["stages"]:
            continue
        has = lambda st: any(same(_r(cell["tile"]), _r(t)) for t in st["tiles"])
        f = _front(m)
        if f is not None and has(f):
            return f["key"]
        real = [st for st in m["stages"] if has(st)]
        if real:
            return max(real, key=_used)["key"]
    return None


def with_empty(state, mon):
    """モニタ mon に、空のタイル 1 枚の段だけを足した記録（窓のないモニタ）。"""
    state = copy.deepcopy(state)
    if str(mon) not in state["mons"]:
        m = _mon(state, mon)
        st = {"key": _new_key(state), "expr": None, "tiles": [list(FULL)], "used": _tick(state)}
        m["stages"].append(st)
        m["cells"].append({"tile": list(FULL), "wins": []})
        m["front"] = st["key"]
    return state


def from_inferred(mon, leaves, expr=None, state=None, tol=DEFAULT_TOL):
    """記録がないとき（Shell の再起動のあとなど）、今の配置から逆算した並び leaves = [(矩形, [窓の ID, ...]), ...] で 1 段を作る。"""
    state = state if state is not None else empty_state()
    if not leaves:
        return copy.deepcopy(state)
    return apply_placement(state, {"mon": mon, "area": FULL, "expr": expr,
                                   "tiles": [r for r, _ in leaves], "wins": [ws for _, ws in leaves]}, tol)


# ---------------------------------------------------------------- 表示のための形

def view(state, mon, outside_wins=(), tol=DEFAULT_TOL):
    """win mode に渡す形。tiles は前面の段のタイル（タイルの順。空なら wins が空）、shelf は段の外の窓、
    tree は段の一覧: {"rect": モニタ全体, "front": 前面の段の key, "stages": [段, ...]}。段は使った順（新しい順）で、
    {"key", "expr", "wins", "cells": [{"tile", "wins"}, ...]}。一覧での並べ方は拡張が決める。"""
    m = state["mons"].get(str(mon))
    front = _front(m) if m else None
    if front is None:
        return {"tiles": [], "shelf": list(outside_wins), "tree": None}
    cells = lambda st: [{"tile": list(_r(t)), "wins": list((_cell(m, t, tol, create=False) or {"wins": []})["wins"])} for t in st["tiles"]]
    stages = []
    for st in sorted(m["stages"], key=_used, reverse=True):
        cs = cells(st)
        stages.append({"key": st["key"], "expr": st.get("expr"), "wins": [w for c in cs for w in c["wins"]], "cells": cs})
    return {"tiles": [{"rect": c["tile"], "wins": c["wins"]} for c in cells(front)],
            "shelf": list(outside_wins), "tree": {"rect": list(FULL), "front": front["key"], "stages": stages}}
