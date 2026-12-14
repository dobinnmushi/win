// win-mode の試験の運転役。有効にした十数秒後に、仮想キーボードで Super 単押しからキー列（$WINMODE_TEST_KEYS）を押し、
// 押すたびに前面の窓の位置を $WINMODE_TEST_OUT へ書く。キー列の特別な語: Super（単押し）・SHOT（画面を $WINMODE_TEST_SHOT へ撮る）・
// SHOT:名前・CLICK:x,y（左クリック）・TYPE:文字列・WA-x（Super+Alt+x）・W-x（Super+x）・C-x（Ctrl+x）・TAKEOVER-ON/OFF（乗っ取りの切り替え）・
// ADD-ALT-N（キーの表に 1 件足す）。押し始めは、有効にしてから WINMODE_TEST_DELAY 秒後（既定 14）。
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const OUT = GLib.getenv('WINMODE_TEST_OUT');
const FAST = !!GLib.getenv('WINMODE_TEST_FAST');
const GAP = Number(GLib.getenv('WINMODE_TEST_GAP') || 700);        // キーを押してから状態を記録するまでの間隔（ミリ秒）。小さくすると、応答の速さを見られる      // 押す間隔を詰める（一覧が届く前の先行入力の試験）
const log = s => {
    const o = Gio.File.new_for_path(OUT).append_to(Gio.FileCreateFlags.NONE, null);
    o.write_all(s + '\n', null); o.close(null);
};
const where = () => {
    const w = global.display.focus_window;
    if (!w) return 'none';
    const r = w.get_frame_rect();
    return `(${r.x},${r.y})#${w.get_id() % 1000}`;
};

export default class extends Extension {
    enable() {
        this._t = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, Number(GLib.getenv('WINMODE_TEST_DELAY') || 14), () => { this._run(); return GLib.SOURCE_REMOVE; });
    }
    disable() { if (this._t) GLib.source_remove(this._t); }

    _run() {
        const dev = Clutter.get_default_backend().get_default_seat().create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        const ptr = Clutter.get_default_backend().get_default_seat().create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);    // CLICK 用（使うたびに作ると、届かない）
        ptr.notify_absolute_motion(GLib.get_monotonic_time(), 1, 1);
        const down = k => dev.notify_keyval(GLib.get_monotonic_time(), k, Clutter.KeyState.PRESSED);
        const up = k => dev.notify_keyval(GLib.get_monotonic_time(), k, Clutter.KeyState.RELEASED);
        const keys = (GLib.getenv('WINMODE_TEST_KEYS') || 'Escape').split(' ');
        log(`windows: ${global.get_window_actors().length}; start focus ${where()}`);
        let t = 100;
        const at = (f) => { GLib.timeout_add(GLib.PRIORITY_DEFAULT, t, () => { f(); return GLib.SOURCE_REMOVE; }); };
        const step = (name) => {
            at(() => {
                if (name === 'SHOT' || name.startsWith('SHOT:')) {      // SHOT:名前 は、$WINMODE_TEST_SHOT と同じ場所の shot-名前.png へ
                    const st = new Shell.Screenshot();
                    const base = GLib.getenv('WINMODE_TEST_SHOT');
                    const path = name === 'SHOT' ? base : `${GLib.path_get_dirname(base)}/shot-${name.slice(5)}.png`;
                    const stream = Gio.File.new_for_path(path).replace(null, false, Gio.FileCreateFlags.NONE, null);
                    st.screenshot(false, stream, (o, res) => { try { st.screenshot_finish(res); } catch (e) { log(`screenshot failed: ${e.message}`); } stream.close(null); });
                    return;
                }
                if (name.startsWith('WA-')) {              // WA-m など: Super と Alt を押しながら
                    const k = Clutter.unicode_to_keysym(name.codePointAt(3));
                    down(Clutter.KEY_Super_L); down(Clutter.KEY_Alt_L); down(k); up(k); up(Clutter.KEY_Alt_L); up(Clutter.KEY_Super_L);
                    return;
                }
                if (name === 'TAKEOVER-ON' || name === 'TAKEOVER-OFF') {      // 乗っ取りの設定を、動いている途中で切り替える
                    Main.extensionManager.lookup('win-mode@local').stateObj._settings.set_boolean('takeover-super', name === 'TAKEOVER-ON');
                    return;
                }
                if (name.startsWith('CLICK:')) {           // CLICK:x,y: 仮想のマウスで、論理座標 (x, y) を左クリック
                    const [x, y] = name.slice(6).split(',').map(Number);
                    ptr.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                        ptr.notify_button(GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
                            ptr.notify_button(GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
                            return GLib.SOURCE_REMOVE;
                        });
                        return GLib.SOURCE_REMOVE;
                    });
                    return;
                }
                if (name.startsWith('TYPE:')) {            // TYPE:文字列: 1 文字ずつ打つ（_ は空白）
                    for (const ch of name.slice(5).replace(/_/g, ' ')) {
                        const k = Clutter.unicode_to_keysym(ch.codePointAt(0));
                        down(k); up(k);
                    }
                    return;
                }
                if (name === 'ADD-ALT-N') {                // 動いている途中で、表に Super+Alt+N → win nav next を足す（登録し直しの試験）
                    const st = Main.extensionManager.lookup('win-mode@local').stateObj._settings;
                    const cur = st.get_value('shortcuts').deepUnpack();
                    st.set_value('shortcuts', new GLib.Variant('a(ss)', [...cur, ['<Super><Alt>n', 'win nav next']]));
                    return;
                }
                if (name.startsWith('W-')) {               // W-i など: Super を押しながら
                    const k = Clutter.unicode_to_keysym(name.codePointAt(2));
                    down(Clutter.KEY_Super_L); down(k); up(k); up(Clutter.KEY_Super_L);
                    return;
                }
                if (name.startsWith('C-')) {               // C-p など: Ctrl を押しながら
                    const k = Clutter.unicode_to_keysym(name.codePointAt(2));
                    down(Clutter.KEY_Control_L); down(k); up(k); up(Clutter.KEY_Control_L);
                    return;
                }
                const sym = name === 'Super' ? Clutter.KEY_Super_L
                    : [...name].length === 1 ? Clutter.unicode_to_keysym(name.codePointAt(0)) : Clutter[`KEY_${name}`];
                if (sym === undefined) { log(`unknown key ${name}`); return; }
                down(sym);
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => { up(sym); return GLib.SOURCE_REMOVE; });
            });
            t += name === 'Super' ? 300 : (FAST ? 30 : GAP);        // Super は離してから次のキーを押す（押している間は、組み合わせになってしまう）
            at(() => {
                const le = Main.extensionManager.lookup('win-mode@local')?.stateObj?.lastEnter;
                const so = Main.extensionManager.lookup('win-mode@local')?.stateObj;
                const cs = so?.cmdState?.();
                const ps = so?.pickState?.();
                const hs = so?.helpState?.();
                log(`after ${name}: focus ${where()}; modal ${Main.modalCount}; mode ${so?._root ? 'on' : 'off'}; overview ${Main.overview.visible ? 'on' : 'off'}; windows ${global.get_window_actors().length}; minimized ${global.get_window_actors().filter(a => a.meta_window.minimized).length}` +
                    (cs ? `; cmd=${JSON.stringify(cs)}` : '') + (ps ? `; pick=${JSON.stringify(ps)}` : '') + (hs ? `; help=${JSON.stringify(hs)}` : '') +
                    (name === 'Super' && le ? `; enter cached=${le.cached} ${le.ms.toFixed(1)}ms; last win slots ${Main.extensionManager.lookup('win-mode@local').stateObj.lastFetchMs?.toFixed(0)}ms` : ''));
            });
            t += 100;
        };
        for (const k of (GLib.getenv('WINMODE_TEST_NOSUPER') ? keys : ['Super', ...keys])) step(k);
        t += 1500;
        at(() => log(`settled: focus ${where()}; modal ${Main.modalCount}`));
        at(() => log('done'));
    }
}
