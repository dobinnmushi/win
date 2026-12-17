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
import {buildKeymap, helpSections, KeyEngine} from './keys.js';
import {HelpPanel} from './help.js';
import {CommandLine, Helper} from './cmdline.js';
import {Picker} from './picker.js';
import {runBareKeyShortcut} from './barekeys.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import {ensureApps, nativeFlow, quote, routeNative} from './flows.js';
import {assignHints, gridLayout, monitorInDirection, pickInDirection, stageLayout} from './positions.js';
import {allStageWindows, ancestors, findStageNode, fitOffset, thumbLayout, treeLayout, inside as rectInside, isShown, nodeStage, nodeTitle, raiseList, relatives, siblings, stageAt, stagePath, stageTiles, stageTree, step} from './stages.js';

const SHRINK = 0.95;       // 窓を縮める割合（左上を基準に縮める）
const LAYER_SCALE = 0.92;  // 画面全体を縮める割合（基準のモニタの中心に向けて。窓や影が、隣のモニタへはみ出さないように）
const CHECK_SECONDS = 2;   // 窓の並びが変わっていないか確かめる間隔（変わっていれば、前もって取り直す）
const HINT = 'hjkl 移る  f 札で選ぶ  Tab 直前  3G 番号  dj 閉じる  m 最小化  M 最大化  t 配置  o 重ねる  / 検索  HL 送る  [ ] 層  Space モニタ  u 戻す  C-r やり直し  : コマンド  ? 一覧  Esc 戻る';
const THUMB = 120;          // 段の一覧の縮図の幅（px。高さはモニタの縦横比）
const ICON = 28;
const NODE_PAD = 9;        // 段の一覧の木の図で、節の箱の内側の余白（CSS の余白 8px と枠 1px）
const NODE_LABEL = 24;     // 同じく、縮図の下の名前の行の高さ（px）           // 重なり（スタック）の窓を示すアプリのアイコンの大きさ（px）
const SHELF_H = 150;       // 段の外の窓（棚）を並べる、画面の下の帯の高さ（px）
const LABEL_H = 26;        // f の格子で、窓の複製の上に出す名前の札の高さ
const GRID_MARGIN = {left: 40, right: 40, top: 60, bottom: 90};   // f の格子を並べるとき、モニタの端に残す余白
const DIRECTIONS = ['left', 'right', 'up', 'down'];
// 窓の複製を 2 回クリックしたとみなす間隔（ミリ秒）。デスクトップの設定があればそれを使う
const doubleClickMs = () => { try { return Clutter.Settings.get_default().double_click_time || 400; } catch (_e) { return 400; } };
// 拡張の中の部品では扱えず、旧来の GTK の小窓を開く命令。これだけは、実行のあいだモードのキーの専有と画面を外す
const GUI_COMMANDS = new Set(['config', 'prompt', 'place']);
// visual mode で、範囲の中の窓すべてにかける命令（win の、-w で窓 1 枚を指定できる命令のうち、位置や大きさの数を取らないもの）
const VISUAL_EACH = new Set(['close', 'min', 'max', 'unmax', 'send', 'state']);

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

    // 窓の並びを決める材料（窓の ID・位置・大きさ・最大化・最小化・重なり順・浮かせた窓・前面の窓のいるモニタ）。同じなら、`win slots` の結果も同じ。
    _sig() {
        const parts = [], zs = [];
        for (const a of global.get_window_actors()) {
            const w = a.meta_window;
            if (w.get_window_type() !== Meta.WindowType.NORMAL) continue;
            const r = w.get_frame_rect();
            parts.push(`${w.get_id()}:${r.x},${r.y},${r.width},${r.height}:${w.minimized ? 'm' : ''}${w.is_maximized() ? 'M' : ''}:${w.get_workspace()?.index()}`);
            zs.push(w.get_id());
        }
        const f = global.display.focus_window;
        // 重なり順（段の並びは今の重なり順に合わせる）と浮かせた窓も、`win slots` の結果を変える
        return `${parts.sort().join('|')}|z=${zs.join(',')}|fl=${[...(this._floating || [])].join(',')}|mon=${f ? f.get_monitor() : -1}|ov=${this._monOverride ?? ''}`;
    }

    _fetch() {
        if (this._fetching) return this._fetching;
        const sig = this._sig(), t0 = GLib.get_monotonic_time();
        this._fetching = this._helper.request({op: 'slots', floating: [...(this._floating || [])]}).then(data => {   // 浮かせた窓は、段の並びを重なり順に合わせるとき数えない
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
        this._helpPanel = new HelpPanel({parent: this._root, getArea: () => this._mon,
            onClose: () => { if (this._root) this._root.grab_key_focus(); }});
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
        this._stagePick = null;            // 段を選ぶ部品も root と一緒に壊れる
        this._stageList = null;
        this._visual = null;
        if (this._engine) this._engine.visual = false;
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
        this._helpPanel = null;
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
        if ((this._cmd && this._cmd.isOpen) || (this._picker && this._picker.isOpen) || (this._helpPanel && this._helpPanel.isOpen))
            return Clutter.EVENT_PROPAGATE;      // コマンドライン・選択部品・キー一覧の入力は、その入力欄が受け取る
        if (runBareKeyShortcut(ev.get_key_symbol())) return Clutter.EVENT_STOP;      // 変換・無変換など（モード中は GNOME のショートカットが止まるので、ここで実行する）
        const name = keyName(ev);
        if (name === null) return Clutter.EVENT_STOP;
        if (this._hints) { this._hintKey(name); return Clutter.EVENT_STOP; }      // 札の文字を打っているところ（f のあと）
        if (this._stageList) { this._stageListKey(name); return Clutter.EVENT_STOP; }      // 段の一覧のモード（z のあと）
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
            const text = this._visual ? ['範囲を選んでいます', this._engine.label].filter(Boolean).join('   ') : this._engine.label;
            this._pendingLabel.text = text;
            this._pendingLabel.visible = !!text;                         // 空のときは隠す（暗い四角が残らないように）
        }
    }

    _runAction({action, count, reg}) {
        // 段を選んでいるあいだ: Enter で決め、Esc でやめる。段の動作のほかを打ったら、選ぶのをやめてから、その動作をする
        if (this._stagePick && action.verb === 'exit') { this._stageDecide(); return; }
        if (this._stagePick && action.verb === 'cancel') { this._endStagePick(); return; }
        if (this._stagePick && action.verb !== 'stage') this._endStagePick();
        if (this._visual && action.verb === 'cancel') { this._endVisual(); return; }      // visual mode の Esc は、選ぶのをやめるだけ
        switch (action.verb) {
        case 'focus':
        case 'go': {
            const i = this._resolve(action, count);
            if (i >= 0 && i !== this._sel) this._select(i);
            else if (i < 0 && action.verb === 'focus' && DIRECTIONS.includes(action.args[0])) this._crossMonitor(action.args[0]);   // 端で hjkl: その向きのモニタへ
            if (this._visual) this._visualAdd();          // visual mode: 動いた先の窓も覆うように、範囲を広げる
            break;
        }
        case 'visual': this._visualToggle(); break;
        case 'hint':          // f: 札の窓へ移ってモードを抜ける。F（hint stay）: 選んでモードに残る
            this._startHints((it, only) => { this._pickWindow(it.id, only); if (action.args[0] !== 'stay' && this._root) this._leave(); });
            break;
        case 'exit': this._focusSel(); this._leave(); break;          // Enter: 選んでいる窓を前面の窓にして抜ける
        case 'cancel': { const o = this._origin; this._leave(); if (o) o.activate(global.get_current_time()); break; }
        case 'cmdline': this._cmd.open(action.args.length ? `${action.args.join(' ')} ` : ''); break;      // 引数があれば、入力欄に先に入れて開く（例: map S cmdline save）
        case 'undo': this._repeatRun('undo', count ?? 1); break;
        case 'redo': this._repeatRun('redo', count ?? 1); break;
        case 'monitor': this._switchMonitor(action.args[0] === 'prev' ? -1 : 1); break;
        case 'win':
        case 'win!': {
            const line = action.args.join(' ');
            const run = this._visualEach(line) ? this._runEach(line, this._visualWindows()) : this._execLine(line);
            if (action.verb === 'win!') run.then(res => { if (this._root && res && res.kind !== 'error') this._leave(); });   // 実行して成功したら、すぐモードを抜ける
            break;
        }
        case 'loop': this._repeatRun(action.args.join(' '), count ?? 1); break;
        case 'stack': this._stackStep(action.args[0] === 'prev' ? -1 : 1, count ?? 1); break;
        case 'stage': this._stageKey(action.args[0], count ?? 1); break;
        case 'desktop': this._desktop(action.args[0], count); break;
        case 'help': this._help(); break;
        case 'mark': if (action.args[0] === 'set') this._markSet(reg); else this._markJump(reg); break;
        default: this._notify(`知らない動作です: ${action.text ?? action.verb}`);
        }
    }

    _operate({action, count, motion, target}) {
        if (action.verb !== 'close') { this._notify(`知らない操作です: ${action.verb}`); return; }
        if (target === 'visual') {                           // visual mode の d: 青い範囲の中の窓すべてに作用する
            const ids = this._visualWindows();
            this._endVisual();
            if (!ids.length) { this._notify('選んだ範囲に窓がありません'); return; }
            for (const id of ids) this._applyOperator(action, id);
            return;
        }
        if (motion && motion.verb === 'hint') {              // df: 札で選んだ窓に作用する
            this._startHints(it => this._applyOperator(action, it.id));
            return;
        }
        const i = target === 'current' ? this._sel : this._resolve(motion, count);
        if (i < 0 || !this._tiles[i]) { this._notify('その先に窓がありません'); return; }
        if (this._tiles[i].top === null) { this._notify('空のタイルです（窓がありません）'); return; }
        this._applyOperator(action, this._tiles[i].top);
    }

    // 操作を、窓 id に行う（いまは close だけ）
    _applyOperator(action, id) {
        if (action.verb !== 'close') { this._notify(`知らない操作です: ${action.verb}`); return; }
        const a = this._actors && this._actors.get(id);
        if (a) a.meta_window.delete(global.get_current_time());
        this._refreshSoon(1200);
    }

    // ---- 札（f）: 奥の窓（下の段・重なりの奥・棚）も含めた全部の窓を格子に並べて札を付け、その文字で窓を選ぶ ----
    // 札の文字は、格子の中の位置に近いキーボード上のキー（positions.js の assignHints）。Shift 付きで打つと、onPick の 2 つ目が真になる。

    // 格子に並べる窓: 最上段のタイル（番号順。重なりは手前から）→ 下の段（段の木の順）→ 棚。[{id, key}]（key はその窓のいる段。棚は null）
    _gridItems() {
        const seen = new Set(), out = [];
        const add = (id, key) => { if (!seen.has(id) && this._actors && this._actors.has(id)) { seen.add(id); out.push({id, key}); } };
        const stageOf = new Map(allStageWindows(this._data && this._data.stages).map(x => [x.id, x.key]));
        const drawn = (this._tiles || []);
        for (const t of drawn.filter(t => !t.shelf)) for (const id of [t.top, ...t.layers].filter(x => x !== null)) add(id, stageOf.get(id) ?? null);
        for (const x of allStageWindows(this._data && this._data.stages)) add(x.id, x.key);
        for (const t of drawn.filter(t => t.shelf)) for (const id of [t.top, ...t.layers]) add(id, null);
        return out;
    }

    _startHints(onPick) {
        this._endHints();
        const items = this._gridItems();
        if (!items.length) { this._notify('札を付ける窓がありません'); return; }
        const m = this._mon;
        const area = {x: m.x + GRID_MARGIN.left, y: m.y + GRID_MARGIN.top, w: m.width - GRID_MARGIN.left - GRID_MARGIN.right, h: m.height - GRID_MARGIN.top - GRID_MARGIN.bottom};
        const frs = items.map(it => this._actors.get(it.id).meta_window.get_frame_rect());
        const cells = gridLayout(frs.map(f => [f.width, f.height]), area, {labelH: LABEL_H});
        const grid = new St.Widget({x: 0, y: 0});
        grid.add_child(new St.Widget({style_class: 'winmode-grid', x: m.x, y: m.y, width: m.width, height: m.height}));
        this._layer.add_child(grid);
        items.forEach((it, k) => {
            const a = this._actors.get(it.id), mw = a.meta_window;
            it.th = cells[k];
            this._clone(a, frs[k], it.th, grid);
            const name = (mw.get_wm_class() || '').split('.').pop();
            const label = new St.Label({style_class: 'winmode-wlabel', text: `${name}  ${mw.get_title() || ''}`});
            label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
            label.set_position(it.th.x, it.th.y - LABEL_H + 2);
            label.set_width(Math.max(60, it.th.w));
            grid.add_child(label);
        });
        const labels = assignHints(items.map(({th}) => [(th.x + th.w / 2 - m.x) / m.width, (th.y + th.h / 2 - m.y) / m.height]));
        items.forEach((it, k) => {
            it.label = labels[k];
            const a = it.actor = new St.Label({style_class: 'winmode-hintkey', text: it.label.toUpperCase(), reactive: true});
            a.connect('button-release-event', (_a, ev) => this._onThumbClick(it.id, ev));
            grid.add_child(a);
            const [, w] = a.get_preferred_width(-1), [, h] = a.get_preferred_height(-1);
            a.set_position(Math.round(it.th.x + (it.th.w - w) / 2), Math.round(it.th.y + (it.th.h - h) / 2));
        });
        this._hints = {items, typed: '', shift: false, onPick, grid};
        this._showHintState();
    }

    // f の札で選んだ窓へ。ふつうは、その窓のいる段ごと前に出す（下の段の窓なら、その段に切り替える）。
    // only（Shift 付き）なら、その窓だけを前に出し、最上段はそのまま。出した窓は、次に段を切り替えるまで浮いている扱いで、棚に描く。
    _pickWindow(id, only) {
        const drawn = (this._tiles || []).some(t => t.layers.includes(id));
        if (drawn) { this._goToWindow(id); return; }
        if (only) {
            (this._floating ??= new Set()).add(id);
            const a = this._actors && this._actors.get(id);
            if (a) a.meta_window.activate(global.get_current_time());
            this._draw({...this._data, focus: id});
            return;
        }
        const it = allStageWindows(this._data && this._data.stages).find(x => x.id === id);
        const path = it ? stagePath(this._data.stages, it.key) : [];
        if (!path.length) { this._goToWindow(id); return; }
        this._switchStage(path[path.length - 1].stage, id);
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
        if (h && h.grid) h.grid.destroy();
        else if (h) for (const it of h.items) it.actor.destroy();
        if (this._pendingLabel) { this._pendingLabel.text = ''; this._pendingLabel.visible = false; }
    }

    // 札を打っているあいだのキー。Esc で取り消し、BackSpace で 1 文字戻す。当たる札が 1 つに決まったら、その窓を選ぶ。
    _hintKey(name) {
        const h = this._hints;
        if (name === 'Escape') { this._endHints(); return; }
        if (name === 'BackSpace') { h.typed = h.typed.slice(0, -1); this._showHintState(); return; }
        if (name.length !== 1) return;
        if (name !== name.toLowerCase()) h.shift = true;        // Shift 付き（大文字）で打った: 窓だけを前に出す
        const typed = h.typed + name.toLowerCase();
        const match = h.items.filter(it => it.label.startsWith(typed));
        if (!match.length) { this._notify(`札 ${typed.toUpperCase()} はありません`); return; }
        if (match.length === 1 && match[0].label === typed) {
            this._endHints();
            h.onPick(match[0], h.shift);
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

    // `?`: キー割り当ての一覧。役割ごとの分類（左の列・クリックか Tab）と節の見出しでたどれ、キー・説明・動作のどれでも絞り込める（help.js）
    _help() {
        if (this._picker.isOpen) this._picker.close();
        this._helpPanel.open(helpSections(this._engine.map));
    }

    // ---- 命令の実行 ----
    // 実行は、常駐の補助プロセスの中で行う（Python を起こさないので、数〜数十ミリ秒）。選択の小窓を開く命令は、拡張の中の部品（flows.js）で行う。
    // 旧来の GTK の小窓を開く命令（GUI_COMMANDS）だけは、実行のあいだモードのキーの専有と画面を外す。

    // コマンドラインの Enter・`win ...` に結びつけたキーからの実行
    // leave: 成功したらモードを抜ける（: で打った命令は、窓を指定して実行するものがほとんどで、続けるより入り直すほうが手間が同じため）
    async _execLine(line, leave = false) {
        if (this._cmd && this._cmd.isOpen) this._cmd.close();
        this._focusSel();                             // 命令は前面の窓に効くので、選んでいる窓を前面にしてから
        let argv = [];
        try { argv = line.trim().split(/\s+/).filter(Boolean); } catch (_e) { /* 空 */ }
        if (argv[0] === 'win') argv = argv.slice(1);
        if (!argv.length) return null;
        if (routeNative(this, argv)) return null;
        line = this._withArea(line);                  // visual mode で範囲を選んでいれば、layout・here・place はその範囲に効く
        if (GUI_COMMANDS.has(argv[0])) { await this._runSuspended(line); return null; }
        return this._runLine(line, leave);
    }

    // 補助プロセスで実行して、窓の並びを取り直し、出力や失敗があればコマンドラインを開く
    // quiet: 出力（show）を、コマンドラインに開かない（呼んだ側が通知で知らせる）
    async _runLine(line, leave = false, quiet = false) {
        const token = this._token;
        this._focusSel();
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
        this._focusSel();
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
    helpState() { return this._helpPanel && this._helpPanel.isOpen ? this._helpPanel.debug() : null; }

    // 同じ命令を n 回、順に実行してから、窓の並びを取り直して描き直す
    async _repeatRun(line, n) {
        const token = this._token;
        this._focusSel();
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

    // ---- 段（a 親へ・i 子へ・n N 兄弟の中で・Enter 切り替える・Esc やめる） ----
    // カーソルは段の木（stages.js の stageTree）の節に乗る。段はどれもモニタ全体を分けた並びで、親は、その段が細分している段
    // （細分する段が 2 つ以上あれば、後に使ったほう）。どちらの細分でもない 2 つの段の上には、共通の粗い分け方の仮想の親がある。
    // a は一意の親へ移るだけで、一覧は出さない（範囲を青い枠で示し、上に今の節の 1 行を出す）。i・n・N のあいだは、
    // 根からの親を縦に、カーソルの兄弟を横に並べて出す。Enter でカーソルの段に切り替える（窓を前面に出すだけで、動かさない）。

    // 始まりの節: 前面の段
    _stageStart() {
        const root = stageTree(this._data && this._data.stages);
        if (!root) { this._notify('段の記録がありません'); return null; }
        const t = this._tiles && this._tiles[this._sel];
        if (!t || t.shelf) { this._notify('段のタイルが選ばれていません'); return null; }
        const s = stageAt(root, t.tile || t.real);
        if (!s) this._notify('選んでいるタイルが、段の中にありません');
        return s;
    }

    _stageKey(arg, count) {
        if (arg === 'list') {
            if (this._stagePick) this._endStagePick();
            this._openStageList();
            return;
        }
        if (!['up', 'child', 'next', 'prev'].includes(arg)) { this._notify(`知らない段の動作です: ${arg}`); return; }
        let p = this._stagePick;
        const fresh = !p;
        if (!p) {
            const s = this._stageStart();
            if (!s) return;
            p = this._stagePick = {cur: s, list: false};
        }
        let moved = 0;
        if (arg === 'up') {
            for (; count > 0 && p.cur.parent; count--, moved++) p.cur = p.cur.parent;
            if (!moved) this._notify('これより上の段はありません');
            p.list = false;
        } else if (arg === 'child') {
            for (; count > 0 && p.cur.children.length; count--, moved++) p.cur = p.cur.children[0];
            if (!moved) this._notify('この段の中に、子の段はありません');
            p.list = true;
        } else {
            const sib = siblings(p.cur);
            if (sib.length < 2) this._notify('兄弟の段はありません');
            else { p.cur = sib[step(sib.indexOf(p.cur), (arg === 'next' ? 1 : -1) * count, sib.length)]; moved = 1; }
            p.list = true;
        }
        if (fresh && !moved) { this._endStagePick(); return; }
        this._showStagePick();
    }

    // 段の木の節の 1 項目: 印（▶ か番号）・その段の縮図・短い名前
    _nodeItem(n, mark, active, z, note = '') {
        const item = new St.BoxLayout({style_class: 'winmode-stagerow' + (active ? ' active' : '')});
        item.add_child(new St.Label({style_class: 'winmode-stagerow-mark', text: mark, y_align: Clutter.ActorAlign.CENTER}));
        item.add_child(this._stageThumb(n, z));
        item.add_child(new St.Label({style_class: 'winmode-stagerow-title', text: nodeTitle(n) + note, y_align: Clutter.ActorAlign.CENTER}));
        return item;
    }

    // 節の縮図: モニタ全体を小さく描き、節の範囲を青い枠で、その段のタイルを並びのとおりに描いて、各タイルに手前の窓のアイコンを置く
    // （空のタイルは点線の枠だけ。小さすぎるタイルはアイコンを省く）。青い枠は、その段が親から変えた範囲（根はモニタ全体）。
    _stageThumb(n, z) {
        const st = nodeStage(n);
        const L = thumbLayout(st ? stageTiles(st) : [], n.rect, this._mon, THUMB);
        const box = new St.Widget({style_class: 'winmode-thumb', width: L.width, height: L.height});
        for (const t of L.tiles) {
            const [x, y, w, h] = t.thumb;
            const live = t.wins.some(id => this._actors.has(id));
            const cell = new St.Widget({style_class: 'winmode-thumb-tile' + (live ? '' : ' empty'),
                x: x + 1, y: y + 1, width: Math.max(1, w - 2), height: Math.max(1, h - 2)});
            const size = Math.min(ICON, w - 6, h - 6);
            if (live && size >= 12) {
                const icon = this._tileIcon(t, z, size);
                icon.set_position(Math.round((w - 2 - size) / 2), Math.round((h - 2 - size) / 2));
                cell.add_child(icon);
            }
            box.add_child(cell);
        }
        const [rx, ry, rw, rh] = L.range;                   // 範囲の枠は、タイルの上に重ねる
        box.add_child(new St.Widget({style_class: 'winmode-thumb-range', x: rx, y: ry, width: rw, height: rh}));
        return box;
    }

    // 出しきれなかった側の次の節を、薄く半分だけ見切れさせた項目（続きがあることを示す）。
    // side が 'up' なら下半分だけ（上の行で、上に続きがある）、'right' なら左半分だけ（行の右端で、右に続きがある）
    _peekItem(n, z, side) {
        const inner = this._nodeItem(n, ' ', false, z);
        const [, w] = inner.get_preferred_width(-1), [, h] = inner.get_preferred_height(-1);
        const clip = new St.Widget({style_class: 'winmode-stagepeek', clip_to_allocation: true, opacity: 110,
            width: side === 'right' ? Math.round(w / 2) : w, height: side === 'up' ? Math.round(h / 2) : h});
        clip.add_child(inner);
        inner.set_position(0, side === 'up' ? -Math.round(h / 2) : 0);
        return clip;
    }

    // 節の項目を横に並べた 1 行（間に区切りを入れたいところは null）
    _nodeRow(items) {
        const row = new St.BoxLayout({style_class: 'winmode-stagetree-row'});
        for (const it of items) row.add_child(it || new St.Label({style_class: 'winmode-stagetree-sep', text: '│'}));
        return row;
    }

    // カーソルの範囲を青い枠で示す。i・n・N のあいだは、根からの親（縦）とカーソルの兄弟（横）を出す。a のあとは、今の節の 1 行だけ
    _showStagePick() {
        const p = this._stagePick;
        if (!p) return;
        this._clearStagePick();
        const z = new Map([...global.get_window_actors()].map((a, k) => [a.meta_window.get_id(), k]));
        const d = this._toDrawn ? this._toDrawn(p.cur.rect) : p.cur.rect;
        p.rangeActor = new St.Widget({style_class: 'winmode-range', x: d[0], y: d[1], width: d[2], height: d[3]});
        this._layer.add_child(p.rangeActor);
        const box = p.listActor = new St.BoxLayout({style_class: 'winmode-stagelist', vertical: true});
        const m = this._mon;
        if (p.list) {
            const room = Math.max(1, Math.floor((m.height - 200) / (Math.round(THUMB * m.height / m.width) + 22)) - 2);
            let anc = ancestors(p.cur);
            if (anc.length > room) { box.add_child(this._nodeRow([this._peekItem(anc[anc.length - room - 1], z, 'up')])); anc = anc.slice(-room); }
            for (const a of anc) box.add_child(this._nodeRow([this._nodeItem(a, ' ', false, z)]));
            box.add_child(this._nodeRow(siblings(p.cur).map(n => this._nodeItem(n, n === p.cur ? '▶' : ' ', n === p.cur, z, n.kind === 'stage' && isShown(this._data && this._data.stages, n.stage.key) ? '  いま' : ''))));
        } else {
            box.add_child(this._nodeRow([this._nodeItem(p.cur, '▶', true, z)]));
        }
        box.add_child(new St.Label({style_class: 'winmode-stagelist-hint', text: 'a 親へ   i 子へ   n N 兄弟を選ぶ   Enter 切り替える   Esc やめる'}));
        this._layer.add_child(box);
        const [, w] = box.get_preferred_width(-1), [, h] = box.get_preferred_height(-1);
        box.set_position(Math.round(m.x + (m.width - w) / 2), Math.round(p.list ? m.y + Math.max(20, (m.height - h) / 2) : m.y + 40));
    }

    // 段の一覧の 1 タイル: 手前の窓のアプリのアイコン（空のタイルは空の四角）
    _tileIcon(t, z, size = ICON) {
        const ids = t.wins.filter(id => this._actors.has(id));
        if (!ids.length) return new St.Widget({style_class: 'winmode-stagerow-empty', width: size, height: size});
        const id = ids.reduce((a, b) => ((z.get(b) ?? -1) > (z.get(a) ?? -1) ? b : a));
        const app = Shell.WindowTracker.get_default().get_window_app(this._actors.get(id).meta_window);
        return app ? app.create_icon_texture(size) : new St.Icon({icon_name: 'application-x-executable', icon_size: size});
    }

    _clearStagePick() {
        const p = this._stagePick;
        if (!p) return;
        if (p.rangeActor) p.rangeActor.destroy();
        if (p.listActor) p.listActor.destroy();
        p.rangeActor = p.listActor = null;
    }

    _endStagePick() {
        this._clearStagePick();
        this._stagePick = null;
    }

    // Enter: カーソルの節の段に切り替える。もう前面の段なら、何もしない
    _stageDecide() {
        const p = this._stagePick;
        this._endStagePick();
        const st = p && nodeStage(p.cur);
        if (st && !isShown(this._data && this._data.stages, st.key)) this._switchStage(st);
    }

    // 段の切り替え: その段の各タイルの手前の窓を前面に出す。窓の位置は変えない（段はモニタ全体の並びなので、その段だけで画面がそろう）。
    // focusId があればその窓を、なければ前に出した窓のうち今選んでいる位置にある窓を、前面の窓にする。
    // 浮いている窓（Shift 付きの札で出した窓）は、ここで浮いている扱いをやめる。記録（段の並び順）は補助プロセスに知らせ、描き直す。
    async _switchStage(stage, focusId = null) {
        const token = this._token;
        const z = new Map([...global.get_window_actors()].map((a, k) => [a.meta_window.get_id(), k]));
        const actors = this._actorById();
        const ids = raiseList(stage, z);
        const wins = ids.map(id => actors.get(id)).filter(Boolean).map(a => a.meta_window);
        if (!wins.length) { this._notify('その段には、窓がありません'); return; }
        this._floating = new Set();
        for (const w of wins) w.raise();
        const sel = this._tiles && this._tiles[this._sel];
        const cx = sel ? sel.real[0] + sel.real[2] / 2 : 0, cy = sel ? sel.real[1] + sel.real[3] / 2 : 0;
        const own = raiseList(stage, z).map(id => actors.get(id)).filter(Boolean).map(a => a.meta_window);
        const at = (focusId !== null && wins.find(w => w.get_id() === focusId)) ||
            own.find(w => { const r = w.get_frame_rect(); return cx >= r.x && cx < r.x + r.width && cy >= r.y && cy < r.y + r.height; });
        const focusWin = at || (focusId !== null && actors.get(focusId) && actors.get(focusId).meta_window) || own[own.length - 1] || wins[wins.length - 1];
        focusWin.activate(global.get_current_time());
        try { await this._helper.request({op: 'stage', key: stage.key}); } catch (e) { this._notify(e.message.split('\n')[0]); }
        if (this._token === token && this._root) await this._refreshNow();
    }

    // ---- visual mode（v）: hjkl や番号で動いた窓をすべて覆う長方形を選び、place・here・layout の範囲にする ----
    // 範囲は本当の位置（絶対座標）で持ち、描くときに描いた位置へ写す。もう一度 v か Esc でやめる。

    _visualToggle() {
        if (this._visual) { this._endVisual(); return; }
        const t = this._tiles && this._tiles[this._sel];
        if (!t) { this._notify('選べる窓がありません'); return; }
        this._visual = {mon: [this._mon.x, this._mon.y], rects: [t.real]};
        if (this._engine) this._engine.visual = true;
        this._drawVisual();
        this._showVisualLabel();
    }

    _visualAdd() {
        const t = this._tiles && this._tiles[this._sel];
        if (!t || !this._visual) return;
        this._visual.rects.push(t.real);
        this._drawVisual();
    }

    // 選んだ範囲 [x, y, 幅, 高さ]（選んだ窓をすべて覆う最小の長方形）。選んでいなければ null
    _visualArea() {
        const v = this._visual;
        if (!v || !v.rects.length) return null;
        const x0 = Math.min(...v.rects.map(r => r[0])), y0 = Math.min(...v.rects.map(r => r[1]));
        const x1 = Math.max(...v.rects.map(r => r[0] + r[2])), y1 = Math.max(...v.rects.map(r => r[1] + r[3]));
        return [x0, y0, x1 - x0, y1 - y0].map(Math.round);
    }

    _drawVisual() {
        const v = this._visual;
        if (v.actor) v.actor.destroy();
        const a = this._visualArea();
        const d = this._toDrawn ? this._toDrawn(a) : a;
        v.actor = new St.Widget({style_class: 'winmode-visual', x: d[0], y: d[1], width: d[2], height: d[3]});
        this._layer.add_child(v.actor);
    }

    _showVisualLabel() {
        if (!this._pendingLabel) return;
        this._pendingLabel.text = this._visual ? '範囲を選んでいます' : '';
        this._pendingLabel.visible = !!this._visual;
    }

    _endVisual() {
        const v = this._visual;
        this._visual = null;
        if (this._engine) this._engine.visual = false;
        if (v && v.actor) v.actor.destroy();
        this._showVisualLabel();
    }

    // 選んだ範囲の中のタイル（棚の窓も含む）に見えている、手前の窓の ID（番号の順）。重なりの奥の窓は入れない（見えないまま閉じないように）
    _visualWindows() {
        const a = this._visualArea();
        if (!a || !this._tiles) return [];
        return this._tiles.filter(t => t.top !== null && t.top !== undefined && rectInside(t.real, a)).map(t => t.top);
    }

    // visual mode で、窓 1 枚にかける命令（-w で窓を指定できるもの）を、範囲の中の窓すべてにかけるか
    _visualEach(line) {
        if (!this._visual) return false;
        const argv = line.trim().split(/\s+/).filter(Boolean);
        const cmd = argv[0] === 'win' ? argv[1] : argv[0];
        return VISUAL_EACH.has(cmd) && !argv.some(x => x === '-w' || x === '--window' || x.startsWith('--window='));
    }

    // 命令を、窓ごとに -w を付けて補助プロセスで実行する（visual mode の範囲の窓すべて）。選ぶのをやめ、取り直す。失敗があればコマンドラインに出す
    async _runEach(line, ids) {
        const token = this._token;
        this._endVisual();
        if (!ids.length) { this._notify('選んだ範囲に窓がありません'); return {kind: 'error', text: ''}; }
        const errors = [];
        for (const id of ids) {
            let res;
            try { res = await this._helper.request({op: 'run', line: `${line} -w ${id}`}); } catch (e) { res = {kind: 'error', text: e.message}; }
            if (res && res.kind === 'error') errors.push(res.text.split('\n')[0]);
        }
        if (this._token !== token || !this._root) return null;
        if (/^(win\s+)?send\b/.test(line.trim())) this._followFocus();
        await this._refreshNow();
        if (this._token !== token || !this._root) return null;
        if (errors.length) { this._cmd.open(line, errors.slice(0, 6).join('\n'), true); return {kind: 'error', text: errors.join('\n')}; }
        return {kind: 'done'};
    }

    // 範囲を選んでいるとき、layout・here・place の命令に --area を足す（その範囲に効く）。足したら、選ぶのをやめる。
    _withArea(line) {
        const a = this._visualArea();
        if (!a) return line;
        const m = line.match(/^(\s*(?:win\s+)?)(layout|here|place)(?=\s|$)/);
        if (!m || /(^|\s)--area(\s|=|$)/.test(line)) return line;
        this._endVisual();
        return `${m[1]}${m[2]} --area ${a.join(',')}${line.slice(m[0].length)}`;
    }

    // ---- 段の一覧のモード（z）: 今の段を中心にした段の木の形を、番号つきで見せる ----
    // 親を上に縦に、中心とその兄弟を横に、子と孫を下に（孫は子の枝ごとに区切って横に）並べる。
    // 番号を押すとその節が新しい中心になり、Enter で中心の段に切り替える。Esc（または z）でやめる。

    _openStageList() {
        const root = stageTree(this._data && this._data.stages);
        if (!root) { this._notify('段の記録がありません'); return; }
        const t = this._tiles && this._tiles[this._sel];
        const cur = (t && !t.shelf && stageAt(root, t.tile || t.real)) || findStageNode(root, root.front) || root;
        this._stageList = {cur};
        this._showStageList();
    }

    _stageListKey(name) {
        const L = this._stageList;
        if (name === 'Escape' || name === 'z') { this._closeStageList(); return; }
        if (name === 'Return') {
            const st = nodeStage(L.cur);
            this._closeStageList();
            if (st && !isShown(this._data && this._data.stages, st.key)) this._switchStage(st);
            return;
        }
        if (!/^[1-9]$/.test(name)) return;
        const hit = (L.entries || []).find(e => e.num === Number(name));
        if (!hit) { this._notify(`番号 ${name} の段はありません`); return; }
        L.cur = hit.node;
        this._showStageList();
    }

    _closeStageList() {
        const L = this._stageList;
        this._stageList = null;
        if (L && L.actors) L.actors.forEach(a => a.destroy());
    }

    // 段の一覧（z）: 中心の節（L.cur）を含む木全体を、根を上にした木の図で出す。各節は縮図と名前の箱で、親と子を線で結ぶ。
    // 番号 1〜9 は中心に近い節から（relatives の順）。番号のない遠い節も薄く描く。図が画面に収まらないときは、中心の節が
    // 真ん中に来るようずらし、はみ出した節は枠の端で見切れさせる（続きがあることがわかる）。見出し（親・子など）は付けない。
    _showStageList() {
        const L = this._stageList;
        if (L.actors) L.actors.forEach(a => a.destroy());
        const rel = relatives(L.cur);
        const nums = new Map([...rel.parents, ...rel.siblings, ...rel.children, ...rel.grand.flat()].map(e => [e.node, e.num]));
        const z = new Map([...global.get_window_actors()].map((a, k) => [a.meta_window.get_id(), k]));
        const d = this._toDrawn ? this._toDrawn(L.cur.rect) : L.cur.rect;
        const range = new St.Widget({style_class: 'winmode-range', x: d[0], y: d[1], width: d[2], height: d[3]});
        let root = L.cur;
        while (root.parent) root = root.parent;
        const m = this._mon;
        const NW = THUMB + 2 * NODE_PAD, NH = Math.round(THUMB * m.height / m.width) + 2 * NODE_PAD + NODE_LABEL;
        const T = treeLayout(root, {w: NW, h: NH, gapX: 20, gapY: 32});
        const vw = Math.min(T.width, m.width - 80), vh = Math.min(T.height, m.height - 120);
        const me = T.items.find(it => it.node === L.cur) || T.items[0];
        const [ox, oy] = fitOffset([T.width, T.height], [me.x + NW / 2, me.y + NH / 2], [vw, vh]);
        const box = new St.BoxLayout({style_class: 'winmode-stagelist', vertical: true});
        const view = new St.Widget({style_class: 'winmode-stagetree', clip_to_allocation: true, width: vw, height: vh});
        const inner = new St.Widget({x: ox, y: oy, width: T.width, height: T.height});
        for (const [x, y, w, h] of T.edges) inner.add_child(new St.Widget({style_class: 'winmode-stagetree-edge', x, y, width: w, height: h}));
        const front = this._data && this._data.stages;
        for (const it of T.items) {
            const n = it.node, num = n === L.cur ? 0 : nums.get(n);
            const node = new St.BoxLayout({style_class: 'winmode-stagenode' + (num === 0 ? ' active' : '') + (num === undefined ? ' far' : ''),
                vertical: true, x: it.x, y: it.y, width: NW, height: NH});
            node.add_child(this._stageThumb(n, z));
            const row = new St.BoxLayout({style_class: 'winmode-stagenode-row'});
            row.add_child(new St.Label({style_class: 'winmode-stagerow-mark', text: num === 0 ? '▶' : num ? `${num}` : ''}));
            const title = new St.Label({style_class: 'winmode-stagenode-title', x_expand: true,
                text: nodeTitle(n) + (isShown(front, n.stage.key) ? '  いま' : '')});
            title.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
            row.add_child(title);
            node.add_child(row);
            inner.add_child(node);
        }
        view.add_child(inner);
        box.add_child(view);
        box.add_child(new St.Label({style_class: 'winmode-stagelist-hint', text: '1〜9 その段を中心に   Enter 中心の段に切り替える   Esc やめる'}));
        this._layer.add_child(range);
        this._layer.add_child(box);
        const [, w] = box.get_preferred_width(-1), [, h] = box.get_preferred_height(-1);
        box.set_position(Math.round(m.x + Math.max(20, (m.width - w) / 2)), Math.round(m.y + Math.max(20, (m.height - h) / 2)));
        L.actors = [range, box];
        L.view = {layout: T, offset: [ox, oy], size: [vw, vh]};
        L.entries = [...rel.parents, ...rel.siblings, ...rel.children, ...rel.grand.flat()].filter(e => e.num > 0);
    }

    // ---- スタック（重なった窓）の層の切り替え: Python を介さず、その場で ----

    // 選んでいるタイルの重なりで、いま手前の層から count 層ずらした層を手前に出す（層は ID の昇順で一巡）。
    // 重なりは手前の窓だけを描いているので、手前を替えて描き直す（Python は呼ばない）。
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
        this._forcedTop.set(this._tiles[i].index, id);       // 重なり順が追いつくまで、これを手前とみなす
        if (this._tiles[i].top === id) { this._sel = i; this._frameTo(i); return; }
        this._draw({...this._data, focus: id});              // 重なりの手前が替わった: 描き直して、そのタイルを選ぶ
    }

    // ---- 背後の画面でのプレビュー（選択部品・コマンドラインから） ----

    // タイルの位置（n 枚。active 番目を強調）を、実際の大きさで示す。型の選択（t）で使う。
    _previewTiles(rects, active) {
        this._clearPreview();
        const box = this._previewBox = new St.Widget({x: 0, y: 0});
        rects.forEach((r0, i) => {
            const r = this._toDrawn ? this._toDrawn(r0) : r0;      // 棚があって最上段を縮めて描いているときは、描いた位置に合わせる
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
            this._select(i, win, true);
            this._leave();                                     // 印で窓を指定して移ったので、すぐ抜ける
        } else {
            win.activate(global.get_current_time());           // 並びの外（最大化・別のモニタ）の窓: その窓へ移って抜ける
            this._leave();
        }
    }

    // ---- 描画 ----

    // i 番のタイルを選ぶ（枠を移すだけ）。hjkl などでたどっただけでは、窓を前面に出さない（通っただけの窓を、使った窓にしない）。
    // 前面に出すのは、Enter で抜けるとき・今の窓に効く命令を実行する直前（_focusSel）と、raise を付けたとき（印で飛ぶ）。
    _select(i, win = null, raise = false) {
        this._sel = i;
        const t = this._tiles[i];
        this._frameTo(i);
        this._selMemo = {id: t.top, rect: t.real};
        if (!raise) return;
        const target = win || (this._actors.get(t.top) || {}).meta_window;
        if (target) { target.activate(global.get_current_time()); this._seenFocus = target.get_id(); }
    }

    // 選んでいる窓を前面の窓にする（まだなら）。今の窓に効く命令（: の命令・win に結びつけたキー）を実行する直前と、Enter で抜けるとき
    _focusSel() {
        const t = this._tiles && this._tiles[this._sel];
        const a = t && t.top !== null && this._actors && this._actors.get(t.top);
        if (!a) return;
        const mw = a.meta_window;
        const f = global.display.focus_window;
        if (!f || f.get_id() !== mw.get_id()) mw.activate(global.get_current_time());
        this._seenFocus = mw.get_id();
    }

    // 枠を i 番のタイルの、手前の層（選んでいる窓）の複製に置く
    _frameTo(i) {
        const t = this._tiles[i];
        if (!t || !this._frame) return;
        const th = t.thumbs.get(t.top) || t.box;          // 空のタイルは、その枠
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
    _clone(actor, fr, th, parent = this._layer) {
        const c = new Clutter.Clone({source: actor, reactive: true});           // クリックで選べるように（_onThumbClick）
        const id = actor.meta_window.get_id();
        c.connect('button-release-event', (_a, ev) => this._onThumbClick(id, ev));
        c.set_pivot_point(0, 0);
        c.set_position(th.x + th.s * (actor.x - fr.x), th.y + th.s * (actor.y - fr.y));
        c.set_size(actor.width, actor.height);
        c.set_scale(th.s, th.s);
        parent.add_child(c);
        return c;
    }

    // 窓の並びを描き、初めの選択を決め、描くまでに押されたキーを順に処理する。redraw なら、描き直し（押されたキーはない）。
    _start(data, redraw = false) {
        const f = global.display.focus_window;
        const fid = f ? f.get_id() : data.focus;
        if (redraw) this._applyMonitor();           // 窓を別のモニタへ送ったときなど、基準のモニタが変わることがある
        // たどっただけでは前面の窓は変わらないので、描き直しでは、選んでいたタイルを保つ。前面の窓がほかの理由で替わったら、それに付いていく
        this._keepSel = redraw && fid === this._seenFocus ? this._selMemo : null;
        this._seenFocus = fid;
        this._draw({...data, focus: fid});
        if (!redraw) {
            const keys = this._pending;
            this._pending = [];
            for (const k of keys) {
                if (this._hints) this._hintKey(k);         // f のあとに打った札の文字（描く前に打たれたもの）
                else this._feed(k);
            }
        }
    }

    // 窓の複製の置き場所 {x, y, w, h, s}: 枠 cell に、窓の外枠 fr を縦横同じ倍率で縮めて、左上に寄せて収める（少しだけ縮める）
    _fit(cell, fr) {
        const s = Math.min(cell.w * SHRINK / Math.max(1, fr.width), cell.h * SHRINK / Math.max(1, fr.height));
        return {x: cell.x, y: cell.y, w: fr.width * s, h: fr.height * s, s};
    }

    // 重なり（スタック）の窓を、アプリのアイコンを並べた札で示す（手前の窓のアイコンを強調）。札は枠 box の左下の内側に置く
    _stackIcons(tile, box) {
        const row = new St.BoxLayout({style_class: 'winmode-stackicons'});
        const tracker = Shell.WindowTracker.get_default();
        for (const id of tile.layers) {
            const mw = this._actors.get(id).meta_window;
            const app = tracker.get_window_app(mw);
            const icon = app ? app.create_icon_texture(ICON) : new St.Icon({icon_name: 'application-x-executable', icon_size: ICON});
            const bin = new St.Bin({style_class: 'winmode-stackicon' + (id === tile.top ? ' active' : ''), child: icon});
            row.add_child(bin);
        }
        this._layer.add_child(row);
        const [, h] = row.get_preferred_height(-1);
        row.set_position(Math.round(box.x + 8), Math.round(box.y + box.h - h - 8));
    }

    _draw(data) {
        if (this._hints) this._hints = null;              // 札は描き直しで消える（窓が動いたら、札を打ち直す）
        this._stagePick = null;                          // 段を選ぶ部品も消える（木が変わっているかもしれないので、選び直す）
        this._stageList = null;
        if (this._pendingLabel && !this._engine?.active) this._pendingLabel.visible = false;
        this._layer.destroy_all_children();
        this._data = data;
        this._actors = this._actorById();
        // 手前の層は、いまの重なり順（global.get_window_actors() は奥から手前の順）から求める。取っておいたデータの top は古いことがある。
        const z = new Map([...global.get_window_actors()].map((a, k) => [a.meta_window.get_id(), k]));
        const prep = (t, shelf) => {
            const alive = t.layers.filter(id => this._actors.has(id));
            // 窓を前面に出した直後は、重なり順がまだ追いついていない。自分で手前にした層は、取り直すまで、それを手前とする。
            const forced = this._forcedTop.get(t.index);
            const top = alive.includes(forced) ? forced
                : alive.reduce((best, id) => (best === null || z.get(id) > z.get(best) ? id : best), null);
            // 窓がいなくなったタイルは空のタイル（段の形は保つ）。枠は、タイルそのもの
            const real = top === null && t.tile ? t.tile : t.rect;
            return {...t, layers: alive, top, real, shelf};
        };
        // 段の最上段のタイル（空のタイルも描く）と、段の外の窓（棚。窓がいなくなったものは描かない）
        const tiles = data.tiles.map(t => prep(t, false));
        const shelf = (data.extras || []).map(t => prep(t, true)).filter(t => t.top !== null);
        // Shift 付きの札で出した、下の段の窓（次に段を切り替えるまで浮いている扱い）も、棚の続きに描く
        const shown = new Set([...tiles, ...shelf].flatMap(t => t.layers));
        const low = new Set(allStageWindows(data.stages).map(x => x.id));
        const m0 = this._mon;
        for (const id of this._floating || []) {
            const a = this._actors.get(id);
            if (!a || shown.has(id) || !low.has(id)) continue;
            const f = a.meta_window.get_frame_rect(), cx = f.x + f.width / 2, cy = f.y + f.height / 2;
            if (cx < m0.x || cx >= m0.x + m0.width || cy < m0.y || cy >= m0.y + m0.height) continue;
            const index = tiles.length + shelf.length + 1;
            shelf.push(prep({index, rect: [f.x, f.y, f.width, f.height], layers: [id], top: id, float: true}, true));
        }
        this._tiles = [...tiles, ...shelf];
        this._previewBox = null;
        const lay = stageLayout(tiles.map(t => t.real), shelf.map(t => t.real), this._mon, {shelfH: SHELF_H});
        this._toDrawn = lay.map;                         // 本当の位置 → 描いた位置（段の範囲を示すのに使う）
        tiles.forEach((t, k) => { t.cell = lay.tiles[k]; });
        shelf.forEach((t, k) => { t.cell = lay.shelf[k]; });
        this._frame = new St.Widget({style_class: 'winmode-frame'});
        this._frame.hide();
        if (shelf.length) {                                  // 棚の帯
            const m = this._mon;
            this._layer.add_child(new St.Widget({style_class: 'winmode-shelf', x: m.x, y: m.y + m.height - SHELF_H, width: m.width, height: SHELF_H}));
        }
        for (const tile of this._tiles) {
            const {cell} = tile;
            tile.rect = [cell.x, cell.y, cell.w, cell.h];
            tile.thumbs = new Map();
            if (tile.top === null) {                         // 空のタイル: 枠だけ（番号は付ける）
                tile.box = {x: cell.x, y: cell.y, w: cell.w * SHRINK, h: cell.h * SHRINK};
                this._layer.add_child(new St.Widget({style_class: 'winmode-cell winmode-cell-empty', x: tile.box.x, y: tile.box.y, width: tile.box.w, height: tile.box.h}));
            } else {                                         // 窓のあるタイル: 手前の窓だけを、位置のまま少し縮めて描く（重なりはアイコンで示す）
                const a = this._actors.get(tile.top), fr = a.meta_window.get_frame_rect();
                const th = this._fit(cell, fr);
                tile.thumbs.set(tile.top, th);
                tile.box = th;
                this._clone(a, fr, th);
                if (tile.layers.length > 1) this._stackIcons(tile, th);
            }
            // 番号（位置）。棚と、画面の上の端にあるタイルは、枠の内側に出す
            const num = new St.Label({style_class: 'winmode-badge' + (tile.shelf ? ' winmode-badge-shelf' : '') + (tile.float ? ' winmode-badge-float' : ''), text: `${tile.index}`});
            const inside = tile.shelf || cell.y - this._mon.y < 44;
            num.set_position(inside ? cell.x + 8 : cell.x, inside ? cell.y + 6 : cell.y - 34);
            this._layer.add_child(num);
        }
        if (this._visual) {                              // 描き直しても、選んでいる範囲は残す（別のモニタに移ったら、やめる）
            if (this._visual.mon[0] === this._mon.x && this._visual.mon[1] === this._mon.y) this._drawVisual();
            else { this._visual = null; if (this._engine) this._engine.visual = false; }
            this._showVisualLabel();
        }
        this._layer.add_child(this._frame);
        if (this._emptyLabel) {
            const none = !this._tiles.some(t => t.top !== null);        // 窓が 1 枚もない（空のタイルの枠だけのことはある）
            this._emptyLabel.visible = none;
            if (none) {
                this._emptyLabel.text = 'このモニタには、窓がありません\nt 配置（起動もできる）   o アプリを起動   Space 別のモニタへ';
                const [, w] = this._emptyLabel.get_preferred_width(-1), [, h] = this._emptyLabel.get_preferred_height(-1);
                this._emptyLabel.set_position(Math.round(this._mon.x + (this._mon.width - w) / 2), Math.round(this._mon.y + (this._mon.height - h) / 2));
            }
        }

        // 初めの選択は、前面の窓のいるタイル。モニタを切り替えたときは、そのモニタで最近使った窓のタイル（なければ選ばない）
        this._sel = -1;
        let i0 = this._tiles.findIndex(t => t.layers.includes(data.focus));
        const crossed = !!this._enterFrom;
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
        const keep = this._keepSel;
        this._keepSel = null;
        if (keep && !this._pickRecent && !crossed) {                // 描き直し: 選んでいた窓（空のタイルなら同じ枠）を選び続ける
            let j = keep.id !== null ? this._tiles.findIndex(t => t.layers.includes(keep.id)) : -1;
            if (j < 0 && keep.id === null) j = this._tiles.findIndex(t => t.top === null && t.real.every((v, k) => Math.abs(v - keep.rect[k]) <= 2));
            if (j >= 0) i0 = j;
        }
        this._pickRecent = false;
        if (i0 >= 0) this._select(i0);
    }
}
