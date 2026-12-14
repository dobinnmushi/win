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
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {buildKeymap, helpRows, KeyEngine} from './keys.js';
import {CommandLine, Helper} from './cmdline.js';
import {Picker} from './picker.js';
import {runBareKeyShortcut} from './barekeys.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import {ensureApps, nativeFlow, quote, routeNative} from './flows.js';
import {assignHints, monitorInDirection, pickInDirection} from './positions.js';

const SHRINK = 0.95;       // 窓を縮める割合（左上を基準に縮める）
const LAYER_SCALE = 0.92;  // 画面全体を縮める割合（基準のモニタの中心に向けて。窓や影が、隣のモニタへはみ出さないように）
const PEEK = 14;           // スタックの下の層を、右下へずらす量（px）
const MAX_PEEK = 3;        // 覗かせる層の最大数（それ以上は枚数で示す）
const CHECK_SECONDS = 2;   // 窓の並びが変わっていないか確かめる間隔（変わっていれば、前もって取り直す）
const HINT = 'hjkl 移る  f 札で選ぶ  Tab 直前  3G 番号  dj 閉じる  m 最小化  M 最大化  t 配置  o 重ねる  / 検索  HL 送る  [ ] 層  Space モニタ  u 戻す  C-r やり直し  : コマンド  ? 一覧  Esc 戻る';
const CELL_PAD = 8;        // 重なり（スタック）の枠の内側の余白（px）
const CELL_GAP = 10;       // 重なりの中で、窓の複製どうしの間隔
const LABEL_H = 26;        // 窓の複製の上に出す名前の札の高さ
const SPREAD_MARGIN = {left: 40, right: 40, top: 70, bottom: 90};     // 並べ直して見せるとき、モニタの端に残す余白
const DIRECTIONS = ['left', 'right', 'up', 'down'];
// 窓の複製を 2 回クリックしたとみなす間隔（ミリ秒）。デスクトップの設定があればそれを使う
const doubleClickMs = () => { try { return Clutter.Settings.get_default().double_click_time || 400; } catch (_e) { return 400; } };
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
        this._settings = this.getSettings();
        // Super 単押しの乗っ取り（設定 takeover-super、既定はオフ）。設定を変えると、再ログインなしで切り替わる
        this._overlayId = 0;
        this._applyTakeover();
        this._takeId = this._settings.connect('changed::takeover-super', () => this._applyTakeover());
        // モードの外で効くキー（設定 shortcuts の「キー → win の命令」の表）。表が変わると、再ログインなしで登録し直す
        this._grabs = new Map();
        this._accelId = global.display.connect('accelerator-activated', (_d, action) => {
            const cmd = this._grabs.get(action);
            if (cmd) this._runShortcut(cmd);
        });
        this._grabShortcuts();
        this._shortcutsId = this._settings.connect('changed::shortcuts', () => this._grabShortcuts());
        this._defaultKeys = readText(GLib.build_filenamev([this.path, 'default-keys']));
        this._cache = null;
        this._helper = new Helper();
        // Super+h など、win を通らない最小化も、u（win undo）で戻せるよう記録する
        this._minId = global.window_manager.connect('minimize', (_wm, actor) => this._recordMinimize(actor.meta_window));
        // 窓の並びを前もって取っておく。起動の少しあとに 1 回、以後は変わったときだけ（変化の検出は JS だけで軽い）
        this._warmId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => { this._warmId = 0; this._check(); return GLib.SOURCE_REMOVE; });
        this._checkId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CHECK_SECONDS, () => { this._check(); return GLib.SOURCE_CONTINUE; });
    }

    disable() {
        for (const id of [this._warmId, this._checkId]) if (id) GLib.source_remove(id);
        this._warmId = this._checkId = 0;
        if (this._minId) { global.window_manager.disconnect(this._minId); this._minId = 0; }
        this._ungrabShortcuts();
        global.display.disconnect(this._accelId);
        this._settings.disconnect(this._shortcutsId);
        this._settings.disconnect(this._takeId);
        this._takeover(false);
        this._settings = null;
        this._leave();
        this._helper.stop();
        this._helper = null;
    }

    // 標準の「Super 単押しでアクティビティ画面」の処理を、信号のハンドラごと止めて、こちらを呼ぶ（Pop Shell 系の Super Key 拡張と同じ考え方）。
    // 止めるのは、いま繋がっているハンドラだけ（signal_handler_find は先頭の 1 つしか返さないので、ID 一致の全部を止める）。
    _applyTakeover() { this._takeover(this._settings.get_boolean('takeover-super')); }

    _takeover(on) {
        if (on && !this._overlayId) {
            GObject.signal_handlers_block_matched(global.display, {signalId: 'overlay-key'});
            this._overlayId = global.display.connect('overlay-key', () => this._toggle());
        } else if (!on && this._overlayId) {
            global.display.disconnect(this._overlayId);
            this._overlayId = 0;
            GObject.signal_handlers_unblock_matched(global.display, {signalId: 'overlay-key'});
        }
    }

    // ---- モードの外で効くキー ----

    _grabShortcuts() {
        this._ungrabShortcuts();
        for (const [accel, cmd] of this._settings.get_value('shortcuts').deepUnpack()) {
            const action = global.display.grab_accelerator(accel, Meta.KeyBindingFlags.NONE);
            if (action === Meta.KeyBindingAction.NONE) {          // 形式の誤りか、ほかがすでに使っている
                console.warn(`win-mode: キー ${accel} を登録できません（${cmd}）`);
                continue;
            }
            Main.wm.allowKeybinding(Meta.external_binding_name_for_action(action), Shell.ActionMode.NORMAL);
            this._grabs.set(action, cmd);
        }
    }

    _ungrabShortcuts() {
        for (const action of this._grabs.keys()) {
            global.display.ungrab_accelerator(action);
            Main.wm.allowKeybinding(Meta.external_binding_name_for_action(action), Shell.ActionMode.NONE);
        }
        this._grabs.clear();
    }

    // キーに付いた win の命令を実行する。モードの操作は拡張の中で、小窓を開く命令は win を起動して（GNOME のショートカットと同じ）、
    // ほかは常駐の補助プロセスで実行する（win の起動を待たない）。
    _runShortcut(cmd) {
        let argv;
        try { [, argv] = GLib.shell_parse_argv(cmd); } catch (e) { console.error(`win-mode: ${cmd}: ${e.message}`); return; }
        if (argv[0] !== 'win' || argv.length < 2) { console.error(`win-mode: win の命令ではありません: ${cmd}`); return; }
        const args = argv.slice(1);
        if (args[0] === 'mode') {
            if (args[1] === ':') { this._enter(); if (this._cmd) this._cmd.open(''); } else this._toggle();
            return;
        }
        if (this._root) return;
        if (GUI_COMMANDS.has(args[0]) || nativeFlow(args)) {
            try {
                const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
                launcher.setenv('WIN_VIA', 'key', true);          // 使用の記録で「キー経由」に数える
                launcher.spawnv([GLib.getenv('WIN_BIN') || 'win', ...args]);
            } catch (e) {
                console.error(`win-mode: ${cmd}: ${e.message}`);
            }
            return;
        }
        this._helper.request({op: 'run', line: cmd, via: 'key'}).then(r => {
            if (r.kind === 'error') console.error(`win-mode: ${cmd}: ${r.text}`);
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
        return `${parts.sort().join('|')}|mon=${f ? f.get_monitor() : -1}|ov=${this._monOverride ?? ''}`;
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

    // ---- 最小化の記録（Super+h など、win を通らない最小化を、win undo で戻せるようにする） ----

    _undoPath() {
        return GLib.getenv('WIN_UNDO') || GLib.build_filenamev([GLib.get_user_state_dir(), 'win', 'undo.json']);
    }

    _recordMinimize(win) {
        const id = win.get_id(), r = win.get_frame_rect();
        const entry = {
            t: Math.floor(Date.now() / 1000), what: 'min',
            windows: [{id, rect: [r.x, r.y, r.width, r.height], min: false, max: win.is_maximized(), ws: win.get_workspace()?.index() ?? 0}],
            z: [id], focus: id,
        };
        // win 自身の最小化（印が付く。記録は win が行う）は除く。印は最小化の直前に書かれるので、少し待ってから見る
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            const mark = readText(GLib.build_filenamev([GLib.path_get_dirname(this._undoPath()), 'minimize-by-win'])).trim().split(/\s+/);
            if (Number(mark[0]) === id && Date.now() / 1000 - Number(mark[1]) < 3) return GLib.SOURCE_REMOVE;
            try {
                let data = [];
                try { data = JSON.parse(readText(this._undoPath()) || '[]'); } catch (_e) { data = []; }
                if (!Array.isArray(data)) data = [];
                data.push(entry);
                GLib.mkdir_with_parents(GLib.path_get_dirname(this._undoPath()), 0o755);
                Gio.File.new_for_path(this._undoPath()).replace_contents(JSON.stringify(data.slice(-10)), null, false, Gio.FileCreateFlags.NONE, null);
                const redo = this._undoPath().replace(/\.json$/, '-redo.json');
                try { Gio.File.new_for_path(redo).delete(null); } catch (_e) { /* なければ何もしない */ }
            } catch (e) {
                console.error(`win-mode: 最小化の記録に失敗: ${e.message}`);
            }
            return GLib.SOURCE_REMOVE;
        });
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
        if (this._overlayId) Main.wm.allowKeybinding('overlay-key', Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.SYSTEM_MODAL);
        this._root.grab_key_focus();
        this._root.connect('key-press-event', (_a, ev) => this._onKey(ev));

        this._monOverride = null;                 // 基準のモニタは、はじめは前面の窓のいるモニタ（Space で切り替える）
        this._helper.request({op: 'monitor'}).catch(() => {});           // 補助プロセスの固定も外す（前回の持ち越しをしない）
        this._helper.request({op: 'monitors'}).then(r => { this._monInfo = r.monitors; if (this._root) this._updateChip(); }).catch(() => {});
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
        // 基準でないモニタを、さらに暗くする（どのモニタに効いているかを、ひと目で分かるように）
        this._shades = Main.layoutManager.monitors.map(m => {
            const sh = new St.Widget({style_class: 'winmode-shade', x: m.x, y: m.y, width: m.width, height: m.height, visible: false});
            this._root.add_child(sh);
            return sh;
        });
    }

    _leave() {
        this._token = null;
        this._hints = null;                // 札の部品は root と一緒に壊れる
        this._enterFrom = null;
        this._lastClick = null;
        if (this._monOverride !== null && this._monOverride !== undefined) { this._monOverride = null; this._helper?.request({op: 'monitor'}).catch(() => {}); }
        this._shades = null;
        this._monChip = this._emptyLabel = null;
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

    // 基準のモニタの位置と大きさ（Space で選んだモニタ。選んでいなければ、前面の窓のいるモニタ。なければ主のモニタ）
    _monitorRect() {
        const n = global.display.get_n_monitors();
        let i = this._monOverride ?? -1;
        if (i < 0 || i >= n) {
            const f = global.display.focus_window;
            i = f ? f.get_monitor() : -1;
        }
        if (i < 0) i = global.display.get_primary_monitor();
        const g = global.display.get_monitor_geometry(i);
        return {x: g.x, y: g.y, width: g.width, height: g.height, index: i};
    }

    // 窓の並びを出す基準のモニタに、画面を合わせる。窓を別のモニタへ送ったあとの描き直しでも呼ぶ。
    //   - 窓の並び全体を、そのモニタの中心に向けて少し縮め、モニタの外は切る（左端の窓の影などが、隣のモニタにはみ出さない）
    //   - ヒントなどの文字は、そのモニタの左下に置く
    //   - 基準でないモニタは暗くし、基準のモニタの上に「モニタ N/M 名前」の札を出す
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
        (this._shades || []).forEach((sh, k) => { sh.visible = Main.layoutManager.monitors.length > 1 && k !== mon.index; });
        this._updateChip();
    }

    // 左から右の順（同じなら上から下）に並べた、モニタの添字
    _monitorOrder() {
        const geo = i => global.display.get_monitor_geometry(i);
        return [...Array(global.display.get_n_monitors()).keys()].sort((a, b) => geo(a).x - geo(b).x || geo(a).y - geo(b).y);
    }

    _updateChip() {
        if (!this._monChip || !this._mon) return;
        const order = this._monitorOrder();
        if (order.length < 2) { this._monChip.visible = false; return; }
        const g = global.display.get_monitor_geometry(this._mon.index);
        const info = (this._monInfo || []).find(m => m.rect[0] === g.x && m.rect[1] === g.y);
        this._monChip.text = `対象モニタ ${order.indexOf(this._mon.index) + 1}/${order.length}${info ? `  ${info.name}` : ''}    Space で切り替え`;
        this._monChip.visible = true;
        const [, w] = this._monChip.get_preferred_width(-1);
        this._monChip.set_position(Math.round(this._mon.x + (this._mon.width - w) / 2), this._mon.y + 14);
    }

    // Space: 基準のモニタを、次（前）のモニタへ。そのモニタにある窓のうち、いちばん最近使った窓を選ぶ（窓がなければ、何も選ばない）
    async _switchMonitor(dir) {
        const order = this._monitorOrder();
        if (order.length < 2) { this._notify('モニタは 1 枚だけです'); return; }
        const token = this._token;
        const cur = order.indexOf(this._mon.index);
        this._monOverride = order[(cur + dir + order.length) % order.length];
        const g = global.display.get_monitor_geometry(this._monOverride);
        try { await this._helper.request({op: 'monitor', x: g.x, y: g.y}); } catch (e) { this._notify(e.message.split('\n')[0]); return; }
        if (this._token !== token || !this._root) return;
        this._pickRecent = true;
        await this._refreshNow();
    }

    // 基準のモニタを、前面の窓のいるモニタに戻す（窓を別のモニタへ送ったあと）
    _followFocus() {
        if (this._monOverride === null || this._monOverride === undefined) return;
        this._monOverride = null;
        this._helper.request({op: 'monitor'}).catch(() => {});
    }

    _addLabels() {
        this._pendingLabel = new St.Label({style_class: 'winmode-pending', text: '', visible: false});
        this._msgLabel = new St.Label({style_class: 'winmode-msg', text: '', visible: false});
        this._hint = new St.Label({style_class: 'winmode-hint', text: HINT});
        this._monChip = new St.Label({style_class: 'winmode-monchip', text: '', visible: false});
        this._emptyLabel = new St.Label({style_class: 'winmode-empty', text: '', visible: false});
        for (const l of [this._pendingLabel, this._msgLabel, this._hint, this._monChip, this._emptyLabel]) this._root.add_child(l);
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
        if (runBareKeyShortcut(ev.get_key_symbol())) return Clutter.EVENT_STOP;      // 変換・無変換など（モード中は GNOME のショートカットが止まるので、ここで実行する）
        const name = keyName(ev);
        if (name === null) return Clutter.EVENT_STOP;
        if (this._hints) { this._hintKey(name); return Clutter.EVENT_STOP; }      // 札の文字を打っているところ（f のあと）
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
        if (this._pendingLabel && !this._hints) {                     // 札を出しているあいだは、札の案内を残す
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
            else if (i < 0 && action.verb === 'focus' && DIRECTIONS.includes(action.args[0])) this._crossMonitor(action.args[0]);   // 端で hjkl: その向きのモニタへ
            break;
        }
        case 'hint':          // f: 札の窓へ移ってモードを抜ける。F（hint stay）: 選んでモードに残る
            this._startHints(it => { this._goToWindow(it.id); if (action.args[0] !== 'stay' && this._root) this._leave(); });
            break;
        case 'exit': this._leave(); break;
        case 'cancel': { const o = this._origin; this._leave(); if (o) o.activate(global.get_current_time()); break; }
        case 'cmdline': this._cmd.open(action.args.length ? `${action.args.join(' ')} ` : ''); break;      // 引数があれば、入力欄に先に入れて開く（例: map S cmdline save）
        case 'undo': this._repeatRun('undo', count ?? 1); break;
        case 'redo': this._repeatRun('redo', count ?? 1); break;
        case 'monitor': this._switchMonitor(action.args[0] === 'prev' ? -1 : 1); break;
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
        if (motion && motion.verb === 'hint') {              // df: 札で選んだ窓に作用する
            this._startHints(it => this._applyOperator(action, it.id));
            return;
        }
        const i = target === 'current' ? this._sel : this._resolve(motion, count);
        if (i < 0 || !this._tiles[i]) { this._notify('その先に窓がありません'); return; }
        this._applyOperator(action, this._tiles[i].top);
    }

    // 操作を、窓 id に行う（いまは close だけ）
    _applyOperator(action, id) {
        if (action.verb !== 'close') { this._notify(`知らない操作です: ${action.verb}`); return; }
        const a = this._actors && this._actors.get(id);
        if (a) a.meta_window.delete(global.get_current_time());
        this._refreshSoon(1200);
    }

    // ---- 札（f）: 窓ごとに 1 文字の札を出し、その文字で窓を選ぶ（§15） ----
    // 札の文字は、窓の画面上の位置に近いキーボード上のキー（positions.js の assignHints）。重なりの中の窓にも、それぞれ札が付く。

    _startHints(onPick) {
        this._endHints();
        const items = [];
        (this._tiles || []).forEach((tile, ti) => {
            for (const id of tile.layers) {
                const th = tile.thumbs.get(id);
                if (th) items.push({ti, id, th});
            }
        });
        if (!items.length) { this._notify('札を付ける窓がありません'); return; }
        const m = this._mon;
        const labels = assignHints(items.map(({th}) => [(th.x + th.w / 2 - m.x) / m.width, (th.y + th.h / 2 - m.y) / m.height]));
        items.forEach((it, k) => {
            it.label = labels[k];
            const a = it.actor = new St.Label({style_class: 'winmode-hintkey', text: it.label.toUpperCase(), reactive: true});
            a.connect('button-release-event', (_a, ev) => this._onThumbClick(it.id, ev));
            this._layer.add_child(a);
            const [, w] = a.get_preferred_width(-1), [, h] = a.get_preferred_height(-1);
            a.set_position(Math.round(it.th.x + (it.th.w - w) / 2), Math.round(it.th.y + (it.th.h - h) / 2));
        });
        this._hints = {items, typed: '', onPick};
        this._showHintState();
    }

    _showHintState() {
        const h = this._hints;
        if (!h) return;
        for (const it of h.items) {
            const on = it.label.startsWith(h.typed);
            it.actor.visible = on;
            it.actor.text = (h.typed ? it.label.slice(h.typed.length) : it.label).toUpperCase();
        }
        if (this._pendingLabel) {
            this._pendingLabel.text = `札の文字${h.typed ? `: ${h.typed}` : ''}   （Esc で取り消し）`;
            this._pendingLabel.visible = true;
        }
    }

    _endHints() {
        const h = this._hints;
        this._hints = null;
        if (h) for (const it of h.items) it.actor.destroy();
        if (this._pendingLabel) { this._pendingLabel.text = ''; this._pendingLabel.visible = false; }
    }

    // 札を打っているあいだのキー。Esc で取り消し、BackSpace で 1 文字戻す。当たる札が 1 つに決まったら、その窓を選ぶ。
    _hintKey(name) {
        const h = this._hints;
        if (name === 'Escape') { this._endHints(); return; }
        if (name === 'BackSpace') { h.typed = h.typed.slice(0, -1); this._showHintState(); return; }
        if (name.length !== 1) return;
        const typed = h.typed + name.toLowerCase();
        const match = h.items.filter(it => it.label.startsWith(typed));
        if (!match.length) { this._notify(`札 ${typed.toUpperCase()} はありません`); return; }
        if (match.length === 1 && match[0].label === typed) {
            this._endHints();
            h.onPick(match[0]);
            return;
        }
        h.typed = typed;
        this._showHintState();
    }

    // ---- マウス: 窓の複製をクリックで選ぶ（キーの割り当てを覚えなくても、位置で選べるように） ----
    //   1 回: その窓を選ぶ（モードに残る。F と同じ）  2 回: 選んでモードを抜ける（Enter と同じ）
    //   札を出しているとき（f・df のあと）: 札を打つ代わりに、その窓を選ぶ
    //   操作を待っているとき（d のあと）: その窓に操作する（d のあとにクリックで、その窓を閉じる）
    _onThumbClick(id, ev) {
        if (ev.get_button() !== Clutter.BUTTON_PRIMARY || !this._root) return Clutter.EVENT_PROPAGATE;
        if (this._hints) {
            const h = this._hints, it = h.items.find(x => x.id === id);
            this._endHints();
            if (it) h.onPick(it);
            return Clutter.EVENT_STOP;
        }
        const op = this._engine.takeOperator();
        if (op) {
            if (this._pendingLabel) this._pendingLabel.visible = false;
            this._applyOperator(op.action, id);
            return Clutter.EVENT_STOP;
        }
        this._engine.reset();
        if (this._pendingLabel) this._pendingLabel.visible = false;
        const now = GLib.get_monotonic_time() / 1000;
        const dbl = this._lastClick && this._lastClick.id === id && now - this._lastClick.t < doubleClickMs();
        this._lastClick = dbl ? null : {id, t: now};
        this._goToWindow(id);
        if (dbl && this._root) this._leave();
        return Clutter.EVENT_STOP;
    }

    // ---- hjkl でモニタの端を越える: その向きのモニタを対象にし、来た窓と縦（横）の範囲が重なる、入り口に近い窓を選ぶ ----
    async _crossMonitor(dir) {
        const n = global.display.get_n_monitors();
        if (n < 2 || !this._mon) return;
        const geoms = [...Array(n).keys()].map(i => global.display.get_monitor_geometry(i));
        const idx = monitorInDirection(geoms, this._mon.index, dir);
        if (idx < 0) return;
        const tile = this._tiles && this._tiles[this._sel];
        const m = this._mon;
        const from = tile ? tile.real : [m.x + m.width / 2, m.y + m.height / 2, 1, 1];
        const token = this._token;
        this._monOverride = idx;
        const g = geoms[idx];
        try { await this._helper.request({op: 'monitor', x: g.x, y: g.y}); } catch (e) { this._notify(e.message.split('\n')[0]); return; }
        if (this._token !== token || !this._root) return;
        this._enterFrom = {rect: from, dir};
        await this._refreshNow();
    }

    // タイルの添字 → 最近使った順（0 がいちばん最近）。hjkl で同じ近さの窓が複数あるとき、最近使った窓を選ぶため
    _mruRank() {
        const rank = new Map();
        global.display.get_tab_list(Meta.TabList.NORMAL, global.workspace_manager.get_active_workspace()).forEach((w, k) => {
            const i = this._tiles.findIndex(t => t.layers.includes(w.get_id()));
            if (i >= 0 && !rank.has(i)) rank.set(i, k);
        });
        return rank;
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
        const stopWatch = this._watchWhileBusy();
        try {
            res = await this._helper.request({op: 'run', line});
        } catch (e) {
            res = {kind: 'error', text: e.message};
        } finally {
            stopWatch();
        }
        if (this._token !== token || !this._root) return res;
        if (/^(win\s+)?send\b/.test(line.trim())) this._followFocus();       // 窓を送ったら、基準のモニタも、窓に付いていく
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
        const stopWatch = this._watchWhileBusy();
        try {
            for (let k = 0; k < n; k++) {
                const res = await this._helper.request({op: 'run', line}).catch(e => ({kind: 'error', text: e.message}));
                if (res.kind === 'error') { this._notify(res.text.split('\n')[0]); break; }
            }
        } finally {
            stopWatch();
        }
        if (this._token === token) await this._refreshNow();
    }

    // 命令の実行中（窓を置くのに 1 秒近くかかることがある）、窓が動いて落ち着くたびに、並びを取り直して描き直す。
    // 命令が終わるのを待たずに、結果が画面に出る。返り値は、見張りをやめる関数。
    _watchWhileBusy() {
        const token = this._token;
        let last = this._sig(), still = 0, stopped = false;
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            if (stopped || this._token !== token || !this._root) return GLib.SOURCE_REMOVE;
            const now = this._sig();
            if (now !== last) { last = now; still = 0; return GLib.SOURCE_CONTINUE; }
            still += 50;
            if (still === 100 && (!this._cache || this._cache.sig !== now) && !this._fetching) this._refreshNow();
            return GLib.SOURCE_CONTINUE;
        });
        return () => { stopped = true; GLib.source_remove(id); };
    }

    // 窓が閉じる・動くのを待って、並びを取り直して描き直す。窓の位置などが変わって 60 ミリ秒落ち着いたら、すぐ取り直す（変わらなければ maxMs で取り直す）
    _refreshSoon(maxMs = 600) {
        const token = this._token;
        const base = this._cache ? this._cache.sig : null;
        let last = this._sig(), still = 0, t = 0;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
            if (this._token !== token || !this._root) return GLib.SOURCE_REMOVE;
            t += 30;
            const now = this._sig();
            if (now !== last) { last = now; still = 0; } else still += 30;
            if ((now !== base && still >= 60) || t >= maxMs) { this._refreshNow(); return GLib.SOURCE_REMOVE; }
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _refreshNow(depth = 0) {
        const token = this._token;
        this._cache = null;
        try {
            const data = await this._fetch();
            this._forcedTop = new Map();          // 取り直したので、重なり順は確かなものになった
            if (this._token === token && this._root) this._start(data, true);
            // 取っているあいだに、また窓が動いていたら、もう 1 回（無限には繰り返さない）
            if (this._token === token && this._root && depth < 2 && this._cache && this._cache.sig !== this._sig()) await this._refreshNow(depth + 1);
        } catch (e) {
            this._notify(e.message.split('\n')[0]);
        }
    }

    // ---- スタック（重なった窓）の層の切り替え: Python を介さず、その場で ----

    // 選んでいるタイルの重なりで、いま手前の層から count 層ずらした層を手前に出す（層は ID の昇順で一巡）。
    // 窓の複製は重なりの中に並べて出してあるので、描き直さず、枠を移して窓を前面に出すだけ（Python も呼ばない）。
    _stackStep(dir, count) {
        const tile = this._tiles[this._sel];
        if (!tile || tile.layers.length < 2) { this._notify('選んでいる窓に、重なりはありません'); return; }
        const layers = tile.layers, n = layers.length;
        const i = (((layers.indexOf(tile.top) + dir * count) % n) + n) % n;
        this._goToWindow(layers[i]);
    }

    // 窓 id を前面に出し、そのタイルを選ぶ。並びの外の窓（別のモニタなど）なら、前面に出してモードを抜ける。
    _goToWindow(id) {
        const a = this._actors && this._actors.get(id) || this._actorById().get(id);
        if (!a) { this._notify('その窓は、もうありません'); return; }
        const w = a.meta_window;
        const i = this._tiles.findIndex(t => t.layers.includes(id));
        w.activate(global.get_current_time());
        if (i < 0) { this._leave(); return; }
        this._tiles[i].top = id;
        this._forcedTop.set(this._tiles[i].index, id);       // 重なり順が追いつくまで、これを手前とみなす
        this._sel = i;
        this._frameTo(i);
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
        if (DIRECTIONS.includes(arg)) {
            if (this._sel < 0) return 0;
            let cur = this._sel;
            const rects = tiles.map(t => t.rect), rank = this._mruRank();
            for (let s = 0; s < steps; s++) {
                const nx = pickInDirection(rects[cur], rects, arg, {skip: cur, rank});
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

    // 枠を i 番のタイルの、手前の層（選んでいる窓）の複製に置く
    _frameTo(i) {
        const t = this._tiles[i];
        if (!t || !this._frame) return;
        const th = t.thumbs.get(t.top);
        if (!th) return;
        // 枠は窓の内側に描く（外側に描くと、モニタの端の窓で、モニタの外を切り取る処理に切られてしまう）
        this._frame.set_position(th.x, th.y);
        this._frame.set_size(th.w, th.h);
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

    // 窓の複製を、枠 fr（窓の外枠）が th（x, y, w, h, s=倍率）に収まるように置く。actor の位置（影を含む）を基準に、縮める。
    _clone(actor, fr, th) {
        const c = new Clutter.Clone({source: actor, reactive: true});           // クリックで選べるように（_onThumbClick）
        const id = actor.meta_window.get_id();
        c.connect('button-release-event', (_a, ev) => this._onThumbClick(id, ev));
        c.set_pivot_point(0, 0);
        c.set_position(th.x + th.s * (actor.x - fr.x), th.y + th.s * (actor.y - fr.y));
        c.set_size(actor.width, actor.height);
        c.set_scale(th.s, th.s);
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
            for (const k of keys) {
                if (this._hints) this._hintKey(k);         // f のあとに打った札の文字（描く前に打たれたもの）
                else this._feed(k);
            }
        }
    }

    // 2 つの枠 a・b（[x, y, w, h]）が、小さいほうの 4% 以上重なっているか
    _overlaps(a, b) {
        const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
        const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
        return w > 0 && h > 0 && w * h > 0.04 * Math.min(a[2] * a[3], b[2] * b[3]);
    }

    // 各タイルの置き場所（cell）を決める。窓が互いに重なっていなければ、窓のある位置のまま。
    // 部分的に重なった窓があるときは、上の窓しか見えなくなってしまうので、モニタ全体に並べ直して、全部が見えるようにする（重なり＝スタックの中身は、そのまま保つ）。
    // 返り値は、並べ直したか。
    _layoutCells(tiles) {
        const spread = tiles.some((a, i) => tiles.some((b, j) => j > i && this._overlaps(a.real, b.real)));
        if (!spread) {
            for (const t of tiles) t.cell = {x: t.real[0], y: t.real[1], w: t.real[2], h: t.real[3]};
            return false;
        }
        const m = this._mon, n = tiles.length;
        const R = {x: m.x + SPREAD_MARGIN.left, y: m.y + SPREAD_MARGIN.top, w: m.width - SPREAD_MARGIN.left - SPREAD_MARGIN.right, h: m.height - SPREAD_MARGIN.top - SPREAD_MARGIN.bottom};
        const cols = Math.max(1, Math.min(n, Math.round(Math.sqrt(n * R.w / R.h))));
        const rows = Math.ceil(n / cols);
        // 元の位置の読み順（上の段から、左から右）で、行ごとに分けて並べる
        const byY = [...tiles].sort((a, b) => (a.real[1] + a.real[3] / 2) - (b.real[1] + b.real[3] / 2));
        const order = [];
        for (let r = 0; r < rows; r++)
            order.push(...byY.slice(r * cols, (r + 1) * cols).sort((a, b) => (a.real[0] + a.real[2] / 2) - (b.real[0] + b.real[2] / 2)));
        const gap = 24, cw = (R.w - gap * (cols - 1)) / cols, ch = (R.h - gap * (rows - 1)) / rows;
        order.forEach((t, k) => {
            const c = k % cols, r = Math.floor(k / cols);
            t.cell = {x: R.x + c * (cw + gap), y: R.y + r * (ch + gap), w: cw, h: ch};
        });
        return true;
    }

    // タイルの中の窓の複製の置き場所（thumbs: 窓 ID → {x, y, w, h, s}）と、名前の札を出すか。
    //   窓が 1 枚で、並べ直していないなら、窓のある位置のまま少しだけ縮める。
    //   重なりでは、枠の中に全部の窓を並べる（いちばん大きく見える並べ方を選ぶ）。
    _layoutThumbs(tile, spread) {
        const {cell} = tile, ids = tile.layers, n = ids.length;
        const fr = new Map(ids.map(id => [id, this._actors.get(id).meta_window.get_frame_rect()]));
        tile.thumbs = new Map();
        tile.labels = n > 1 || spread;
        if (!tile.labels) {
            tile.thumbs.set(ids[0], {x: cell.x, y: cell.y, w: cell.w * SHRINK, h: cell.h * SHRINK, s: SHRINK});
            return;
        }
        const top = spread ? 36 : 0;             // 並べ直したときは、番号の札を枠の中の上に出す
        const inner = {x: cell.x + CELL_PAD, y: cell.y + CELL_PAD + top, w: cell.w - 2 * CELL_PAD, h: cell.h - 2 * CELL_PAD - top};
        let best = null;
        for (let c = 1; c <= n; c++) {
            const rows = Math.ceil(n / c);
            const sw = (inner.w - CELL_GAP * (c - 1)) / c, sh = (inner.h - CELL_GAP * (rows - 1)) / rows;
            const s = Math.min(...ids.map(id => Math.min(sw / fr.get(id).width, (sh - LABEL_H) / fr.get(id).height, 1)));
            if (!best || s > best.s) best = {c, rows, sw, sh, s};
        }
        ids.forEach((id, k) => {
            const col = k % best.c, row = Math.floor(k / best.c), f = fr.get(id);
            const s = Math.min(best.sw / f.width, (best.sh - LABEL_H) / f.height, 1);
            const w = f.width * s, h = f.height * s;
            tile.thumbs.set(id, {x: inner.x + col * (best.sw + CELL_GAP) + (best.sw - w) / 2, y: inner.y + row * (best.sh + CELL_GAP) + LABEL_H, w, h, s});
        });
    }

    _draw(data) {
        if (this._hints) this._hints = null;              // 札は描き直しで消える（窓が動いたら、札を打ち直す）
        if (this._pendingLabel && !this._engine?.active) this._pendingLabel.visible = false;
        this._layer.destroy_all_children();
        this._data = data;
        this._actors = this._actorById();
        // 手前の層は、いまの重なり順（global.get_window_actors() は奥から手前の順）から求める。取っておいたデータの top は古いことがある。
        const z = new Map([...global.get_window_actors()].map((a, k) => [a.meta_window.get_id(), k]));
        this._tiles = [...data.tiles, ...(data.extras || [])].map(t => {
            const alive = t.layers.filter(id => this._actors.has(id));
            // 窓を前面に出した直後は、重なり順がまだ追いついていない。自分で手前にした層は、取り直すまで、それを手前とする。
            const forced = this._forcedTop.get(t.index);
            const top = alive.includes(forced) ? forced
                : alive.reduce((best, id) => (best === null || z.get(id) > z.get(best) ? id : best), null);
            return {...t, layers: alive, top, real: t.rect};
        }).filter(t => t.top !== null);
        this._previewBox = null;
        const spread = this._layoutCells(this._tiles);
        for (const t of this._tiles) { t.rect = [t.cell.x, t.cell.y, t.cell.w, t.cell.h]; this._layoutThumbs(t, spread); }
        this._frame = new St.Widget({style_class: 'winmode-frame'});
        this._frame.hide();
        for (const tile of this._tiles) {
            const n = tile.layers.length, {cell} = tile;
            if (tile.labels) {                                                     // 重なり・並べ直しでは、窓のまとまりを枠で示す
                const box = new St.Widget({style_class: 'winmode-cell', x: cell.x, y: cell.y, width: cell.w, height: cell.h});
                this._layer.add_child(box);
            }
            for (const id of tile.layers) {
                const a = this._actors.get(id), th = tile.thumbs.get(id);
                this._clone(a, a.meta_window.get_frame_rect(), th);
                if (!tile.labels) continue;
                const mw = a.meta_window;
                const name = (mw.get_wm_class() || '').split('.').pop();
                const label = new St.Label({style_class: 'winmode-wlabel', text: `${name}  ${mw.get_title() || ''}`});
                label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
                label.set_position(th.x, th.y - LABEL_H + 2);
                label.set_width(Math.max(60, th.w));
                this._layer.add_child(label);
            }
            // 番号（位置）と、重なっている枚数は、別の札にする
            const num = new St.Label({style_class: 'winmode-badge', text: `${tile.index}`});
            const inside = spread || cell.y < 44;
            num.set_position(inside ? cell.x + 8 : cell.x, inside ? cell.y + 6 : cell.y - 34);
            this._layer.add_child(num);
            if (n > 1) {
                const chip = new St.Label({style_class: 'winmode-badge winmode-badge-stack', text: `重なり ${n} 枚`});
                chip.set_position(num.x + 46, num.y);
                this._layer.add_child(chip);
            }
        }
        this._layer.add_child(this._frame);
        if (this._emptyLabel) {
            this._emptyLabel.visible = !this._tiles.length;
            if (!this._tiles.length) {
                this._emptyLabel.text = 'このモニタには、窓がありません\nt 配置（起動もできる）   o アプリを起動   Space 別のモニタへ';
                const [, w] = this._emptyLabel.get_preferred_width(-1), [, h] = this._emptyLabel.get_preferred_height(-1);
                this._emptyLabel.set_position(Math.round(this._mon.x + (this._mon.width - w) / 2), Math.round(this._mon.y + (this._mon.height - h) / 2));
            }
        }

        // 初めの選択は、前面の窓のいるタイル。モニタを切り替えたときは、そのモニタで最近使った窓のタイル（なければ選ばない）
        this._sel = -1;
        let i0 = this._tiles.findIndex(t => t.layers.includes(data.focus));
        if (this._enterFrom) {                          // hjkl でモニタの端を越えて来た: 来た窓から見て、その向きにある窓
            const e = this._enterFrom;
            this._enterFrom = null;
            i0 = pickInDirection(e.rect, this._tiles.map(t => t.real), e.dir, {rank: this._mruRank()});
        }
        if (i0 < 0 && this._pickRecent) {
            for (const w of global.display.get_tab_list(Meta.TabList.NORMAL, global.workspace_manager.get_active_workspace())) {
                i0 = this._tiles.findIndex(t => t.layers.includes(w.get_id()));
                if (i0 >= 0) break;
            }
        }
        this._pickRecent = false;
        if (i0 >= 0) this._select(i0);
    }
}
