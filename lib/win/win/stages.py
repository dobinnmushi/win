"""段（win mode の段の設計）を求める計算。窓は動かさない、純粋な関数だけを置く。

言葉（docs/win-mode-design.md の「段」の節）:
  型      layout の式が表すタイルの並び
  タイル  型の中の長方形 1 つ。窓（スタックなら複数）がいるか、空
  領域    段を比べる長方形。画面全体か、その一部
  段      ある領域を隙間なく埋める型 1 つ。マスはタイルか、入れ子の領域（子の節）
  節      領域 1 つ。段の列を持ち、列の先頭が最上段（並びは選んだ順。Alt+Tab と同じ）

座標は、モニタの作業領域を (0, 0, 1, 1) とした (x0, y0, x1, y1)。同じかどうかは許容差 tol（既定は appstate.SET_TOL）の中で比べる。

記録（state）は JSON にできる dict で、Shell（win-helper@local）が覚えておく:
  {"version": 1, "next": 次の段の番号, "mons": {モニタ: 節}}
  節   = {"rect": [x0, y0, x1, y1], "stages": [段, ...]}
  段   = {"key": "s3", "expr": 式 か None, "cells": [マス, ...]}
  マス = {"tile": [x0, y0, x1, y1], "wins": [窓の ID, ...]}（空のタイルは wins が空） か {"node": 節}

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


# ---------------------------------------------------------------- 記録の形

def empty_state():
    return {"version": 1, "next": 1, "mons": {}}


def _new_key(state):
    n = state.get("next", 1)
    state["next"] = n + 1
    return f"s{n}"


def _empty_root(state):
    return {"rect": list(FULL), "stages": [{"key": _new_key(state), "expr": None, "cells": [{"tile": list(FULL), "wins": []}]}]}


def _top(node):
    return node["stages"][0]


def visible_tiles(node):
    """最上段をたどって見えるタイル（マスの dict そのもの）を、マスの順に。"""
    out = []
    for c in _top(node)["cells"]:
        if "node" in c:
            out += visible_tiles(c["node"])
        else:
            out.append(c)
    return out


def all_tiles(node):
    out = []
    for st in node["stages"]:
        for c in st["cells"]:
            out += all_tiles(c["node"]) if "node" in c else [c]
    return out


def _stage_wins(stage):
    n = 0
    for c in stage["cells"]:
        if "node" in c:
            n += sum(_stage_wins(s) for s in c["node"]["stages"])
        else:
            n += len(c["wins"])
    return n


def find_stage(state, key):
    """段 key の (モニタ, 節の道筋 [根, …, その段を持つ節], 段)。なければ None。道筋の各節の段は、たどった段を含む。"""
    def walk(node, path):
        for st in node["stages"]:
            if st["key"] == key:
                return path + [node], st
            for c in st["cells"]:
                if "node" in c:
                    r = walk(c["node"], path + [node])
                    if r:
                        return r
        return None
    for mon, root in state["mons"].items():
        r = walk(root, [])
        if r:
            return mon, r[0], r[1]
    return None


def _stage_path(node, key):
    """根から段 key までの [(節, 段), ...]。"""
    for st in node["stages"]:
        if st["key"] == key:
            return [(node, st)]
        for c in st["cells"]:
            if "node" in c:
                r = _stage_path(c["node"], key)
                if r:
                    return [(node, st)] + r
    return None


# ---------------------------------------------------------------- 置いた組を当てる

def _as_list(w):
    if w is None:
        return []
    return list(w) if isinstance(w, (list, tuple)) else [w]


def _remove_windows(state, ids):
    for root in state["mons"].values():
        for t in all_tiles(root):
            t["wins"] = [w for w in t["wins"] if w not in ids]


def _locate(root, region, tiles, tol):
    """region を入れる節。子の節と一部だけ重なるときは、両方を含む最小の領域まで広げてまとめ直す。(節, region)。"""
    while True:
        node = root
        descended = True
        while descended:
            descended = False
            for c in _top(node)["cells"]:
                if "node" in c and contains(_r(c["node"]["rect"]), region, tol):
                    node = c["node"]
                    descended = True
                    break
        crossing = [_r(c["node"]["rect"]) for c in _top(node)["cells"] if "node" in c and crosses(_r(c["node"]["rect"]), region, tol)]
        if not crossing:
            return node, region
        region = closure([region] + crossing, tiles, tol)


def _compare(root, area, ptiles, tol):
    """今の見え方（各範囲の最上段）と、置いた組を当てたあとの並びを比べる: (見えているマス, その矩形, 残るタイル, 新しい並び, 違う領域)。"""
    old_cells = visible_tiles(root)
    old = [_r(c["tile"]) for c in old_cells]
    kept = []                                    # 新しい並びのうち、置いた組でないもの: (矩形, 元のマス か None)
    for c, t in zip(old_cells, old):
        if outside(t, area, tol):
            kept.append((t, c))
        elif not contains(area, t, tol):         # 範囲をまたぐタイル: 範囲の外に残る部分を空のタイルにする
            kept += [(p, None) for p in subtract(t, area, tol)]
    new = [t for t, _ in kept] + ptiles
    return old_cells, old, kept, new, region_between(old, new, tol)


def _stage_keys(node):
    """窓のいる段の key（窓のいない段は、いずれ消えるので比べない）。"""
    out = []
    for st in node["stages"]:
        if _stage_wins(st):
            out.append(st["key"])
        for c in st["cells"]:
            if "node" in c:
                out += _stage_keys(c["node"])
    return out


def _best_view(state, mon, area, ptiles, tol):
    """置いた組と比べる見え方を選ぶ。今の最上段だけでなく、記録にあるどの段を前に出した見え方とも比べ、違う領域がいちばん小さいもの
    （同じ形なら 0）を使う。並んだら今の見え方。例: lr・thirds の順に置いて thirds が前にあるとき (1/1),1 を置くと、
    thirds とは画面全体が違うが lr とは左半分だけが違うので、lr を前に出して、その左の子にする。"""
    def size(region):
        return 0.0 if region is None else (region[2] - region[0]) * (region[3] - region[1])
    best, best_size = state, size(_compare(state["mons"][mon], area, ptiles, tol)[4])
    for key in _stage_keys(state["mons"][mon]):
        if best_size == 0.0:
            break
        cand = raise_stage(state, key)
        s = size(_compare(cand["mons"][mon], area, ptiles, tol)[4])
        if s < best_size - 1e-9:
            best, best_size = cand, s
    return best


def apply_placement(state, placement, tol=DEFAULT_TOL):
    """置いた組を記録に当てた、新しい記録を返す（元は変えない）。
    窓は元のタイルから消える（そのタイルは空になる）。形が今と同じなら、窓はそのタイルのスタックに加わるだけで、段は増えない。"""
    state = copy.deepcopy(state)
    mon = str(placement["mon"])
    area = _r(placement.get("area") or FULL)
    ptiles = [_r(t) for t in placement["tiles"]]
    pwins = [_as_list(w) for w in placement.get("wins", [])] + [[] for _ in range(len(ptiles) - len(placement.get("wins", [])))]
    if not ptiles:
        return state
    _remove_windows(state, {w for ws in pwins for w in ws})
    if state["mons"].get(mon) is None:
        state["mons"][mon] = _empty_root(state)
    state = _best_view(state, mon, area, ptiles, tol)
    root = state["mons"][mon]
    old_cells, old, kept, new, region = _compare(root, area, ptiles, tol)
    if region is None:                           # 同じ形の当て直し: スタック
        for t, ws in zip(ptiles, pwins):
            cell = next((c for c in old_cells if same(_r(c["tile"]), t, tol)), None)
            if cell is not None:
                cell["wins"] += [w for w in ws if w not in cell["wins"]]
        return state

    node, region = _locate(root, region, old + new, tol)
    if contains(region, _r(node["rect"]), tol):
        region = _r(node["rect"])
    cells = []
    for t, c in kept:
        if contains(region, t, tol):
            wins = []
            if c is not None:                    # 領域に入った、変わらないタイル: 見えている窓は新しい段のタイルへ移る
                wins, c["wins"] = c["wins"], []
            cells.append({"tile": list(t), "wins": wins})
    for t, ws in zip(ptiles, pwins):
        if contains(region, t, tol):
            cells.append({"tile": list(t), "wins": ws})
        else:                                    # 領域の外の、今と同じタイル: そのタイルのスタックに加わる
            cell = next((c for c in old_cells if same(_r(c["tile"]), t, tol)), None)
            if cell is not None:
                cell["wins"] += [w for w in ws if w not in cell["wins"]]
    if any(not any(same(_r(c["tile"]), t, 1e-9) for t in ptiles) for c in cells):
        cells.sort(key=lambda c: (round(c["tile"][1], 3), round(c["tile"][0], 3)))   # 置いた組以外が混じる: 上から下・左から右
    new_stage = {"key": _new_key(state), "expr": placement.get("expr") if same(region, area, tol) else None, "cells": cells}

    if same(region, _r(node["rect"]), tol):
        node["stages"].insert(0, new_stage)
        return state
    top = _top(node)
    inside = [c for c in top["cells"] if contains(region, _r(c["node"]["rect"] if "node" in c else c["tile"]), tol)]
    child = {"rect": list(region), "stages": [new_stage, {"key": _new_key(state), "expr": None, "cells": inside}]}
    first = top["cells"].index(inside[0]) if inside else len(top["cells"])
    rest = [c for c in top["cells"] if not any(c is i for i in inside)]
    rest.insert(min(first, len(rest)), {"node": child})
    top["cells"] = rest
    return state


# ---------------------------------------------------------------- 今の窓と合わせる

def reconcile(state, windows, tol=DEFAULT_TOL, keep=(), mons=None):
    """今の窓に合わせた記録と、段の外の窓を返す: (記録, {モニタ: [窓の ID, ...]})。
    keep の窓は、位置を見ずに記録のタイルにいるものとする（置いた直後で、まだ動いている窓）。mons を渡すと、そのモニタの木だけを合わせる
    （ほかのデスクトップの木は、窓が見えないので触らない）。
      閉じた窓     → そのタイルを空にし、段の形は保つ
      動いた窓     → （ドラッグなど、置いた組の知らせがない動き）段の外へ追い出す
      記録にない窓 → 見えているタイルと同じ位置ならそのスタックに入れ、ほかは段の外
      窓が 1 つも残らない段 → 消す（節の最後の 1 段は、形を残すために消さない）。タイル 1 枚の段だけが残った子の節は、親の段のマスに戻す
      （分けた段が 1 つだけ残った子の節は残す。例: 1,1 の左を (1/1),1 で分け、左の窓をそのまま使ったとき、1,1 の子として (1/1) が残る）"""
    state = copy.deepcopy(state)
    keep = set(keep)
    todo = {m: root for m, root in state["mons"].items() if mons is None or m in mons}
    placed = set()
    for mon, root in todo.items():
        for t in all_tiles(root):
            stay = []
            for w in t["wins"]:
                info = windows.get(w)
                if w in placed or info is None:
                    continue
                if w in keep or (str(info["mon"]) == mon and same(_r(info["rect"]), _r(t["tile"]), tol)):
                    stay.append(w)
                    placed.add(w)
            t["wins"] = stay
    out = {mon: [] for mon in todo}
    for w, info in sorted(windows.items(), key=lambda kv: (_r(kv[1]["rect"])[1], _r(kv[1]["rect"])[0], str(kv[0]))):
        if w in placed:
            continue
        mon = str(info["mon"])
        if mons is not None and mon not in mons:
            continue
        root = state["mons"].get(mon)
        cell = next((c for c in visible_tiles(root) if same(_r(c["tile"]), _r(info["rect"]), tol)), None) if root else None
        if cell is not None:
            cell["wins"].append(w)
        else:
            out.setdefault(mon, []).append(w)
    for root in todo.values():
        _prune(root)
    return state, out


def _prune(node):
    for st in node["stages"]:
        cells = []
        for c in st["cells"]:
            if "node" in c:
                _prune(c["node"])
                only = c["node"]["stages"]
                if len(only) == 1 and len(only[0]["cells"]) == 1 and "tile" in only[0]["cells"][0]:
                    cells += only[0]["cells"]                # 分けていないタイル 1 枚だけの子の節は、ただのマスに戻す
                    continue                                 # 分けた段が 1 つ残った節は子として残す（親の段から i でたどれるように）
            cells.append(c)
        st["cells"] = cells
    alive = [st for st in node["stages"] if _stage_wins(st)]
    node["stages"] = alive or node["stages"][:1]


# ---------------------------------------------------------------- 段の並び

def _all_wins(stage):
    out = []
    for c in stage["cells"]:
        if "node" in c:
            for st in c["node"]["stages"]:
                out += _all_wins(st)
        else:
            out += c["wins"]
    return out


def follow_z(state, z, ignore=()):
    """段の並びを、今の窓の重なり順に合わせた記録（元は変えない）。z は {窓の ID: 重なり順（大きいほど手前）}。
    各節で、いちばん手前の窓を持つ段を前にする（win mode の外で窓を前に出したら、その窓の段が最上段になる）。
    同じ手前の段どうし・窓のない段は、前の順を保つ。ignore の窓（Shift 付きの札で浮かせた窓）は数えない。"""
    state = copy.deepcopy(state)
    ignore = set(ignore)

    def front(st):
        return max((z[w] for w in _all_wins(st) if w in z and w not in ignore), default=-1)

    def walk(node):
        for st in node["stages"]:
            for c in st["cells"]:
                if "node" in c:
                    walk(c["node"])
        node["stages"].sort(key=lambda st: -front(st))
    for root in state["mons"].values():
        walk(root)
    return state


def raise_stage(state, key):
    """段 key を最上段にした記録（入れ子なら、たどる親の段もそれぞれ最上段にする）。ほかの段は前の順を保つ。"""
    state = copy.deepcopy(state)
    for root in state["mons"].values():
        path = _stage_path(root, key)
        if path:
            for node, st in path:
                node["stages"].remove(st)
                node["stages"].insert(0, st)
            break
    return state


def stage_of_window(state, wid):
    """窓 wid がいる段の key（なければ None）。"""
    for root in state["mons"].values():
        def walk(node):
            for st in node["stages"]:
                for c in st["cells"]:
                    if "node" in c:
                        r = walk(c["node"])
                        if r:
                            return r
                    elif wid in c["wins"]:
                        return st["key"]
            return None
        r = walk(root)
        if r:
            return r
    return None


def with_empty(state, mon):
    """モニタ mon に、空のタイル 1 枚の段だけの木を足した記録（窓のないモニタ）。"""
    state = copy.deepcopy(state)
    state["mons"].setdefault(str(mon), _empty_root(state))
    return state


def from_inferred(mon, leaves, expr=None, state=None, tol=DEFAULT_TOL):
    """記録がないとき（Shell の再起動のあとなど）、今の配置から逆算した並び leaves = [(矩形, [窓の ID, ...]), ...] で 1 段を作る。"""
    state = state if state is not None else empty_state()
    if not leaves:
        return copy.deepcopy(state)
    return apply_placement(state, {"mon": mon, "area": FULL, "expr": expr,
                                   "tiles": [r for r, _ in leaves], "wins": [ws for _, ws in leaves]}, tol)


# ---------------------------------------------------------------- 表示のための形

def view(state, mon, outside_wins=()):
    """win mode に渡す形。tiles は最上段の見えているタイル（マスの順。空なら wins が空）、
    shelf は段の外の窓、tree は段の木（節と段だけ。a・i・n・N でたどる）。"""
    root = state["mons"].get(str(mon))
    if root is None:
        return {"tiles": [], "shelf": list(outside_wins), "tree": None}

    def tree(node):
        return {"rect": node["rect"], "stages": [{"key": st["key"], "expr": st["expr"], "wins": _stage_win_list(st),
                                                  "cells": [{"node": tree(c["node"])} if "node" in c else {"tile": c["tile"], "wins": c["wins"]}
                                                            for c in st["cells"]]}
                                                 for st in node["stages"]]}
    return {"tiles": [{"rect": c["tile"], "wins": list(c["wins"])} for c in visible_tiles(root)],
            "shelf": list(outside_wins), "tree": tree(root)}


def _stage_win_list(stage):
    out = []
    for c in stage["cells"]:
        if "node" in c:
            out += _stage_win_list(_top(c["node"]))
        else:
            out += c["wins"]
    return out
