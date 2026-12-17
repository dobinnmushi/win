"""設定の保存（commands.toml・sets.toml）。"""

import functools
import json
import os
import re
import shlex
import tomllib
from gi.repository import GLib
from gi.repository import Gio

from .common import WinError
from .i18n import tr
from .shortcuts import rename_command


COMMANDS = os.environ.get("WIN_COMMANDS") or os.path.expanduser("~/.config/win/commands.toml")      # 環境変数は試験用の差し替え


APPS = os.environ.get("WIN_APPS") or os.path.join(os.path.dirname(COMMANDS), "apps.toml")        # アプリごとの設定（new_window）。なくてもよい
SETS = os.environ.get("WIN_SETS") or os.path.join(os.path.dirname(COMMANDS), "sets.toml")
# アプリの通称（検索に使う別名。ローマ字読みなど）。win config の「アプリ」ページが書く。[alias] の "デスクトップ ID" = ["通称", …]
# apps.toml とは分ける（apps.toml は手で書く設定で、win config が書き直すとコメントが消えるため）
ALIASES = os.environ.get("WIN_ALIASES") or os.path.join(os.path.dirname(COMMANDS), "aliases.toml")


TOML_HEADER = tr("# win config が書き換えます。手で編集してもかまいません（コメントは、保存し直すと消えます）。\n")


def _toml_key(k):
    return k if re.fullmatch(r"[A-Za-z0-9_-]+", k) else json.dumps(k, ensure_ascii=False)


def _toml_val(v):
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list):
        return "[" + ", ".join(_toml_val(x) for x in v) + "]"
    raise TypeError(tr("TOML にできない値: {0!r}").format(v))


def _is_aot(v):
    return isinstance(v, list) and bool(v) and all(isinstance(x, dict) for x in v)


def toml_dumps(data, path=()):
    """小さな TOML の書き出し（文字列・数・真偽・それらの配列・表・表の配列。tomllib で読み返せる）。"""
    lines = [f"{_toml_key(k)} = {_toml_val(v)}" for k, v in data.items() if not isinstance(v, dict) and not _is_aot(v)]
    for k, v in data.items():
        sub = path + (k,)
        name = ".".join(_toml_key(x) for x in sub)
        if isinstance(v, dict):
            lines += ["", f"[{name}]", toml_dumps(v, sub)]
        elif _is_aot(v):
            for item in v:
                lines += ["", f"[[{name}]]", toml_dumps(item, sub)]
    return "\n".join(lines).strip("\n")


def write_toml(path, data):
    path = os.path.realpath(path)                         # 設定がリンク（別のリポジトリのファイル）でも、リンクを壊さず、実体に書く
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(TOML_HEADER + "\n" + toml_dumps(data) + "\n")
    os.replace(tmp, path)


def load_apps():
    """アプリごとの設定 {起動コマンド名: {"new_window": [引数…]}}（apps.toml の [app.コマンド名]）。なければ空。"""
    return _load_table(APPS, "app")


def load_aliases():
    """アプリの通称 {デスクトップ ID: [通称…]}（aliases.toml の [alias]）。なければ空。文字列 1 つでも可。"""
    out = {}
    for k, v in _load_table(ALIASES, "alias").items():
        vs = [v] if isinstance(v, str) else v if isinstance(v, list) else []
        vs = [x.strip() for x in vs if isinstance(x, str) and x.strip()]
        if vs:
            out[str(k)] = vs
    return out


def save_aliases(aliases):
    """通称を保存する。空のものは書かない。"""
    write_toml(ALIASES, {"alias": {k: list(v) for k, v in sorted(aliases.items()) if v}})


def split_aliases(text):
    """設定の入力欄の文字（、・, 区切り）を通称のリストにする。"""
    return [x.strip() for x in re.split(r"[,、，]", text or "") if x.strip()]


def _load_table(path, key):
    try:
        with open(path, "rb") as f:
            return tomllib.load(f).get(key, {})
    except FileNotFoundError:
        return {}
    except tomllib.TOMLDecodeError as e:
        raise WinError(tr("{0} が読めません: {1}").format(path, e))


def load_commands():
    """{名前: {"type": "win"|"shell", ...}}。ファイルが無ければ空。"""
    migrate_sets()
    return _load_table(COMMANDS, "commands")


def save_commands(cmds):
    write_toml(COMMANDS, {"commands": cmds})


def load_sets():
    """{名前: {"type": "win", "run": …} か旧形式 {"type": "arrange", "windows": […]}}。ファイルが無ければ空。"""
    migrate_sets()
    return _load_table(SETS, "sets")


def save_sets(sets):
    write_toml(SETS, {"sets": sets})


def migrate_sets():
    """commands.toml に残っているセット（kind = "set" と旧形式 type = "arrange"）を sets.toml へ移す。付けたキーも付け替える。"""
    from .sets import is_set        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    cmds = _load_table(COMMANDS, "commands")
    moving = {n: c for n, c in cmds.items() if is_set(c)}
    if not moving:
        return
    sets, renamed = _load_table(SETS, "sets"), {}
    for n, c in moving.items():
        new, i = n, 2
        while new in sets:                                    # 同じ名前のセットがあれば「名前 (2)」にする
            new, i = f"{n} ({i})", i + 1
        sets[new] = {k: v for k, v in c.items() if k != "kind"}
        renamed[n] = new
    save_sets(sets)                                           # 先にセット側へ書いてから消す（途中で止まっても失わない）
    save_commands({n: c for n, c in cmds.items() if n not in moving})
    try:
        for old, new in renamed.items():                      # 付いていたキーを、セットのほうへ付け替える
            rename_command(f"win run {shlex.quote(old)}", f"win set {shlex.quote(new)}")
    except Exception:                                         # GNOME の設定に触れない環境（試験など）
        return


def win_lines(text):
    """win の命令の並び（1 行に 1 つ）から、空行と # で始まる行を除いた行のリスト。"""
    return [l.strip() for l in text.splitlines() if l.strip() and not l.strip().startswith("#")]


def _check_win_one(line):
    from .prompt import SUBCOMMANDS        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    from .ext import EXT, load_extensions        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    try:
        argv = shlex.split(line)
    except ValueError as e:
        return tr("引用符が閉じていません: {0}").format(e)
    if argv and argv[0] == "win":
        argv = argv[1:]
    if not argv:
        return tr("命令が空です")
    if argv[0] in ("run", "config", "set"):
        return tr("「{0}」は、コマンドの中では使えません（無限に呼び合うのを防ぐため）").format(argv[0])
    load_extensions()
    if argv[0] not in {c for c, _ in SUBCOMMANDS} | {"prompt"} | set(EXT):
        return tr("知らない命令です: {0}").format(argv[0])
    return None


def check_win_line(text):
    """win の命令（複数行可）として正しいか。問題があれば説明、なければ None。"""
    lines = win_lines(text)
    if not lines:
        return tr("命令が空です")
    for i, line in enumerate(lines, 1):
        err = _check_win_one(line)
        if err:
            return tr("{0} 行目: {1}").format(i, err) if len(lines) > 1 else err
    return None


# 各命令の書式（打っている途中の引数の説明に使う）: 命令 → (書式の部品, {部品: 説明})。
# 部品は ("位置", 名前) か ("opt", "-w") のような印。位置の部品は順に対応し、最後が [窓 …] のように繰り返すものは "rep"。
WIN_OPT = ("opt", "-w", tr("窓"), tr("対象の窓（クラス・題名の一部、@left・@prev など）。省くと前面の窓"))


MONITOR_HELP = tr("基準にするモニタ（primary・current・eDP-1 など）。省くと、いまの窓があるモニタ")


MON_OPT = ("opt", "--monitor", tr("画面"), tr("基準のモニタ（primary・current・eDP-1 など）。省くと、いまの窓があるモニタ"))


SIGNATURES = {
    "here": ([("pos", tr("窓"), tr("窓の指定（クラス・題名の一部）か !コマンド。省くと小窓で選ぶ"), True), MON_OPT], tr("選んだ窓を今の窓と同じ位置・大きさにして前面へ")),
    "shortcuts": ([("pos", tr("動作"), tr("list（既定）・export・apply"), True), ("pos", tr("ファイル"), tr("shortcuts.toml のパス"), True), ("flag", "--dry-run", tr("apply: 反映せず、変える内容だけ表示")),
                   ("flag", "--prune", tr("apply: ファイルにない win-* の項目を消す"))], tr("ショートカットの宣言的な設定（export・apply）")),
    "send": ([("pos", tr("送り先"), tr("next（既定）・prev・primary・モニタの接続名"), True), WIN_OPT], tr("前面の窓を、別のモニタへ送る（位置と大きさの割合を保つ）")),
    "undo": ([("pos", tr("対象"), tr("list で記録の一覧。省くと直前の操作を戻す"), True)], tr("直前の操作（layout・place・here・group・set・send）を元に戻す")),
    "redo": ([], tr("元に戻した操作（win undo）を、やり直す")),
    "stats": ([("pos", tr("対象"), tr("日数（既定 30）・on・off・reset・path"), True)], tr("使用の集計。on・off で記録を入れ・切り、reset で消す")),
    "group": ([("pos", tr("動作"), tr("list（既定）・new・define・add・remove・delete・next・prev・show・select・place・from-stack"), True),
               ("rep", tr("引数"), tr("名前・窓の指定・タイルの番号（動作による）。名前を省くと、前面の窓の属するグループ"), True), MON_OPT],
              tr("窓のグループ（名前つき・保存つき。1 つの枠を共有し、タブのように切り替える）")),
    "desktop": ([("pos", tr("デスクトップ"), tr("デスクトップの番号（1 から）・next・prev・list。省くと、いまのデスクトップを表示"), True)],
                tr("デスクトップ（ワークスペース）の表示・切り替え。切り替えには拡張 win-helper@local が要る")),
    "stack": ([("pos", tr("動作"), tr("next（次の層、既定）・prev（前の層）・list（小窓で選ぶ）。タイルの番号と、どちらの順でもよい"), True),
               ("pos", tr("タイル"), tr("タイルの番号（0 は前面の窓のいるタイル）"), True), MON_OPT],
              tr("同じ位置に重なった窓（層）を、次・前へ切り替える")),
    "place": ([("pos", tr("置き先"), tr("タイルの番号（0 は前面の窓の位置）か free（いちばん広い空きスペース）"), True),
               ("pos", tr("窓"), tr("置く窓（クラス・題名の一部）か !コマンド。省くと小窓で選ぶ。小窓では ←→ で置き先を動かせる"), True),
               ("flag", "--min", tr("置き先にあった元の窓を最小化する")), MON_OPT], tr("置き先（番号のタイル・前面の窓・空きスペース）に、選んだ窓を重ねる")),
    "focus": ([("pos", tr("窓"), tr("窓の指定（クラス・題名の一部）か、5 桁以上の ID"), False)], tr("窓を前面に出す")),
    "nav": ([("pos", tr("方向"), tr("next / prev（いまの並びの番号順）、left / right / up / down"), False)], tr("フォーカスを次・前・上下左右の窓へ移す")),
    "layout": ([("pos", tr("型"), tr("型の名前（win layouts）か式（例: v(1,h(1,1))。略記 1,2:1/1/1,1 も可）。省くと小窓で選ぶ"), True),
                ("rep", tr("窓"), tr("タイル順の窓。- は空け、!コマンド は新しく起動"), True),
                ("opt", "--gap", tr("隙間"), tr("タイル間の隙間（px）")), ("flag", "-n", tr("動かさず、割り当てだけ表示")),
                ("flag", "--pick", tr("タイルごとに窓の一覧を自動で出す")), ("flag", "-i", tr("タイルごとに窓を絞り込んで選ぶ")), MON_OPT],
               tr("窓を分割配置する")),
    "pick": ([("flag", "--id", tr("前面に出さず、選んだ窓の ID だけを表示")), MON_OPT], tr("窓の一覧から選んで前面に出す")),
    "move": ([WIN_OPT, ("pos", "x", tr("左端の位置（px）"), False), ("pos", "y", tr("上端の位置（px）"), False)], tr("窓を移動する")),
    "size": ([WIN_OPT, ("pos", tr("幅"), tr("幅（px）"), False), ("pos", tr("高さ"), tr("高さ（px）"), False)], tr("窓の大きさを変える")),
    "state": ([WIN_OPT, ("pos", tr("動作"), "max / unmax / min / unmin / above / unabove", False)], tr("最大化・最小化・常に手前")),
    "max": ([WIN_OPT], tr("窓を最大化する")), "unmax": ([WIN_OPT], tr("最大化を戻す")),
    "min": ([WIN_OPT], tr("窓を最小化する")), "unmin": ([WIN_OPT], tr("最小化を戻す")), "close": ([WIN_OPT], tr("窓を閉じる")),
    "list": ([("flag", "-a", tr("通常の窓以外も表示"))], tr("窓の一覧を表示する")),
    "layouts": ([], tr("型の一覧を表示する")),
    "run": ([("pos", tr("名前"), tr("登録したコマンド・保存した並び"), False)], tr("登録したコマンドを実行する")),
    "save": ([("pos", tr("名前"), tr("保存する名前（win set 名前 で呼べる）"), False),
              ("opt", "--state", tr("状態"), tr("firefox / terminal / all。タブの URL・作業ディレクトリも保存（選んだときだけ）")), MON_OPT],
             tr("いまの窓の並びを、型と窓の列として保存する")),
    "term": ([("rep", tr("作業ディレクトリ"), tr("タブごとの作業ディレクトリ"), True)], tr("端末をタブつきで開く")),
    "browse": ([("rep", "URL", tr("開く URL（最初の 1 つで窓を開き、残りはタブ）"), False)], tr("Firefox を URL のタブつきで開く")),
    "set": ([("pos", tr("名前"), tr("セットの名前。省くと、絞り込みの小窓が開く"), True), MON_OPT], tr("保存した並び（セット）を適用する")),
}


def signature_parts(line):
    """入力中の 1 行（先頭の win は省略可）の書式。{"cmd", "summary", "items": [(表示, 名前, 説明)], "active": いま打っている部品の名前}。
    命令が分からなければ None。"""
    tokens = line.lstrip().split(" ")
    if tokens[0] == "win":
        tokens = tokens[1:]
    if len(tokens) < 2 or tokens[0] not in SIGNATURES:
        return None
    cmd, rest = tokens[0], tokens[1:]
    parts, summary = SIGNATURES[cmd]
    opt_value = {p[1] for p in parts if p[0] == "opt"}
    positional, skip = 0, False                       # 入力済みの位置引数の数
    for tok in rest[:-1]:
        if skip:
            skip = False
        elif tok in opt_value:
            skip = True
        elif not tok.startswith("-"):
            positional += 1
    cur = rest[-1]
    active = None                                     # いま打っている部品（名前）
    if len(rest) >= 2 and rest[-2] in opt_value and not skip_flag_value(rest[:-1], opt_value):
        active = rest[-2]
    elif not cur.startswith("-"):
        pos_parts = [p for p in parts if p[0] in ("pos", "rep")]
        if pos_parts:
            last = pos_parts[-1]
            active = last[1] if positional >= len(pos_parts) and last[0] == "rep" else \
                (pos_parts[positional][1] if positional < len(pos_parts) else None)
    items = []
    for p in parts:
        if p[0] == "pos":
            label, desc, optional = p[1], p[2], p[3]
            text = f"[{label}]" if optional else label
        elif p[0] == "rep":
            label, desc = p[1], p[2]
            text = f"[{label} …]"
        elif p[0] == "opt":
            label, desc = p[1], p[3]
            text = f"[{p[1]} {p[2]}]"
        else:
            label, desc = p[1], p[2]
            text = f"[{p[1]}]"
        items.append((text, label, desc))
    return {"cmd": cmd, "summary": summary, "items": items, "active": active}


def signature_markup(line):
    """入力中の 1 行に対する、書式と引数の説明（Pango マークアップ）。命令が分からなければ None。"""
    esc = lambda t: GLib.markup_escape_text(t)
    sp = signature_parts(line)
    if sp is None:
        return None
    shown, lines = [], []
    for text, label, desc in sp["items"]:
        on = label == sp["active"]
        shown.append(f"<b><u>{esc(text)}</u></b>" if on else esc(text))
        lines.append(("<b>" if on else "") + f"{esc(text)}　{esc(desc)}" + ("</b>" if on else ""))
    head = f"<tt>win {esc(sp['cmd'])} {' '.join(shown)}</tt>　{esc(sp['summary'])}"
    return head + ("\n" + "\n".join(lines) if lines else "")


def skip_flag_value(done, opt_value):
    """done の末尾の語が、すでに値を受け取った後のオプションかどうか（直前の語が値なら True）。"""
    return len(done) >= 2 and done[-2] in opt_value


def describe_command(c):
    t = c.get("type", "win")
    if t == "arrange":
        return tr("並び {0} 枚").format(len(c.get('windows', [])))
    run = c.get("run", "")
    if t == "win":
        return " → ".join(win_lines(run))                 # 複数行は「→」でつなぐ（コメント行は除く）
    lines = [l for l in run.splitlines() if l.strip()]
    return lines[0] + (" …" if len(lines) > 1 else "") if lines else ""


@functools.cache
def app_for_class(cls):
    """窓のクラス名に当たるアプリ（.desktop の StartupWMClass・ID・実行ファイル名で照合）。なければ None。"""
    if not cls:
        return None
    low = cls.lower()
    for a in Gio.AppInfo.get_all():
        if not a.should_show():
            continue
        wm = (getattr(a, "get_startup_wm_class", lambda: None)() or "").lower()
        aid = (a.get_id() or "").lower()
        aid = aid[:-8] if aid.endswith(".desktop") else aid
        exe = os.path.basename(a.get_executable() or "").lower()
        if low in (wm, aid, exe):
            return a
    return None


def launch_for_class(cls):
    """窓のクラス名から、起動コマンド（.desktop の Exec）を探す。見つからなければ空文字。"""
    from .tilepick import app_commandline        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    a = app_for_class(cls)
    return app_commandline(a) if a else ""


def icon_for_class(cls):
    """窓のクラス名に当たるアプリのアイコン（Gio.Icon の文字列）。なければ空文字。"""
    a = app_for_class(cls)
    icon = a.get_icon() if a else None
    return icon.to_string() if icon else ""


def icon_widget(Gtk, Gdk, icon, size=24, fallback="application-x-executable-symbolic"):
    """一覧の行に出すアイコン。名前・ファイル・Gio.Icon の文字列を受け、テーマになければ fallback。"""
    img = None
    if icon:
        try:
            if os.path.isabs(icon):
                img = Gtk.Image.new_from_file(icon)
            else:
                g = Gio.Icon.new_for_string(icon)
                theme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default())
                if isinstance(g, Gio.FileIcon) or theme.has_gicon(g):
                    img = Gtk.Image.new_from_gicon(g)
        except GLib.Error:
            img = None
    if img is None:
        img = Gtk.Image.new_from_icon_name(fallback)
    img.set_pixel_size(size)
    return img
