// win mode のコマンドライン（`:`。設計書 §7）。入力窓・候補の一覧・書式の行・出力欄と、補助プロセス（win _cmdline）との通信。
// 候補を作るのは Python の補助プロセス（常駐。1 回 約 3.5 ミリ秒）。キーごとの絞り込みは、ここ（JavaScript）だけで行う。
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {commonPrefix, highlightMarkup, matchPositions, rank} from './fuzzy.js';
import {imeComposing, runBareKeyShortcut} from './barekeys.js';

const IDLE_SECONDS = 900;       // 補助プロセスを、使わなくなってから止めるまで（常駐させて、キー 1 回ごとの応答を数ミリ秒にする）
const MAX_ROWS = 8;             // 候補の一覧に見せる行数（それ以上はスクロール）
const MAX_CANDS = 60;           // 描く候補の数の上限
const ROW_HEIGHT = 36;

// ---- 補助プロセスとの通信（1 行 1 JSON。依頼に id を付け、同じ id の答えで解決する） ----

export class Helper {
    constructor() {
        this._proc = null;
        this._pending = new Map();
        this._seq = 0;
        this._idleId = 0;
    }

    _ensure() {
        if (this._proc) return;
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE});
        const proc = launcher.spawnv([GLib.getenv('WIN_BIN') || 'win', '_cmdline']);
        this._proc = proc;
        this._in = proc.get_stdin_pipe();
        this._out = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
        this._readLoop(proc);
        proc.wait_async(null, () => {
            if (this._proc === proc) this._proc = null;
            for (const [id, p] of this._pending) {         // 終わったプロセスへの依頼だけ断る（起こし直した後の依頼は、新しいプロセスが答える）
                if (p.proc !== proc) continue;
                this._pending.delete(id);
                p.reject(new Error('補助プロセスが終わりました'));
            }
        });
    }

    _readLoop(proc) {
        this._out.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
            if (this._proc !== proc) return;
            let line = null;
            try { [line] = stream.read_line_finish_utf8(res); } catch (_e) { return; }
            if (line === null) return;
            try {
                const msg = JSON.parse(line);
                const p = this._pending.get(msg.id);
                if (p) {
                    this._pending.delete(msg.id);
                    if (msg.error) p.reject(new Error(msg.error)); else p.resolve(msg);
                }
            } catch (_e) { /* 読めない行は捨てる */ }
            this._readLoop(proc);
        });
    }

    // 補助プロセスを前もって起こす（起動に約 0.3 秒かかるので、`:` を押す前に）
    warm() { this._ensure(); this._touch(); }

    request(obj) {
        this._ensure();
        const id = ++this._seq;
        return new Promise((resolve, reject) => {
            this._pending.set(id, {resolve, reject, proc: this._proc});
            try {
                this._in.write_all(`${JSON.stringify({...obj, id})}\n`, null);
                this._in.flush(null);
            } catch (e) {
                this._pending.delete(id);
                reject(e);
            }
            this._touch();
        });
    }

    _touch() {
        if (this._idleId) GLib.source_remove(this._idleId);
        this._idleId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, IDLE_SECONDS, () => { this._idleId = 0; this.stop(); return GLib.SOURCE_REMOVE; });
    }

    stop() {
        if (this._idleId) { GLib.source_remove(this._idleId); this._idleId = 0; }
        const p = this._proc;
        this._proc = null;
        if (p) { try { p.force_exit(); } catch (_e) { /* すでに終わっている */ } }
    }
}

// ---- 入力窓 ----

export class CommandLine {
    // parent: 描く先の St.Widget。helper: Helper。onRun(line): 実行を頼む。onClose(): 閉じた。onPreview(窓の ID か null): 候補に合わせた窓を、背後の画面で示す。
    // getArea(): 入力窓を置くモニタの {x, y, width, height}（基準のモニタ）
    constructor({parent, helper, getArea, onRun, onClose, onPreview}) {
        this._getArea = getArea;
        this._parent = parent;
        this._helper = helper;
        this._onRun = onRun;
        this._onClose = onClose;
        this._onPreview = onPreview;
        this._raw = [];                 // 補助プロセスが返した候補（絞り込む前）
        this._cands = [];               // 絞り込んだ候補
        this._start = 0;                // 直す語（最後の語）の、入力欄での始まり
        this._sig = null;
        this._fetchKey = null;
        this._hl = -1;                  // ↑↓で選んだ行（まだ入力欄には入れていない）
        this._cyc = null;               // Tab で巡っているとき: {list, index, start}
        this._muted = false;            // こちらから入力欄の文字を変えているとき、その変化には反応しない
        this._hist = null;
        this._histPos = -1;
        this._histDraft = '';
        this._open = false;
        this._build();
    }

    get isOpen() { return this._open; }

    _build() {
        this._panel = new St.BoxLayout({style_class: 'winmode-cmd', vertical: true, visible: false, reactive: true});

        const row = new St.BoxLayout({style_class: 'winmode-cmd-inputrow'});
        row.add_child(new St.Label({text: ':', style_class: 'winmode-cmd-prompt', y_align: Clutter.ActorAlign.CENTER}));
        const field = new St.Widget({layout_manager: new Clutter.BinLayout(), x_expand: true});
        this._entry = new St.Entry({style_class: 'winmode-cmd-entry', hint_text: 'コマンドを入力（Tab で補完）', can_focus: true, x_expand: true});
        this._ghost = new St.Label({style_class: 'winmode-cmd-ghost', text: '', x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.START, y_align: Clutter.ActorAlign.CENTER, visible: false});          // 左寄せを効かせるには、広げる指定が要る（BinLayout）
        this._ghost.set_reactive(false);
        field.add_child(this._entry);
        field.add_child(this._ghost);
        row.add_child(field);
        this._panel.add_child(row);

        this._list = new St.BoxLayout({vertical: true, style_class: 'winmode-cmd-list'});
        this._scroll = new St.ScrollView({style_class: 'winmode-cmd-scroll', visible: false, hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true});
        this._scroll.set_child(this._list);
        this._panel.add_child(this._scroll);

        this._sigLabel = new St.Label({style_class: 'winmode-cmd-sig', visible: false});
        this._sigLabel.clutter_text.set_use_markup(true);
        this._descLabel = new St.Label({style_class: 'winmode-cmd-sigdesc', visible: false});
        this._panel.add_child(this._sigLabel);
        this._panel.add_child(this._descLabel);

        this._outScroll = new St.ScrollView({style_class: 'winmode-cmd-outscroll', visible: false, hscrollbar_policy: St.PolicyType.AUTOMATIC,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true});
        this._out = new St.Label({style_class: 'winmode-cmd-output', text: ''});
        const outBox = new St.BoxLayout({vertical: true});          // ScrollView の子は、スクロールできる部品（BoxLayout など）でなければならない
        outBox.add_child(this._out);
        this._outScroll.set_child(outBox);
        this._panel.add_child(this._outScroll);

        this._parent.add_child(this._panel);
        const ct = this._entry.clutter_text;
        ct.connect('key-press-event', (_a, ev) => this._onKey(ev));
        ct.connect('text-changed', () => this._onText());
        ct.connect('cursor-changed', () => this._updateGhost());
    }

    open(initial = '', output = null, isError = false) {
        this._open = true;
        this._panel.show();
        this._panel.opacity = 0;
        this._panel.set_pivot_point(0.5, 0);
        this._panel.set_scale(0.97, 0.97);
        // 基準のモニタの、上寄りの中央に置く（複数のモニタをまたぐ全体の中央ではなく）
        const a = this._getArea();
        this._panel.set_width(Math.max(560, Math.round(a.width * 0.4)));
        this._panel.set_position(a.x + Math.round((a.width - this._panel.width) / 2), a.y + Math.round(a.height * 0.16));
        this._panel.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._muted = true;
        this._entry.set_text(initial);
        this._muted = false;
        this._entry.clutter_text.set_cursor_position(-1);
        this._entry.grab_key_focus();
        this._showOutput(output, isError);
        this._hist = null;
        this._histPos = -1;
        this._helper.request({op: 'history'}).then(r => { this._hist = r.lines; }).catch(() => {});
        this._onText();
    }

    close() {
        if (!this._open) return;
        this._open = false;
        this._onPreview(null);
        this._panel.hide();
        this._clearRows();
    }

    // Esc と同じ: 閉じて、モードに戻る
    cancel() {
        this.close();
        this._onClose();
    }

    // 入力先を、この部品の入力欄に戻す（ほかの部品が閉じたあとなど。win mode が入力先を見失わないように）
    focus() { if (this._open) this._entry.grab_key_focus(); }

    // actor が、この部品の中にあるか（いまの入力先が、この部品の中かを見る）
    holds(actor) { return !!actor && this._panel.contains(actor); }

    destroy() {
        this._open = false;
        this._panel.destroy();
    }

    // ---- 入力と候補 ----

    _text() { return this._entry.get_text(); }

    _setText(text) {
        this._muted = true;
        this._entry.set_text(text);
        this._muted = false;
        this._entry.clutter_text.set_cursor_position(-1);
    }

    _onText() {
        if (this._muted) return;
        this._cyc = null;
        this._hl = -1;
        this._histPos = -1;
        const text = this._text();
        if (text && this._outScroll.visible && this._outFor !== text) this._outScroll.hide();     // 打ち直したら、前の出力は消す（失敗の理由は、入力を直すまで残す）
        const sp = text.lastIndexOf(' ');
        const base = text.slice(0, sp + 1);
        const cur = text.slice(sp + 1);
        // @ - ! 引用符で始まる語は、補助プロセスの側で語ごとに候補が変わるので、その都度聞く。それ以外は、語の位置が変わったときだけ聞く。
        const special = /^[@\-!'"]/.test(cur);
        const key = special ? text : base;
        if (this._fetchKey !== key) {
            this._fetchKey = key;
            this._helper.request({op: 'complete', line: key}).then(res => {
                if (this._fetchKey !== key || !this._open) return;
                this._raw = res.cands;
                this._start = res.start;
                this._sig = res.sig;
                this._refilter();
            }).catch(e => this._showOutput(`補完できません: ${e.message}`, true));
        }
        this._refilter();
    }

    _curWord() {
        const text = this._text();
        return text.slice(text.lastIndexOf(' ') + 1);
    }

    _refilter() {
        const cur = this._curWord();
        const special = /^[@\-!'"]/.test(cur);
        const word = cur.replace(/^'|^"/, '');
        // 窓の候補は、題名も含めて絞り込む（窓の指定が ID のときでも、アプリ名や題名で探せる）
        this._cands = (special ? this._raw : rank(word, this._raw, c => (c.wid ? `${c.label} ${c.desc}` : c.label))).slice(0, MAX_CANDS);
        this._render();
    }

    _clearRows() {
        this._list.destroy_all_children();
    }

    _render() {
        this._clearRows();
        const cur = this._curWord().replace(/^'|^"/, '');
        const shown = this._cyc ? this._cyc.list : this._cands;
        shown.forEach((c, i) => {
            const selected = this._cyc ? i === this._cyc.index : i === this._hl;
            const row = new St.BoxLayout({style_class: 'winmode-cmd-row' + (selected ? ' selected' : '')});
            row.set_height(ROW_HEIGHT);
            const icon = this._iconFor(c);
            if (icon) row.add_child(icon);
            const label = new St.Label({style_class: 'winmode-cmd-label', y_align: Clutter.ActorAlign.CENTER});
            label.clutter_text.set_markup(highlightMarkup(c.label, this._cyc ? [] : matchPositions(cur, c.label)));
            row.add_child(label);
            row.add_child(new St.Label({text: c.desc || '', style_class: 'winmode-cmd-desc', x_expand: true, x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.CENTER}));
            row._cand = c;
            this._list.add_child(row);
        });
        // 出力を見せているあいだ（入力欄が空）は、候補の一覧で隠さない。打ち始めたら、候補を出す
        const hideList = this._outScroll.visible && !this._text();
        this._scroll.visible = shown.length > 0 && !hideList;
        this._scroll.set_height(Math.min(shown.length, MAX_ROWS) * ROW_HEIGHT + 8);
        this._renderSig();
        this._updateGhost();
        const active = this._active();
        this._onPreview(active && active.wid ? active.wid : null);
        if (this._hl >= 0 || this._cyc) {
            const row = this._list.get_child_at_index(this._cyc ? this._cyc.index : this._hl);
            if (row) ensureActorVisibleInScrollView(this._scroll, row);
        }
    }

    // いま強調している候補（Tab で巡っている・↑↓で選んだ）。なければ null。
    _active() {
        if (this._cyc) return this._cyc.list[this._cyc.index];
        return this._hl >= 0 ? this._cands[this._hl] : null;
    }

    _iconFor(c) {
        if (!c.wid) return null;
        const cls = (c.desc || '').split(' — ')[0];
        const app = Shell.AppSystem.get_default().lookup_startup_wmclass(cls) || Shell.AppSystem.get_default().lookup_desktop_wmclass(cls);
        const icon = new St.Icon({style_class: 'winmode-cmd-icon', icon_size: 20, y_align: Clutter.ActorAlign.CENTER});
        icon.gicon = app ? app.get_icon() : new Gio.ThemedIcon({name: 'application-x-executable-symbolic'});
        return icon;
    }

    // 書式の行: いま打っている引数の位置を強調する。命令が決まっていなければ、強調した候補の説明を出す。
    _renderSig() {
        const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const sig = this._sig;
        if (sig && sig.items) {
            const parts = sig.items.map(([text, name]) => name === sig.active
                ? `<span foreground="#78aeed" weight="bold">${esc(text)}</span>` : esc(text));
            this._sigLabel.clutter_text.set_markup(`win ${esc(sig.cmd)} ${parts.join(' ')}`);
            this._sigLabel.show();
            this._descLabel.text = sig.summary || '';
            this._descLabel.visible = !!sig.summary;
            return;
        }
        this._sigLabel.hide();
        const a = this._active();
        this._descLabel.text = a ? (a.desc || '') : '';
        this._descLabel.visible = !!(a && a.desc);
    }

    // 打っている語の続きを、薄い文字で見せる（Tab で受け入れる）。最初の候補か、選んでいる候補の続き。
    _updateGhost() {
        const cur = this._curWord();
        const c = this._cyc ? null : (this._hl >= 0 ? this._cands[this._hl] : this._cands[0]);
        const ct = this._entry.clutter_text;
        const atEnd = ct.get_cursor_position() === -1 || ct.get_cursor_position() === this._text().length;
        const word = cur.replace(/^'|^"/, '');
        if (!c || !atEnd || !word || !c.label.toLowerCase().startsWith(word.toLowerCase()) || c.label.length === word.length) {
            this._ghost.hide();
            return;
        }
        const [w] = ct.create_pango_layout(this._text()).get_pixel_size();      // 表示の更新を待たず、いまの文字列から幅を測る
        this._ghost.text = c.label.slice(word.length);
        this._ghost.set_style(`padding-left: ${w + 3}px;`);           // カーソルに、続きの先頭の文字が隠れないよう、少し離す
        this._ghost.show();
    }

    // 候補 c を、直す語の位置に入れる（引用符つきの挿入文字列 ins をそのまま使う）
    _apply(c, start = this._start) {
        this._setText(this._text().slice(0, start) + c.ins);
        this._onText();
    }

    // ---- キー ----

    _onKey(ev) {
        const sym = ev.get_key_symbol();
        if (runBareKeyShortcut(sym)) return Clutter.EVENT_STOP;           // 変換・無変換など（モード中は GNOME のショートカットが止まるので、ここで実行する）
        if (imeComposing(this._entry)) return Clutter.EVENT_PROPAGATE;     // 変換中（未確定の文字がある間）の Enter・↑↓ などは IME のもの
        const ctrl = !!(ev.get_state() & Clutter.ModifierType.CONTROL_MASK);
        const shift = !!(ev.get_state() & Clutter.ModifierType.SHIFT_MASK);
        switch (sym) {
        case Clutter.KEY_Escape:
            this.close();
            this._onClose();
            return Clutter.EVENT_STOP;
        case Clutter.KEY_BackSpace:
            if (this._text() === '' && !ctrl) {         // vim と同じ: 空のまま Backspace で、コマンドラインを抜けてモードに戻る
                this.close();
                this._onClose();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
            this._enter();
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Tab:
        case Clutter.KEY_ISO_Left_Tab:
            this._tab(shift || sym === Clutter.KEY_ISO_Left_Tab);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Down:
            this._move(1);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Up:
            this._move(-1);
            return Clutter.EVENT_STOP;
        default:
        }
        if (ctrl && (sym === Clutter.KEY_p || sym === Clutter.KEY_P)) { this._history(-1); return Clutter.EVENT_STOP; }
        if (ctrl && (sym === Clutter.KEY_n || sym === Clutter.KEY_N)) { this._history(1); return Clutter.EVENT_STOP; }
        if (ctrl && (sym === Clutter.KEY_u || sym === Clutter.KEY_U)) { this._setText(''); this._onText(); return Clutter.EVENT_STOP; }
        return Clutter.EVENT_PROPAGATE;           // ふつうの文字は、入力欄にそのまま入る
    }

    _enter() {
        // ↑↓で候補を選んであれば、まずそれを入れる（実行はしない）。入れ終わっていれば、実行する。
        if (this._hl >= 0 && this._cands[this._hl]) {
            const c = this._cands[this._hl];
            this._hl = -1;
            this._apply(c);
            return;
        }
        const line = this._text().trim();
        if (!line) { this.close(); this._onClose(); return; }
        this._onRun(line);
    }

    _tab(back) {
        if (this._cyc) {
            const n = this._cyc.list.length;
            this._cyc.index = (this._cyc.index + (back ? -1 : 1) + n) % n;
            this._setText(this._text().slice(0, this._cyc.start) + this._cyc.list[this._cyc.index].ins);
            this._render();
            return;
        }
        const cands = this._hl >= 0 ? [this._cands[this._hl]] : this._cands;
        if (!cands.length) return;
        if (cands.length === 1) { this._hl = -1; this._apply(cands[0]); return; }
        // まず、候補すべてに共通する前置きまで進める。進めない（すでに共通部分まで打っている）なら、候補を順に巡る。
        const cur = this._curWord();
        const word = cur.replace(/^'|^"/, '');
        const prefix = commonPrefix(cands.map(c => c.label), word);
        if (prefix.length > word.length) {
            this._setText(this._text().slice(0, this._start) + prefix);
            this._onText();
            return;
        }
        this._cyc = {list: this._cands.slice(), index: back ? this._cands.length - 1 : 0, start: this._start};
        this._hl = -1;
        this._setText(this._text().slice(0, this._start) + this._cyc.list[this._cyc.index].ins);
        this._render();
    }

    _move(d) {
        if (!this._cands.length) { this._history(d); return; }
        const n = this._cands.length;
        this._hl = this._hl < 0 ? (d > 0 ? 0 : n - 1) : (this._hl + d + n) % n;
        this._render();
    }

    // 履歴（Ctrl+p・Ctrl+n）。打ちかけの行は、いちばん新しい側に戻ったとき復元する。
    _history(d) {
        if (!this._hist || !this._hist.length) return;
        if (this._histPos < 0) {
            if (d > 0) return;
            this._histDraft = this._text();
            this._histPos = this._hist.length;
        }
        const pos = this._histPos + d;
        if (pos < 0) return;
        const draft = pos >= this._hist.length;
        this._setText(draft ? this._histDraft : this._hist[pos]);
        this._histPos = draft ? -1 : pos;
        this._cyc = null;
        this._hl = -1;
        this._fetchKey = null;
        const saved = this._histPos;
        this._onText();
        this._histPos = saved;           // _onText は、打ち直したものとして履歴の位置を捨てるので、戻す
    }

    // ---- 出力 ----

    _showOutput(text, isError = false) {
        if (!text) { this._outScroll.hide(); return; }
        this._out.text = text;
        this._outFor = this._text();             // この出力が出たときの入力（これと違う入力になったら消す）
        this._out.style_class = 'winmode-cmd-output' + (isError ? ' winmode-cmd-error' : '');
        // 失敗の文は折り返す。出力（表など）は、折り返さずに横へスクロールする
        const ct = this._out.clutter_text;
        ct.set_line_wrap(isError);
        ct.set_ellipsize(Pango.EllipsizeMode.NONE);
        this._out.set_width(isError ? this._panel.width - 40 : -1);
        this._outScroll.show();
    }

    // 試験用: 状態の要約
    debug() {
        return {text: this._text(), n: this._cands.length, cands: this._cands.slice(0, 6).map(c => c.label), hl: this._hl, cyc: !!this._cyc,
            ghost: this._ghost.visible ? this._ghost.text : '', out: this._outScroll.visible ? this._out.text.slice(0, 80) : '', sig: this._sig ? this._sig.cmd : null};
    }
}
