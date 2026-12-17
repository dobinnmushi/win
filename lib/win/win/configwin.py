"""設定の窓（win config）。"""

import gi
import os
import shlex
import shutil
import subprocess
import sys
import threading
import tomllib
from gi.repository import GLib
from gi.repository import GObject
from gi.repository import Gio

from .common import BUILTIN_LAYOUTS, CONFIG, DEFAULT_INSETS, NameExistsError, WinError
from .i18n import tr
from .keymap import ACTIONS, GROUPS, LABELS, display, keys_for, parse, tip_for
from .screen import load_config
from .layouts import compute_rects
from .shortcuts import (ACTION_GROUPS, CATALOG, G_CMD, G_NONWIN, G_OTHER, G_SET, JP_KEYS, MODE_ONLY, SUPER_TAP, WIN_BIN, accel_conflicts,
                        accel_label, accel_norm, accel_note, accel_parse, add_binding, bindings, gnome_win_bindings, is_win_command,
                        move_to_mode, norm_command, remove_binding, remove_command, rename_command, set_name,
                        scan_accelerators)
from .dbus import WindowCalls, normal_windows, selector_for
from .store import ALIASES, SETS, check_win_line, icon_widget, load_aliases, save_aliases, split_aliases, describe_command, load_commands, load_sets, save_commands, save_sets, signature_markup, win_lines, write_toml
from .sets import set_summary
from .prompt import ime_is_on, ime_off, ime_set, ime_state, suggest
from .appstate import save_arrangement
from . import winmodecfg
from .ext import EXT, EXT_DIR, EXT_ERRORS, EXT_TEMPLATE, _error_line, builtin_commands, ext_spec, reload_extensions, write_ext_support


CONFIG_APP_ID = "local.win.config"
PAGE_NAMES = ("shortcuts", "commands", "sets", "layouts", "winmode", "apps")      # 設定の窓のページ（キー 1〜4 の順。win mode・アプリは 5・6 番目で、前後のキーで行く）


# 拡張のソースを開くエディタ。$VISUAL → $EDITOR → nvim の順（引数つきの指定も可。例: "nvim -p"）。
# 窓で開く（端末を使わない）エディタ。これ以外は端末のエディタとして、Ptyxis の窓の中で開く。
GUI_EDITORS = {"code", "codium", "gnome-text-editor", "gedit", "kate", "subl", "zed", "xed", "pluma", "mousepad"}
LINE_PLUS_EDITORS = {"nvim", "vim", "vi", "view", "nano", "emacs", "micro"}       # 「+行 ファイル」で行へ飛べる


def editor_argv(path, line):
    """拡張のソース path を、line 行目で開くエディタの起動コマンドと、窓で開くエディタか（端末が要らないか）。"""
    try:
        cmd = shlex.split(os.environ.get("VISUAL") or os.environ.get("EDITOR") or "")
    except ValueError:
        cmd = []
    cmd = cmd or ["nvim"]
    name = os.path.basename(cmd[0])
    line = line or 1
    if name in LINE_PLUS_EDITORS:
        return cmd + [f"+{line}", path], False
    if name in ("code", "codium"):
        return cmd + ["-g", f"{path}:{line}"], True
    if name == "hx":
        return cmd + [f"{path}:{line}"], False
    return cmd + [path], name in GUI_EDITORS               # 行へ飛ぶ書き方を知らないエディタは、ファイルだけ開く


def read_layout_file():
    """layouts.toml の、自作の型・作業領域の余白・タイル間の隙間。"""
    try:
        with open(CONFIG, "rb") as f:
            data = tomllib.load(f)
    except FileNotFoundError:
        data = {}
    return dict(data.get("layouts", {})), {**DEFAULT_INSETS, **data.get("workarea", {})}, int(data.get("gap", 0))


def write_layout_file(layouts, insets, gap):
    data = {"gap": gap}
    if layouts:
        data["layouts"] = layouts
    data["workarea"] = dict(insets)
    write_toml(CONFIG, data)


def run_config(page="shortcuts"):
    """win の設定の窓。ショートカット・コマンド・セット・型の 4 ページ。"""
    gi.require_version("Gtk", "4.0")
    gi.require_version("Adw", "1")
    from gi.repository import Adw, Gdk, Gtk, Pango

    MODIFIER_KEYS = {"Shift_L", "Shift_R", "Control_L", "Control_R", "Alt_L", "Alt_R", "Super_L", "Super_R",
                     "Meta_L", "Meta_R", "Hyper_L", "Hyper_R", "ISO_Level3_Shift", "ISO_Level5_Shift",
                     "Caps_Lock", "Num_Lock"}

    def clear(box):
        while (c := box.get_first_child()) is not None:
            box.remove(c)

    def plain(cls, **kw):
        """題名・説明を、マークアップではなく文字としてそのまま表示する行を作る（名前に < や & があっても壊れない）。"""
        kw.setdefault("use_markup", False)
        return cls(**kw)

    class ConfigWindow(Adw.ApplicationWindow):
        def __init__(self, app):
            super().__init__(application=app, title=tr("win の設定"), default_width=1040, default_height=880)
            self.used = {}
            css = Gtk.CssProvider()
            css.load_from_string(".tile-box { border: 1px solid alpha(currentColor, .4); border-radius: 4px; "
                                 "background: alpha(@accent_bg_color, .18); font-size: 9pt; } "
                                 ".cand-list row:selected { background: alpha(@accent_bg_color, .3); } "
                                 "row.kb-cursor { outline: 2px solid @accent_color; outline-offset: -2px; border-radius: 8px; } "
                                 ".key-chip { border-radius: 6px; background: alpha(currentColor, .08); padding-left: 8px; } "
                                 ".key-chip button { min-width: 24px; min-height: 24px; padding: 0; }")
            Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
                                                      Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
            self.toasts = Adw.ToastOverlay()
            self.stack = Adw.ViewStack()
            self.pages = {}
            self.rows = {}                               # ページ → [{"row", "default", "edit", "delete", "new"}]（キーで動かす行）
            self.cursor = {}                             # ページ → 現在の行の添字（-1 は未選択）
            self.page_new = {}                           # ページ → 行がないときの「新規作成」
            for key, title, icon in (("shortcuts", tr("ショートカット"), "input-keyboard-symbolic"),
                                     ("commands", tr("コマンド"), "utilities-terminal-symbolic"),
                                     ("sets", tr("セット"), "view-dual-symbolic"),
                                     ("layouts", tr("型"), "view-grid-symbolic"),
                                     ("winmode", tr("win mode"), "input-keyboard-symbolic"),
                                     ("apps", tr("アプリ"), "view-app-grid-symbolic")):
                box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=18, margin_top=18, margin_bottom=24,
                              margin_start=18, margin_end=18)
                clamp = Adw.Clamp(maximum_size=820, child=box)
                scroll = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER, vexpand=True, child=clamp)
                self.pages[key] = box
                self.stack.add_titled_with_icon(scroll, key, title, icon)
            header = Adw.HeaderBar(title_widget=Adw.ViewSwitcher(stack=self.stack, policy=Adw.ViewSwitcherPolicy.WIDE))
            self.search_entry = Gtk.SearchEntry(hexpand=True, placeholder_text=tr("一覧を絞り込む"))
            self.search_bar = Gtk.SearchBar(child=self.search_entry, search_mode_enabled=False)
            self.search_bar.connect_entry(self.search_entry)
            self.search_entry.connect("search-changed", lambda _e: self.apply_filter())
            self.search_bar.connect("notify::search-mode-enabled", lambda *_a: self.apply_filter())
            toggle = Gtk.ToggleButton(icon_name="system-search-symbolic", tooltip_text=self.keytip(tr("一覧を絞り込む"), "filter"))
            toggle.bind_property("active", self.search_bar, "search-mode-enabled", GObject.BindingFlags.BIDIRECTIONAL)
            header.pack_start(toggle)
            help_btn = Gtk.Button(icon_name="input-keyboard-symbolic", tooltip_text=self.keytip(tr("キー一覧"), "help"))
            help_btn.connect("clicked", lambda _b: self.show_key_help())
            header.pack_end(help_btn)
            view = Adw.ToolbarView(content=self.stack)
            view.add_top_bar(header)
            view.add_top_bar(self.search_bar)
            self.toasts.set_child(view)
            self.set_content(self.toasts)
            ctrl = Gtk.EventControllerKey()
            ctrl.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)      # 矢印などが、フォーカスの移動に使われる前に受ける。文字入力中は on_window_key が通す
            ctrl.connect("key-pressed", self.on_window_key)
            self.add_controller(ctrl)
            self.stack.connect("notify::visible-child-name", lambda *_a: (self.apply_filter(), self.mark_cursor()))
            self.refresh()

        # ------------------------------------------------------------ キー操作
        def keytip(self, text, action):
            """ツールチップに、動作のキーを添える（例: 「削除（Delete / d）」）。"""
            return f"{text}（{tip_for(action)}）"

        def reg(self, page, row, default=None, edit=None, delete=None, new=None):
            """キーで動かす行として登録する（ページを作り直すたびに、そのページの分を空にしてから登録する）。"""
            self.rows.setdefault(page, []).append({"row": row, "default": default, "edit": edit, "delete": delete, "new": new})

        def page_name(self):
            return self.stack.get_visible_child_name()

        def order_rows(self):
            """キーで巡る行を、画面に見える上からの順に並べ直す（登録した順は、グループ分けの前の順で、見た目と食い違うため）。"""
            for page, rs in self.rows.items():
                order, stack = {}, [self.pages[page]]
                while stack:                                     # 画面の部品の木を、上から順にたどる（深さ優先）
                    w = stack.pop()
                    order[id(w)] = len(order)
                    kids, c = [], w.get_first_child()
                    while c is not None:
                        kids.append(c)
                        c = c.get_next_sibling()
                    stack.extend(reversed(kids))
                rs.sort(key=lambda r: order.get(id(r["row"]), len(order)))

        def shown_rows(self, page=None):
            return [r for r in self.rows.get(page or self.page_name(), []) if r["row"].get_visible()]

        def mark_cursor(self, scroll=True):
            """現在の行に印を付け（他は外し）、見える所までスクロールする。"""
            page = self.page_name()
            for p, rs in self.rows.items():
                for r in rs:
                    r["row"].remove_css_class("kb-cursor")
            rs = self.shown_rows(page)
            i = self.cursor.get(page, -1)
            if not 0 <= i < len(rs):
                return
            row = rs[i]["row"]
            row.add_css_class("kb-cursor")
            if scroll:
                GLib.idle_add(self.scroll_to, row)

        def scroll_to(self, row):
            scroll = self.stack.get_visible_child()
            adj = scroll.get_vadjustment() if scroll is not None else None
            child = scroll.get_child() if scroll is not None else None
            if isinstance(child, Gtk.Viewport):                       # 自動で挟まれる Viewport の座標は、見えている範囲が基準でずれるので、中身全体（その子）を基準にする
                child = child.get_child()
            ok, rect = row.compute_bounds(child) if adj is not None and child is not None else (False, None)
            if ok:
                top, bottom = rect.get_y(), rect.get_y() + rect.get_height()
                if top < adj.get_value():
                    adj.set_value(max(0, top - 12))
                elif bottom > adj.get_value() + adj.get_page_size():
                    adj.set_value(bottom - adj.get_page_size() + 12)
            return False

        def move_cursor(self, to):
            """to: 整数（相対）か "first"・"last"。表示中の行だけを巡る。"""
            page = self.page_name()
            n = len(self.shown_rows(page))
            if not n:
                return
            i = self.cursor.get(page, -1)
            if to == "first":
                i = 0
            elif to == "last":
                i = n - 1
            elif i < 0:                               # まだ選んでいないときの最初の ↓ は先頭へ、↑ は末尾へ
                i = 0 if to > 0 else n - 1
            else:
                i = min(n - 1, max(0, i + to))
            self.cursor[page] = i
            self.set_focus(None)                      # 行の中のボタンにフォーカスが残ると、Enter がそのボタンに行く
            self.mark_cursor()

        def current_row(self):
            rs = self.shown_rows()
            i = self.cursor.get(self.page_name(), -1)
            return rs[i] if 0 <= i < len(rs) else None

        def run_row(self, kind):
            r = self.current_row()
            if r is None:
                self.toast(tr("行を選んでください（↑↓ または j k）"))
                return
            if kind == "new":
                cb = r["new"] or self.page_new.get(self.page_name())
            else:
                cb = r[kind]
            if cb is None:
                self.toast(tr("この行には、その操作がありません"))
                return
            cb()

        def apply_filter(self):
            """絞り込みの文字で、いまのページの行を隠す・出す（題名と説明に含まれる行だけ）。"""
            text = self.search_entry.get_text().strip().lower() if self.search_bar.get_search_mode() else ""
            groups = {}                                  # 行の入ったグループ → 見える行があるか（全部隠れたグループは、見出しごと隠す）
            for rs in self.rows.values():
                for r in rs:
                    row = r["row"]
                    hay = f"{row.get_title()} {row.get_subtitle() or ''}".lower()
                    row.set_visible(not text or text in hay)
                    g = row.get_ancestor(Adw.PreferencesGroup)
                    if g is not None:
                        groups[g] = groups.get(g, False) or row.get_visible()
            for g, shown in groups.items():
                g.set_visible(shown)
            page = self.page_name()
            self.cursor[page] = min(self.cursor.get(page, -1), len(self.shown_rows(page)) - 1)
            self.mark_cursor(scroll=False)

        def do_action(self, action):
            """動作名を実行する。実行したら True。"""
            if action.startswith("page_") and action[5:].isdigit():
                self.stack.set_visible_child_name(PAGE_NAMES[int(action[5:]) - 1])
            elif action in ("page_prev", "page_next"):
                names = PAGE_NAMES
                i = names.index(self.page_name()) + (1 if action == "page_next" else -1)
                self.stack.set_visible_child_name(names[i % len(names)])
            elif action in ("row_down", "row_up"):
                self.move_cursor(1 if action == "row_down" else -1)
            elif action in ("row_first", "row_last"):
                self.move_cursor("first" if action == "row_first" else "last")
            elif action in ("row_default", "row_edit", "row_delete", "new"):
                self.run_row({"row_default": "default", "row_edit": "edit", "row_delete": "delete", "new": "new"}[action])
            elif action == "filter":
                self.search_bar.set_search_mode(True)
                self.search_entry.grab_focus()
            elif action == "help":
                self.show_key_help()
            elif action == "close":
                self.close()
            else:
                return False
            return True

        def on_window_key(self, _ctrl, keyval, _keycode, state):
            if self.get_visible_dialog() is not None:                 # ダイアログの間は、後ろの画面を動かさない
                return False
            focus = self.get_focus()
            typing = isinstance(focus, (Gtk.Editable, Gtk.TextView))
            if keyval == Gdk.KEY_Escape:
                if self.search_bar.get_search_mode():
                    self.search_bar.set_search_mode(False)
                    self.apply_filter()
                    return True
                return False
            mask = state & (Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK | Gdk.ModifierType.SUPER_MASK)
            held = {m for m, bit in (("Control", Gdk.ModifierType.CONTROL_MASK), ("Alt", Gdk.ModifierType.ALT_MASK),
                                     ("Super", Gdk.ModifierType.SUPER_MASK)) if mask & bit}
            for action in ACTIONS:
                for accel in keys_for(action):
                    name, mods = parse(accel)
                    if Gdk.keyval_from_name(name) != keyval or mods != held:
                        continue
                    if typing and not mods:                           # 文字入力中は、Ctrl などのないキーは入力のもの
                        continue
                    if not mods and isinstance(focus, Gtk.Button) and keyval == Gdk.KEY_Return:
                        continue                                      # フォーカスのあるボタンの Enter は、そのボタンのもの
                    if typing and action in ("new", "close", "row_edit") and mods:
                        continue                                      # 入力欄の Ctrl+E などは、入力欄の編集に任せる
                    return self.do_action(action)
            return False

        def show_key_help(self):
            """キー一覧（Adw.ShortcutsDialog）。いまの表から作る。"""
            d = Adw.ShortcutsDialog()
            for title, actions in GROUPS:
                sec = Adw.ShortcutsSection(title=title)
                for a in actions:
                    ks = keys_for(a)                      # 先頭は標準のキー（キーの絵で）、残りは打つとおりの文字で（j と J を取り違えないため）
                    item = Adw.ShortcutsItem.new(LABELS[a], ks[0])
                    if len(ks) > 1:
                        item.set_subtitle(tr("または: {0}").format("  ".join(display(k) for k in ks[1:])))
                    sec.add(item)
                d.add(sec)
            d.present(self)

        # ------------------------------------------------------------ 共通
        def toast(self, text):
            self.toasts.add_toast(Adw.Toast.new(text))

        def refresh(self):
            reload_extensions()
            self.used = scan_accelerators()
            self.build_shortcuts()
            self.build_commands()
            self.build_sets()
            self.build_layouts()
            self.build_winmode()
            self.build_apps()
            self.order_rows()
            self.apply_filter()                          # 作り直した行に、絞り込みと現在の行の印を付け直す

        def suffix_box(self, *widgets):
            box = Gtk.Box(spacing=6, valign=Gtk.Align.CENTER)
            for w in widgets:
                box.append(w)
            return box

        def button(self, label, cb, css=None, tip=None, act=None):
            b = Gtk.Button(label=label, valign=Gtk.Align.CENTER)
            if css:
                b.add_css_class(css)
            if tip or act:
                b.set_tooltip_text(self.keytip(tip or label, act) if act else tip)
            b.connect("clicked", lambda _b: cb())
            return b

        def icon_button(self, icon, cb, tip, act=None):
            b = Gtk.Button(icon_name=icon, valign=Gtk.Align.CENTER, tooltip_text=self.keytip(tip, act) if act else tip)
            b.add_css_class("flat")
            b.connect("clicked", lambda _b: cb())
            return b

        def dialog(self, title, child, width=520, height=0):
            dlg = Adw.Dialog(title=title, content_width=width)
            if height:
                dlg.set_content_height(height)
            dlg.set_child(child)
            dlg.present(self)
            return dlg

        def confirm(self, heading, body, label, cb, destructive=True):
            d = Adw.AlertDialog(heading=heading, body=body)
            d.add_response("cancel", tr("キャンセル"))
            d.add_response("ok", label)
            if destructive:
                d.set_response_appearance("ok", Adw.ResponseAppearance.DESTRUCTIVE)
            d.set_default_response("cancel")
            d.connect("response", lambda _d, r: cb() if r == "ok" else None)
            d.present(self)

        # ------------------------------------------------------------ キーを押して設定する
        def capture_key(self, title, ignore, on_set, allow_tap=False):
            """キーを実際に押して選ぶ（文字での入力も可）。衝突と、Mozc オンで届かない形を知らせる。
            ignore: 衝突から除く印（同じ操作に付いたキー）。allow_tap: 「Super の単押し」も選べる（win mode に入る操作）。"""
            current = ""
            state = {"accel": "", "syncing": False}
            shown = Gtk.Label(label=tr("（まだ押していません）"), focusable=True)       # 開いたときのフォーカス先（文字入力ではない）
            shown.add_css_class("title-1")
            hint = Gtk.Label(label=tr("割り当てたいキーを、実際に押してください（Esc で取消）"), wrap=True)
            hint.add_css_class("dim-label")
            status = Gtk.Label(wrap=True, xalign=0, max_width_chars=60)
            entry = plain(Adw.EntryRow, title=tr("キーを文字で入力（例: <Super><Alt>m）"))
            entry.set_text(current or "")
            group = Adw.PreferencesGroup()
            group.add(entry)
            # 変換・無変換などは GNOME が先に処理して押しても届かないことがあるので、一覧からも選べるようにする
            special = plain(Adw.ComboRow, title=tr("日本語キーから選ぶ"))
            special.set_model(Gtk.StringList.new([tr("（選ばない）")] + list(JP_KEYS.values())))
            group.add(special)
            allow = Gtk.CheckButton(label=tr("ほかと競合していても設定する"))
            ok = self.button(tr("付ける"), lambda: finish(state["accel"]), "suggested-action")
            tap_b = self.button(tr("Super の単押しにする"), lambda: finish(SUPER_TAP),
                                tip=tr("Super を単独で押して離すと、win mode に入ります（標準のアクティビティ画面は開かなくなります）"))
            tap_b.set_visible(allow_tap)
            cancel = self.button(tr("キャンセル"), lambda: dlg.close())
            inhibit = self.button(tr("使用中のキーも押して調べる…"), lambda: do_inhibit(),
                                  tip=tr("GNOME の確認（ショートカットの無効化の許可）が出ます。許可すると、すでに使われているキーも押して確かめられます"))
            buttons = Gtk.Box(spacing=8, halign=Gtk.Align.END)
            for b in (tap_b, cancel, ok):
                buttons.append(b)
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18,
                          margin_start=18, margin_end=18)
            for w in (shown, hint, group, status, allow, inhibit, buttons):
                box.append(w)

            def update(accel, sync=True):
                state["accel"] = accel
                shown.set_label(accel_label(accel) if accel else tr("（まだ押していません）"))
                if sync:                                            # 手で打っている最中は、欄を書き換えない
                    state["syncing"] = True
                    if entry.get_text() != accel:
                        entry.set_text(accel)
                    state["syncing"] = False
                conflicts = accel_conflicts(self.used, accel, ignore) if accel else []
                note = accel_note(accel) if accel else ""
                lines = []
                if conflicts:
                    lines.append(tr("すでに使われています: ") + " ／ ".join(conflicts))
                if note:
                    lines.append(note)
                status.set_label("\n".join(lines))
                for c in ("error", "warning"):
                    status.remove_css_class(c)
                status.add_css_class("error" if conflicts else "warning")
                allow.set_visible(bool(conflicts))
                ok.set_sensitive(bool(accel) and (not conflicts or allow.get_active()))

            def finish(accel):
                dlg.close()
                on_set(accel)

            def on_key(_c, keyval, _kc, mask):
                focus = self.get_focus()
                if focus is not None and (focus is entry or focus.is_ancestor(entry)):
                    return False                                   # 文字入力の欄に打っているときは、そのまま
                name = Gdk.keyval_name(keyval) or ""
                if name in MODIFIER_KEYS:
                    return True
                mods = mask & Gtk.accelerator_get_default_mod_mask()
                if not mods and name == "Escape":
                    dlg.close()
                    return True
                if not mods and name in ("Tab", "ISO_Left_Tab"):
                    return False
                if not mods and name in ("Return", "KP_Enter") and ok.get_sensitive():
                    finish(state["accel"])
                    return True
                update(Gtk.accelerator_name(Gdk.keyval_to_lower(keyval), mods))
                return True

            def on_entry(_e):
                if state["syncing"]:
                    return
                text = entry.get_text().strip()
                if text and accel_parse(text):
                    update(accel_norm(text), sync=False)
                else:
                    update("", sync=False)
                    if text:
                        status.set_label(tr("キーの形式が読めません（例: <Super><Alt>m）"))
                        for c in ("error", "warning"):
                            status.remove_css_class(c)
                        status.add_css_class("warning")

            def do_inhibit():
                surf = self.get_native().get_surface()
                surf.inhibit_system_shortcuts(None)
                inhibit.set_sensitive(False)

            ctrl = Gtk.EventControllerKey()
            ctrl.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
            ctrl.connect("key-pressed", on_key)
            entry.connect("changed", on_entry)

            def on_special(_r, _p):
                i = special.get_selected()
                if i > 0:
                    update(list(JP_KEYS)[i - 1])

            special.connect("notify::selected", on_special)
            allow.connect("toggled", lambda _c: update(state["accel"]))
            dlg = self.dialog(title, box)
            # ダイアログを開いている間、窓のフォーカスは空になり、内側の部品にはキーが届かない。窓全体で受け取る
            self.add_controller(ctrl)
            # 手入力の欄に英字（Super など）を打つので、開いている間だけ Mozc を直接入力にする
            prev = ime_state()
            switched = ime_is_on(prev)
            if switched:
                ime_off()

            def on_closed(_d):
                self.remove_controller(ctrl)
                self.get_native().get_surface().restore_system_shortcuts()
                if switched:
                    ime_set(prev)

            dlg.connect("closed", on_closed)
            update("")
            GLib.idle_add(lambda: (dlg.set_focus(shown), False)[1])

        # ------------------------------------------------------------ ページ 1: ショートカット
        # 「操作 → キー（いくつでも）」の一覧。キーの付いた操作だけを出す。書き先（win mode の拡張・GNOME）は画面で分けない（shortcuts.py）。
        def catalog(self):
            """操作の候補 {コマンド: (表示名, グループ, 説明)}（並びは、候補の一覧に出す順）。"""
            mode_ok = winmodecfg.open_settings()[0] is not None
            groups = {g for g, _ in ACTION_GROUPS}
            out = {}
            for c, label, g in CATALOG:
                if mode_ok or c not in MODE_ONLY:
                    out[c] = (label, g, c)
            for n, c in load_commands().items():
                out[norm_command(f"win run {shlex.quote(n)}")] = (n, G_CMD, describe_command(c))
            for n, c in load_sets().items():
                out[norm_command(f"win set {shlex.quote(n)}")] = (n, G_SET, set_summary(c))
            for n, c in EXT.items():
                out[norm_command(f"win {shlex.quote(n)}")] = (n, c.group if c.group in groups else G_OTHER, c.summary)
            return out

        def known_win_command(self, cmd, builtins):
            try:
                argv = shlex.split(cmd)
            except ValueError:
                return False
            return len(argv) < 2 or argv[1] in builtins or argv[1] in EXT or argv[1] == "mode"

        def key_chip(self, b, title):
            """付いているキー 1 つ（キーの表記と、外すボタン）。"""
            chip = Gtk.Box(spacing=2, valign=Gtk.Align.CENTER)
            chip.add_css_class("key-chip")
            lab = Gtk.Label(label=accel_label(b["accel"]))
            if b["accel"] != SUPER_TAP:                       # キーの組み合わせだけ等幅にする（「Super の単押し」は文）
                lab.add_css_class("monospace")
            lab.add_css_class("accent")
            chip.append(lab)
            chip.append(self.icon_button("window-close-symbolic", lambda: self.remove_key(b),
                                         tr("このキーを外す（{0}）").format(accel_label(b["accel"]))))
            return chip

        def remove_key(self, b):
            remove_binding(b)
            self.toast(tr("{0} を外しました").format(accel_label(b["accel"])))
            self.refresh()

        def remove_keys(self, bs):
            for b in bs:
                remove_binding(b)
            self.toast(tr("キーを外しました"))
            self.refresh()

        def add_key(self, cmd, title, name=None):
            """cmd にキーを 1 つ足す（キーを押して選ぶ小窓を開く）。"""
            def done(accel):
                try:
                    add_binding(cmd, accel, name=name)
                except WinError as e:
                    self.toast(str(e))
                    return
                self.toast(tr("{0} を付けました").format(accel_label(accel)))
                self.refresh()
            self.capture_key(title, cmd, done, allow_tap=(cmd == "win mode" and winmodecfg.open_settings()[0] is not None))

        def build_shortcuts(self):
            box = self.pages["shortcuts"]
            clear(box)
            self.rows["shortcuts"] = []
            self.page_new["shortcuts"] = self.add_shortcut_form
            top = Gtk.Box(spacing=12)
            intro = Gtk.Label(wrap=True, xalign=0, hexpand=True, label=tr(
                "操作ごとに、キーをいくつでも付けられます。行の「＋」でキーを足し、キーの「×」で外します"
                "（最後のキーを外すと、行が消えます）。変更はすぐ保存されます。"))
            intro.add_css_class("dim-label")
            top.append(intro)
            top.append(self.button(tr("＋ 追加"), self.add_shortcut_form, "suggested-action", tip=tr("操作を選んで、キーを付ける"), act="new"))
            box.append(top)
            st = winmodecfg.open_settings()[0]
            moving = gnome_win_bindings(st)
            if moving:                                    # 以前の版が GNOME のカスタムショートカットに書いた win のキー
                banner = Adw.Banner(title=tr("win のキーのうち {0} 個が、GNOME のショートカットに書かれています。win mode の拡張へ移すと、win の起動を待たずに動きます。").format(len(moving)),
                                    button_label=tr("拡張へ移す"), revealed=True)
                banner.connect("button-clicked", lambda _b: (self.toast(tr("{0} 個のキーを移しました").format(move_to_mode())), self.refresh()))
                box.append(banner)
            cat = self.catalog()
            order = {c: i for i, c in enumerate(cat)}
            by_cmd = {}
            for b in bindings(st):
                by_cmd.setdefault(b["command"], []).append(b)
            rows = {g: [] for g, _ in ACTION_GROUPS}
            builtins = builtin_commands()
            for cmd in sorted(by_cmd, key=lambda c: (order.get(c, len(order)), c)):
                bs = by_cmd[cmd]
                win = is_win_command(cmd)
                named = next((b["name"] for b in bs if b["name"]), None)          # 利用者が付けた名前
                if cmd in cat:
                    title, group, _desc = cat[cmd]
                else:
                    title, group = named or cmd, (G_OTHER if win else G_NONWIN)
                subtitle = cmd if (not win or self.known_win_command(cmd, builtins)) else tr("⚠ {0}（この命令は win にありません。拡張を消したか、名前を変えたときに残ったキーです）").format(cmd)
                row = plain(Adw.ActionRow, title=title, subtitle=subtitle)
                row.set_subtitle_lines(1)
                if subtitle != cmd:
                    row.add_css_class("warning")
                add = lambda c=cmd, t=title: self.add_key(c, t, name=t)
                edit = None if cmd in cat else (lambda c=cmd: self.shortcut_form(c))       # よく使う操作・コマンド・セット・拡張は、名前の元が別にある
                widgets = [self.key_chip(b, title) for b in sorted(bs, key=lambda b: b["store"] != "tap")]      # 付けた順（新しいものが右）。Super の単押しは先頭
                widgets.append(self.icon_button("list-add-symbolic", add, tr("キーを足す"), "row_default"))
                if edit:
                    widgets.append(self.icon_button("document-edit-symbolic", edit, tr("名前とコマンドを編集"), "row_edit"))
                row.add_suffix(self.suffix_box(*widgets))
                delete = lambda bs=bs, t=title: self.confirm(tr("キーを全部外しますか？"), tr("「{0}」に付いたキー（{1} 個）を外します。").format(t, len(bs)),
                                                            tr("外す"), lambda: self.remove_keys(bs))
                self.reg("shortcuts", row, default=add, edit=edit, delete=delete, new=self.add_shortcut_form)
                rows[group].append(row)
            for gname, desc in ACTION_GROUPS:
                if rows[gname]:
                    g = Adw.PreferencesGroup(title=gname, description=desc)
                    for r in rows[gname]:
                        g.add(r)
                    box.append(g)
            if not by_cmd:
                g = Adw.PreferencesGroup()
                g.add(plain(Adw.ActionRow, title=tr("（まだありません。右上の「＋ 追加」から、操作を選んでキーを付けます）")))
                box.append(g)

        def add_shortcut_form(self):
            """操作を選んで（一覧にないものは、コマンドを打って）、キーを付ける。"""
            cat = self.catalog()
            entry = Gtk.SearchEntry(placeholder_text=tr("操作を絞り込む。一覧にないものは、コマンドをそのまま打つ（例: win send prev）"))
            lst = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE)
            lst.add_css_class("boxed-list")
            lst.add_css_class("cand-list")
            items = []
            for cmd, (label, group, desc) in cat.items():
                r = plain(Adw.ActionRow, title=label, subtitle=f"{group} ・ {cmd}" if desc == cmd else f"{group} ・ {cmd} ・ {desc}")
                r.set_subtitle_lines(1)
                r.set_activatable(True)
                lst.append(r)
                items.append((r, cmd, label))
            free = plain(Adw.ActionRow, title="", subtitle=tr("一覧にないコマンドとして使う"))
            free.set_activatable(True)
            lst.append(free)

            def filt(*_):
                text = entry.get_text().strip()
                low = text.lower()
                first = None
                for r, cmd, label in items:
                    vis = not low or low in label.lower() or low in cmd.lower() or low in (r.get_subtitle() or "").lower()
                    r.set_visible(vis)
                    first = first or (r if vis else None)
                free.set_title(text)
                free.set_visible(bool(text) and norm_command(text) not in cat)
                pick_row = first or (free if free.get_visible() else None)
                if pick_row is not None:
                    lst.select_row(pick_row)

            def choose(row):
                if row is None:
                    return
                if row is free:
                    cmd = norm_command(entry.get_text())
                    label = cat.get(cmd, (cmd,))[0]
                else:
                    _r, cmd, label = next(t for t in items if t[0] is row)
                dlg.close()
                self.add_key(cmd, label, name=label)

            def on_key(_c, keyval, _kc, _st):
                if keyval in (Gdk.KEY_Down, Gdk.KEY_Up):
                    vis = [r for r in [*(t[0] for t in items), free] if r.get_visible()]
                    cur = lst.get_selected_row()
                    i = vis.index(cur) if cur in vis else -1
                    i = min(len(vis) - 1, i + 1) if keyval == Gdk.KEY_Down else max(0, i - 1)
                    if vis:
                        lst.select_row(vis[i])
                        GLib.idle_add(lambda: (vis[i].grab_focus(), entry.grab_focus(), False)[2])
                    return True
                return False

            entry.connect("search-changed", filt)
            entry.connect("activate", lambda _e: choose(lst.get_selected_row()))
            lst.connect("row-activated", lambda _l, r: choose(r))
            ctrl = Gtk.EventControllerKey()
            ctrl.connect("key-pressed", on_key)
            entry.add_controller(ctrl)
            scroll = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER, vexpand=True, child=lst, min_content_height=420)
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18,
                          margin_start=18, margin_end=18)
            hint = Gtk.Label(wrap=True, xalign=0, label=tr("選ぶと、続けてキーを押して付けます（↑↓ で選び、Enter）。"))
            hint.add_css_class("dim-label")
            for w in (entry, hint, scroll):
                box.append(w)
            dlg = self.dialog(tr("キーを付ける操作を選ぶ"), box, width=640, height=600)
            filt()
            GLib.idle_add(lambda: (entry.grab_focus(), False)[1])

        def shortcut_form(self, cmd):
            """一覧の表にない操作の、名前とコマンドを直す（その操作に付いたキーすべてに効く）。"""
            bs = [b for b in bindings() if b["command"] == cmd]
            name_row = plain(Adw.EntryRow, title=tr("名前"))
            cmd_row = plain(Adw.EntryRow, title=tr("コマンド（例: win focus 'firefox?'、/usr/bin/ibus engine mozc-on）"))
            name_row.set_text(next((b["name"] for b in bs if b["name"]), cmd))
            cmd_row.set_text(cmd)
            group = Adw.PreferencesGroup()
            group.add(name_row)
            group.add(cmd_row)
            msg = Gtk.Label(wrap=True, xalign=0)
            msg.add_css_class("error")

            def save():
                n, c = name_row.get_text().strip(), norm_command(cmd_row.get_text())
                if not n or not c:
                    msg.set_label(tr("名前とコマンドの両方を入力してください"))
                    return
                if c != cmd and is_win_command(c) != is_win_command(cmd):
                    msg.set_label(tr("win の命令と、win 以外のコマンドは、互いに書き換えられません（キーを付け直してください）"))
                    return
                dlg.close()
                if c != cmd:
                    rename_command(cmd, c, name=n)
                set_name(c, n)
                self.toast(tr("保存しました"))
                self.refresh()

            btns = Gtk.Box(spacing=8, halign=Gtk.Align.END)
            btns.append(self.button(tr("キャンセル"), lambda: dlg.close()))
            btns.append(self.button(tr("保存"), save, "suggested-action"))
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18,
                          margin_start=18, margin_end=18)
            for w in (group, msg, btns):
                box.append(w)
            dlg = self.dialog(tr("名前とコマンドを編集"), box)

        # ------------------------------------------------------------ ページ 5: win mode
        def build_winmode(self):
            box = self.pages["winmode"]
            clear(box)
            self.rows["winmode"] = []
            intro = Gtk.Label(wrap=True, xalign=0, label=tr(
                "win mode は、窓操作のモードです（GNOME Shell の拡張 win-mode）。モードに入るキー・モードの外で使うキーは、"
                "「ショートカット」ページで付けます。ここでは、モードに入っている間のキーを決めます。"))
            intro.add_css_class("dim-label")
            box.append(intro)
            st, problem = winmodecfg.open_settings()
            if st is None:
                msg = (tr("win mode の拡張が古く、この設定に対応していません。`./install.sh --extension win-mode` で入れ直して、再ログインしてください。")
                       if problem == "old" else
                       tr("win mode の拡張が入っていません。`./install.sh --extension win-mode` で入れて、再ログインし、`gnome-extensions enable win-mode@local` で有効にしてください。"))
                note = Gtk.Label(wrap=True, xalign=0, label=msg, selectable=True)
                note.add_css_class("warning")
                box.append(note)
            g = Adw.PreferencesGroup(title=tr("モード中のキー"), description=tr(
                "モードに入っている間の 1 キーごとの割り当てです。自分の分は、ファイルに 1 行ずつ書きます（モードに入るたびに読み直されます）。"))
            row = plain(Adw.ActionRow, title=tr("自分の割り当て"), subtitle=winmodecfg.keys_file())
            row.set_subtitle_lines(1)
            edit = lambda: self.open_ext_source(winmodecfg.ensure_keys_file(), 1)
            row.add_suffix(self.suffix_box(self.button(tr("編集"), edit)))
            g.add(row)
            self.reg("winmode", row, default=edit)
            base = winmodecfg.default_keys_file()
            if base:
                row2 = plain(Adw.ActionRow, title=tr("標準の割り当て（参照用）"), subtitle=base)
                row2.set_subtitle_lines(1)
                view = lambda: self.open_ext_source(base, 1)
                row2.add_suffix(self.suffix_box(self.button(tr("開く"), view)))
                g.add(row2)
                self.reg("winmode", row2, default=view)
            box.append(g)

        # ------------------------------------------------------------ ページ 2: コマンド
        def build_commands(self):
            box = self.pages["commands"]
            clear(box)
            self.rows["commands"] = []
            self.page_new["commands"] = lambda: self.command_form(None)
            intro = Gtk.Label(wrap=True, xalign=0, label=(
                tr("よく使う操作に名前をつけて登録します。`win run 名前` で呼べて、入力欄（win prompt）の補完にも出ます。"
                "窓の並びは「セット」ページで保存します。キーは「ショートカット」ページで付けます。")))
            intro.add_css_class("dim-label")
            box.append(intro)
            cmds = load_commands()
            g = Adw.PreferencesGroup(title=tr("登録したコマンド"))
            g.set_header_suffix(self.button(tr("＋ 新しいコマンド"), lambda: self.command_form(None), "suggested-action"))
            kinds = {"win": tr("win の命令"), "shell": tr("シェルコマンド")}
            for name, c in cmds.items():
                row = plain(Adw.ActionRow, title=name, subtitle=f"{kinds.get(c.get('type', 'win'), '?')}　{describe_command(c)}")
                row.set_subtitle_lines(1)
                delete = lambda n=name: self.confirm(tr("コマンドを削除しますか？"), tr("「{0}」と、それに付けたキーを削除します。").format(n),
                                                     tr("削除"), lambda: self.delete_command(n))
                row.add_suffix(self.suffix_box(
                    self.button(tr("実行"), lambda n=name: self.run_command(n), tip=tr("いま実行する"), act="row_default"),
                    self.icon_button("document-edit-symbolic", lambda n=name: self.command_form(n), tr("編集"), "row_edit"),
                    self.icon_button("user-trash-symbolic", delete, tr("削除"), "row_delete")))
                self.reg("commands", row, default=lambda n=name: self.run_command(n), edit=lambda n=name: self.command_form(n),
                         delete=delete, new=lambda: self.command_form(None))
                g.add(row)
            if not cmds:
                g.add(plain(Adw.ActionRow, title=tr("（まだありません。右上のボタンから作れます）")))
            box.append(g)
            ge = Adw.PreferencesGroup(
                title=tr("拡張（Python）"),
                description=tr("{0} に .py を置き、関数に @command を付けると win の命令になります（win 名前 で呼べて、入力欄の補完・登録したコマンド・ショートカットでも使えます）。書き方は同じ場所の winapi.pyi と、win help にあります。").format(EXT_DIR))
            ge.set_header_suffix(self.suffix_box(
                self.button(tr("フォルダを開く"), self.open_ext_dir),
                self.button(tr("再読み込み"), lambda: (self.refresh(), self.toast(tr("拡張を読み直しました")))),
                self.button(tr("＋ 新しい拡張"), self.new_ext_form, "suggested-action")))
            for name, c in EXT.items():
                row = plain(Adw.ActionRow, title=name, subtitle=f"{c.summary}　{c.usage()}")
                row.set_subtitle_lines(1)
                row.add_suffix(self.suffix_box(
                    self.button(tr("実行"), lambda n=name: self.run_ext_command(n), tip=tr("引数を省いて、いま実行する")),
                    self.icon_button("document-edit-symbolic", lambda c=c: self.open_ext_source(c.file, c.line),
                                     tr("定義を開く（エディタ）"), "row_edit"),
                    self.icon_button("user-trash-symbolic", lambda c=c: self.confirm_delete_ext(c.file), tr("削除"), "row_delete")))
                # 拡張の既定の操作は、実行ではなく定義を開く（引数なしで実行すると困る命令があるため）
                self.reg("commands", row, default=lambda c=c: self.open_ext_source(c.file, c.line), edit=lambda c=c: self.open_ext_source(c.file, c.line),
                         delete=lambda c=c: self.confirm_delete_ext(c.file), new=self.new_ext_form)
                ge.add(row)
            for path, msg in EXT_ERRORS:
                row = plain(Adw.ActionRow, title=tr("読み込めませんでした: {0}").format(os.path.basename(path)), subtitle=msg)
                row.add_css_class("error")
                row.add_suffix(self.suffix_box(
                    self.icon_button("document-edit-symbolic", lambda p=path, m=msg: self.open_ext_source(p, _error_line(m)), tr("開く"), "row_edit"),
                    self.icon_button("user-trash-symbolic", lambda p=path: self.confirm_delete_ext(p), tr("削除"), "row_delete")))
                self.reg("commands", row, default=lambda p=path, m=msg: self.open_ext_source(p, _error_line(m)),
                         edit=lambda p=path, m=msg: self.open_ext_source(p, _error_line(m)), delete=lambda p=path: self.confirm_delete_ext(p),
                         new=self.new_ext_form)
                ge.add(row)
            if not EXT and not EXT_ERRORS:
                ge.add(plain(Adw.ActionRow, title=tr("（拡張はまだありません）")))
            box.append(ge)

        def new_ext_form(self):
            """名前を聞いて、ひな形の拡張を作り、エディタで開く。"""
            name_row = plain(Adw.EntryRow, title=tr("命令の名前（英字・数字・_。例: swap）"))
            group = Adw.PreferencesGroup(
                description=tr("{0}/名前.py を作り、エディタ（$VISUAL・$EDITOR。なければ端末の nvim）で開きます。保存した後、この画面の「再読み込み」で一覧に出ます。").format(EXT_DIR))
            group.add(name_row)
            msg = Gtk.Label(wrap=True, xalign=0)
            msg.add_css_class("error")

            def create():
                n = name_row.get_text().strip()
                if not n.isidentifier():
                    msg.set_label(tr("英字・数字・_ で、数字以外から始まる名前にしてください"))
                    return
                if n in builtin_commands():
                    msg.set_label(tr("「{0}」は win の組み込みの命令と同じ名前です").format(n))
                    return
                if n in EXT:
                    msg.set_label(tr("「{0}」はすでにあります（{1}）").format(n, EXT[n].file))
                    return
                path = os.path.join(EXT_DIR, f"{n}.py")
                if os.path.exists(path):
                    msg.set_label(tr("{0} はすでにあります").format(path))
                    return
                os.makedirs(EXT_DIR, exist_ok=True)
                write_ext_support()
                with open(path, "w", encoding="utf-8") as f:
                    f.write(EXT_TEMPLATE.format(name=n))
                dlg.close()
                self.open_ext_source(path, EXT_TEMPLATE.splitlines().index("@command") + 2)
                self.toast(tr("{0} を作りました。保存したら「再読み込み」を押してください").format(path))

            name_row.connect("entry-activated", lambda _r: create())
            btns = Gtk.Box(spacing=8, halign=Gtk.Align.END)
            btns.append(self.button(tr("キャンセル"), lambda: dlg.close()))
            btns.append(self.button(tr("作って開く"), create, "suggested-action"))
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18,
                          margin_start=18, margin_end=18)
            for w in (group, msg, btns):
                box.append(w)
            dlg = self.dialog(tr("新しい拡張"), box, 560)

        def open_ext_dir(self):
            os.makedirs(EXT_DIR, exist_ok=True)
            write_ext_support()
            Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(EXT_DIR), None)

        def open_ext_source(self, path, line):
            if not path:
                return
            argv, gui = editor_argv(path, line)
            if not shutil.which(argv[0]):
                self.toast(tr("拡張のソースを開くには、エディタ（{0}）が要ります。ファイルは ").format(argv[0]) + path + tr(" にあります"))
                return
            if not gui:                                                              # 端末のエディタは、端末（Ptyxis）の窓の中で開く
                if not shutil.which("ptyxis"):
                    self.toast(tr("端末のエディタで開くには、ptyxis が要ります。ファイルは ") + path + tr(" にあります"))
                    return
                argv = ["ptyxis", "--new-window", "-d", os.path.dirname(path), "--"] + argv
            subprocess.Popen(argv, cwd=os.path.dirname(path), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True)

        def confirm_delete_ext(self, path):
            """拡張のファイルを、確かめてからゴミ箱へ移す。ファイルの中の命令（1 つとは限らない）のキーも消す。"""
            names = [n for n, c in EXT.items() if c.file == path]
            body = tr("「{0}」をゴミ箱へ移します。").format(os.path.basename(path))
            if names:
                body += tr("この中の命令（{0}）と、それに付けたキーが使えなくなります。").format("・".join(names))
            self.confirm(tr("拡張を削除しますか？"), body, tr("削除"), lambda: self.delete_ext(path, names))

        def delete_ext(self, path, names):
            try:
                Gio.File.new_for_path(path).trash(None)
            except GLib.Error as e:
                self.toast(tr("削除できませんでした: {0}").format(e.message))
                return
            for n in names:
                remove_command(f"win {shlex.quote(n)}")
            self.toast(tr("ゴミ箱へ移しました"))
            self.refresh()

        def run_ext_command(self, name):
            subprocess.Popen([sys.executable, WIN_BIN, name], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            self.toast(tr("「{0}」を実行しました").format(name))

        # ------------------------------------------------------------ ページ 3: セット
        def build_sets(self):
            box = self.pages["sets"]
            clear(box)
            self.rows["sets"] = []
            self.page_new["sets"] = self.save_arrangement_form
            intro = Gtk.Label(wrap=True, xalign=0, label=(
                tr("窓の並びに名前をつけて保存したものです。`win set 名前`、または `win set`（絞り込みの小窓）で呼べます。保存先は {0} です。キーは「ショートカット」ページで付けます。").format(SETS)))
            intro.add_css_class("dim-label")
            box.append(intro)
            sets = load_sets()
            g = Adw.PreferencesGroup(title=tr("保存したセット"))
            g.set_header_suffix(self.suffix_box(
                self.button(tr("＋ 手で書く"), lambda: self.command_form(None, is_set=True)),
                self.button(tr("今の窓の並びを保存…"), self.save_arrangement_form, "suggested-action")))
            for name, c in sets.items():
                row = plain(Adw.ActionRow, title=name, subtitle=set_summary(c))
                row.set_subtitle_lines(1)
                delete = lambda n=name: self.confirm(tr("セットを削除しますか？"), tr("「{0}」と、それに付けたキーを削除します。").format(n),
                                                     tr("削除"), lambda: self.delete_set(n))
                row.add_suffix(self.suffix_box(
                    self.button(tr("適用"), lambda n=name: self.run_set(n), tip=tr("いま適用する"), act="row_default"),
                    self.icon_button("document-edit-symbolic", lambda n=name: self.command_form(n, is_set=True), tr("編集"), "row_edit"),
                    self.icon_button("user-trash-symbolic", delete, tr("削除"), "row_delete")))
                self.reg("sets", row, default=lambda n=name: self.run_set(n), edit=lambda n=name: self.command_form(n, is_set=True),
                         delete=delete, new=self.save_arrangement_form)
                g.add(row)
            if not sets:
                g.add(plain(Adw.ActionRow, title=tr("（まだありません。右上の「今の窓の並びを保存…」から作れます）")))
            box.append(g)

        def run_set(self, name):
            subprocess.Popen([sys.executable, WIN_BIN, "set", name], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            self.toast(tr("「{0}」を適用しました").format(name))

        def delete_set(self, name):
            sets = load_sets()
            sets.pop(name, None)
            save_sets(sets)
            remove_command(f"win set {shlex.quote(name)}")
            self.toast(tr("削除しました"))
            self.refresh()

        def run_command(self, name):
            subprocess.Popen([sys.executable, WIN_BIN, "run", name], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            self.toast(tr("「{0}」を実行しました").format(name))

        def delete_command(self, name):
            cmds = load_commands()
            cmds.pop(name, None)
            save_commands(cmds)
            remove_command(f"win run {shlex.quote(name)}")
            self.toast(tr("削除しました"))
            self.refresh()

        def command_form(self, name, is_set=False):
            """コマンド（is_set なら セット）を作る・直すダイアログ。セットは win の命令だけを持つ。"""
            cmds = load_sets() if is_set else load_commands()
            c = cmds.get(name, {"type": "win", "run": ""}) if name else {"type": "win", "run": ""}
            arrange = c.get("type") == "arrange"
            name_row = plain(Adw.EntryRow, title=tr("名前"))
            name_row.set_text(name or "")
            type_row = plain(Adw.ComboRow, title=tr("種類"), model=Gtk.StringList.new([tr("win の命令（複数行可）"), tr("シェルコマンド（複数行可）")]))
            type_row.set_selected(1 if c.get("type") == "shell" else 0)
            run_buf = Gtk.TextBuffer()
            run_buf.set_text(c.get("run", ""))
            run_view = Gtk.TextView(buffer=run_buf, monospace=True, wrap_mode=Gtk.WrapMode.WORD_CHAR, accepts_tab=False,
                                    top_margin=8, bottom_margin=8, left_margin=10, right_margin=10)
            run_scroll = Gtk.ScrolledWindow(child=run_view, min_content_height=260, vexpand=True, has_frame=True)

            def run_text():
                return run_buf.get_text(run_buf.get_start_iter(), run_buf.get_end_iter(), False)

            group = Adw.PreferencesGroup()
            group.add(name_row)
            if not arrange and not is_set:
                group.add(type_row)
            sig_label = Gtk.Label(wrap=True, xalign=0, use_markup=True, selectable=False, margin_start=4, margin_end=4)
            sig_label.add_css_class("dim-label")
            spec = {"layouts": load_config()["layouts"], "commands": load_commands(), **ext_spec(), "windows": [
                {"sel": selector_for(w, ws), "cls": w.get("wm_class") or "", "title": (w.get("title") or "")[:60]}
                for ws in [normal_windows(WindowCalls())] for w in reversed(ws)]}
            cand = {"shown": [], "token": "", "quiet": False}         # 候補 [(挿入する語, 説明)]、置き換える語、自動の書き換え中か
            cand_list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.BROWSE, can_focus=False)
            cand_scroll = Gtk.ScrolledWindow(child=cand_list, hscrollbar_policy=Gtk.PolicyType.NEVER, propagate_natural_height=True,
                                             max_content_height=230, min_content_width=460)
            popup = Gtk.Popover(autohide=False, has_arrow=False, can_focus=False, focusable=False, child=cand_scroll,
                                position=Gtk.PositionType.BOTTOM)
            popup.add_css_class("menu")
            cand_list.add_css_class("cand-list")                          # 選択中の行を目立たせる（CSS は設定窓の定義）
            cand_scroll.set_size_request(520, -1)
            popup.set_halign(Gtk.Align.START)                          # 左端をカーソルに合わせる（中央寄せだと左にはみ出す）
            popup.set_parent(run_view)

            def line_before_cursor():
                it = run_buf.get_iter_at_mark(run_buf.get_insert())
                start = it.copy()
                start.set_line_offset(0)
                return run_buf.get_text(start, it, False)

            def completion_text(before):
                """候補を出す対象の文字列（win の命令の部分）。出さない行は None。"""
                if type_row.get_selected() == 1:                     # シェル: win … で始まる行だけ
                    return before[4:] if before.startswith("win ") else None
                return before[4:] if before.startswith("win ") else before

            def hide_popup():
                if popup.is_visible():
                    popup.popdown()

            def refresh_candidates(force=False):
                before = line_before_cursor()
                text = completion_text(before)
                if text is None or (not text and not force) or (cand["quiet"] and not force):
                    hide_popup()
                    return
                items = suggest(text, spec)
                if type_row.get_selected() == 0:                     # win の命令の中では run / config は使えない
                    items = [(i, d) for i, d in items if i.strip() not in ("run", "config")]
                items = items[:8]
                cand["shown"], cand["token"] = items, text.split(" ")[-1]
                while (r := cand_list.get_row_at_index(0)) is not None:
                    cand_list.remove(r)
                if not items:
                    hide_popup()
                    return
                for ins, desc in items:
                    row_box = Gtk.Box(spacing=12, margin_top=4, margin_bottom=4, margin_start=10, margin_end=10)
                    first = Gtk.Label(label=ins.strip(), xalign=0, width_chars=14)
                    second = Gtk.Label(label=desc, xalign=0, hexpand=True, ellipsize=3, max_width_chars=48)
                    second.add_css_class("dim-label")
                    row_box.append(first)
                    row_box.append(second)
                    cand_list.append(Gtk.ListBoxRow(can_focus=False, child=row_box))
                cand_list.select_row(cand_list.get_row_at_index(0))
                rect = run_view.get_iter_location(run_buf.get_iter_at_mark(run_buf.get_insert()))
                x, y = run_view.buffer_to_window_coords(Gtk.TextWindowType.WIDGET, rect.x, rect.y)
                area = Gdk.Rectangle()
                area.x, area.y, area.width, area.height = x, y, 1, rect.height
                popup.set_pointing_to(area)
                if not popup.is_visible():
                    popup.popup()

            def accept_candidate():
                sel = cand_list.get_selected_row()
                if sel is None or not cand["shown"]:
                    return
                ins = cand["shown"][sel.get_index()][0]
                end = run_buf.get_iter_at_mark(run_buf.get_insert())
                start = end.copy()
                start.backward_chars(len(cand["token"]))
                run_buf.delete(start, end)
                cand["quiet"] = True
                run_buf.insert_at_cursor(ins)
                cand["quiet"] = False
                refresh_candidates()                                  # 続けて次の語の候補を出す
                update_signature()

            def update_signature(*_):
                before = line_before_cursor()
                text = completion_text(before) if before.strip() else None
                markup = signature_markup(text) if text else None
                if type_row.get_selected() == 1 and text is None:
                    markup = None
                sig_label.set_markup(markup or tr("命令を打つと候補が出ます（Tab で確定、↑↓で選択、Esc で閉じる、Ctrl+Space で候補を出す）。"))

            def on_changed(_b):
                refresh_candidates()
                update_signature()

            def on_cursor(*_):
                update_signature()
                if popup.is_visible():                                # 動かしたら、その位置での候補に合わせる（なければ閉じる）
                    refresh_candidates(force=True)

            def on_run_key(_c, keyval, _kc, state):
                name = Gdk.keyval_name(keyval)
                ctrl = bool(state & Gdk.ModifierType.CONTROL_MASK)
                if ctrl and name == "space":
                    refresh_candidates(force=True)
                    return True
                if not popup.is_visible():
                    return False
                if name in ("Tab", "ISO_Left_Tab"):
                    accept_candidate()
                    return True
                if name in ("Down", "Up"):
                    sel = cand_list.get_selected_row()
                    n = len(cand["shown"])
                    cand_list.select_row(cand_list.get_row_at_index(((sel.get_index() if sel else 0) + (1 if name == "Down" else -1)) % n))
                    return True
                if name == "Escape":
                    hide_popup()
                    return True
                return False

            key_ctrl = Gtk.EventControllerKey()
            key_ctrl.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
            key_ctrl.connect("key-pressed", on_run_key)
            run_view.add_controller(key_ctrl)
            run_buf.connect("changed", on_changed)
            run_buf.connect("notify::cursor-position", on_cursor)
            update_signature()
            help_l = Gtk.Label(wrap=True, xalign=0)
            help_l.add_css_class("dim-label")
            msg = Gtk.Label(wrap=True, xalign=0)
            msg.add_css_class("error")

            def update_help(*_):
                if arrange:
                    help_l.set_label(tr("窓の並び {0} 枚を保存しています（作り直すには「今の窓の並びを保存」を、同じ名前で）。").format(len(c.get('windows', []))))
                elif type_row.get_selected() == 0:
                    help_l.set_label(tr("win の命令を、1 行に 1 つ書きます。上から順に実行し、失敗したらそこで止まります。# で始まる行は無視されます。")
                                     + (tr("ふつうは最初の layout 行が並びで、一覧のプレビューにもその行が使われます。") if is_set else ""))
                else:
                    help_l.set_label(tr("シェルで実行されます（複数行はそのまま 1 つのスクリプトになります）。win の命令を呼ぶときは頭に win を付けます。"))

            def validate():
                n = name_row.get_text().strip()
                if not n:
                    return tr("名前を入力してください")
                if n != name and n in cmds:
                    return tr("「{0}」はすでにあります").format(n)
                if not arrange:
                    text = run_text().strip()
                    if not text:
                        return tr("内容を入力してください")
                    if type_row.get_selected() == 0:
                        return check_win_line(text)
                return None

            def save():
                err = validate()
                if err:
                    msg.set_label(err)
                    return
                n = name_row.get_text().strip()
                new = dict(c)
                if not arrange:
                    new["type"] = "shell" if type_row.get_selected() == 1 else "win"
                    new["run"] = run_text().strip()
                if name and n != name:                        # 名前の変更: 並びを保ち、キーも付け替える
                    cmds.pop(name)
                    verb = "set" if is_set else "run"
                    rename_command(f"win {verb} {shlex.quote(name)}", f"win {verb} {shlex.quote(n)}")
                cmds[n] = new
                (save_sets if is_set else save_commands)(cmds)
                dlg.close()
                self.toast(tr("保存しました"))
                self.refresh()

            def try_it():
                err = validate()
                if err:
                    msg.set_label(err)
                    return
                msg.set_label("")
                tmp = dict(c)
                if not arrange:
                    tmp["type"] = "shell" if type_row.get_selected() == 1 else "win"
                    tmp["run"] = run_text().strip()
                if arrange:
                    self.toast(tr("保存済みの並びは、保存後に「実行」で試せます"))
                    return
                if tmp["type"] == "shell":
                    subprocess.Popen(["sh", "-c", tmp["run"]], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, start_new_session=True)
                else:
                    def seq():                                   # 上から順に。失敗したら止める
                        for line in win_lines(tmp["run"]):
                            argv = shlex.split(line)
                            argv = argv[1:] if argv[0] == "win" else argv
                            r = subprocess.run([sys.executable, WIN_BIN] + argv, stdin=subprocess.DEVNULL,
                                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                            if r.returncode:
                                break
                    threading.Thread(target=seq, daemon=True).start()
                self.toast(tr("実行しました"))

            type_row.connect("notify::selected", update_help)
            update_help()
            btns = Gtk.Box(spacing=8, halign=Gtk.Align.END)
            if not arrange:
                btns.append(self.button(tr("試す"), try_it, tip=tr("保存せずに、いま実行します")))
            btns.append(self.button(tr("キャンセル"), lambda: dlg.close()))
            btns.append(self.button(tr("保存"), save, "suggested-action"))
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18,
                          margin_start=18, margin_end=18)
            if arrange:
                widgets = (group, help_l, msg, btns)
            else:
                label = Gtk.Label(label=tr("内容"), xalign=0)
                label.add_css_class("heading")
                widgets = (group, label, run_scroll, sig_label, help_l, msg, btns)
            for w in widgets:
                box.append(w)
            what = tr("セット") if is_set else tr("コマンド")
            dlg = self.dialog(tr("{0}を編集").format(what) if name else tr("新しい{0}").format(what), box, 780, 0 if arrange else 800)
            if not arrange:
                dlg.connect("closed", lambda _d: popup.unparent())

        def save_arrangement_form(self):
            name_row = plain(Adw.EntryRow, title=tr("名前（例: 作業用）"))
            group = Adw.PreferencesGroup(
                description=tr("いま表に出ている窓（この画面にあるもの）を、型と窓の列（例: layout v(1,2,1) firefox? ...）として保存します。"
                            "ピクセルは保存しないので、画面の大きさが変わっても使えます。窓がなければ起動します。`win set 名前` で呼べます。"))
            group.add(name_row)
            fx_row = plain(Adw.SwitchRow, title=tr("Firefox のタブも保存する"),
                           subtitle=tr("開いているタブの URL を保存し、窓がなければそのタブで開き直します。URL は平文で保存されます"))
            tm_row = plain(Adw.SwitchRow, title=tr("端末の作業ディレクトリも保存する"),
                           subtitle=tr("タブごとの作業ディレクトリを保存し、窓がなければそこで開き直します"))
            state_group = Adw.PreferencesGroup(
                title=tr("状態も保存する（必要なときだけ）"),
                description=tr("特定の作業を繰り返すときのための設定です。汎用の並びでは、オフのままにしてください（開く場所が固定されます）。"))
            state_group.add(fx_row)
            state_group.add(tm_row)
            msg = Gtk.Label(wrap=True, xalign=0)
            msg.add_css_class("error")

            def state():
                return tuple(k for k, r in (("firefox", fx_row), ("terminal", tm_row)) if r.get_active())

            def do_save(overwrite=False):
                n = name_row.get_text().strip()
                if not n:
                    msg.set_label(tr("名前を入力してください"))
                    return
                try:
                    count, notes = save_arrangement(WindowCalls(), n, overwrite, state())
                except NameExistsError:
                    self.confirm(tr("上書きしますか？"), tr("「{0}」はすでにあります。").format(n), tr("上書き"),
                                 lambda: (dlg.close(), do_save_force(n)), destructive=False)
                    return
                except WinError as e:
                    msg.set_label(str(e))
                    return
                dlg.close()
                self.toast(tr("「{0}」を保存しました（窓 {1} 枚）").format(n, count) + (tr("　注意: ") + " ／ ".join(notes) if notes else ""))
                self.refresh()

            def do_save_force(n):
                try:
                    count, notes = save_arrangement(WindowCalls(), n, True, state())
                    self.toast(tr("「{0}」を上書きしました（窓 {1} 枚）").format(n, count) + (tr("　注意: ") + " ／ ".join(notes) if notes else ""))
                except WinError as e:
                    self.toast(str(e))
                self.refresh()

            btns = Gtk.Box(spacing=8, halign=Gtk.Align.END)
            btns.append(self.button(tr("キャンセル"), lambda: dlg.close()))
            btns.append(self.button(tr("保存"), lambda: do_save(), "suggested-action"))
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18,
                          margin_start=18, margin_end=18)
            for w in (group, state_group, msg, btns):
                box.append(w)
            dlg = self.dialog(tr("今の窓の並びを保存"), box, 560)

        # ------------------------------------------------------------ ページ 4: 型
        def layout_preview(self, fixed, expr, w=380, h=230):
            clear(fixed)
            try:
                rects = compute_rects(expr, (0, 0, 1000, 1000), 0)
            except WinError as e:
                return str(e)
            for i, (x, y, rw, rh) in enumerate(rects):
                lab = Gtk.Label(label=str(i + 1))
                lab.add_css_class("tile-box")
                lab.set_size_request(max(8, int(rw * w / 1000) - 2), max(8, int(rh * h / 1000) - 2))
                fixed.put(lab, int(x * w / 1000) + 1, int(y * h / 1000) + 1)
            return ""

        def build_layouts(self):
            box = self.pages["layouts"]
            clear(box)
            user, insets, gap = read_layout_file()
            allay = dict(BUILTIN_LAYOUTS)
            allay.update(user)
            intro = Gtk.Label(wrap=True, xalign=0, label=(
                tr("窓を並べる「型」です。`v(…)` は左右に、`h(…)` は上下に分けます。数は割合で、`2:v(1,1)` のように、"
                "割合つきで中をさらに分けられます。略記もあり、`,` で左右、`/` で上下、`( )` でまとめ、`2:` で割合です"
                "（例: `1,2:1/1/1,1` = v(1,2:h(1,1,1),1)。引用符は要りません）。組み込みの型は、複製して編集できます。")))
            intro.add_css_class("dim-label")
            box.append(intro)

            names = list(allay)
            current = {"name": names[0] if names else "", "new": False}
            lst = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE)
            lst.add_css_class("boxed-list")
            for n in names:
                r = plain(Adw.ActionRow, title=n, subtitle=allay[n])
                r.set_subtitle_lines(1)
                tag = tr("自作") if n in user else tr("組み込み")
                badge = Gtk.Label(label=tag + (tr("（上書き）") if n in user and n in BUILTIN_LAYOUTS else ""), valign=Gtk.Align.CENTER)
                badge.add_css_class("dim-label")
                r.add_suffix(badge)
                lst.append(r)
            lst_scroll = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER, child=lst, hexpand=False)
            lst_scroll.set_size_request(290, 300)

            preview = Gtk.Fixed(halign=Gtk.Align.CENTER, margin_top=6, margin_bottom=6)
            preview.set_size_request(380, 230)
            name_row = plain(Adw.EntryRow, title=tr("名前"))
            expr_row = plain(Adw.EntryRow, title=tr("式（例: h(1,2:v(1,1),1)　略記: 1,2:1/1/1,1）"))
            eg = Adw.PreferencesGroup()
            eg.add(name_row)
            eg.add(expr_row)
            status = Gtk.Label(wrap=True, xalign=0)
            ed = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
            save_b = self.button(tr("保存"), lambda: save_layout(), "suggested-action")
            del_b = self.button(tr("削除"), lambda: del_layout())
            dup_b = self.button(tr("複製して編集"), lambda: dup_layout())
            new_b = self.button(tr("＋ 新しい型"), lambda: new_layout())
            row_btns = Gtk.Box(spacing=8, halign=Gtk.Align.END)
            for b in (new_b, dup_b, del_b, save_b):
                row_btns.append(b)
            for w in (preview, eg, status, row_btns):
                ed.append(w)
            body = Gtk.Box(spacing=18)
            body.append(lst_scroll)
            ed.set_hexpand(True)
            body.append(ed)
            g = Adw.PreferencesGroup(title=tr("型の一覧と編集"))
            g.add(body)
            box.append(g)

            def load(name):
                current["name"], current["new"] = name, False
                builtin_only = name in BUILTIN_LAYOUTS and name not in user
                name_row.set_text(name)
                expr_row.set_text(allay[name])
                name_row.set_editable(not builtin_only)
                expr_row.set_editable(not builtin_only)
                save_b.set_sensitive(not builtin_only)
                del_b.set_sensitive(name in user)
                dup_b.set_sensitive(True)
                check()

            def check(*_):
                err = self.layout_preview(preview, expr_row.get_text().strip())
                nm = name_row.get_text().strip()
                if not err and not nm:
                    err = tr("名前を入力してください")
                if not err and (current["new"] or nm != current["name"]) and nm in allay:
                    err = tr("「{0}」はすでにあります").format(nm)
                if err:
                    status.set_label(err)
                    status.remove_css_class("success")
                    status.add_css_class("error")
                else:
                    n = len(compute_rects(expr_row.get_text().strip(), (0, 0, 1, 1), 0))
                    status.set_label(tr("タイル {0} 枚").format(n))
                    status.remove_css_class("error")
                    status.add_css_class("dim-label")
                editable = name_row.get_editable()
                save_b.set_sensitive(editable and not err)

            def save_layout():
                nm, ex = name_row.get_text().strip(), expr_row.get_text().strip()
                u = dict(user)
                if not current["new"] and current["name"] != nm:
                    u.pop(current["name"], None)
                u[nm] = ex
                write_layout_file(u, insets, gap)
                self.layout_to_select = nm
                self.toast(tr("型「{0}」を保存しました").format(nm))
                self.refresh()

            def del_layout():
                u = dict(user)
                u.pop(current["name"], None)
                write_layout_file(u, insets, gap)
                self.toast(tr("型「{0}」を削除しました").format(current['name']))
                self.refresh()

            def dup_layout():
                base = expr_row.get_text().strip() or "full"
                nm = name_row.get_text().strip() or "my-layout"
                k = 2
                while f"{nm}-{k}" in allay:
                    k += 1
                current["new"] = True
                name_row.set_editable(True)
                expr_row.set_editable(True)
                name_row.set_text(f"{nm}-{k}")
                expr_row.set_text(base)
                del_b.set_sensitive(False)
                check()

            def new_layout():
                dup_layout()
                name_row.set_text("my-layout" if "my-layout" not in allay else "my-layout-2")
                expr_row.set_text("v(1,1)")

            lst.connect("row-selected", lambda _l, r: load(names[r.get_index()]) if r is not None else None)
            name_row.connect("changed", check)
            expr_row.connect("changed", check)
            want = getattr(self, "layout_to_select", None)               # 保存した型を選び直す（なければ先頭）
            self.layout_to_select = None
            pos = names.index(want) if want in names else 0
            lst.select_row(lst.get_row_at_index(pos))
            if pos:
                GLib.idle_add(lambda: (lst.get_row_at_index(pos).grab_focus(), False)[1])   # 一覧をそこまでスクロールする

            # 配置の設定（隙間・作業領域の余白）
            g2 = Adw.PreferencesGroup(title=tr("配置の設定"),
                                      description=tr("タイルどうしの隙間と、作業領域の余白（画面の端から窓を置かない幅）。単位は px。"))
            spins = {}
            for key, label, val in (("gap", tr("タイルどうしの隙間"), gap), ("top", tr("上の余白（上部バーの高さ。主モニタだけに適用）"), insets["top"]),
                                    ("bottom", tr("下の余白"), insets["bottom"]), ("left", tr("左の余白"), insets["left"]),
                                    ("right", tr("右の余白"), insets["right"])):
                sp = plain(Adw.SpinRow, title=label, adjustment=Gtk.Adjustment(value=val, lower=0, upper=400, step_increment=1))
                spins[key] = sp
                g2.add(sp)

            def save_settings():
                ins = {k: int(spins[k].get_value()) for k in ("top", "bottom", "left", "right")}
                write_layout_file(user, ins, int(spins["gap"].get_value()))
                self.toast(tr("配置の設定を保存しました"))
                self.refresh()

            g2.set_header_suffix(self.button(tr("保存"), save_settings, "suggested-action"))
            box.append(g2)

        # ------------------------------------------------------------ ページ 6: アプリ（通称）
        def build_apps(self):
            """アプリの通称（検索に使う別名）を付けるページ。t・win mode の一覧・! で、名前と同じに探せる。"""
            from .tilepick import list_apps
            box = self.pages["apps"]
            clear(box)
            self.rows["apps"] = []
            intro = Gtk.Label(wrap=True, xalign=0, label=tr(
                "アプリに通称（検索に使う別名。ローマ字読みなど）を付けられます。t・o・/ の一覧や ! では、通称でもアプリの名前と同じに探せます。"
                "複数付けるときは「,」か「、」で区切ります。保存先は {0} です。").format(ALIASES))
            intro.add_css_class("dim-label")
            box.append(intro)
            try:
                apps = list_apps()
                aliases = load_aliases()
            except WinError as e:
                note = Gtk.Label(wrap=True, xalign=0, label=str(e), selectable=True)
                note.add_css_class("error")
                box.append(note)
                return
            named = [a for a in apps if aliases.get(a["id"])]
            for title, group_apps in ((tr("通称を付けたアプリ"), named), (tr("すべてのアプリ"), apps)):
                if not group_apps:
                    continue
                g = Adw.PreferencesGroup(title=title)
                for a in group_apps:
                    al = aliases.get(a["id"], [])
                    sub = (tr("通称: {0}").format("、".join(al)) if al else tr("通称なし")) + f"   ·   {a['id']}"
                    row = plain(Adw.ActionRow, title=a["name"], subtitle=sub)
                    row.set_subtitle_lines(1)
                    try:
                        row.add_prefix(icon_widget(Gtk, Gdk, a["icon"], 24))
                    except Exception:            # アイコンが読めなくても、行は出す
                        pass
                    edit = lambda a=a: self.alias_form(a)
                    row.add_suffix(self.suffix_box(self.icon_button("document-edit-symbolic", edit, tr("通称を編集"), "row_edit")))
                    row.set_activatable(True)
                    row.connect("activated", lambda _r, e=edit: e())
                    self.reg("apps", row, default=edit, edit=edit)
                    g.add(row)
                box.append(g)

        def alias_form(self, app):
            """1 つのアプリの通称を編集するダイアログ。"""
            entry = plain(Adw.EntryRow, title=tr("通称（「,」か「、」で区切って複数）"))
            entry.set_text("、".join(load_aliases().get(app["id"], [])))
            group = Adw.PreferencesGroup(description=tr("アプリの名前: {0}（{1}）").format(app["name"], app["id"]))
            group.add(entry)

            def save():
                al = load_aliases()
                vals = split_aliases(entry.get_text())
                if vals:
                    al[app["id"]] = vals
                else:
                    al.pop(app["id"], None)
                save_aliases(al)
                dlg.close()
                self.toast(tr("保存しました（win mode では、次に一覧を開いたときから使えます）"))
                self.refresh()

            entry.connect("entry-activated", lambda _e: save())
            btns = Gtk.Box(spacing=8, halign=Gtk.Align.END)
            btns.append(self.button(tr("キャンセル"), lambda: dlg.close()))
            btns.append(self.button(tr("保存"), save, "suggested-action"))
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18,
                          margin_start=18, margin_end=18)
            for w in (group, btns):
                box.append(w)
            dlg = self.dialog(tr("通称を編集: {0}").format(app["name"]), box)
            entry.grab_focus()

    class ConfigApp(Adw.Application):
        def __init__(self):
            super().__init__(application_id=CONFIG_APP_ID)
            self.win = None

        def do_activate(self):
            if self.win is None:
                self.win = ConfigWindow(self)
            self.win.stack.set_visible_child_name(page)
            self.win.present()

    ConfigApp().run([])
