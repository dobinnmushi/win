// win mode の選択部品。旧来の GTK の小窓（別プロセス）の代わりに、モードの上でそのまま開く（立ち上がりを待たず、モードを抜けない）。
// 打つと絞り込み（あいまい一致）、↑↓・Ctrl+n/p で選択、Enter で決定、Tab は「決定して自動」（使う流れだけ）、Esc で取り消し。
//
//   picker.open({
//     title: '窓を選ぶ',                 入力欄の左に出す題
//     placeholder: '文字で絞り込み',
//     items: [{label, desc, icon, value}],  icon は Gio.Icon か null
//     extra: text => [item…],              打った文字から、一覧に足す行（例: ! で始まれば「起動」の行）。省略可
//     hint: '…',                           下に出す案内
//     message: '…',                        入力欄の下に出す、折り返す説明文（閉じるときの確認の本文など）。省略可
//     multi: true,                         Tab で印を付け（次の行へ進む）、Enter で、印の付いた行すべて（なければ選択中の行）を onSelect(items) に渡す
//     tab: true,                           Tab を onSelect(item, 'tab') に使う（省くと Tab は選択を 1 つ進める）
//     onHighlight: item => {},             選択が動いた（背後の画面のプレビュー用）
//     onSelect: (item, via) => {},         via は 'enter' か 'tab'
//     onCancel: () => {},
//   })
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {highlightMarkup, matchPositions, rank} from './fuzzy.js';
import {imeComposing, runBareKeyShortcut} from './barekeys.js';

const MAX_ROWS = 8;
const ROW_HEIGHT = 36;

// アプリのクラス名から、そのアイコン（なければ汎用のもの）
export function appIcon(cls) {
    const sys = Shell.AppSystem.get_default();
    const app = cls ? (sys.lookup_startup_wmclass(cls) || sys.lookup_desktop_wmclass(cls)) : null;
    return app ? app.get_icon() : new Gio.ThemedIcon({name: 'application-x-executable-symbolic'});
}

export class Picker {
    // onClose(): 閉じた（入力先を戻すため。選んだ・取り消した、の処理より先に呼ぶ）
    constructor({parent, getArea, onClose}) {
        this._parent = parent;
        this._getArea = getArea;
        this._onClose = onClose;
        this._open = false;
        this._opts = null;
        this._items = [];
        this._shown = [];
        this._hl = -1;
        this._marked = new Set();
        this._build();
    }

    get isOpen() { return this._open; }

    _build() {
        this._panel = new St.BoxLayout({style_class: 'winmode-cmd', vertical: true, visible: false, reactive: true});
        const row = new St.BoxLayout({style_class: 'winmode-cmd-inputrow'});
        this._chip = new St.Label({style_class: 'winmode-pick-chip', y_align: Clutter.ActorAlign.CENTER});
        row.add_child(this._chip);
        this._entry = new St.Entry({style_class: 'winmode-cmd-entry', can_focus: true, x_expand: true});
        row.add_child(this._entry);
        this._panel.add_child(row);
        this._msg = new St.Label({style_class: 'winmode-pick-message', visible: false});
        this._msg.clutter_text.line_wrap = true;
        this._panel.add_child(this._msg);
        this._list = new St.BoxLayout({vertical: true, style_class: 'winmode-cmd-list'});
        this._scroll = new St.ScrollView({style_class: 'winmode-cmd-scroll', hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true});
        this._scroll.set_child(this._list);
        this._panel.add_child(this._scroll);
        this._hintLabel = new St.Label({style_class: 'winmode-cmd-sigdesc'});
        this._panel.add_child(this._hintLabel);
        this._parent.add_child(this._panel);
        const ct = this._entry.clutter_text;
        ct.connect('key-press-event', (_a, ev) => this._onKey(ev));
        ct.connect('text-changed', () => { if (!this._muted) this._refilter(true); });
    }

    open(opts) {
        this._opts = opts;
        this._marked = new Set();
        this._items = opts.items;
        this._open = true;
        this._muted = true;
        this._entry.set_text('');
        this._muted = false;
        this._chip.text = opts.title || '';
        this._entry.hint_text = opts.placeholder || '文字で絞り込み';
        this._hintLabel.text = opts.hint || '↑↓ 選択   Enter 決定   Esc 取り消し';
        this._msg.text = opts.message || '';
        this._msg.visible = !!opts.message;
        const a = this._getArea();
        this._panel.set_width(Math.max(560, Math.round(a.width * 0.4)));
        this._panel.show();
        this._panel.opacity = 0;
        this._panel.set_pivot_point(0.5, 0);
        this._panel.set_scale(0.97, 0.97);
        this._panel.set_position(a.x + Math.round((a.width - this._panel.width) / 2), a.y + Math.round(a.height * 0.16));
        this._panel.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 110, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._entry.grab_key_focus();
        this._refilter(false);
    }

    // いまの入力で、一覧を作り直す（あとから届いた材料を反映するとき）
    refresh() { if (this._open) this._refilter(false); }

    // 選択肢を差し替える（非同期に届いた一覧を入れるとき）
    setItems(items) {
        this._items = items;
        this._refilter(false);
    }

    close() {
        if (!this._open) return;
        this._open = false;
        this._panel.hide();
        this._list.destroy_all_children();
        this._opts = null;
        if (this._onClose) this._onClose();
    }

    // Esc と同じ: 閉じて、取り消しを伝える
    cancel() {
        const opts = this._opts;
        this.close();
        if (opts && opts.onCancel) opts.onCancel();
    }

    // 入力先を、この部品の入力欄に戻す（ほかの部品が閉じたあとなど。win mode が入力先を見失わないように）
    focus() { if (this._open) this._entry.grab_key_focus(); }

    // actor が、この部品の中にあるか（いまの入力先が、この部品の中かを見る）
    holds(actor) { return !!actor && this._panel.contains(actor); }

    destroy() {
        this._open = false;
        this._panel.destroy();
    }

    _refilter(typed) {
        const text = this._entry.get_text();
        const o = this._opts || {};
        const bang = text.startsWith('!') && !!o.extra;            // ! で始めると、extra の行だけ（アプリの起動）を出す
        const base = o.extra ? o.extra(text) : [];
        const ranked = bang ? [] : rank(text.replace(/^!/, ''), this._items, it => `${it.key || ''} ${it.label} ${it.desc || ''} ${it.search || ''}`);
        const tail = !bang && o.tail ? o.tail(text) : [];           // 一覧の下に足す行（! なしで、一致するアプリを出す）
        this._shown = [...base, ...ranked, ...tail];
        this._hl = this._shown.length ? 0 : -1;
        this._render(text);
        this._highlighted();
        void typed;
    }

    _render(text) {
        this._list.destroy_all_children();
        const q = text.replace(/^!/, '');
        this._shown.forEach((it, i) => {
            const row = new St.BoxLayout({style_class: 'winmode-cmd-row' + (i === this._hl ? ' selected' : ''), reactive: true});
            row.set_height(ROW_HEIGHT);
            row.connect('button-release-event', () => {         // マウスでも選べる（クリックした行を決定。Enter と同じ）
                if (!this._open || this._shown[i] !== it) return Clutter.EVENT_PROPAGATE;
                this._hl = i;
                this._choose('enter');
                return Clutter.EVENT_STOP;
            });
            if (it.icon) {
                const icon = new St.Icon({style_class: 'winmode-cmd-icon', icon_size: 20, y_align: Clutter.ActorAlign.CENTER});
                icon.gicon = it.icon;
                row.add_child(icon);
            }
            if (this._opts && this._opts.multi)
                row.add_child(new St.Label({text: this._marked.has(it) ? '✓' : '・', style_class: 'winmode-cmd-mark' + (this._marked.has(it) ? ' on' : ''),
                    y_align: Clutter.ActorAlign.CENTER}));
            if (it.key) row.add_child(new St.Label({text: it.key, style_class: 'winmode-help-key', y_align: Clutter.ActorAlign.CENTER}));
            const label = new St.Label({style_class: 'winmode-cmd-label', y_align: Clutter.ActorAlign.CENTER});
            label.clutter_text.set_markup(highlightMarkup(it.label, it.extra ? [] : matchPositions(q, it.label)));
            row.add_child(label);
            row.add_child(new St.Label({text: it.desc || '', style_class: 'winmode-cmd-desc', x_expand: true, x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.CENTER}));
            this._list.add_child(row);
        });
        this._scroll.visible = this._shown.length > 0;
        this._scroll.set_height(Math.min(this._shown.length, (this._opts && this._opts.rows) || MAX_ROWS) * ROW_HEIGHT + 8);
        if (this._hl >= 0) {
            const row = this._list.get_child_at_index(this._hl);
            if (row) ensureActorVisibleInScrollView(this._scroll, row);
        }
    }

    _highlighted() {
        if (this._opts && this._opts.onHighlight) this._opts.onHighlight(this._hl >= 0 ? this._shown[this._hl] : null);
    }

    _move(d) {
        if (!this._shown.length) return;
        const n = this._shown.length;
        this._hl = (this._hl + d + n) % n;
        this._render(this._entry.get_text());
        this._highlighted();
    }

    _onKey(ev) {
        const sym = ev.get_key_symbol();
        if (runBareKeyShortcut(sym)) return Clutter.EVENT_STOP;           // 変換・無変換など（モード中は GNOME のショートカットが止まるので、ここで実行する）
        if (imeComposing(this._entry)) return Clutter.EVENT_PROPAGATE;     // 変換中（未確定の文字がある間）の Enter・↑↓ などは IME のもの
        const ctrl = !!(ev.get_state() & Clutter.ModifierType.CONTROL_MASK);
        const shift = !!(ev.get_state() & Clutter.ModifierType.SHIFT_MASK);
        const opts = this._opts;
        if (!opts) return Clutter.EVENT_STOP;
        switch (sym) {
        case Clutter.KEY_Escape: {
            this.close();
            if (opts.onCancel) opts.onCancel();
            return Clutter.EVENT_STOP;
        }
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
            this._choose('enter');
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Tab:
        case Clutter.KEY_ISO_Left_Tab:
            if (opts.multi && !shift && sym === Clutter.KEY_Tab) this._toggle();
            else if (opts.tab && !shift && sym === Clutter.KEY_Tab) this._choose('tab');
            else this._move(shift || sym === Clutter.KEY_ISO_Left_Tab ? -1 : 1);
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

    // 複数選択: 選択中の行に印を付け外しして、次の行へ
    _toggle() {
        const it = this._hl >= 0 ? this._shown[this._hl] : null;
        if (!it) return;
        if (this._marked.has(it)) this._marked.delete(it); else this._marked.add(it);
        this._move(1);
    }

    _choose(via) {
        const opts = this._opts;
        const it = this._hl >= 0 ? this._shown[this._hl] : null;
        if (!it) return;
        if (opts.multi) {
            const picked = this._items.filter(x => this._marked.has(x));
            this.close();
            if (opts.onSelect) opts.onSelect(picked.length ? picked : [it], via);
            return;
        }
        this.close();
        if (opts.onSelect) opts.onSelect(it, via);
    }

    // 試験用: 状態の要約
    debug() {
        return {title: this._chip.text, text: this._entry.get_text(), n: this._shown.length, hl: this._hl,
            labels: this._shown.slice(0, 6).map(i => i.label)};
    }
}
