"""モニタ（Screen）と作業領域、設定の読み込み。"""

import os
import tomllib
from gi.repository import GLib
from gi.repository import Gio

from .common import BUILTIN_LAYOUTS, CONFIG, DEFAULT_INSETS, WinError
from .i18n import tr


def display_state():
    """(物理モニタの一覧, 論理モニタの一覧)。"""
    try:
        p = Gio.DBusProxy.new_for_bus_sync(           # 呼ぶだけ（プロパティ・信号は使わないので、読み込みの往復を省く）
            Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES | Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS, None,
            "org.gnome.Mutter.DisplayConfig", "/org/gnome/Mutter/DisplayConfig",
            "org.gnome.Mutter.DisplayConfig", None)
        _serial, monitors, logical, _props = p.call_sync(
            "GetCurrentState", None, Gio.DBusCallFlags.NONE, 5000, None).unpack()
    except GLib.Error as e:
        raise WinError(tr("画面の情報を取れません: {0}").format(e.message))
    return monitors, logical


def logical_rect(lm, monitors):
    """論理モニタ lm の領域 (x, y, w, h)。拡大率と回転を反映する。"""
    x, y, scale, transform = lm[0], lm[1], lm[2], lm[3]
    connector = lm[5][0][0]
    mon = next(m for m in monitors if m[0][0] == connector)
    mode = next(md for md in mon[1] if md[6].get("is-current"))
    w, h = mode[1], mode[2]
    if transform in (1, 3, 5, 7):
        w, h = h, w
    return x, y, round(w / scale), round(h / scale)


class Screen:
    """基準にするモニタ（論理領域と、主モニタか）。作り直さない限り変わらない。作業領域はここから求める。
    name は差し口の名前（例 eDP-1）、ident はモニタそのものの見分け方（monitor_ident。段の記録の鍵に使う）。"""
    __slots__ = ("rect", "primary", "name", "ident")

    def __init__(self, rect, primary, name=None, ident=None):
        self.rect, self.primary, self.name, self.ident = tuple(rect), bool(primary), name, ident

    def work_area(self, cfg):
        """タイルを置ける領域（上下左右の余白を除く）。上部バーは主モニタにしか出ないので、その高さの余白は主モニタだけに適用する。"""
        x, y, w, h = self.rect
        i = dict(cfg["insets"])
        if not self.primary:
            i["top"] = 0
        return x + i["left"], y + i["top"], w - i["left"] - i["right"], h - i["top"] - i["bottom"]


def monitor_ident(spec):
    """モニタの見分け方。GNOME（mutter の meta-logical-monitor.c の generate_id）と同じ規則で、EDID のメーカー・型番・シリアル番号が
    そろっていれば "EDID:メーカー:型番:シリアル"、どれかが分からなければ "CONNECTOR:差し口の名前"。ドックで差し口の名前が変わっても、
    シリアル番号のあるモニタは同じものとみなせる（win-helper の placemem.js の monitorId と同じ）。spec は DisplayConfig の
    (差し口, メーカー, 型番, シリアル)。"""
    connector, vendor, product, serial = (tuple(spec) + (None,) * 4)[:4]
    if any(v in (None, "", "unknown") for v in (vendor, product, serial)):
        return f"CONNECTOR:{connector}"
    return f"EDID:{vendor}:{product}:{serial}"


def make_screen(rect, lm):
    """論理モニタ lm（DisplayConfig の GetCurrentState の 1 件）の Screen。名前と見分け方は、その最初の物理モニタから。"""
    return Screen(rect, lm[4], lm[5][0][0], monitor_ident(lm[5][0]))


def find_screen(choice=None):
    """基準にするモニタ（Screen）を探す。状態は変えない。choice: None・"current"＝いまの窓があるモニタ、"primary"＝主モニタ、
    接続名（例 eDP-1）。"""
    from .dbus import WindowCalls, focused        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    monitors, logical = display_state()
    rects = [(lm, logical_rect(lm, monitors)) for lm in logical]
    primary = next(((lm, r) for lm, r in rects if lm[4]), rects[0])
    if choice in (None, "current"):
        chosen = primary
        try:
            wc = WindowCalls()
            x, y, w, h = wc.rect(focused(wc)["id"])
            cx, cy = x + w / 2, y + h / 2
            best = None
            for lm, r in rects:                       # 窓の中心が入るモニタ。なければ、重なりが最大のモニタ
                inside = r[0] <= cx < r[0] + r[2] and r[1] <= cy < r[1] + r[3]
                ov = max(0, min(x + w, r[0] + r[2]) - max(x, r[0])) * max(0, min(y + h, r[1] + r[3]) - max(y, r[1]))
                key = (inside, ov)
                if best is None or key > best[0]:
                    best = (key, (lm, r))
            if best and (best[0][0] or best[0][1] > 0):
                chosen = best[1]
        except (WinError, OSError, ValueError, KeyError, TypeError):
            pass                                      # 前面の窓が分からなければ、主モニタ
    elif choice == "primary":
        chosen = primary
    else:
        names = [c[0] for lm, _ in rects for c in lm[5]]
        chosen = next(((lm, r) for lm, r in rects if choice in [c[0] for c in lm[5]]), None)
        if chosen is None:
            raise WinError(tr("モニタが見つかりません: {0}（使えるのは primary, current, {1}）").format(choice, ', '.join(names)))
    return make_screen(chosen[1], chosen[0])


def all_screens():
    """すべてのモニタ（Screen）。左から右（同じなら上から下）の順。"""
    monitors, logical = display_state()
    return [make_screen(r, lm) for lm, r in sorted(((lm, logical_rect(lm, monitors)) for lm in logical),
                                                              key=lambda t: (t[1][0], t[1][1]))]


def screen_at(x, y):
    """左上が (x, y) のモニタ（Screen）。なければ WinError。"""
    for s in all_screens():
        if s.rect[0] == x and s.rect[1] == y:
            return s
    raise WinError(tr("モニタが見つかりません: ({0}, {1})").format(x, y))


def screen_of(screens, rect):
    """窓の枠 rect の中心があるモニタ（なければ、中心がいちばん近いモニタ）。screens が空なら None。"""
    cx, cy = rect[0] + rect[2] / 2, rect[1] + rect[3] / 2
    for s in screens:
        if s.rect[0] <= cx < s.rect[0] + s.rect[2] and s.rect[1] <= cy < s.rect[1] + s.rect[3]:
            return s
    return min(screens, key=lambda s: abs(s.rect[0] + s.rect[2] / 2 - cx) + abs(s.rect[1] + s.rect[3] / 2 - cy), default=None)


_DEFAULT_SCREEN = [None]     # この実行の既定の基準モニタ（コマンド行の -m。最初に 1 回だけ決める）。小窓の中での切り替えは、これを書き換えず Screen を渡す


def use_screen(screen):
    """この実行の既定の基準モニタを、screen にする（コマンド行の -m と同じ働き。セットを別のモニタで実行するときなど）。"""
    _DEFAULT_SCREEN[0] = screen
    return screen


def default_screen():
    """この実行の既定の基準モニタ。まだ決めていなければ、いまの窓があるモニタに決める。"""
    return _DEFAULT_SCREEN[0] or use_screen(find_screen())


def resolve_monitor(choice=None):
    """既定の基準モニタを決めて保持し、その論理領域を返す。choice を省いたときは、すでに決めていればそれを使う
    （小窓が開いてフォーカスが動いても変えない）。"""
    if choice is None and _DEFAULT_SCREEN[0] is not None:
        return _DEFAULT_SCREEN[0].rect
    return use_screen(find_screen(choice)).rect


def monitor_rect():
    """既定の基準のモニタの論理領域 (x, y, w, h)。拡大率と回転を反映する。"""
    return default_screen().rect


def load_config():
    cfg = {"layouts": dict(BUILTIN_LAYOUTS), "insets": dict(DEFAULT_INSETS), "gap": 0,
           "flash": {"enabled": True, "color": "#62a0ea", "width": 1, "duration": 450}}
    if os.path.exists(CONFIG):
        with open(CONFIG, "rb") as f:
            user = tomllib.load(f)
        cfg["layouts"].update(user.get("layouts", {}))
        cfg["insets"].update(user.get("workarea", {}))
        cfg["gap"] = user.get("gap", 0)
        cfg["flash"].update(user.get("flash", {}))
    return cfg


def parse_area(text):
    """--area の値（x,y,幅,高さ。絶対座標の整数）を (x, y, w, h) にする。読めなければ WinError。"""
    try:
        x, y, w, h = (int(round(float(v))) for v in str(text).split(","))
    except ValueError:
        raise WinError(tr("範囲は x,y,幅,高さ の 4 つの数で書いてください: {0}").format(text))
    if w <= 0 or h <= 0:
        raise WinError(tr("範囲の幅と高さは 1 以上にしてください: {0}").format(text))
    return (x, y, w, h)


def work_area(cfg, screen=None):
    """screen（省くと既定の基準モニタ）の作業領域 (x, y, w, h)。"""
    return (screen or default_screen()).work_area(cfg)
