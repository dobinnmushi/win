// win mode の `?` のキー一覧。左に役割ごとの分類（クリックか Tab で選ぶ）、右に節の見出しつきの行。上の入力欄で絞り込む。
// 中身の作り方（分類・絞り込み・並べ替え）は helpview.js（node で試験できる）。ここは画面の部品だけ。
//
// キー: 文字で絞り込み（打ち始めると「すべて」に戻る）・↑↓ と Ctrl+n/p で行・Tab / Shift+Tab で分類・PgDn / PgUp で節・Ctrl+u で入力を消す・
//       Enter か Esc で閉じる。マウス: 分類をクリック・ホイールで送る・行をクリックで選ぶ・× で閉じる。
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {highlightMarkup, matchPositions} from './fuzzy.js';
import {imeComposing, runBareKeyShortcut} from './barekeys.js';
import {ALL, helpView, rowIndexes, stepSection, stepTab} from './helpview.js';

const ROW_HEIGHT = 32;
const CAT_HEIGHT = 34;
const SUB_HEIGHT = 28;
const TABS_WIDTH = 210;
const lineHeight = l => l.type === 'cat' ? CAT_HEIGHT : l.type === 'sub' ? SUB_HEIGHT : ROW_HEIGHT;
const HINT = '↑↓ 行   Tab 分類   PgDn/PgUp 節   文字で絞り込み   Enter・Esc 閉じる（分類・行・× はクリックでも）';

export class HelpPanel {
    constructor({parent, getArea, onClose}) {
        this._parent = parent;
        this._getArea = getArea;
        this._onClose = onClose;
        this._open = false;
        this._sections = [];
        this._cat = ALL;
        this._view = {tabs: [], lines: []};
        this._hl = -1;
        this._build();
    }

    get isOpen() { return this._open; }

    _build() {
        this._panel = new St.BoxLayout({style_class: 'winmode-cmd winmode-help', vertical: true, visible: false, reactive: true});
        const top = new St.BoxLayout({style_class: 'winmode-cmd-inputrow'});
        top.add_child(new St.Label({text: 'キー', style_class: 'winmode-pick-chip', y_align: Clutter.ActorAlign.CENTER}));
        this._entry = new St.Entry({style_class: 'winmode-cmd-entry', can_focus: true, x_expand: true,
            hint_text: 'キー・説明・分類で絞り込み（例: 閉じる、gt、layout）'});
        top.add_child(this._entry);
        const close = new St.Button({label: '×', style_class: 'winmode-help-close', y_align: Clutter.ActorAlign.CENTER});
        close.connect('clicked', () => this.close());
        top.add_child(close);
        this._panel.add_child(top);

        const body = new St.BoxLayout({style_class: 'winmode-help-body', x_expand: true});
        this._tabs = new St.BoxLayout({vertical: true, style_class: 'winmode-help-tabs', x_expand: false});
        this._tabs.set_width(TABS_WIDTH);
        body.add_child(this._tabs);
        this._list = new St.BoxLayout({vertical: true, style_class: 'winmode-cmd-list'});
        this._scroll = new St.ScrollView({style_class: 'winmode-cmd-scroll', x_expand: true, hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true});
        this._scroll.set_child(this._list);
        body.add_child(this._scroll);
        this._panel.add_child(body);
        this._panel.add_child(new St.Label({text: HINT, style_class: 'winmode-cmd-sigdesc'}));
        this._parent.add_child(this._panel);

        const ct = this._entry.clutter_text;
        ct.connect('key-press-event', (_a, ev) => this._onKey(ev));
        ct.connect('text-changed', () => {
            if (this._muted) return;
            if (this._entry.get_text() && !this._typed) this._cat = ALL;      // 打ち始めたら、全部から探す（前と同じ）。そのあと Tab で分類を絞れる
            this._typed = !!this._entry.get_text();
            this._refresh(true);
        });
    }

    // sections: keys.js の helpSections() の結果
    open(sections) {
        this._sections = sections;
        this._cat = ALL;
        this._open = true;
        this._muted = true;
        this._entry.set_text('');
        this._muted = false;
        this._typed = false;
        const a = this._getArea();
        this._panel.set_width(Math.min(a.width - 40, Math.max(760, Math.round(a.width * 0.55))));
        // 一覧の高さは、開いたときの全体の高さ（画面の 6 割まで）に決めて、分類の切り替えや絞り込みで変えない（枠が伸び縮みしないように）
        const full = helpView(sections, '', ALL).lines.reduce((h, l) => h + lineHeight(l), 8);
        this._listH = Math.min(full, Math.max(6 * ROW_HEIGHT, Math.round(a.height * 0.62)));
        this._panel.show();
        this._panel.opacity = 0;
        this._panel.set_pivot_point(0.5, 0);
        this._panel.set_scale(0.97, 0.97);
        this._panel.set_position(a.x + Math.round((a.width - this._panel.width) / 2), a.y + Math.round(a.height * 0.08));
        this._panel.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 110, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._entry.grab_key_focus();
        this._refresh(true);
    }

    close() {
        if (!this._open) return;
        this._open = false;
        this._panel.hide();
        this._list.destroy_all_children();
        this._tabs.destroy_all_children();
        if (this._onClose) this._onClose();
    }

    // Esc と同じ
    cancel() { this.close(); }

    // 入力先を、この部品の入力欄に戻す（ほかの部品が閉じたあとなど。win mode が入力先を見失わないように）
    focus() { if (this._open) this._entry.grab_key_focus(); }

    // actor が、この部品の中にあるか（いまの入力先が、この部品の中かを見る）
    holds(actor) { return !!actor && this._panel.contains(actor); }

    destroy() {
        this._open = false;
        this._panel.destroy();
    }

    // 中身を作り直す。resetHl: 選択を最初の行に戻す
    _refresh(resetHl) {
        this._view = helpView(this._sections, this._entry.get_text(), this._cat);
        const rows = rowIndexes(this._view.lines);
        if (resetHl || !rows.includes(this._hl)) this._hl = rows.length ? rows[0] : -1;
        this._renderTabs();
        this._renderList();
    }

    _renderTabs() {
        this._tabs.destroy_all_children();
        for (const t of this._view.tabs) {
            const on = t.title === this._cat;
            const btn = new St.Button({style_class: 'winmode-help-tab' + (on ? ' selected' : '') + (t.count ? '' : ' empty'), x_expand: true});
            const box = new St.BoxLayout({x_expand: true});
            box.add_child(new St.Label({text: t.title, style_class: 'winmode-help-tab-label', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
            box.add_child(new St.Label({text: String(t.count), style_class: 'winmode-help-tab-count', y_align: Clutter.ActorAlign.CENTER}));
            btn.set_child(box);
            btn.connect('clicked', () => this._selectTab(t.title));
            this._tabs.add_child(btn);
        }
    }

    _renderList() {
        this._list.destroy_all_children();
        const q = this._entry.get_text().trim();
        this._view.lines.forEach((l, i) => {
            if (l.type === 'cat') {
                const h = new St.Label({text: l.title, style_class: 'winmode-help-cat'});
                h.set_height(CAT_HEIGHT);
                this._list.add_child(h);
                return;
            }
            if (l.type === 'sub') {
                const h = new St.Label({text: l.title, style_class: 'winmode-help-sub'});
                h.set_height(SUB_HEIGHT);
                this._list.add_child(h);
                return;
            }
            const row = new St.BoxLayout({style_class: 'winmode-cmd-row' + (i === this._hl ? ' selected' : ''), reactive: true});
            row.set_height(ROW_HEIGHT);
            row.add_child(new St.Label({text: l.keys.join('  '), style_class: 'winmode-help-key', y_align: Clutter.ActorAlign.CENTER}));
            const label = new St.Label({style_class: 'winmode-cmd-label', y_align: Clutter.ActorAlign.CENTER});
            label.clutter_text.set_markup(highlightMarkup(l.text, matchPositions(q, l.text)));
            row.add_child(label);
            // 右端: 説明のある行は動作の文字（: で打つときの手がかり）、自分で足した行は「自分の割り当て」
            row.add_child(new St.Label({text: l.custom ? '自分の割り当て' : l.action, style_class: 'winmode-cmd-desc', x_expand: true,
                x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER}));
            row.connect('button-press-event', () => { this._setHl(i); return Clutter.EVENT_STOP; });
            this._list.add_child(row);
        });
        if (!rowIndexes(this._view.lines).length)
            this._list.add_child(new St.Label({text: '一致するキーがありません', style_class: 'winmode-cmd-desc winmode-help-empty'}));
        this._scroll.set_height(this._listH);
        this._tabs.set_height(this._listH);
        this._reveal();
    }

    _reveal() {
        if (this._hl < 0) return;
        const row = this._list.get_child_at_index(this._hl);
        if (!row) return;
        // 節の最初の行なら、その見出しも見えるようにする
        const prev = this._hl > 0 ? this._list.get_child_at_index(this._hl - 1) : null;
        if (prev && this._view.lines[this._hl - 1].type !== 'row') ensureActorVisibleInScrollView(this._scroll, prev);
        ensureActorVisibleInScrollView(this._scroll, row);
    }

    _setHl(i) {
        if (i === this._hl) return;
        const old = this._list.get_child_at_index(this._hl);
        if (old) old.remove_style_class_name('selected');
        this._hl = i;
        const row = this._list.get_child_at_index(i);
        if (row) row.add_style_class_name('selected');
        this._reveal();
    }

    _selectTab(title) {
        this._cat = title;
        this._refresh(true);
        this._entry.grab_key_focus();          // クリックのあとも、続けて打てるように
    }

    _move(d) {
        const rows = rowIndexes(this._view.lines);
        if (!rows.length) return;
        const k = rows.indexOf(this._hl);
        this._setHl(rows[((k < 0 ? 0 : k + d) + rows.length) % rows.length]);
    }

    _onKey(ev) {
        const sym = ev.get_key_symbol();
        if (runBareKeyShortcut(sym)) return Clutter.EVENT_STOP;           // 変換・無変換など（モード中は GNOME のショートカットが止まるので、ここで実行する）
        if (imeComposing(this._entry)) return Clutter.EVENT_PROPAGATE;     // 変換中（未確定の文字がある間）の Enter・↑↓ などは IME のもの
        const ctrl = !!(ev.get_state() & Clutter.ModifierType.CONTROL_MASK);
        const shift = !!(ev.get_state() & Clutter.ModifierType.SHIFT_MASK);
        switch (sym) {
        case Clutter.KEY_Escape:
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
            this.close();
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Tab:
        case Clutter.KEY_ISO_Left_Tab:
            this._selectTab(stepTab(this._view.tabs, this._cat, shift || sym === Clutter.KEY_ISO_Left_Tab ? -1 : 1));
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Down:
        case Clutter.KEY_KP_Page_Down:
            this._setHl(stepSection(this._view.lines, this._hl, 1));
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Up:
        case Clutter.KEY_KP_Page_Up:
            this._setHl(stepSection(this._view.lines, this._hl, -1));
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Down: this._move(1); return Clutter.EVENT_STOP;
        case Clutter.KEY_Up: this._move(-1); return Clutter.EVENT_STOP;
        default:
        }
        if (ctrl && (sym === Clutter.KEY_n || sym === Clutter.KEY_N)) { this._move(1); return Clutter.EVENT_STOP; }
        if (ctrl && (sym === Clutter.KEY_p || sym === Clutter.KEY_P)) { this._move(-1); return Clutter.EVENT_STOP; }
        if (ctrl && (sym === Clutter.KEY_u || sym === Clutter.KEY_U)) { this._entry.set_text(''); return Clutter.EVENT_STOP; }
        return Clutter.EVENT_PROPAGATE;
    }

    // 試験用: 状態の要約
    debug() {
        const rows = this._view.lines.filter(l => l.type === 'row');
        return {text: this._entry.get_text(), cat: this._cat, n: rows.length, hl: this._hl,
            tabs: this._view.tabs.map(t => `${t.title}:${t.count}`), labels: rows.slice(0, 6).map(r => r.text),
            current: this._hl >= 0 ? this._view.lines[this._hl]?.text : null};
    }
}
