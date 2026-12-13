"""win mode（GNOME Shell 拡張 win-mode@local）の設定の読み書き。設定アプリの「win mode」ページが使う。
設定の実体は dconf の org.gnome.shell.extensions.win-mode（スキーマは拡張の schemas/ にある）。拡張は、変わると再ログインなしで反映する。
モード中のキー割り当ては、~/.config/win/keys（拡張が、モードに入るたびに読み直す）。"""
import os

from gi.repository import Gio, GLib

from .i18n import tr

SCHEMA_ID = "org.gnome.shell.extensions.win-mode"
EXT_NAME = "win-mode@local"
INSTALLED = os.path.expanduser(f"~/.local/share/gnome-shell/extensions/{EXT_NAME}")
REPO = os.path.normpath(os.path.join(os.path.dirname(__file__), "..", "..", "..", "extension", EXT_NAME))

# 画面に出すキー。(スキーマのキー名, 題名, 説明)
DIRECT_KEYS = (
    ("open-cmdline", tr("コマンドラインを開く"), tr("win mode に入って、コマンド入力（:）を最初から開きます")),
    ("nav-next", tr("次の窓へ"), tr("モードに入らずに、番号順で次の窓へ移ります（win nav next と同じ）")),
    ("nav-prev", tr("前の窓へ"), tr("モードに入らずに、番号順で前の窓へ移ります（win nav prev と同じ）")),
)
NEW_KEYS = ("takeover-super", "enter-mode")           # 古い拡張（これらのキーがないスキーマ）を見分けるためのもの


def keys_file():
    return os.path.join(GLib.get_user_config_dir(), "win", "keys")


def default_keys_file():
    for d in (INSTALLED, REPO):
        p = os.path.join(d, "default-keys")
        if os.path.exists(p):
            return p
    return ""


def open_settings():
    """(Gio.Settings, 問題の説明)。使えないときは (None, 説明)。導入先（~/.local/share/gnome-shell/extensions）のスキーマを先に探し、なければリポジトリの。"""
    default = Gio.SettingsSchemaSource.get_default()
    for d in ([os.environ["WIN_WINMODE_DIR"]] if os.environ.get("WIN_WINMODE_DIR") else [INSTALLED, REPO]):      # WIN_WINMODE_DIR: 試験で、拡張の置き場所を差し替える
        sdir = os.path.join(d, "schemas")
        if not os.path.exists(os.path.join(sdir, "gschemas.compiled")):
            continue
        try:
            schema = Gio.SettingsSchemaSource.new_from_directory(sdir, default, False).lookup(SCHEMA_ID, False)
        except GLib.Error:
            continue
        if schema is None:
            continue
        if not all(schema.has_key(k) for k in NEW_KEYS):
            return None, "old"                           # 導入済みの拡張が古い（入れ直しが要る）
        return Gio.Settings.new_full(schema, None, None), ""
    return None, "missing"


def ensure_keys_file():
    """~/.config/win/keys がなければ、書き方の案内だけのファイルを作って、場所を返す。"""
    p = keys_file()
    if not os.path.exists(p):
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            f.write("# win mode の、自分のキー割り当て（標準の割り当てに足されます。モードに入るたびに読み直すので、再ログインは要りません）。\n"
                    "# 例:\n#   map x focus left        キー列に動作を割り当てる\n#   unmap j                 標準の割り当てを外す\n"
                    "#   map H win send next     win の命令を実行する\n# 標準の割り当て: " + default_keys_file() + "\n")
    return p
