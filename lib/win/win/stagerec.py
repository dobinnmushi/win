"""段の記録の出し入れ。計算は stages.py（純粋な関数）、記録は Shell の拡張 win-helper@local が覚える（ファイルには書かない）。

木はデスクトップとモニタの組ごとに持つ（キーは「デスクトップの番号:モニタの接続名」）。窓の位置は、そのモニタの作業領域を
(0, 0, 1, 1) とした割合で持つ。

win のコマンドが窓を置いたら、置いた組を知らせる（undo.Entry.placed）。窓を動かす前に undo.Entry が写しを取るので、
win undo で配置を戻すと、記録も写しに戻る。記録がない（Shell を再起動した・拡張が古い）ときは、今の配置から逆算した 1 段で始める。
段の記録は補助の働きなので、ここで何が失敗しても、窓を置くコマンドそのものは止めない。
"""
import json
import os
import sys

from . import stages
from .common import WinError

DEBUG = bool(os.environ.get("WIN_DEBUG_STAGES"))


def _warn(what, e):
    if DEBUG:
        print(f"stages: {what}: {e}", file=sys.stderr)


def _call(method, fmt=None, *args):
    from .desktop import helper_call        # Gio を読むのは使うときだけ
    return helper_call(method, fmt, *args)


def _parse(raw):
    try:
        st = json.loads(raw) if raw else None
    except ValueError:
        st = None
    return st if isinstance(st, dict) and st.get("version") == 2 else None        # 形の違う古い記録（version 1）は捨てて、今の配置から読み直す


def get():
    """今の記録（なければ None）。拡張がない・古いときも None。"""
    try:
        return _parse(_call("StagesGet")[0])
    except WinError as e:
        _warn("get", e)
        return None


def put(state):
    try:
        _call("StagesSet", "s", "" if state is None else json.dumps(state, ensure_ascii=False, separators=(",", ":")))
        return True
    except WinError as e:
        _warn("put", e)
        return False


def snapshot():
    """undo のための写しを取る。(写しの番号, 今の記録) か、拡張がない・古いときは (None, None)。"""
    try:
        sid, raw = _call("StagesSnapshot")
        return sid, _parse(raw)
    except WinError as e:
        _warn("snapshot", e)
        return None, None


def restore(sid):
    """写し sid に戻す。写しがない（Shell を再起動した）ときは記録を空にして、今の配置から読み直させる。"""
    if sid is None:
        return
    try:
        if not _call("StagesRestore", "u", int(sid))[0]:
            put(None)
    except WinError as e:
        _warn("restore", e)


# ---------------------------------------------------------------- 窓とモニタ

def _workspace(wins):
    return next((w.get("workspace", 0) for w in wins if w.get("in_current_workspace")), 0)


def mon_key(ws, screen):
    """段の記録の鍵（デスクトップの番号:モニタ）。モニタは差し口の名前ではなく、モニタそのものの見分け方（Screen.ident）で持つので、
    ドックで差し口の名前が変わっても、同じモニタの記録が使える。見分け方が分からない Screen（試験など）は差し口の名前。"""
    return f"{ws}:{getattr(screen, 'ident', None) or screen.name}"


def _old_key(ws, screen):
    """以前の鍵（差し口の名前）。これで記録したものがあれば、新しい鍵へ移す（ensure）。"""
    return f"{ws}:{screen.name}"


def _norm(rect, area):
    """絶対座標の (x, y, w, h) を、作業領域 area に対する (x0, y0, x1, y1) にする（0〜1 に切り詰める）。"""
    ax, ay, aw, ah = area
    x, y, w, h = rect
    c = lambda v: min(1.0, max(0.0, v))
    return (c((x - ax) / aw), c((y - ay) / ah), c((x + w - ax) / aw), c((y + h - ay) / ah))


def _screen_for(screens, rect):
    from .screen import screen_of
    return screen_of(screens, rect)


def windows_now(wc, cfg, screens):
    """今のデスクトップの、最小化されていない窓: ({窓の ID: {"mon": キー, "rect": 割合}}, デスクトップの番号)。"""
    from .dbus import normal_windows
    wins = normal_windows(wc)
    ws = _workspace(wins)
    out = {}
    for w in wins:
        if not w.get("in_current_workspace"):
            continue
        d = wc.details(w["id"])
        if d.get("minimized"):
            continue
        r = (d["x"], d["y"], d["width"], d["height"])
        s = _screen_for(screens, r)
        if s is None:
            continue
        out[w["id"]] = {"mon": mon_key(ws, s), "rect": _norm(r, s.work_area(cfg))}
    return out, ws


def _inferred(wc, cfg, screen, state, ws):
    """今の配置から逆算した並び（win save と @slot と同じ方法）で、screen の 1 段を記録に足す。窓がなければ、空の 1 段。"""
    from .appstate import current_tiles, _tree_leaves, _tree_expr
    cur = current_tiles(wc, cfg, screen)
    if cur["tree"] is None:
        return stages.with_empty(state, mon_key(ws, screen))
    by = {it[0]: it for it in cur["items"]}
    leaves = [(tuple(by[i][1:5]), [i]) for i in _tree_leaves(cur["tree"])]
    return stages.from_inferred(mon_key(ws, screen), leaves, _tree_expr(cur["tree"]), state)


def ensure(wc, cfg, state, screens=None, ws=None):
    """今のデスクトップのモニタで、記録のないものを、今の配置から読み直して足した記録。"""
    from .dbus import normal_windows
    from .screen import all_screens
    screens = screens if screens is not None else all_screens()
    ws = ws if ws is not None else _workspace(normal_windows(wc))
    state = state if state is not None else stages.empty_state()
    for s in screens:
        key, old = mon_key(ws, s), _old_key(ws, s)
        if key not in state["mons"] and old != key and old in state["mons"]:
            state = dict(state, mons={(key if k == old else k): v for k, v in state["mons"].items()})
        if key not in state["mons"]:
            state = _inferred(wc, cfg, s, state, ws)
    return state


def current(wc, cfg, screens=None, floating=()):
    """今の窓に合わせた記録と段の外の窓: (記録, {キー: [窓の ID, ...]}, 窓, デスクトップの番号)。記録を Shell には書き戻さない。
    段の並びは、今の窓の重なり順に合わせる（floating の窓は数えない。stages.follow_z）。そのあと段が消える条件を当て直す。"""
    from .dbus import normal_windows
    from .screen import all_screens
    screens = screens if screens is not None else all_screens()
    wins, ws = windows_now(wc, cfg, screens)
    state = ensure(wc, cfg, get(), screens, ws)
    mons = {mon_key(ws, s) for s in screens}
    state, out = stages.reconcile(state, wins, mons=mons)
    z = {w["id"]: k for k, w in enumerate(normal_windows(wc))}         # 下 → 上の順なので、大きいほど手前
    state = stages.follow_z(state, z, floating)
    state = stages.prune(state, mons)        # 今見えている段を前面として、共有の窓しかない段を消す
    return state, out, wins, ws


# ---------------------------------------------------------------- 置いた組

class Pending:
    """1 回のコマンドの段の記録。窓を動かす前に作り（undo.Entry が作る）、置いたら placed で知らせる。"""

    def __init__(self, wc):
        self.wc, self.sid, self.before, self.ok = wc, None, None, False
        try:
            self.sid, self.before = snapshot()
            self.ok = self.sid is not None
            if self.ok:
                from .screen import load_config
                cfg = load_config()
                st = ensure(wc, cfg, self.before)          # 記録がないモニタは、動かす前の配置から読み直しておく
                if st != self.before:
                    self.before = st
                    put(st)
        except Exception as e:                             # 段の記録は補助。窓を置くコマンドは止めない
            _warn("begin", e)
            self.ok = False

    def placed(self, tiles, area=None, expr=None):
        """置いた組を知らせる。tiles = [(絶対座標の (x, y, w, h), 窓の ID か ID の列), ...]。area は型を当てた範囲（絶対座標）で、
        省くと tiles を囲む範囲。最大化した窓は段の外なので、呼ぶ側で除く。"""
        if not self.ok or not tiles:
            return
        try:
            from .screen import all_screens, load_config
            cfg = load_config()
            screens = all_screens()
            rects = [r for r, _ in tiles]
            if area is None:
                x0, y0 = min(r[0] for r in rects), min(r[1] for r in rects)
                area = (x0, y0, max(r[0] + r[2] for r in rects) - x0, max(r[1] + r[3] for r in rects) - y0)
            screen = _screen_for(screens, area)
            if screen is None:
                return
            wa = screen.work_area(cfg)
            wins, ws = windows_now(self.wc, cfg, screens)
            ids = [stages._as_list(w) for _, w in tiles]
            moved = {i for ws_ in ids for i in ws_}
            mons = {mon_key(ws, s) for s in screens}
            state = ensure(self.wc, cfg, get() if self.before is None else self.before, screens, ws)
            state, _ = stages.reconcile(state, wins, keep=moved, mons=mons)
            state = stages.apply_placement(state, {"mon": mon_key(ws, screen), "area": _norm(area, wa), "expr": expr,
                                                   "tiles": [_norm(r, wa) for r in rects], "wins": ids})
            self.before = state                            # 同じコマンドの中で続けて置くとき（send で複数の窓など）
            put(state)
        except Exception as e:
            _warn("placed", e)

    def placed_rects(self, items, area=None, expr=None):
        """位置がばらばらな窓（set の再現など）を置いたとき。items = [(絶対座標の枠, 窓の ID), ...]。
        今の配置の逆算と同じ方法で重ならないタイルの並びにし（重なって外れた窓は段の外）、同じ位置の窓はスタックにする。"""
        if not self.ok or not items:
            return
        try:
            from .appstate import _build_tree, _tree_leaves, SET_TOL, STACK_TOL
            groups = []                                    # 同じ位置（4 辺が STACK_TOL 以内）の窓をまとめる
            for r, wid in items:
                g = next((g for g in groups if all(abs(p - q) <= STACK_TOL for p, q in zip(g[0], r))), None)
                if g:
                    g[1].append(wid)
                else:
                    groups.append((tuple(r), [wid]))
            boxes = [(k, r[0], r[1], r[0] + r[2], r[1] + r[3], k) for k, (r, _) in enumerate(groups)]
            x0, y0 = min(b[1] for b in boxes), min(b[2] for b in boxes)
            x1, y1 = max(b[3] for b in boxes), max(b[4] for b in boxes)
            tol = SET_TOL * max(x1 - x0, y1 - y0)
            tree = _build_tree(boxes, (x0, y0, x1, y1), tol, [])
            keep = _tree_leaves(tree)
            self.placed([groups[k] for k in sorted(keep)], area, expr)
        except Exception as e:
            _warn("placed_rects", e)


def raise_stage(key):
    """段 key を最上段にして記録する（win mode の段の切り替え）。"""
    st = get()
    if st is None:
        return False
    put(stages.raise_stage(st, key))
    return True
