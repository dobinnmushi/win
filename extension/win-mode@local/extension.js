// win のウィンドウ操作モード（docs/win-mode-design.md）。Super の単押しで入り、窓を位置のまま少し縮めて並べ、番号の札を付ける。
// 窓の並び・番号・重なりは `win slots`（JSON）から受け取る。本物の窓は動かさず、窓の複製（Clutter.Clone）を描く。
// キーの解釈は keys.js（vim 風: 回数・連続キー・操作+移動・印）。割り当ては default-keys と ~/.config/win/keys（モードに入るたびに読み直す）。
//
// 立ち上がりを速くするため、窓の並びを前もって取っておく（キャッシュ）。窓の位置・数・前面が変わっていなければ、
// Super を押した瞬間に（Python を起こさず）描く。変わっていれば、`win slots` の結果が届いてから描く。
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {buildKeymap, helpRows, KeyEngine} from './keys.js';
import {CommandLine, Helper} from './cmdline.js';
import {Picker} from './picker.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import {ensureApps, quote, routeNative} from './flows.js';

const SHRINK = 0.95;       // 窓を縮める割合（左上を基準に縮める）
const LAYER_SCALE = 0.92;  // 画面全体を縮める割合（基準のモニタの中心に向けて。窓や影が、隣のモニタへはみ出さないように）
const PEEK = 14;           // スタックの下の層を、右下へずらす量（px）
const MAX_PEEK = 3;        // 覗かせる層の最大数（それ以上は枚数で示す）
const CHECK_SECONDS = 2;   // 窓の並びが変わっていないか確かめる間隔（変わっていれば、前もって取り直す）
const HINT = 'hjkl 移る  Tab 直前  3G 番号  dj 閉じる  m 最小化  M 最大化  t 配置  o 重ねる  / 検索  HL 送る  [ ] 層  : コマンド  ? 一覧  Enter 決定  Esc 戻る';
// 拡張の中の部品では扱えず、旧来の GTK の小窓を開く命令。これだけは、実行のあいだモードのキーの専有と画面を外す
const GUI_COMMANDS = new Set(['config', 'prompt', 'place']);

const MODIFIER_KEYS = new Set(['Shift_L', 'Shift_R', 'Control_L', 'Control_R', 'Alt_L', 'Alt_R', 'Meta_L', 'Meta_R',
    'Super_L', 'Super_R', 'Hyper_L', 'Hyper_R', 'Caps_Lock', 'ISO_Level3_Shift']);

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : '';
    } catch (_e) {
        return '';
    }
}

// 押されたキーを、設定の表で使う名前にする（印字できるキーは文字そのもの。Ctrl つきは C-o。修飾キーだけなら null）
function keyName(ev) {
    const sym = ev.get_key_symbol();
    const nm = Clutter.keyval_name(sym);
    if (MODIFIER_KEYS.has(nm)) return null;
    const u = Clutter.keysym_to_unicode(sym);
    let name;
    if (u > 0x20 && u !== 0x7f) name = String.fromCodePoint(u);
    else name = {KP_Enter: 'Return', ISO_Left_Tab: 'Tab'}[nm] || nm;
    if (name.length === 1 && (ev.get_state() & Clutter.ModifierType.CONTROL_MASK))
        name = `C-${name.toLowerCase()}`;
    return name;
}

export default class WinMode extends Extension {
    enable() {
        // 標準の「Super 単押しでアクティビティ画面」の処理を、信号のハンドラごと止めて、こちらを呼ぶ（Pop Shell 系の Super Key 拡張と同じ考え方）。
        // 止めるのは、いま繋がっているハンドラだけ（signal_handler_find は先頭の 1 つしか返さないので、ID 一致の全部を止める）。
        GObject.signal_handlers_block_matched(global.display, {signalId: 'overlay-key'});
        this._overlayId = global.display.connect('overlay-key', () => this._toggle());
        // 直接のショートカット（モードの外で効く。割り当ては dconf の org.gnome.shell.extensions.win-mode で変えられる）
        this._settings = this.getSettings();
        const bind = (name, fn) => Main.wm.addKeybinding(name, this._settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL, fn);
        bind('open-cmdline', () => { this._enter(); if (this._cmd) this._cmd.open(''); });
        bind('nav-next', () => this._navDirect('nav next'));
        bind('nav-prev', () => this._navDirect('nav prev'));
        this._defaultKeys = readText(GLib.build_filenamev([this.path, 'default-keys']));
        this._cache = null;
        this._helper = new Helper();
        // 窓の並びを前もって取っておく。起動の少しあとに 1 回、以後は変わったときだけ（変化の検出は JS だけで軽い）
        this._warmId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => { this._warmId = 0; this._check(); return GLib.SOURCE_REMOVE; });
        this._checkId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CHECK_SECONDS, () => { this._check(); return GLib.SOURCE_CONTINUE; });
    }

    disable() {
        for (const id of [this._warmId, this._checkId]) if (id) GLib.source_remove(id);
        this._warmId = this._checkId = 0;
        for (const n of ['open-cmdline', 'nav-next', 'nav-prev']) Main.wm.removeKeybinding(n);
        this._settings = null;
        global.display.disconnect(this._overlayId);
        GObject.signal_handlers_unblock_matched(global.display, {signalId: 'overlay-key'});
        this._leave();
        this._helper.stop();
        this._helper = null;
    }

    // モードに入らずに、窓を次・前へ（常駐の補助プロセスで実行するので、Python の起動を待たない）
    _navDirect(line) {
        if (this._root) return;
        this._helper.request({op: 'run', line}).then(r => {
            if (r.kind === 'error') console.error(`win-mode: ${line}: ${r.text}`);
        }).catch(e => console.error(`win-mode: ${e.message}`));
    }

    // ---- 窓の並びのキャッシュ ----

    // 窓の並びを決める材料（窓の ID・位置・大きさ・最大化・最小化・前面の窓のいるモニタ）。同じなら、`win slots` の結果も同じ。
    _sig() {
        const parts = [];
        for (const a of global.get_window_actors()) {
            const w = a.meta_window;
            if (w.get_window_type() !== Meta.WindowType.NORMAL) continue;
            const r = w.get_frame_rect();
            parts.push(`${w.get_id()}:${r.x},${r.y},${r.width},${r.height}:${w.minimized ? 'm' : ''}${w.is_maximized() ? 'M' : ''}:${w.get_workspace()?.index()}`);
        }
        const f = global.display.focus_window;
        return `${parts.sort().join('|')}|mon=${f ? f.get_monitor() : -1}`;
    }

    _fetch() {
        if (this._fetching) return this._fetching;
        const sig = this._sig(), t0 = GLib.get_monotonic_time();
        this._fetching = this._helper.request({op: 'slots'}).then(data => {
            this.lastFetchMs = (GLib.get_monotonic_time() - t0) / 1000;           // 取るのにかかった時間（試験で見る）
            this._cache = {sig, data};
            return data;
        }).finally(() => { this._fetching = null; });
        return this._fetching;
    }

    _check() {
        if (this._root || this._fetching) return;
        if (!this._cache || this._cache.sig !== this._sig())
            this._fetch().catch(e => console.error(`win-mode: ${e.message}`));
    }

    // ---- モードの出入り ----

    _toggle() {
        if (this._root) this._runAction({action: {verb: 'exit', args: []}, count: null});    // モード中にもう一度 Super: 今の窓のまま抜ける
        else this._enter();
    }

    // どこかで例外が起きても、キーを専有したまま抜けられなくならないよう、必ずモードを抜ける
    _enter() {
        try {
            this._enterInner();
        } catch (e) {
            console.error(`win-mode: ${e.message}\n${e.stack}`);
            this._leave();
        }
    }

    _enterInner() {
        if (this._root || Main.overview.visible) return;
        const t0 = GLib.get_monotonic_time();
        const {x, y, width, height} = global.stage;
        this._root = new St.Widget({reactive: true, can_focus: true, x, y, width, height});
        this._addBackdrop(width, height);
        this._layer = new St.Widget({x: 0, y: 0, width, height});
        this._root.add_child(this._layer);
        Main.uiGroup.add_child(this._root);
        this._grab = Main.pushModal(this._root, {actionMode: Shell.ActionMode.SYSTEM_MODAL});   // 既定の NONE は、Super 単押しを含む全ショートカットを止める
        if (!this._grab) { this._leave(); return; }
        // モード中も Super の単押しだけは受け取る（もう一度押して抜けるため。ほかのショートカットは止まったまま）
        Main.wm.allowKeybinding('overlay-key', Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.SYSTEM_MODAL);
        this._root.grab_key_focus();
        this._root.connect('key-press-event', (_a, ev) => this._onKey(ev));

        this._addLabels();
        this._applyMonitor(true);
        this._cmd = new CommandLine({
            parent: this._root, helper: this._helper, getArea: () => this._mon,
            onRun: line => this._execLine(line, true),
            onClose: () => { if (this._root) this._root.grab_key_focus(); },
            onPreview: wid => this._preview(wid),
        });
        this._picker = new Picker({parent: this._root, getArea: () => this._mon});
        ensureApps(this);                      // 起動できるアプリの一覧（初回だけ尋ねる）
        this._helper.warm();                   // 補助プロセス（候補を作る Python）を前もって起こす。`:` を押すころには準備ができている
        this._data = null;
        this._forcedTop = new Map();            // タイルの番号 → 自分で手前にした層（重なり順が追いつくまで）
        this._pending = [];                    // 窓の並びが届くまでに押されたキー
        this._origin = global.display.focus_window;       // 入る前の窓（Esc で戻る）
        const {map, errors} = buildKeymap(this._defaultKeys, readText(GLib.build_filenamev([GLib.get_user_config_dir(), 'win', 'keys'])));
        this._engine = new KeyEngine(map);
        if (errors.length) this._notify(`キーの設定: ${errors[0]}`);

        const token = this._token = {};
        const ready = (data, cached) => {
            if (this._token !== token || !this._root) return;
            this._start(data);
            this.lastEnter = {cached, ms: (GLib.get_monotonic_time() - t0) / 1000};
        };
        if (this._cache && this._cache.sig === this._sig()) {
            ready(this._cache.data, true);            // 変わっていない: Python を起こさず、その場で描く
        } else {
            this._fetch().then(data => ready(data, false)).catch(e => {
                console.error(`win-mode: ${e.message}`);
                if (this._token === token) this._leave();
            });
        }
    }

    // 背景: GNOME の概要（Super）と同じく、壁紙を少し暗くして見せる（真っ黒にしない）。取れなければ、薄い暗幕にする。
    _addBackdrop(width, height) {
        this._bgManagers = [];
        try {
            for (let i = 0; i < Main.layoutManager.monitors.length; i++) {
                const m = Main.layoutManager.monitors[i];
                const mgr = new Background.BackgroundManager({container: this._root, monitorIndex: i, vignette: true});
                const a = mgr.backgroundActor;
                a.set_position(m.x, m.y);
                a.opacity = 0;
                a.ease({opacity: 255, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
                if (a.content) a.content.set({brightness: 0.55, vignette_sharpness: 0.5});
                this._bgManagers.push(mgr);
            }
        } catch (e) {
            console.error(`win-mode: 背景を壁紙にできません: ${e.message}`);
        }
        const dim = new St.Widget({style_class: this._bgManagers.length ? 'winmode-dim' : 'winmode-backdrop', x: 0, y: 0, width, height});
        this._root.add_child(dim);
    }

    _leave() {
        this._token = null;
        if (this._bgManagers) { this._bgManagers.forEach(m => m.destroy()); this._bgManagers = null; }
        if (this._msgId) { GLib.source_remove(this._msgId); this._msgId = 0; }
        if (!this._root) return;
        if (this._grab) Main.popModal(this._grab);
        Main.wm.allowKeybinding('overlay-key', Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
        this._root.destroy();
        this._root = null;
        this._cmd = null;
        this._picker = null;
        this._previewBox = null;
        this._pendingLabel = this._msgLabel = this._hint = null;       // root と一緒に壊れるので、参照も外す
        this._layer = null;
        this._grab = null;
        this._data = null;
    }

    // 基準のモニタの位置と大きさ（前面の窓のいるモニタ。なければ主のモニタ）
    _monitorRect() {
        const f = global.display.focus_window;
        let i = f ? f.get_monitor() : -1;
        if (i < 0) i = global.display.get_primary_monitor();
        const g = global.display.get_monitor_geometry(i);
        return {x: g.x, y: g.y, width: g.width, height: g.height, index: i};
    }

    // 窓の並びを出す基準のモニタ（前面の窓のいるモニタ。`win slots` と同じ）に、画面を合わせる。窓を別のモニタへ送ったあとの描き直しでも呼ぶ。
    //   - 窓の並び全体を、そのモニタの中心に向けて少し縮め、モニタの外は切る（左端の窓の影などが、隣のモニタにはみ出さない）
    //   - ヒントなどの文字は、そのモニタの左下に置く
    _applyMonitor(animate = false) {
        const mon = this._mon = this._monitorRect();
        const {width, height} = global.stage;
        this._layer.set_clip(mon.x, mon.y, mon.width, mon.height);
        this._layer.set_pivot_point((mon.x + mon.width / 2) / width, (mon.y + mon.height / 2) / height);
        if (animate) {
            this._layer.ease({scale_x: LAYER_SCALE, scale_y: LAYER_SCALE, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        } else {
            this._layer.remove_all_transitions();
            this._layer.set_scale(LAYER_SCALE, LAYER_SCALE);
        }
        this._hint.set_position(mon.x + 20, mon.y + mon.height - 40);
        this._msgLabel.set_position(mon.x + 20, mon.y + mon.height - 76);
        this._pendingLabel.set_position(mon.x + 20, mon.y + mon.height - 116);
    }

    _addLabels() {
        this._pendingLabel = new St.Label({style_class: 'winmode-pending', text: '', visible: false});
        this._msgLabel = new St.Label({style_class: 'winmode-msg', text: '', visible: false});
        this._hint = new St.Label({style_class: 'winmode-hint', text: HINT});
        for (const l of [this._pendingLabel, this._msgLabel, this._hint]) this._root.add_child(l);
    }

    _notify(text) {
        if (!this._msgLabel) return;
        this._msgLabel.text = text;
        this._msgLabel.visible = true;
        if (this._msgId) GLib.source_remove(this._msgId);
        this._msgId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
            this._msgId = 0;
            if (this._msgLabel) { this._msgLabel.text = ''; this._msgLabel.visible = false; }
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- キー入力 ----

    _onKey(ev) {
        try {
            return this._onKeyInner(ev);
        } catch (e) {
            console.error(`win-mode: ${e.message}\n${e.stack}`);
            this._leave();
            return Clutter.EVENT_STOP;
        }
    }

    _onKeyInner(ev) {
        if ((this._cmd && this._cmd.isOpen) || (this._picker && this._picker.isOpen)) return Clutter.EVENT_PROPAGATE;      // コマンドライン・選択部品の入力は、その入力欄が受け取る
        const name = keyName(ev);
        if (name === null) return Clutter.EVENT_STOP;
        if (this._data) this._feed(name);
        else this._pending.push(name);
        return Clutter.EVENT_STOP;           // モード中のキーは、すべてモードが受け取る
    }

    _feed(name) {
        for (const r of this._engine.feed(name)) {
            if (!this._root) return;
            if (r.type === 'none') this._notify(`割り当てがありません: ${r.keys}`);
            else if (r.type === 'run') this._runAction(r);
            else if (r.type === 'operate') this._operate(r);
        }
        if (this._pendingLabel) {
            this._pendingLabel.text = this._engine.label;
            this._pendingLabel.visible = !!this._engine.label;           // 空のときは隠す（暗い四角が残らないように）
        }
    }

    _runAction({action, count, reg}) {
        switch (action.verb) {
        case 'focus':
        case 'go': {
            const i = this._resolve(action, count);
            if (i >= 0 && i !== this._sel) this._select(i);
            break;
        }
        case 'exit': this._leave(); break;
        case 'cancel': { const o = this._origin; this._leave(); if (o) o.activate(global.get_current_time()); break; }
        case 'cmdline': this._cmd.open(action.args.length ? `${action.args.join(' ')} ` : ''); break;      // 引数があれば、入力欄に先に入れて開く（例: map S cmdline save）
        case 'undo': this._repeatRun('undo', count ?? 1); break;
        case 'win': this._execLine(action.args.join(' ')); break;
        case 'win!': this._execLine(action.args.join(' ')).then(res => { if (this._root && res && res.kind !== 'error') this._leave(); }); break;   // 実行して成功したら、すぐモードを抜ける
        case 'loop': this._repeatRun(action.args.join(' '), count ?? 1); break;
        case 'stack': this._stackStep(action.args[0] === 'prev' ? -1 : 1, count ?? 1); break;
        case 'desktop': this._desktop(action.args[0], count); break;
        case 'help': this._help(); break;
        case 'mark': if (action.args[0] === 'set') this._markSet(reg); else this._markJump(reg); break;
        default: this._notify(`知らない動作です: ${action.text ?? action.verb}`);
        }
    }

    _operate({action, count, motion, target}) {
        if (action.verb !== 'close') { this._notify(`知らない操作です: ${action.verb}`); return; }
        const i = target === 'current' ? this._sel : this._resolve(motion, count);
        if (i < 0 || !this._tiles[i]) { this._notify('その先に窓がありません'); return; }
        const a = this._actors.get(this._tiles[i].top);
        if (a) a.meta_window.delete(global.get_current_time());
        this._refreshSoon();
    }

    // デスクトップの切り替え。next は、回数があればその番号のデスクトップへ（3gt）。prev は回数ぶん戻る。切り替えたら、モードを抜ける。
    async _desktop(dir, count) {
        const token = this._token;
        const lines = dir === 'next' ? [`desktop ${count === null ? 'next' : count}`] : Array(count ?? 1).fill('desktop prev');
        for (const line of lines) {
            const res = await this._helper.request({op: 'run', line}).catch(e => ({kind: 'error', text: e.message}));
            if (res.kind === 'error') { this._notify(res.text.split('\n')[0]); return; }
        }
        if (this._token === token) this._leave();
    }

    // `?`: キー割り当ての一覧。分類つきで、キー・説明・動作のどれでも絞り込める
    _help() {
        const items = helpRows(this._engine.map).map(r => ({key: r.keys, label: r.text, desc: r.group, search: r.action}));
        this._picker.open({
            title: 'キー', placeholder: 'キー・説明で絞り込み（例: 閉じる、gt、layout）', items,
            rows: 14, hint: '↑↓ スクロール   文字で絞り込み   Esc 閉じる', onSelect: () => {},
        });
    }

    // ---- 命令の実行 ----
    // 実行は、常駐の補助プロセスの中で行う（Python を起こさないので、数〜数十ミリ秒）。選択の小窓を開く命令は、拡張の中の部品（flows.js）で行う。
    // 旧来の GTK の小窓を開く命令（GUI_COMMANDS）だけは、実行のあいだモードのキーの専有と画面を外す。

    // コマンドラインの Enter・`win ...` に結びつけたキーからの実行
    // leave: 成功したらモードを抜ける（: で打った命令は、窓を指定して実行するものがほとんどで、続けるより入り直すほうが手間が同じため）
    async _execLine(line, leave = false) {
        if (this._cmd && this._cmd.isOpen) this._cmd.close();
        let argv = [];
        try { argv = line.trim().split(/\s+/).filter(Boolean); } catch (_e) { /* 空 */ }
        if (argv[0] === 'win') argv = argv.slice(1);
        if (!argv.length) return null;
        if (routeNative(this, argv)) return null;
        if (GUI_COMMANDS.has(argv[0])) { await this._runSuspended(line); return null; }
        return this._runLine(line, leave);
    }

    // 補助プロセスで実行して、窓の並びを取り直し、出力や失敗があればコマンドラインを開く
    // quiet: 出力（show）を、コマンドラインに開かない（呼んだ側が通知で知らせる）
    async _runLine(line, leave = false, quiet = false) {
        const token = this._token;
        let res;
        try {
            res = await this._helper.request({op: 'run', line});
        } catch (e) {
            res = {kind: 'error', text: e.message};
        }
        if (this._token !== token || !this._root) return res;
        await this._refreshNow();
        if (this._token !== token || !this._root) return res;
        if (res.kind === 'done' && leave) { this._leave(); return res; }
        if (res.kind === 'show' && !quiet) this._cmd.open('', res.text, false);
        else if (res.kind === 'error') this._cmd.open(line, res.text.split('\n').slice(0, 6).join('\n'), true);
        return res;
    }

    // 旧来の GTK の小窓を開く命令用: 実行のあいだ、キーの専有と画面を外して、終わったら戻す
    async _runSuspended(line) {
        const token = this._token;
        Main.popModal(this._grab);
        this._grab = null;
        this._root.hide();
        let res;
        try {
            res = await this._helper.request({op: 'run', line});
        } catch (e) {
            res = {kind: 'error', text: e.message};
        }
        if (this._token !== token || !this._root) return;
        this._grab = Main.pushModal(this._root, {actionMode: Shell.ActionMode.SYSTEM_MODAL});
        this._root.show();
        this._root.grab_key_focus();
        await this._refreshNow();
        if (this._token !== token || !this._root) return;
        if (res.kind === 'show') this._cmd.open('', res.text, false);
        else if (res.kind === 'error') this._cmd.open(line, res.text.split('\n').slice(0, 6).join('\n'), true);
    }

    // 試験用: コマンドラインと選択部品の状態
    cmdState() { return this._cmd && this._cmd.isOpen ? this._cmd.debug() : null; }
    pickState() { return this._picker && this._picker.isOpen ? this._picker.debug() : null; }

    // 同じ命令を n 回、順に実行してから、窓の並びを取り直して描き直す
    async _repeatRun(line, n) {
        const token = this._token;
        for (let k = 0; k < n; k++) {
            const res = await this._helper.request({op: 'run', line}).catch(e => ({kind: 'error', text: e.message}));
            if (res.kind === 'error') { this._notify(res.text.split('\n')[0]); break; }
        }
        if (this._token === token) this._refreshSoon();
    }

    // 窓が閉じる・動くのを少し待って、並びを取り直して描き直す（窓の動きが落ち着くまでの、ごく短い待ち）
    _refreshSoon() {
        const token = this._token;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 90, () => {
            if (this._token === token && this._root) this._refreshNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refreshNow() {
        const token = this._token;
        this._cache = null;
        try {
            const data = await this._fetch();
            this._forcedTop = new Map();          // 取り直したので、重なり順は確かなものになった
            if (this._token === token && this._root) this._start(data, true);
        } catch (e) {
            this._notify(e.message.split('\n')[0]);
        }
    }

    // ---- スタック（重なった窓）の層の切り替え: Python を介さず、その場で ----

    // 選んでいるタイルの重なりで、いま手前の層から count 層ずらした層を手前に出す（層は ID の昇順で一巡）
    _stackStep(dir, count) {
        const tile = this._tiles[this._sel];
        if (!tile || tile.layers.length < 2) { this._notify('選んでいる窓に、重なりはありません'); return; }
        const layers = tile.layers, n = layers.length;
        const i = (layers.indexOf(tile.top) + dir * count % n + n) % n;
        this._goToWindow(layers[i]);
    }

    // 窓 id を前面に出し、そのタイルを選ぶ。並びの外の窓（最大化・別のモニタ）なら、前面に出してモードを抜ける。
    _goToWindow(id) {
        const a = this._actors && this._actors.get(id) || this._actorById().get(id);
        if (!a) { this._notify('その窓は、もうありません'); return; }
        const w = a.meta_window;
        const i = this._tiles.findIndex(t => t.layers.includes(id));
        w.activate(global.get_current_time());
        if (i < 0) { this._leave(); return; }
        this._forcedTop.set(this._tiles[i].index, id);
        this._draw({...this._data, focus: id});       // 窓の並びのデータはそのままに、手前の層・選択だけ取り直して描き直す（Python に聞かない）
    }

    // ---- 背後の画面でのプレビュー（選択部品・コマンドラインから） ----

    // タイルの位置（n 枚。active 番目を強調）を、実際の大きさで示す。型の選択（t）で使う。
    _previewTiles(rects, active) {
        this._clearPreview();
        const box = this._previewBox = new St.Widget({x: 0, y: 0});
        rects.forEach((r, i) => {
            const t = new St.Widget({style_class: 'winmode-tile' + (i === active ? ' active' : ''), x: r[0], y: r[1], width: r[2], height: r[3]});
            const num = new St.Label({style_class: 'winmode-tile-num', text: `${i + 1}`});
            t.add_child(num);
            box.add_child(t);
        });
        this._layer.add_child(box);
    }

    _clearPreview() {
        if (this._previewBox) { this._previewBox.destroy(); this._previewBox = null; }
    }

    // ---- 移動先の決め方 ----

    // 動作（focus か go）と回数から、移動先のタイルの添字を求める（選びはしない）。なければ -1。
    _resolve(action, count) {
        const tiles = this._tiles, n = tiles.length;
        if (!n) return -1;
        const arg = action.args[0];
        const byNumber = k => tiles.findIndex(t => t.index === k);
        if (action.verb === 'go') {
            if (/^\d+$/.test(arg)) return byNumber(Number(arg));
            if (count !== null) return byNumber(count);
            return arg === 'first' ? 0 : n - 1;
        }
        const steps = count ?? 1;
        if (['left', 'right', 'up', 'down'].includes(arg)) {
            if (this._sel < 0) return 0;
            let cur = this._sel;
            for (let s = 0; s < steps; s++) {
                const nx = this._neighbor(arg, cur);
                if (nx < 0) break;
                cur = nx;
            }
            return cur === this._sel ? -1 : cur;
        }
        if (arg === 'next' || arg === 'prev') {
            const base = this._sel < 0 ? (arg === 'next' ? -1 : 0) : this._sel;
            return (((base + (arg === 'next' ? steps : -steps)) % n) + n) % n;
        }
        if (arg === 'last') return this._lastWindowTile();
        return -1;
    }

    // from から見て、その向きにいちばん近いタイル。主な向きの距離 + 直交する向きのずれの 2 倍で比べる。
    _neighbor(dir, from) {
        const t = this._tiles;
        const c = r => [r[0] + r[2] / 2, r[1] + r[3] / 2];
        const [cx, cy] = c(t[from].rect);
        let best = -1, bestScore = Infinity;
        t.forEach((tile, i) => {
            if (i === from) return;
            const [x, y] = c(tile.rect);
            const dx = x - cx, dy = y - cy;
            const [along, across] = {right: [dx, dy], left: [-dx, dy], down: [dy, dx], up: [-dy, dx]}[dir];
            if (along <= 0) return;
            const score = along + 2 * Math.abs(across);
            if (score < bestScore) { best = i; bestScore = score; }
        });
        return best;
    }

    // 直前に使っていた窓（前面の窓の 1 つ前）のいるタイル
    _lastWindowTile() {
        const list = global.display.get_tab_list(Meta.TabList.NORMAL, global.workspace_manager.get_active_workspace());
        for (const w of list) {
            const i = this._tiles.findIndex(t => t.layers.includes(w.get_id()));
            if (i >= 0 && i !== this._sel) return i;
        }
        return -1;
    }

    // ---- 印（ma で付け、'a で飛ぶ） ----

    _marksPath() { return GLib.build_filenamev([GLib.get_user_state_dir(), 'win', 'marks.json']); }

    _marks() {
        try { return JSON.parse(readText(this._marksPath()) || '{}'); } catch (_e) { return {}; }
    }

    _markSet(name) {
        const tile = this._tiles[this._sel];
        const a = tile && this._actors.get(tile.top);
        if (!a) { this._notify('印を付ける窓が選ばれていません'); return; }
        const marks = this._marks();
        marks[name] = {id: a.meta_window.get_id(), cls: a.meta_window.get_wm_class() || ''};
        GLib.mkdir_with_parents(GLib.path_get_dirname(this._marksPath()), 0o755);
        Gio.File.new_for_path(this._marksPath()).replace_contents(JSON.stringify(marks, null, 1), null, false, Gio.FileCreateFlags.NONE, null);
        this._notify(`印 ${name} を付けました（${marks[name].cls}）`);
    }

    _markJump(name) {
        const m = this._marks()[name];
        if (!m) { this._notify(`印 ${name} はありません`); return; }
        // まず同じ窓。閉じていれば、同じクラスの窓のうち、最近使ったもの
        const list = global.display.get_tab_list(Meta.TabList.NORMAL, null);
        const win = list.find(w => w.get_id() === m.id) || list.find(w => m.cls && w.get_wm_class() === m.cls) || null;
        if (!win) { this._notify(`印 ${name} の窓（${m.cls}）が見つかりません`); return; }
        const i = this._tiles.findIndex(t => t.layers.includes(win.get_id()));
        if (i >= 0) {
            this._select(i, win);
            this._leave();                                     // 印で窓を指定して移ったので、すぐ抜ける
        } else {
            win.activate(global.get_current_time());           // 並びの外（最大化・別のモニタ）の窓: その窓へ移って抜ける
            this._leave();
        }
    }

    // ---- 描画 ----

    // i 番のタイルを選び、その窓（既定はタイルの一番上）を前面に出す。動かした時点で前面に出すので、Esc で戻れる。
    _select(i, win = null) {
        this._sel = i;
        const t = this._tiles[i];
        this._frameTo(i);
        const target = win || (this._actors.get(t.top) || {}).meta_window;
        if (target) target.activate(global.get_current_time());
    }

    // 枠を i 番のタイルに置く
    _frameTo(i) {
        const t = this._tiles[i];
        if (!t || !this._frame) return;
        const [fx, fy, fw, fh] = t.rect;
        const below = Math.min(t.layers.length - 1, MAX_PEEK);
        // 枠は窓の内側に描く（外側に描くと、モニタの端の窓で、モニタの外を切り取る処理に切られてしまう）
        this._frame.set_position(fx, fy);
        this._frame.set_size(fw * SHRINK + below * PEEK, fh * SHRINK + below * PEEK);
        this._frame.show();
    }

    // コマンドラインで窓を指す候補に合わせたとき、背後の画面で、その窓に枠を移す（null なら選んでいる窓へ戻す）
    _preview(wid) {
        if (!this._tiles) return;
        const i = wid === null ? this._sel : this._tiles.findIndex(t => t.layers.includes(wid));
        if (i >= 0) this._frameTo(i);
    }

    _actorById() {
        const m = new Map();
        for (const a of global.get_window_actors())
            m.set(a.meta_window.get_id(), a);
        return m;
    }

    // 窓 1 枚の複製を、(ox, oy) だけずらして置く。actor の位置（影を含む）を基準に、縮める。
    _clone(actor, ox, oy, scale) {
        const c = new Clutter.Clone({source: actor});
        c.set_pivot_point(0, 0);
        c.set_position(actor.x + ox, actor.y + oy);
        c.set_size(actor.width, actor.height);
        c.set_scale(scale, scale);
        this._layer.add_child(c);
        return c;
    }

    // 窓の並びを描き、初めの選択を決め、描くまでに押されたキーを順に処理する。redraw なら、描き直し（押されたキーはない）。
    _start(data, redraw = false) {
        const f = global.display.focus_window;
        if (redraw) this._applyMonitor();           // 窓を別のモニタへ送ったときなど、基準のモニタが変わることがある
        this._draw({...data, focus: f ? f.get_id() : data.focus});
        if (!redraw) {
            const keys = this._pending;
            this._pending = [];
            for (const k of keys) this._feed(k);
        }
    }

    _draw(data) {
        this._layer.destroy_all_children();
        this._data = data;
        this._actors = this._actorById();
        // 手前の層は、いまの重なり順（global.get_window_actors() は奥から手前の順）から求める。取っておいたデータの top は古いことがある。
        const z = new Map([...global.get_window_actors()].map((a, k) => [a.meta_window.get_id(), k]));
        this._tiles = data.tiles.map(t => {
            const alive = t.layers.filter(id => this._actors.has(id));
            // 窓を前面に出した直後は、重なり順がまだ追いついていない。自分で手前にした層は、取り直すまで、それを手前とする。
            const forced = this._forcedTop.get(t.index);
            const top = alive.includes(forced) ? forced
                : alive.reduce((best, id) => (best === null || z.get(id) > z.get(best) ? id : best), null);
            return {...t, layers: alive, top};
        }).filter(t => t.top !== null);
        this._previewBox = null;
        this._frame = new St.Widget({style_class: 'winmode-frame'});
        this._frame.hide();
        for (const tile of this._tiles) {
            const below = tile.layers.filter(id => id !== tile.top).slice(0, MAX_PEEK);
            // 下の層を先に（奥から）描く。奥ほど大きくずらす
            below.slice().reverse().forEach((id, i) => {
                const a = this._actors.get(id);
                const depth = below.length - i;
                if (a) this._clone(a, depth * PEEK, depth * PEEK, SHRINK);
            });
            this._clone(this._actors.get(tile.top), 0, 0, SHRINK);

            const [fx, fy] = tile.rect;
            const n = tile.layers.length;
            const badge = new St.Label({
                style_class: 'winmode-badge' + (n > 1 ? ' winmode-badge-stack' : ''),
                text: n > 1 ? `${tile.index} ×${n}` : `${tile.index}`,
            });
            badge.set_position(fx, fy >= 44 ? fy - 34 : fy + 8);           // 窓の左上の外側（上に余白がなければ内側）
            this._layer.add_child(badge);
        }
        this._layer.add_child(this._frame);

        // 初めの選択は、前面の窓のいるタイル（いなければ選ばない）
        this._sel = -1;
        const i0 = this._tiles.findIndex(t => t.layers.includes(data.focus));
        if (i0 >= 0) this._select(i0);
    }
}
