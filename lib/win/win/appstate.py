"""アプリの状態（Firefox のタブ・端末の作業ディレクトリ）と、いまの並びの逆算。"""

from concurrent.futures import ThreadPoolExecutor
import configparser
import functools
import json
import math
import os
import re
import shlex
import subprocess
import sys
import time
import unicodedata

from .common import NameExistsError, WinError
from .i18n import tr
from .screen import default_screen, load_config, screen_of, work_area
from .layouts import LayoutParser, leaf_rects
from .dbus import WindowCalls, focused, normal_windows
from .store import SETS, load_sets, save_sets
from .placement import launch, parse_window_spec, wait_new_window
from .nav import visible_windows
from .sets import set_summary


# 「win save --state …」で選んだときだけ保存する。汎用のセットには入れない（開く場所が固定されてしまうため）。

def mozlz4_loads(data):
    """Firefox の mozlz4（目印＋展開後の大きさ＋ lz4 のブロック）を展開して JSON を読む。"""
    if data[:8] != b"mozLz40\0":
        raise ValueError(tr("mozlz4 ではありません"))
    src, out, i = data[12:], bytearray(), 0
    while i < len(src):
        token = src[i]
        i += 1
        n = token >> 4
        if n == 15:
            while True:
                b = src[i]
                i += 1
                n += b
                if b != 255:
                    break
        out += src[i:i + n]
        i += n
        if i >= len(src):
            break
        off = src[i] | (src[i + 1] << 8)
        i += 2
        m = token & 15
        if m == 15:
            while True:
                b = src[i]
                i += 1
                m += b
                if b != 255:
                    break
        start = len(out) - off
        for k in range(m + 4):                              # 重なるコピーは 1 バイトずつ
            out.append(out[start + k])
    return json.loads(out.decode("utf-8"))


def firefox_profile_dir():
    """既定の Firefox プロファイルのディレクトリ（なければ None）。"""
    for base in (os.path.expanduser("~/.config/mozilla/firefox"), os.path.expanduser("~/.mozilla/firefox")):
        paths = []
        cp = configparser.ConfigParser(interpolation=None)
        if cp.read(os.path.join(base, "installs.ini"), encoding="utf-8"):
            paths += [cp.get(sec, "Default") for sec in cp.sections() if cp.has_option(sec, "Default")]
        cp = configparser.ConfigParser(interpolation=None)
        if cp.read(os.path.join(base, "profiles.ini"), encoding="utf-8"):
            paths += [cp.get(sec, "Path") for sec in cp.sections()
                      if cp.has_option(sec, "Path") and cp.get(sec, "Default", fallback="0") == "1"]
        for pth in paths:
            d = pth if os.path.isabs(pth) else os.path.join(base, pth)
            if os.path.isdir(d):
                return d
    return None


def firefox_session_windows(profile=None):
    """Firefox のセッション（窓ごとのタブの一覧）。保存は 15 秒ほど遅れることがある。"""
    d = profile or firefox_profile_dir()
    if not d:
        raise WinError(tr("Firefox のプロファイルが見つかりません"))
    for name in ("sessionstore-backups/recovery.jsonlz4", "sessionstore.jsonlz4"):
        path = os.path.join(d, name)
        if os.path.exists(path):
            with open(path, "rb") as f:
                return mozlz4_loads(f.read()).get("windows", [])
    raise WinError(tr("Firefox のセッション情報が見つかりません"))


def _norm_title(t):
    t = "".join(c for c in (t or "") if unicodedata.category(c) != "Cf").strip()      # 目に見えない書式文字を除く
    return re.sub(r"\s*[—–-]\s*Mozilla Firefox$", "", t).strip()


def _firefox_tab_entry(tab):
    ents = tab.get("entries") or []
    return ents[min(max(tab.get("index", len(ents)), 1), len(ents)) - 1] if ents else {}


def firefox_window_title(sw):
    tabs = sw.get("tabs") or []
    return _norm_title(_firefox_tab_entry(tabs[min(max(sw.get("selected", 1), 1), len(tabs)) - 1]).get("title")) if tabs else ""


def firefox_tab_urls(sw):
    skip = ("about:blank", "about:newtab", "about:home", "about:privatebrowsing")
    urls = [_firefox_tab_entry(t).get("url", "") for t in sw.get("tabs") or []]
    return [u for u in urls if u and u not in skip and not u.startswith(("moz-extension:", "javascript:"))]


def _url_arg(u):
    """URL を、引用符なしで書ける形にする（空白・引用符・バックスラッシュだけを % 表記にする。URL としては同じ意味）。"""
    return re.sub(r"[\s'\"\\]", lambda m: "%%%02X" % ord(m.group()), u)


def firefox_state(windows, session=None):
    """Firefox の窓ごとに、タブを開き直す起動コマンド。({窓の id: コマンド}, 注意のリスト)。窓との対応は、いま表示中のタブの題名で取る。"""
    try:
        sess = firefox_session_windows() if session is None else session
    except (WinError, OSError, ValueError, KeyError, IndexError) as e:
        return {}, [tr("Firefox のタブを読めませんでした（{0}）").format(e)]
    out, notes, used = {}, [], set()
    for w in windows:
        title = _norm_title(w.get("title"))
        cands = [k for k, sw in enumerate(sess) if k not in used and firefox_window_title(sw) == title]
        if not cands:
            notes.append(tr("Firefox の窓「{0}」: セッションの窓と対応が取れませんでした（タブの保存は 15 秒ほど遅れます）").format(title[:24]))
            continue
        used.add(cands[0])
        urls = firefox_tab_urls(sess[cands[0]])
        if not urls:
            notes.append(tr("Firefox の窓「{0}」: 保存できるタブがありません").format(title[:24]))
            continue
        out[w["id"]] = "win browse " + " ".join(_url_arg(u) for u in urls)
    return out, notes


def ptyxis_tabs():
    """端末（Ptyxis）の各タブの [(pts 番号, シェルの作業ディレクトリ)]。"""
    try:
        pids = subprocess.run(["pgrep", "-x", "ptyxis"], capture_output=True, text=True).stdout.split()
    except OSError:
        return []
    ptys = set()
    for pid in pids:
        fdir = f"/proc/{pid}/fd"
        try:
            for fd in os.listdir(fdir):
                if os.readlink(os.path.join(fdir, fd)) == "/dev/ptmx":
                    with open(f"/proc/{pid}/fdinfo/{fd}") as f:
                        m = re.search(r"^tty-index:\s*(\d+)", f.read(), re.M)
                    if m:
                        ptys.add(int(m.group(1)))
        except OSError:
            continue
    tabs = {}
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open(f"/proc/{pid}/stat") as f:
                rest = f.read().rsplit(")", 1)[1].split()
            session, tty_nr = int(rest[3]), int(rest[4])
            if session == int(pid) and (tty_nr >> 8) == 136 and (tty_nr & 0xFF) in ptys:     # pts のセッションリーダー（シェル）
                tabs[tty_nr & 0xFF] = os.readlink(f"/proc/{pid}/cwd")
        except (OSError, IndexError, ValueError):
            continue
    return sorted(tabs.items())


def terminal_state(windows, tabs=None):
    """端末の窓ごとに、作業ディレクトリのタブを開き直す起動コマンド。({窓の id: コマンド}, 注意のリスト)。
    窓とタブの対応は、窓が 1 つのときと、題名（… ~/dir）から 1 対 1 に決まるときだけ取れる。"""
    tabs = ptyxis_tabs() if tabs is None else tabs
    if not tabs:
        return {}, [tr("端末のタブの作業ディレクトリを読めませんでした")]
    home = os.path.expanduser("~")
    short = lambda d: "~" + d[len(home):] if d == home or d.startswith(home + "/") else d
    if len(windows) == 1:
        return {windows[0]["id"]: "win term " + " ".join(shlex.quote(d) for _, d in tabs)}, []
    out, used = {}, set()
    for w in windows:
        title = (w.get("title") or "").strip()
        cands = [(n, d) for n, d in tabs if n not in used and title.endswith(short(d))]
        if len(cands) != 1:
            return {}, [tr("端末の窓が複数あり、窓とタブの対応が取れないため、端末の状態は保存しません")]
        used.add(cands[0][0])
        out[w["id"]] = "win term " + shlex.quote(cands[0][1])
    return out, [tr("端末の窓が複数あるため、各窓の表示中のタブの作業ディレクトリだけ保存します")]


def cmd_browse(args):
    """Firefox を新しい窓で開き、URL をタブとして並べる。
    （起動中の Firefox では、1 回の呼び出しに --new-window と --new-tab を並べると、タブが元の窓に入ってしまう。
    そのため、窓を開いて前面になってから、タブを 1 つずつ足す。）"""
    wc = WindowCalls()
    ff = shlex.split(os.environ.get("WIN_FIREFOX", "firefox"))        # 試験用に、別のプロファイルの Firefox へ差し替えられる
    before = {w["id"] for w in normal_windows(wc)}
    subprocess.Popen(ff + ["--new-window", args.urls[0]], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True)
    win = wait_new_window(wc, before, 25, "firefox")
    for u in args.urls[1:]:
        wc.simple("Activate", win["id"])
        time.sleep(0.5)
        subprocess.run(ff + ["--new-tab", u], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=30)
        time.sleep(0.8)
    return 0


def cmd_term(args):
    """端末（Ptyxis）を、作業ディレクトリごとのタブつきで新しく開く。"""
    wc = WindowCalls()
    dirs = [os.path.expanduser(d) for d in args.dirs] or [os.getcwd()]       # ~ も使えるように（手で書く行では、シェルが展開しないため）
    before = {w["id"] for w in normal_windows(wc)}
    subprocess.Popen(["ptyxis", "--new-window", "-d", dirs[0]], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True)
    win = wait_new_window(wc, before, 15, "ptyxis")
    for d in dirs[1:]:
        wc.simple("Activate", win["id"])                  # 「アクティブな窓」に新しいタブを作るので、先に前面にする
        time.sleep(0.4)
        subprocess.run(["ptyxis", "--tab", "-d", d], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=10)
        time.sleep(0.5)
    return 0


SET_TOL = 0.03          # 窓の端を同じ線とみなす許容（作業領域に対する割合）。タイルの隙間を吸収する


def _weights_to_ints(ws):
    """幅の比を、小さい整数の比にする（合わなければ小数 1 桁）。"""
    lo = min(ws)
    r = [w / lo for w in ws]
    for m in range(1, 9):
        v = [x * m for x in r]
        if all(round(x) >= 1 and abs(x - round(x)) <= 0.06 * x for x in v):
            ints = [round(x) for x in v]
            g = functools.reduce(math.gcd, ints)
            return [i // g for i in ints]
    return [round(x, 1) for x in r]


def _split_groups(items, axis, tol):
    """どの窓も横切らない線で、axis（0=x, 1=y）方向に分けた窓の群。分けられなければ None。"""
    a0, a1 = (1, 3) if axis == 1 else (0, 2)
    items = sorted(items, key=lambda it: (it[1 + a0], it[1 + a1]))
    groups, end = [[items[0]]], items[0][1 + a1]
    for it in items[1:]:
        if it[1 + a0] >= end - tol:
            groups.append([it])
            end = it[1 + a1]
        else:
            groups[-1].append(it)
            end = max(end, it[1 + a1])
    return groups if len(groups) > 1 else None


def _build_tree(items, box, tol, dropped):
    """items: (id, x0, y0, x1, y1, z)。分割の木 ("leaf", id) / ("split", "v"|"h", 重み, 子) を返す。
    分けられない（重なった）窓は、他にいちばん多く重なるものから外して dropped に入れる。"""
    if len(items) == 1:
        return ("leaf", items[0][0])
    for axis, d in ((0, "v"), (1, "h")):
        groups = _split_groups(items, axis, tol)
        if not groups:
            continue
        a0, a1 = (1, 3) if axis == 1 else (0, 2)
        lo, hi = box[a0], box[a1]
        starts = [min(it[1 + a0] for it in g) for g in groups]
        ends = [max(it[1 + a1] for it in g) for g in groups]
        bounds = [lo] + [(ends[k - 1] + starts[k]) / 2 for k in range(1, len(groups))] + [hi]
        weights = _weights_to_ints([max(bounds[k + 1] - bounds[k], 1e-6) for k in range(len(groups))])
        kids = []
        for k, g in enumerate(groups):
            sub = list(box)
            sub[a0], sub[a1] = bounds[k], bounds[k + 1]
            kids.append(_build_tree(g, tuple(sub), tol, dropped))
        return ("split", d, weights, kids)
    def overlaps(a, b):
        return (min(a[3], b[3]) - max(a[1], b[1]) > tol) and (min(a[4], b[4]) - max(a[2], b[2]) > tol)

    # 分けられない: 他の窓にいちばん多く重なる窓（同数なら下にある窓）を外して、やり直す
    victim = max(items, key=lambda it: (sum(1 for o in items if o is not it and overlaps(it, o)), -it[5]))
    dropped.append(victim[0])
    return _build_tree([it for it in items if it is not victim], box, tol, dropped)


def _tree_expr(node):
    if node[0] == "leaf":
        return "full"
    _, d, ws, kids = node
    args = []
    for w, k in zip(ws, kids):
        if k[0] == "leaf":
            args.append(f"{w:g}")
        else:
            e = _tree_expr(k)
            args.append(e if w == 1 else f"{w:g}:{e}")
    return f"{d}({','.join(args)})"


def _tree_leaves(node):
    return [node[1]] if node[0] == "leaf" else [i for k in node[3] for i in _tree_leaves(k)]


def _match_named(items, layouts, tol):
    """窓の並びと同じ形の、名前のついた型があれば (名前, 窓の id をタイルの順に並べたもの)。"""
    for name, expr in layouts.items():
        try:
            rects = [tuple(c / 1000 for c in r) for r in leaf_rects(LayoutParser(expr).parse(), (0, 0, 1000, 1000))]
        except WinError:
            continue
        if len(rects) != len(items):
            continue
        left, order = list(items), []
        for r in rects:
            best = min(left, key=lambda it: sum(abs(a - b) for a, b in zip(r, it[1:5])))
            if any(abs(a - b) > 2 * tol for a, b in zip(r, best[1:5])):
                break
            left.remove(best)
            order.append(best[0])
        else:
            return name, order
    return None


def current_tiles(wc, cfg, screen=None):
    """いま基準のモニタ（screen。省くと既定）に出ている窓の並びを、窓の位置から逆算する（win save と @slot が使う）。
    {"onmon", "other", "maxed", "items", "tree", "dropped", "by_id"}。tree は最大化していない窓だけで作る（なければ None）。"""
    screen = screen or default_screen()
    ax, ay, aw, ah = screen.work_area(cfg)
    mx, my, mw, mh = screen.rect
    by_id = {w["id"]: w for w in normal_windows(wc)}
    onmon, other = [], 0
    for z, (w, (x, y, rw, rh)) in enumerate(visible_windows(wc)):         # 下 → 上
        if mx <= x + rw / 2 < mx + mw and my <= y + rh / 2 < my + mh:
            onmon.append((z, w, (x, y, rw, rh)))
        else:
            other += 1
    maxed = [t for t in onmon if (lambda d: d.get("maximized_horizontally") and d.get("maximized_vertically"))(wc.details(t[1]["id"]))]
    items = []
    for z, w, (x, y, rw, rh) in onmon:
        if any(t[1]["id"] == w["id"] for t in maxed):
            continue
        clamp = lambda v: min(1.0, max(0.0, v))
        items.append((w["id"], clamp((x - ax) / aw), clamp((y - ay) / ah),
                      clamp((x + rw - ax) / aw), clamp((y + rh - ay) / ah), z))
    dropped = []
    tree = _build_tree(items, (0.0, 0.0, 1.0, 1.0), SET_TOL, dropped) if items else None
    return {"onmon": onmon, "other": other, "maxed": maxed, "items": items, "tree": tree, "dropped": dropped, "by_id": by_id}


STACK_TOL = 8      # 枠の 4 辺がこれ以内（px）しかずれていない窓は、同じ位置に重なっているとみなす（最小サイズなどのずれを吸収する）


class StageTiles(list):
    """tile_stacks の返り値（段の最上段のタイル）。shelf に、段の外の窓（extra_stacks と同じ形）を持つ。"""
    shelf = ()
    stages = None


def stage_stacks(wc, screen=None, floating=()):
    """段の最上段の、見えているタイル（tile_stacks と同じ形。空のタイルは layers が空で top が None、"empty" が True）。
    番号は今までと同じ付け方（名前つきの型と同じ形ならその型の順、ほかは並びの木の順）。shelf は段の外の窓で、番号はその続き。
    stages は段の木（矩形は絶対座標。win mode が a・i・n・N でたどる）。段の並びは今の窓の重なり順に合わせる（floating の窓は数えない）。"""
    from . import stagerec, stages as S        # 逆向きの依存はないが、D-Bus の記録を読むのは使うときだけ
    from .screen import all_screens
    cfg = load_config()
    screen = screen or default_screen()
    screens = all_screens()
    state, out, wins, ws = stagerec.current(wc, cfg, screens, floating)
    key = stagerec.mon_key(ws, screen)
    ax, ay, aw, ah = screen.work_area(cfg)
    absr = lambda r: (round(ax + r[0] * aw), round(ay + r[1] * ah), round((r[2] - r[0]) * aw), round((r[3] - r[1]) * ah))
    nw = normal_windows(wc)
    by_id = {w["id"]: w for w in nw}
    z = {w["id"]: k for k, w in enumerate(nw)}
    frame = lambda wid: (lambda d: (d["x"], d["y"], d["width"], d["height"]))(wc.details(wid))
    view = S.view(state, key, out.get(key, []))
    vis = [t for t in view["tiles"]]
    order = list(range(len(vis)))
    if len(vis) > 1:                                           # 番号の付け方は今までと同じ
        items = [(k, *t["rect"], k) for k, t in enumerate(vis)]
        dropped = []
        tree = _build_tree(items, (0.0, 0.0, 1.0, 1.0), SET_TOL, dropped)
        named = _match_named([it for it in items if it[0] not in dropped], cfg["layouts"], SET_TOL)
        order = (named[1] if named else _tree_leaves(tree)) + dropped
    res = StageTiles()
    for n, k in enumerate(order, 1):
        t = vis[k]
        layers = [by_id[i] for i in sorted(t["wins"]) if i in by_id]
        top = max(layers, key=lambda w: z[w["id"]])["id"] if layers else None
        res.append({"index": n, "rect": frame(top) if top is not None else absr(t["rect"]), "layers": layers, "top": top,
                    "empty": not layers, "tile": absr(t["rect"])})
    near = lambda a, b: all(abs(p - q) <= STACK_TOL for p, q in zip(a, b))
    shelf = []
    for wid in view["shelf"]:
        if wid not in by_id:
            continue
        r = frame(wid)
        g = next((g for g in shelf if near(g["rect"], r)), None)
        if g:
            g["layers"].append(by_id[wid])
        else:
            shelf.append({"rect": r, "layers": [by_id[wid]]})
    for k, g in enumerate(shelf, len(res) + 1):
        g["layers"].sort(key=lambda w: w["id"])
        g.update(index=k, top=max(g["layers"], key=lambda w: z[w["id"]])["id"], shelf=True)
    res.shelf = shelf

    def name(st):                                              # 式の分からない段（仮想の段など）は、同じ形の名前つきの型の名前
        if st["expr"]:
            return st["expr"]
        items = [(k, *c["tile"], k) for k, c in enumerate(st["cells"])]
        hit = _match_named(items, cfg["layouts"], SET_TOL)
        if hit:
            return hit[0]
        dropped = []
        t = _build_tree(items, (0.0, 0.0, 1.0, 1.0), SET_TOL, dropped)
        return None if dropped else _tree_expr(t)

    def tree(t):
        return {"rect": absr(t["rect"]), "front": t["front"],
                "stages": [{"key": st["key"], "expr": name(st), "virtual": st["virtual"], "parent": st["parent"], "wins": st["wins"],
                            "cells": [{"tile": absr(c["tile"]), "wins": c["wins"]} for c in st["cells"]]} for st in t["stages"]]}
    res.stages = tree(view["tree"]) if view["tree"] else None
    return res


def tile_stacks(wc, screen=None, floating=()):
    """いまの並びの各タイル（段の最上段の、見えているタイル。stage_stacks）。段を求められないときは、今までの逆算（legacy_tile_stacks）。"""
    try:
        return stage_stacks(wc, screen, floating)
    except WinError:
        raise
    except Exception as e:                                     # 段の計算の不具合で、番号の付け方まで使えなくしない
        if os.environ.get("WIN_DEBUG_STAGES"):
            print(f"stages: {e}", file=sys.stderr)
        return legacy_tile_stacks(wc, screen)


def legacy_tile_stacks(wc, screen=None):
    """いまの並びの各タイルに重なっている窓（層）を求める。タイルの番号順に
    [{"index": 1 から, "rect": 枠, "layers": 層の窓（ID の昇順＝巡回の順）, "top": いちばん手前の窓の ID}]。
    同じ位置（枠の 4 辺が STACK_TOL 以内）にある、最小化されていない窓を、そのタイルの層にする。
    すべてが他の窓に覆われて見えない重なり（タイルの並びに現れないもの）は、含めない。"""
    cfg = load_config()
    screen = screen or default_screen()
    cur = current_tiles(wc, cfg, screen)
    if cur["tree"] is None:
        return []
    wins = []                                                 # (重なり順, 窓, 枠)。下 → 上
    for z, w in enumerate(normal_windows(wc)):
        if not w.get("in_current_workspace"):
            continue
        d = wc.details(w["id"])
        if not d.get("minimized"):
            wins.append((z, w, (d["x"], d["y"], d["width"], d["height"])))
    near = lambda a, b: all(abs(p - q) <= STACK_TOL for p, q in zip(a, b))
    out, taken = [], set()
    for n, tid in enumerate(tile_order(cur, cfg)[1], 1):
        top = next((t for t in wins if t[1]["id"] == tid), None)
        if top is None:
            continue
        members = [(z, w) for z, w, r in wins if near(r, top[2]) and w["id"] not in taken]
        taken.update(w["id"] for _, w in members)
        out.append({"index": n, "rect": top[2], "layers": sorted((w for _, w in members), key=lambda w: w["id"]),
                    "top": max(members)[1]["id"] if members else tid})
    return out


def extra_stacks(wc, tiles, screen=None):
    """基準のモニタにある窓のうち、どのタイルにも入らない窓（ほかの窓と部分的に重なって並びの木から外れたもの・最大化した窓など）を、
    位置ごとの重なりにまとめる。tile_stacks と同じ形で、番号はタイルの続き（タイルの数 + 1 から。上から下・左から右の順）。"""
    if isinstance(tiles, StageTiles):                         # 段の最上段のタイル: 段の外の窓（棚）がそのまま続き
        return list(tiles.shelf)
    screen = screen or default_screen()
    mx, my, mw, mh = screen.rect
    used = {w["id"] for t in tiles for w in t["layers"]}
    wins = []                                                 # (重なり順, 窓, 枠)。下 → 上
    for z, w in enumerate(normal_windows(wc)):
        if not w.get("in_current_workspace") or w["id"] in used:
            continue
        d = wc.details(w["id"])
        if d.get("minimized"):
            continue
        x, y, rw, rh = d["x"], d["y"], d["width"], d["height"]
        if mx <= x + rw / 2 < mx + mw and my <= y + rh / 2 < my + mh:
            wins.append((z, w, (x, y, rw, rh)))
    near = lambda a, b: all(abs(p - q) <= STACK_TOL for p, q in zip(a, b))
    groups, taken = [], set()
    for z, w, r in sorted(wins, key=lambda t: (t[2][1], t[2][0])):
        if w["id"] in taken:
            continue
        members = [(z2, w2) for z2, w2, r2 in wins if near(r2, r) and w2["id"] not in taken]
        taken.update(w2["id"] for _, w2 in members)
        groups.append({"rect": r, "layers": sorted((w2 for _, w2 in members), key=lambda w2: w2["id"]), "top": max(members, key=lambda m: m[0])[1]["id"]})
    for k, g in enumerate(groups, len(tiles) + 1):
        g["index"] = k
    return groups


def window_places(wc, screens):
    """窓ごとの、置かれている場所。{窓の ID: {"mon": モニタ名, "slot": タイルの番号, "layer": 重なりの何枚目, "layers": 重なりの枚数}}。
    最小化した窓・ほかのデスクトップの窓は、slot が None（モニタは窓の位置から）。screens は all_screens() の結果。"""
    out = {}
    for s in screens:
        stacks = tile_stacks(wc, s)
        for st in stacks + extra_stacks(wc, stacks, s):
            ids = [w["id"] for w in st["layers"]]
            for k, wid in enumerate(ids, 1):
                out[wid] = {"mon": s.name, "slot": st["index"], "layer": k, "layers": len(ids)}
    for w in normal_windows(wc):
        if w["id"] not in out:
            s = screen_of(screens, (w.get("x", 0), w.get("y", 0), w.get("width", 0), w.get("height", 0)))
            out[w["id"]] = {"mon": s.name if s else None, "slot": None, "layer": 0, "layers": 0}
    return out


def find_stack(wc, n=0, stacks=None, screen=None):
    """n 番目のタイル（0 は前面の窓のいるタイル）の重なり。なければ WinError。"""
    stacks = tile_stacks(wc, screen) if stacks is None else stacks
    if n == 0:
        fid = focused(wc)["id"]
        st = next((s for s in stacks if any(w["id"] == fid for w in s["layers"])), None)
        if st is None:
            raise WinError(tr("前面の窓が、いまの並びのタイルの中にありません"))
        return st
    if not 1 <= n <= len(stacks):
        raise WinError(tr("タイル {0} がありません（いまの並びのタイルは {1} 枚）").format(n, len(stacks)))
    return stacks[n - 1]


def cycle_stack(wc, n=0, d=1, screen=None):
    """n 番目のタイル（0 は前面の窓のいるタイル）の重なりで、いま手前の層から d 層ずらした窓を前面に出す（層は ID の昇順で一巡）。
    (重なり, 前面に出した窓) を返す。重なりがなければ WinError。"""
    st = find_stack(wc, n, screen=screen)
    layers = st["layers"]
    if not layers:
        raise WinError(tr("タイル {0} は空です（窓がありません）").format(st['index']))
    if len(layers) < 2:
        raise WinError(tr("タイル {0} に重なりはありません（窓は 1 枚）").format(st['index']))
    ids = [w["id"] for w in layers]
    w = layers[(ids.index(st["top"]) + d) % len(layers)]
    wc.simple("Activate", w["id"])
    return st, w


def tile_order(cur, cfg):
    """逆算した並びのタイル順の窓 ID（名前つきの型と同じ形なら、その型のタイル順）。"""
    kept = set(_tree_leaves(cur["tree"]))
    named = _match_named([it for it in cur["items"] if it[0] in kept], cfg["layouts"], SET_TOL)
    return (named[0], named[1]) if named else (_tree_expr(cur["tree"]), _tree_leaves(cur["tree"]))


def arrangement_lines(wc, state=()):
    """いま表に出ている窓（基準のモニタ上のもの）を、「型＋窓の列」の命令にする。(行のリスト, 注意のリスト, 窓の数)。
    state に "firefox"・"terminal" を指定すると、その窓は、窓がなければ状態つきで開くよう保存する（選んだときだけ）。"""
    cfg = load_config()
    cur = current_tiles(wc, cfg)
    onmon, other, maxed, items, tree, dropped, by_id = (cur[k] for k in ("onmon", "other", "maxed", "items", "tree", "dropped", "by_id"))
    notes = []
    if other:
        notes.append(tr("別のモニタにある窓 {0} 枚は含めていません").format(other))

    launch_cmds = {}                                          # 状態つきで起動するコマンド {窓の id: コマンド}

    def token(w):
        cls = w.get("wm_class") or ""
        if w["id"] in launch_cmds:
            return shlex.quote(f"{cls}?{launch_cmds[w['id']]}")
        return shlex.quote(cls) + "?" if cls else shlex.quote((w.get("title") or "")[:30])

    tiled = [t for t in onmon if t not in maxed]
    if not tiled:
        if not maxed:
            raise WinError(tr("保存できる窓がありません"))
        w = maxed[-1][1]
        if len(maxed) > 1:
            notes.append(tr("最大化している窓のうち、いちばん上の 1 枚だけ保存します（{0} 枚は含めていません）").format((len(maxed) - 1)))
        cls = w.get("wm_class") or str(w["id"])
        return [f"layout full {token(w)}", f"max -w {shlex.quote(cls)}"], notes, 1
    if maxed:
        notes.append(tr("最大化している窓 {0} 枚は含めていません").format(len(maxed)))
    from .groups import load_groups        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    gdata = load_groups(wc)
    in_group = {m["id"] for g in gdata.values() for m in g["members"]}
    dropped = [i for i in dropped if i not in in_group]              # グループのメンバーとして重なっている窓は、グループの行に書き出す
    if dropped:
        names = ", ".join(sorted({by_id[i].get("wm_class") or "?" for i in dropped}))
        notes.append(tr("重なっている窓 {0} 枚は含めていません（{1}）。各タイルで、いちばん上の窓だけ保存します").format(len(dropped), names))
    kept = set(_tree_leaves(tree))
    kept_items = [it for it in items if it[0] in kept]
    kept_windows = [by_id[i] for i in kept]
    for kind, cls, fn in (("firefox", "firefox", firefox_state), ("terminal", "org.gnome.Ptyxis", terminal_state)):
        if kind in state:
            targets = [w for w in kept_windows if (w.get("wm_class") or "") == cls]
            if not targets:
                notes.append(tr("{0} の窓がないため、状態は保存しません").format(('Firefox' if kind == 'firefox' else tr('端末'))))
                continue
            got, more = fn(targets)
            launch_cmds.update(got)
            notes += more
    area = sum((it[3] - it[1]) * (it[4] - it[2]) for it in kept_items)
    if area < 0.6:
        notes.append(tr("画面の一部しか使っていない並びです。呼ぶと、窓は画面いっぱいに広がります"))
    expr, order = tile_order(cur, cfg)
    defs, toks = [], []
    for i in order:
        name = next((n for n, g in gdata.items() if any(m["id"] == i for m in g["members"])), None)
        if name is None:
            toks.append(token(by_id[i]))
            continue
        toks.append(shlex.quote(f"@group:{name}"))                  # グループに入っている窓は、グループ全体を 1 つのタイルとして書き出す
        if not any(d.startswith(f"group define {shlex.quote(name)} ") for d in defs):
            wins = {w["id"]: w for w in normal_windows(wc)}
            members = [wins[m["id"]] for m in gdata[name]["members"] if m["id"] in wins]
            defs.append(f"group define {shlex.quote(name)} " + " ".join(token(w) for w in members))
    return defs + [f"layout {expr} " + " ".join(toks)], notes, len(order)


def save_arrangement(wc, name, overwrite=False, state=()):
    """いまの窓の並びを、型と窓の列の命令（セット）として name で保存する。(保存した窓の数, 注意のリスト) を返す。"""
    name = name.strip()
    if not name:
        raise WinError(tr("名前が空です"))
    sets = load_sets()
    if name in sets and not overwrite:
        raise NameExistsError(tr("「{0}」はすでにあります（上書きするには --force）").format(name))
    lines, notes, count = arrangement_lines(wc, state)
    sets[name] = {"type": "win", "run": "\n".join(lines)}
    save_sets(sets)
    return count, notes


def run_arrangement(wc, entry):
    """保存した並びを再現する。窓が足りなければ起動コマンドで新規起動する。注意の一覧を返す。"""
    from .overlay import bring_here        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    ax, ay, aw, ah = work_area(load_config())
    try:
        ws = focused(wc).get("workspace", 0)
    except WinError:
        ws = 0
    from .undo import begin        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    ent = begin(wc, "set")                                    # 動かす窓の、動かす前の状態（win undo で戻す）
    pool = list(reversed(normal_windows(wc)))                 # 前面が先
    used = set()
    placed_rects = []                                         # 段の記録に知らせる (窓, 枠)
    events = []                                               # 保存順に、("note", 文) か ("job", クラス, 窓, 置く処理)
    with ThreadPoolExecutor(max_workers=max(1, len(entry.get("windows", [])))) as ex:      # 置いたあとの定着待ちは、窓ごとに並行して行う
        for e in entry.get("windows", []):                    # 保存順（下 → 上）。起動は 1 つずつ（新しい窓の見分けが混ざらないように）
            cls = e.get("cls", "")
            found = [w for w in pool if (w.get("wm_class") or "") == cls and w["id"] not in used]
            found.sort(key=lambda w: (w.get("title") or "")[:60] != e.get("title"))   # 同じクラスなら題名が一致する窓を優先
            w = found[0] if found else None
            if w is None and e.get("launch"):
                try:
                    w = launch(wc, e["launch"], 12)
                except WinError as err:
                    events.append(("note", tr("{0}: 起動できませんでした（{1}）").format(cls, err)))
            if w is None:
                if not e.get("launch"):
                    events.append(("note", tr("{0}: 窓が見つかりません（起動コマンドも不明）").format(cls)))
                continue
            used.add(w["id"])
            ent.add(wc, [w])
            if e.get("maximized"):
                job = ex.submit(bring_here, wc, w, (0, 0, 0, 0), True, ws, False)
            else:
                x, y, rw, rh = e["rect"]
                dest = (ax + round(x * aw), ay + round(y * ah), round(rw * aw), round(rh * ah))
                placed_rects.append((w, dest))
                job = ex.submit(bring_here, wc, w, dest, False, ws, False)
            events.append(("job", cls, w, job))
        events = [ev if ev[0] == "note" else ("job", ev[1], ev[2], ev[3].result()) for ev in events]
    ent.commit()
    ent.placed_rects([(r, w["id"]) for w, r in placed_rects], (ax, ay, aw, ah))      # 段の記録（重ならない並びにする）
    notes = []
    for ev in events:                                         # 重なり順は、保存順（下 → 上）に前面へ出して再現する
        if ev[0] == "note":
            notes.append(ev[1])
        else:
            _, cls, w, msg = ev
            wc.simple("Activate", w["id"])
            if msg:
                notes.append(f"{cls}: {msg}")
    return notes


def cmd_save(args):
    wc = WindowCalls()
    state = ("firefox", "terminal") if "all" in (args.state or []) else tuple(args.state or [])
    n, notes = save_arrangement(wc, args.name, args.force, state)
    for note in notes:
        print(tr("注意: {0}").format(note), file=sys.stderr)
    print(tr("保存しました: 「{0}」（窓 {1} 枚）。呼び出すには: win set {2}").format(args.name, n, shlex.quote(args.name)))
    saved = load_sets()[args.name]
    print("  " + (set_summary(saved) if state else saved["run"]).replace("\n", "\n  "))     # 状態（URL など）は表示しない
    if any(parse_window_spec(t)[2] for t in shlex.split(saved["run"].replace("\n", " ")) if not t.startswith("!")):
        print(tr("  ※ 状態（タブの URL・作業ディレクトリ）は {0} に平文で保存されました").format(SETS))
    return 0
