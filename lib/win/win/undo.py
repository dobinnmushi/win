"""元に戻す（win undo）。layout・place・here・group・send などが窓を動かす直前に、動かす窓の状態を記録し、戻せるようにする。

記録するのは、動かす窓だけ（位置・最小化・最大化・デスクトップ・重なり順・前面の窓）。操作が起動した窓は閉じない。
保存先は ~/.local/state/win/undo.json（WIN_UNDO で差し替え可）。直近の 10 件を残す。
"""

from concurrent.futures import ThreadPoolExecutor
import json
import os
import time

from .common import WinError
from .i18n import tr
from .dbus import normal_windows
from .placement import place_settled

UNDO_FILE = os.environ.get("WIN_UNDO") or os.path.join(
    os.environ.get("XDG_STATE_HOME", os.path.expanduser("~/.local/state")), "win", "undo.json")
REDO_FILE = UNDO_FILE[:-5] + "-redo.json" if UNDO_FILE.endswith(".json") else UNDO_FILE + ".redo"       # 元に戻した操作（win redo でやり直す）
KEEP = 10


class Entry:
    """1 回の操作で動かす窓の、動かす前の状態。add() で足して、commit() で保存する（窓が 1 枚もなければ保存しない）。"""

    def __init__(self, wc, what):
        self.what, self.wins = what, {}
        wins = normal_windows(wc)                                      # 1 回の問い合わせで、重なり順（下 → 上）・前面の窓・デスクトップを得る
        self._order = [w["id"] for w in wins]
        self._focus = next((w["id"] for w in wins if w.get("focus")), None)
        self._ws = {w["id"]: w.get("workspace", 0) for w in wins}
        from .stagerec import Pending        # 段の記録の写し（win undo で、配置と一緒に段の記録も戻す）
        self.stages = Pending(wc)

    def placed(self, tiles, area=None, expr=None):
        """置いた組を段の記録に知らせる（stagerec.Pending.placed）。"""
        self.stages.placed(tiles, area, expr)

    def placed_rects(self, items, area=None, expr=None):
        self.stages.placed_rects(items, area, expr)

    def add(self, wc, windows):
        for w in windows:
            wid = w["id"] if isinstance(w, dict) else w
            if wid in self.wins or wid not in self._ws:
                continue
            d = wc.details(wid)
            self.wins[wid] = {"id": wid, "rect": [d["x"], d["y"], d["width"], d["height"]], "min": bool(d.get("minimized")),
                              "max": bool(d.get("maximized_horizontally") and d.get("maximized_vertically")), "ws": self._ws[wid]}

    def commit(self):
        if not self.wins:
            return
        data = _read()
        data.append(self.record())
        _write(data[-KEEP:])
        _write(None, REDO_FILE)                                        # 新しい操作をしたら、やり直しの記録は捨てる（vim と同じ）

    def record(self):
        rec = {"t": int(time.time()), "what": self.what, "windows": list(self.wins.values()),
               "z": [i for i in self._order if i in self.wins], "focus": self._focus}
        if self.stages.sid is not None:
            rec["stages"] = self.stages.sid                            # 段の記録の写しの番号（写しそのものは Shell の中）
        return rec


def begin(wc, what):
    return Entry(wc, what)


def _read(path=None):
    try:
        with open(path or UNDO_FILE, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except (OSError, ValueError):
        return []


def _write(data, path=None):
    """data を保存する。None なら、そのファイルを消す。"""
    path = path or UNDO_FILE
    if data is None:
        try:
            os.remove(path)
        except OSError:
            pass
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def entries():
    """記録（新しい順）。"""
    return list(reversed(_read()))


def clear():
    try:
        os.remove(UNDO_FILE)
    except OSError:
        pass


def _swap(wc, src, dst, empty_msg):
    """src の最後の記録を取り出して、窓を戻す。戻す直前の状態を、dst の記録に積む（undo ⇄ redo）。
    (操作の名前, 戻した窓の数, 閉じていた窓の数) を返す。記録がなければ WinError(empty_msg)。"""
    data = _read(src)
    if not data:
        raise WinError(empty_msg)
    ent = data.pop()
    _write(data, src)
    alive = {w["id"]: w for w in normal_windows(wc)}
    todo = [w for w in ent["windows"] if w["id"] in alive]

    now = Entry(wc, ent["what"])                                       # 戻す直前の状態（反対向きの記録にする）
    now.add(wc, [w["id"] for w in todo])
    if now.wins:
        other = _read(dst)
        other.append(now.record())
        _write(other[-KEEP:], dst)

    def restore(w):
        wid, cur = w["id"], wc.details(w["id"])
        if cur.get("minimized") and not w["min"]:
            wc.simple("Unminimize", wid)
        if (cur.get("maximized_horizontally") or cur.get("maximized_vertically")) and not w["max"]:
            wc.simple("Unmaximize", wid)
        if alive[wid].get("workspace", 0) != w["ws"] and alive[wid].get("workspace") is not None:
            wc.call("MoveToWorkspace", "uu", wid, w["ws"])
        if w["max"]:
            wc.simple("Maximize", wid)
        elif not (cur.get("minimized") and w["min"]):               # 最小化のままの窓は、置き直さない
            place_settled(wc, wid, tuple(w["rect"]))
        if w["min"]:
            wc.simple("Minimize", wid)

    with ThreadPoolExecutor(max_workers=max(1, len(todo))) as ex:       # 置いたあとの定着待ちは、窓ごとに並行して行う
        list(ex.map(restore, todo))
    ids = {w["id"] for w in todo}
    for wid in ent.get("z", []):                                       # 元の重なり順（下 → 上）で前面へ
        if wid in ids and not next(w for w in todo if w["id"] == wid)["min"]:
            wc.simple("Activate", wid)
    if ent.get("focus") in alive:
        wc.simple("Activate", ent["focus"])
    if "stages" in ent:                                                # 段の記録も、動かす前の写しに戻す（写しが消えていたら配置から読み直す）
        from .stagerec import restore
        restore(ent["stages"])
    return ent["what"], len(todo), len(ent["windows"]) - len(todo)


def undo_last(wc):
    """直前の操作を戻す。(操作の名前, 戻した窓の数, 閉じていた窓の数) を返す。記録がなければ WinError。"""
    return _swap(wc, UNDO_FILE, REDO_FILE, tr("元に戻せる操作がありません"))


def redo_last(wc):
    """元に戻した操作を、やり直す。戻り値は undo_last と同じ。やり直せる操作がなければ WinError。"""
    return _swap(wc, REDO_FILE, UNDO_FILE, tr("やり直せる操作がありません"))
