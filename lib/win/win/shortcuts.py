"""ショートカット（キーの割り当て）の管理。書き先は、win mode の拡張と、GNOME のカスタムショートカット（下の「キーの割り当て」の節）。"""

import gi
import glob
import hashlib
import json
import os
import re
import shlex
import sys
from gi.repository import GLib
from gi.repository import Gio

from .common import WinError
from .i18n import tr



MK_SCHEMA = "org.gnome.settings-daemon.plugins.media-keys"


MK_ENTRY = MK_SCHEMA + ".custom-keybinding"


MK_BASE = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/"


WIN_BIN = os.path.abspath(sys.argv[0])  # 起動役（~/.local/bin/win）。子のプロセスもこれで起こし、解析結果のキャッシュを使わせる


# 操作の目的別のグループ（ショートカット画面の節。実装の種類 — 組み込み・拡張・コマンド・セット — では分けない）
G_MODE, G_MOVE, G_ARRANGE, G_SET, G_CMD, G_OTHER, G_NONWIN = (
    tr("win mode"), tr("窓を選ぶ・移る"), tr("窓を並べる・置く"), tr("保存した並び（セット）"), tr("コマンド"),
    tr("その他の操作"), tr("win 以外"))


ACTION_GROUPS = [
    (G_MODE, tr("窓操作のモード（拡張 win-mode）に入る操作です。")),
    (G_MOVE, tr("窓を選んで前面に出す、フォーカスを移す操作です。")),
    (G_ARRANGE, tr("窓を型で並べる、置き先に重ねる操作です。")),
    (G_SET, tr("「セット」ページで保存した窓の並びを呼びます。")),
    (G_CMD, tr("「コマンド」ページで作ったコマンドを呼びます。")),
    (G_OTHER, tr("上のどれにも入らない、win の操作と拡張の命令です。")),
    (G_NONWIN, tr("win 以外のコマンドに付けたキーです（GNOME のカスタムショートカット）。")),
]


# よく使う win の操作（コマンド, 表示名, グループ）。ショートカット画面の表示名と、「＋ 追加」の候補に使う。
# ここにない命令にも、キーは付けられる（表示名はコマンドそのもの）。
CATALOG = [
    ("win mode", tr("win mode に入る・出る"), G_MODE),
    ("win mode :", tr("win mode のコマンドラインを開く"), G_MODE),
    ("win pick", tr("窓を選んで前面に出す"), G_MOVE),
    ("win nav next", tr("次の窓へ（番号順）"), G_MOVE),
    ("win nav prev", tr("前の窓へ（番号順）"), G_MOVE),
    ("win focus @prev", tr("直前の窓へ（交互に切り替える）"), G_MOVE),
    ("win focus @monitor:other", tr("反対側のモニタの窓へ"), G_MOVE),
    ("win stack next", tr("重なった窓の、次の層を表示"), G_MOVE),
    ("win stack prev", tr("重なった窓の、前の層を表示"), G_MOVE),
    ("win stack list", tr("重なった窓の層を、一覧から選ぶ"), G_MOVE),
    ("win group next", tr("グループの、次のメンバーを表示"), G_MOVE),
    ("win group prev", tr("グループの、前のメンバーを表示"), G_MOVE),
    ("win group select", tr("グループのメンバーを、一覧から選ぶ"), G_MOVE),
    *[(f"win focus @slot:{n}", tr("{0} 番目のタイルの窓へ").format(n), G_MOVE) for n in range(1, 10)],
    ("win layout", tr("型を選んで窓を並べる"), G_ARRANGE),
    ("win here", tr("選んだ窓を今の窓と同じ形にする"), G_ARRANGE),
    ("win send", tr("窓を、別のモニタへ送る"), G_ARRANGE),
    ("win undo", tr("直前の操作を元に戻す"), G_ARRANGE),
    ("win redo", tr("元に戻した操作を、やり直す"), G_ARRANGE),
    ("win set", tr("保存した並び（セット）を選んで適用"), G_SET),
    ("win prompt", tr("コマンドを入力して窓を操作"), G_CMD),
    ("win config", tr("win の設定を開く"), G_OTHER),
]


# win mode の拡張の中でしか動かない操作（GNOME のカスタムショートカットには書けない）
MODE_ONLY = {"win mode", "win mode :"}


# 「Super の単押し」（win mode の拡張の乗っ取り。キーの組み合わせではないので、特別な値で表す）
SUPER_TAP = "SuperTap"


def kb_entry(slug):
    return Gio.Settings.new_with_path(MK_ENTRY, f"{MK_BASE}{slug}/")


def kb_slugs():
    return [p.rstrip("/").rsplit("/", 1)[-1] for p in Gio.Settings.new(MK_SCHEMA).get_strv("custom-keybindings")]


def kb_list():
    """[{slug, name, command, binding}]（GNOME の設定アプリの「カスタムショートカット」と同じもの）"""
    out = []
    for slug in kb_slugs():
        e = kb_entry(slug)
        out.append({"slug": slug, "name": e.get_string("name"), "command": e.get_string("command"),
                    "binding": e.get_string("binding")})
    return out


def kb_set(slug, name=None, command=None, binding=None):
    """項目を作る（無ければ）か、指定した値だけ更新する。反映まで数秒かかることがある（gsd-media-keys の再読み込み）。"""
    st = Gio.Settings.new(MK_SCHEMA)
    paths = st.get_strv("custom-keybindings")
    path = f"{MK_BASE}{slug}/"
    if path not in paths:
        st.set_strv("custom-keybindings", paths + [path])
    e = kb_entry(slug)
    for key, val in (("name", name), ("command", command), ("binding", binding)):
        if val is not None:
            e.set_string(key, val)
    Gio.Settings.sync()


def kb_remove(slug):
    st = Gio.Settings.new(MK_SCHEMA)
    path = f"{MK_BASE}{slug}/"
    st.set_strv("custom-keybindings", [p for p in st.get_strv("custom-keybindings") if p != path])
    e = kb_entry(slug)
    for key in ("name", "command", "binding"):
        e.reset(key)
    Gio.Settings.sync()


# ---------------------------------------------------------------- 宣言的なショートカット設定（shortcuts.toml）

SHORTCUTS_FILE = os.environ.get("WIN_SHORTCUTS") or os.path.expanduser("~/.config/win/shortcuts.toml")


def installed_bin():
    """導入した win の起動役のパス（ショートカットから呼ぶ実体）。"""
    p = os.path.expanduser("~/.local/bin/win")
    return p if os.path.exists(p) else WIN_BIN


def portable_command(cmd):
    """win の起動役で始まるコマンドを、導入先に依存しない `win …` に直す（ほかのコマンドはそのまま）。"""
    for b in {WIN_BIN, installed_bin(), os.path.expanduser("~/.local/bin/win")}:
        if cmd == b or cmd.startswith(b + " "):
            return "win" + cmd[len(b):]
    return cmd


def resolved_command(cmd):
    """`win …` を、導入した win の実体のパスにする。"""
    return installed_bin() + cmd[3:] if cmd == "win" or cmd.startswith("win ") else cmd


def norm_command(cmd):
    """比べるための形: 導入先に依存しない `win …` にし、引用の書き方をそろえる（読めなければ、そのまま）。"""
    cmd = portable_command((cmd or "").strip())
    try:
        return shlex.join(shlex.split(cmd))
    except ValueError:
        return cmd


def is_win_command(cmd):
    return cmd == "win" or cmd.startswith("win ")


# ---------------------------------------------------------------- キーの割り当て（操作 → キー。いくつでも）
# 割り当ての 1 件は {accel, command, store, slug, name}。command は norm_command の形。store は書き先:
#   "mode"  … win mode の拡張（dconf org.gnome.shell.extensions.win-mode の shortcuts）。win の命令はここに書く。
#             拡張が GNOME Shell の中でキーを受け、常駐の補助プロセスで実行するので、win の起動（約 80ms）を待たない。
#   "gnome" … GNOME のカスタムショートカット（1 件に 1 キー。押されるたびにコマンドを起動する）。win 以外のコマンドと、
#             拡張が使えないときの win の命令はここに書く。
#   "tap"   … Super の単押し（拡張の takeover-super。accel は SUPER_TAP、command は "win mode"）。
# どこに書くかは、コマンドの種類と、拡張が使えるかで決まる（利用者は選ばない。画面でも分けない）。

def mode_settings():
    """win mode の拡張の設定（Gio.Settings）。拡張がない・古いときは None。"""
    from .winmodecfg import open_settings
    try:
        return open_settings()[0]
    except GLib.Error:
        return None


def _mode_list(st):
    return [(a, norm_command(c)) for a, c in st.get_value("shortcuts").unpack()]


def _mode_write(st, items):
    st.set_value("shortcuts", GLib.Variant("a(ss)", [(a, c) for a, c in items]))
    used = {c for _a, c in items}                              # キーがなくなった命令の名前は消す
    names = _names(st)
    if any(c not in used for c in names):
        _names_write(st, {c: n for c, n in names.items() if c in used})
    Gio.Settings.sync()


def _names(st):
    return {norm_command(c): n for c, n in st.get_value("names").unpack().items()}


def _names_write(st, names):
    st.set_value("names", GLib.Variant("a{ss}", names))
    Gio.Settings.sync()


CATALOG_COMMANDS = {c for c, _l, _g in CATALOG}


def set_name(cmd, name):
    """cmd の表示名を決める（書き先を問わない。GNOME の項目は名前を持ち、拡張の分は names に持つ）。"""
    cmd = norm_command(cmd)
    st = mode_settings()
    for b in bindings(st):
        if b["command"] == cmd and b["store"] == "gnome":
            kb_set(b["slug"], name=name)
    if st is not None and any(c == cmd for _a, c in _mode_list(st)):
        names = _names(st)
        if name and name != cmd:
            names[cmd] = name
        else:
            names.pop(cmd, None)
        _names_write(st, names)


def bindings(st=None):
    """いまの割り当てすべて（書き先を問わない）。"""
    st = st if st is not None else mode_settings()
    out = []
    for e in kb_list():
        if e["binding"]:
            out.append({"accel": e["binding"], "command": norm_command(e["command"]), "store": "gnome",
                        "slug": e["slug"], "name": e["name"]})
    if st is not None:
        names = _names(st)
        out += [{"accel": a, "command": c, "store": "mode", "slug": None, "name": names.get(c)} for a, c in _mode_list(st)]
        if st.get_boolean("takeover-super"):
            out.append({"accel": SUPER_TAP, "command": "win mode", "store": "tap", "slug": None, "name": None})
    return out


def _new_slug(prefix, *parts):
    return prefix + hashlib.sha1("\0".join(parts).encode("utf-8")).hexdigest()[:8]


def add_binding(command, accel, name=None, st=None):
    """command に accel を足す。同じキーがほかの win の命令に付いていれば、付け替える（1 つのキーで 2 つ動かないように）。"""
    command = norm_command(command)
    st = st if st is not None else mode_settings()
    if accel == SUPER_TAP:
        if st is None:
            raise WinError(tr("win mode の拡張が入っていないので、Super の単押しは使えません"))
        st.set_boolean("takeover-super", True)
        Gio.Settings.sync()
        return
    if command in MODE_ONLY and st is None:
        raise WinError(tr("この操作には、win mode の拡張が要ります"))
    key = accel_id(accel)
    for b in bindings(st):                                    # 同じキーの win の割り当てを外す（win 以外のものは、衝突として画面で知らせる）
        if b["store"] != "tap" and accel_id(b["accel"]) == key and is_win_command(b["command"]):
            remove_binding(b, st)
    if is_win_command(command) and st is not None:
        _mode_write(st, _mode_list(st) + [(accel, command)])
        if name and name != command and command not in CATALOG_COMMANDS:
            _names_write(st, {**_names(st), command: name})
    else:
        prefix = "win-key-" if is_win_command(command) else "custom-"
        kb_set(_new_slug(prefix, command, accel), name=name or command, command=resolved_command(command), binding=accel)


def remove_binding(b, st=None):
    st = st if st is not None else mode_settings()
    if b["store"] == "gnome":
        kb_remove(b["slug"])
    elif b["store"] == "tap":
        st.set_boolean("takeover-super", False)
        Gio.Settings.sync()
    else:
        _mode_write(st, [(a, c) for a, c in _mode_list(st) if (a, c) != (b["accel"], b["command"])])


def rename_command(old, new, name=None):
    """old に付いたキーを、すべて new へ付け替える（コマンド・セットの名前を変えたとき）。"""
    old, new = norm_command(old), norm_command(new)
    st = mode_settings()
    for b in bindings(st):
        if b["command"] != old:
            continue
        if b["store"] == "gnome":
            kb_set(b["slug"], name=name, command=resolved_command(new))        # name を省くと、名前は変えない
    if st is not None:
        names = _names(st)
        if old in names:
            _names_write(st, {**{c: n for c, n in names.items() if c != old}, new: name or names[old]})
        _mode_write(st, [(a, new if c == old else c) for a, c in _mode_list(st)])


def remove_command(cmd):
    """cmd に付いたキーを、すべて外す（コマンド・セット・拡張を消したとき）。"""
    cmd = norm_command(cmd)
    st = mode_settings()
    for b in bindings(st):
        if b["command"] == cmd and b["store"] != "tap":
            remove_binding(b, st)


def gnome_win_bindings(st=None):
    """GNOME のカスタムショートカットに書かれた win の命令（拡張へ移せるもの）。拡張が使えなければ空。"""
    st = st if st is not None else mode_settings()
    return [] if st is None else [b for b in bindings(st) if b["store"] == "gnome" and is_win_command(b["command"])]


def move_to_mode():
    """GNOME のカスタムショートカットに書かれた win の命令のキーを、win mode の拡張へ移す。移した件数を返す。"""
    st = mode_settings()
    moving = gnome_win_bindings(st)
    if moving:
        have = _mode_list(st)
        _mode_write(st, have + [(b["accel"], b["command"]) for b in moving if (b["accel"], b["command"]) not in have])
        names = _names(st)                                    # 利用者が付けた名前を持っていく（よく使う操作の表にあるものは、表の名前で出すので要らない）
        for b in moving:
            if b["name"] and b["name"] != b["command"] and b["command"] not in CATALOG_COMMANDS:
                names.setdefault(b["command"], b["name"])
        _names_write(st, names)
        for b in moving:
            kb_remove(b["slug"])
    return len(moving)


# ---------------------------------------------------------------- 宣言的な設定（shortcuts.toml）

def _toml_str(s):
    return json.dumps(s, ensure_ascii=False)        # JSON の文字列は、TOML の基本文字列としてそのまま読める


def export_shortcuts():
    """いまの割り当てすべて（GNOME のカスタムショートカットと、win mode の拡張）を、shortcuts.toml の文字列にする。"""
    out = [tr("# win のショートカット。`win shortcuts apply` で反映する（win の命令は win mode の拡張へ、ほかは GNOME のカスタムショートカットへ書く）。"),
           tr("# command の先頭の `win` は、導入した win を指す。slug は GNOME のカスタムショートカットの項目名（省くと自動で付く）。"), ""]
    for b in sorted(bindings(), key=lambda b: (b["command"], b["accel"])):
        if b["store"] == "tap":
            continue                                   # Super の単押しは、拡張の設定（takeover-super）で持つ
        out.append("[[shortcut]]")
        if b["slug"]:
            out.append(f"slug = {_toml_str(b['slug'])}")
        if b["name"] and b["name"] != b["command"]:
            out.append(f"name = {_toml_str(b['name'])}")
        out += [f"binding = {_toml_str(b['accel'])}", f"command = {_toml_str(b['command'])}", ""]
    return "\n".join(out)


def apply_shortcuts(path=None, dry_run=False, prune=False):
    """shortcuts.toml を反映する。何度実行してもよい。変えた内容の説明のリストを返す。
    prune なら、ファイルにない win の割り当て（拡張の分と、GNOME の win-* の項目）を消す（それ以外の GNOME の項目は、消さない）。
    dry_run なら、反映せずに説明だけ返す。"""
    import tomllib
    path = path or SHORTCUTS_FILE
    try:
        with open(path, "rb") as f:
            entries = tomllib.load(f).get("shortcut", [])
    except FileNotFoundError:
        raise WinError(tr("ショートカットの設定がありません: {0}（作るには win shortcuts export）").format(path))
    except tomllib.TOMLDecodeError as e:
        raise WinError(tr("ショートカットの設定を読めません: {0}: {1}").format(path, e))
    st = mode_settings()
    have = bindings(st)
    changes, want_keys, seen_slugs = [], set(), set()
    for i, e in enumerate(entries, 1):
        if not e.get("binding") or not e.get("command"):
            raise WinError(tr("{0} 番目の項目に binding・command が要ります: {1}").format(i, e))
        accel, cmd = e["binding"], norm_command(e["command"])
        if e.get("slug"):
            if e["slug"] in seen_slugs:
                raise WinError(tr("slug が重複しています: {0}").format(e["slug"]))
            seen_slugs.add(e["slug"])
        want_keys.add((accel_id(accel), cmd))
        to_mode = is_win_command(cmd) and st is not None
        same = [b for b in have if accel_id(b["accel"]) == accel_id(accel) and b["command"] == cmd
                and b["store"] == ("mode" if to_mode else "gnome")]
        if same and (not e.get("name") or same[0]["name"] == e["name"] or (to_mode and cmd in CATALOG_COMMANDS)):
            continue
        if same:                                                # 名前だけが違う
            changes.append(tr("名前: {0}  {1}").format(cmd, e["name"]))
            if not dry_run:
                set_name(cmd, e["name"])
            continue
        changes.append(tr("追加: {0}  {1}").format(accel, cmd))
        if dry_run:
            continue
        if to_mode:
            add_binding(cmd, accel, name=e.get("name"), st=st)
        else:
            slug = e.get("slug") or _new_slug("win-key-" if is_win_command(cmd) else "custom-", cmd, accel)
            kb_set(slug, name=e.get("name") or cmd, command=resolved_command(cmd), binding=accel)
    if prune:
        for b in have:
            if b["store"] == "tap" or (accel_id(b["accel"]), b["command"]) in want_keys:
                continue
            if b["store"] == "mode" or (b["slug"] or "").startswith("win-"):
                changes.append(tr("削除: {0}  {1}").format(b["accel"], b["command"]))
                if not dry_run:
                    remove_binding(b, st)
    return changes


def _gtk():
    gi.require_version("Gtk", "4.0")
    gi.require_version("Gdk", "4.0")
    from gi.repository import Gdk, Gtk
    return Gtk, Gdk


def accel_parse(accel):
    Gtk, _ = _gtk()
    ok, key, mods = Gtk.accelerator_parse(accel)
    return (key, mods) if ok and key else None


def accel_norm(accel):
    """比べるための正規化（修飾キーの順序や表記の違いをそろえる）。読めなければ None。"""
    p = accel_parse(accel)
    return _gtk()[0].accelerator_name(*p) if p else None


# 日本語キーボードの特殊キー（キーシンボル名 → 画面での表記）。半角/全角は jp 配列で GRAVE（`）の位置にある
JP_KEYS = {"Henkan": tr("変換"), "Muhenkan": tr("無変換"), "Zenkaku_Hankaku": tr("半角/全角"),
           "Hiragana_Katakana": tr("ひらがな/カタカナ")}


# 同じ物理キーを指す別名（日本語配列の半角/全角は `` ` `` と同じキー。GNOME の Above_Tab はこのキー）
PHYSICAL_KEY_ALIASES = {"above_tab": "grave", "zenkaku_hankaku": "grave", "kanji": "grave", "asciitilde": "grave"}


MOD_ALIASES = {"primary": "control", "ctrl": "control", "control": "control", "mod1": "alt", "alt": "alt",
               "mod4": "super", "super": "super", "shift": "shift", "meta": "meta", "hyper": "hyper"}


def accel_id(accel):
    """衝突を調べるための識別子（修飾キーの別名・順序と、同じ物理キーを指す別名をそろえる）。読めなければ None。
    GTK が解析できない表記（Above_Tab など）でも、文字列として比べられる。"""
    m = re.fullmatch(r"\s*((?:<[^<>]+>)*)\s*(\S*)\s*", accel or "")
    if not m or not m.group(2):
        return None
    mods = sorted({MOD_ALIASES.get(t.lower(), t.lower()) for t in re.findall(r"<([^<>]+)>", m.group(1))})
    key = m.group(2).lower()
    key = PHYSICAL_KEY_ALIASES.get(key, key)
    return "+".join(mods + [key])


def accel_label(accel):
    """画面に出す表記（例: Super+Alt+M、変換、Super+半角/全角）。空なら「（未割り当て）」。"""
    if not accel:
        return tr("（未割り当て）")
    if accel == SUPER_TAP:
        return tr("Super の単押し")
    p = accel_parse(accel)
    if not p:
        return accel
    Gtk, Gdk = _gtk()
    label = Gtk.accelerator_get_label(*p)
    jp = JP_KEYS.get(Gdk.keyval_name(p[0]) or "")
    bare = Gtk.accelerator_get_label(p[0], 0)
    if jp and label.endswith(bare):
        label = label[:len(label) - len(bare)] + jp
    return label


def scan_accelerators():
    """GNOME・拡張・自作のショートカットが使っているキー: {accel_id: [(使っている所, slug)]}。"""
    used = {}

    def add(accel, where, slug=None):
        n = accel_id(accel)
        if n:
            used.setdefault(n, []).append((where, slug))

    def scan_source(src, ids, label, slug_prefix=None):
        for sid in ids:
            schema = src.lookup(sid, True)
            if schema is None:
                continue
            st = Gio.Settings.new_full(schema, None, None)
            for key in schema.list_keys():
                v = st.get_value(key)
                t = v.get_type_string()
                for acc in ([v.get_string()] if t == "s" else (list(v.get_strv()) if t == "as" else [])):
                    if "<" in acc:
                        summary = (schema.get_key(key).get_summary() or "").strip()      # GNOME が持つ説明文（英語のことが多い）
                        add(acc, f"{label}: {key}" + (f"（{summary}）" if summary else ""),
                            f"{slug_prefix}:{key}" if slug_prefix else None)

    default = Gio.SettingsSchemaSource.get_default()
    words = ("keybindings", "media-keys", "shell", "mutter", "wm", "settings-daemon")
    scan_source(default, [s for s in default.list_schemas(True)[0] if any(w in s for w in words)], "GNOME")
    for d in glob.glob(os.path.expanduser("~/.local/share/gnome-shell/extensions/*/schemas")):
        try:
            src = Gio.SettingsSchemaSource.new_from_directory(d, default, False)
        except GLib.Error:
            continue
        ext = d.split("/")[-2].split("@")[0]
        scan_source(src, src.list_schemas(False)[0], tr("拡張 ") + ext, ext)          # slug は「拡張名:キー名」（設定アプリが、自分のキーを衝突から除くため）
    for b in bindings():                                     # 自分の割り当て（GNOME と拡張の両方）
        if b["store"] != "tap":
            add(b["accel"], tr("割り当て済み: {0}").format(b["name"] or b["command"]), b["command"])
    return used


def accel_conflicts(used, accel, ignore=None):
    """accel を、すでに使っている所の一覧。ignore は除く印（自分の割り当てならコマンド、拡張の設定なら「拡張名:キー名」）。"""
    return [w for w, tag in used.get(accel_id(accel) or "", []) if ignore is None or tag != ignore]


def accel_note(accel):
    """Mozc オンの端末などで届かない可能性があるときの注意（なければ空文字）。確認済みで届くのは、
    Ctrl・Alt・Super のうち 2 つ以上と文字キーの組み合わせ（Shift なし）。"""
    p = accel_parse(accel)
    if not p:
        return tr("キーの形式が読めません")
    key, mods = p
    _, Gdk = _gtk()
    name = Gdk.keyval_name(key) or ""
    if not mods:
        return ""                                              # 修飾キーなし（変換キーなど）は判断しない
    n = sum(1 for m in (Gdk.ModifierType.CONTROL_MASK, Gdk.ModifierType.ALT_MASK, Gdk.ModifierType.SUPER_MASK) if mods & m)
    if len(name) == 1 and name.isalnum() and n >= 2 and not mods & Gdk.ModifierType.SHIFT_MASK:
        return ""
    return (tr("Mozc オンの端末などで届かないことがあります。確認済みで届く形は、Ctrl・Alt・Super のうち 2 つ以上と"
            "文字キーの組み合わせ（Shift なし）です。"))
