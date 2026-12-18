// win mode が止まらないための仕掛け（窓の並びを待つ間の Esc・5 秒で抜けて補助プロセスを起こし直す・部品を閉じたあとの入力先・
// 入力先を見失ったときの戻し・補助プロセスを起こし直したあとの依頼）を、GNOME Shell の部品を偽物にして試す。
// 本物の入力先（Clutter のキーの行き先）は見ない（実機で確かめる）。
// 使い方: node --import ./tests/winmode/stub/reg.mjs tests/winmode/loading-smoke.mjs
import assert from 'node:assert/strict';
const dir = new URL('../../extension/win-mode@local', import.meta.url).href;
const GLib = (await import('gi://GLib')).default;
const Clutter = (await import('gi://Clutter')).default;
const Gio = (await import('gi://Gio')).default;
const ext = await import(dir + '/extension.js');
const WinMode = ext.default;
const {Picker} = await import(dir + '/picker.js');
const {Helper} = await import(dir + '/cmdline.js');

// 時間を進める偽の GLib.timeout_add
let timers = new Map(), seq = 0;
GLib.timeout_add = (_p, ms, f) => { timers.set(++seq, {ms, f}); return seq; };
GLib.source_remove = id => { timers.delete(id); };
GLib.SOURCE_REMOVE = false;
GLib.timeout_add_seconds = () => 0;
Gio.Settings = class { get_strv() { return []; } };      // 1 キーのショートカット（barekeys.js）は、ないことにする
const fire = () => { const t = [...timers.values()]; timers = new Map(); t.forEach(x => x.f()); };

// キーの名前（keyName）と記号
const NAMES = {65307: 'Escape', 106: 'j'};
Clutter.KEY_Escape = 65307;
Clutter.keyval_name = s => NAMES[s];
Clutter.keysym_to_unicode = s => (s === 106 ? 106 : 0);
Clutter.ModifierType = {CONTROL_MASK: 4, SHIFT_MASK: 1};
const key = sym => ({get_key_symbol: () => sym, get_state: () => 0});

let focusActor = null;
globalThis.global = {get_current_time: () => 0, stage: {get_key_focus: () => focusActor}};

let n = 0;
const t = async (name, f) => { await f(); n++; console.log('ok', name); };

function fresh() {
    const w = new WinMode();
    const log = [];
    w._root = {grab_key_focus: () => { focusActor = 'root'; log.push('root-focus'); }};
    w._token = {};
    w._data = null;
    w._pending = [];
    w._origin = {activate: () => log.push('origin')};
    w._leave = () => { log.push('leave'); w._token = null; w._root = null; w._stopLoadTimer(); };
    w._helper = {stop: () => log.push('stop')};
    w._feed = k => log.push(['feed', k]);
    return {w, log};
}

await t('窓の並びを待つ間のキーはためる。Esc はためずに、すぐ抜けて元の窓に戻る', async () => {
    const {w, log} = fresh();
    assert.equal(w._onKeyInner(key(106)), Clutter.EVENT_STOP);
    assert.deepEqual(w._pending, ['j']);
    w._onKeyInner(key(65307));
    assert.deepEqual(w._pending, []);
    assert.deepEqual(log, ['leave', 'origin']);
});

await t('窓の並びが届けば、Esc は今までどおり割り当て（cancel）に渡す', async () => {
    const {w, log} = fresh();
    w._data = {};
    w._onKeyInner(key(65307));
    assert.deepEqual(log, [['feed', 'Escape']]);
});

await t(`窓の並びが ${ext.LOAD_TIMEOUT_MS} ミリ秒届かなければ、抜けて補助プロセスを止める（次の依頼で起こし直される）`, async () => {
    const {w, log} = fresh();
    w._fetching = Promise.resolve();
    w._startLoadTimer(w._token);
    assert.equal([...timers.values()][0].ms, 5000);
    fire();
    assert.deepEqual(log, ['leave', 'stop']);
    assert.equal(w._fetching, null);
});

await t('届いたあと・抜けたあとは、時間切れにしない', async () => {
    let {w, log} = fresh();
    w._startLoadTimer(w._token);
    w._data = {};
    fire();
    assert.deepEqual(log, []);
    ({w, log} = fresh());
    w._startLoadTimer(w._token);
    w._leave();                         // 抜けると、時計も止まる
    assert.equal(timers.size, 0);
    fire();
    assert.deepEqual(log, ['leave']);
});

function panel(name, log) {
    return {isOpen: true, inside: false, holds(a) { return a === name; }, focus() { focusActor = name; log.push(`${name}-focus`); },
            cancel() { this.isOpen = false; log.push(`${name}-cancel`); }};
}

await t('部品の入力欄にいるキーは、今までどおり部品に任せる（入力欄が使わなかったキーも）', async () => {
    const {w, log} = fresh();
    w._data = {};
    w._cmd = panel('cmd', log);
    focusActor = 'cmd';
    assert.equal(w._onKeyInner(key(106)), Clutter.EVENT_PROPAGATE);
    assert.deepEqual(log, []);
});

await t('部品が開いているのに入力先がその外なら、入力先を戻す。Esc ならその部品を閉じる', async () => {
    const {w, log} = fresh();
    w._data = {};
    w._cmd = panel('cmd', log);
    focusActor = 'root';
    assert.equal(w._onKeyInner(key(106)), Clutter.EVENT_STOP);
    assert.deepEqual(log, ['cmd-focus']);
    focusActor = null;
    w._onKeyInner(key(65307));
    assert.deepEqual(log, ['cmd-focus', 'cmd-cancel']);
});

await t('選択部品と : が両方開いていれば、選択部品のほうを先に見る', async () => {
    const {w, log} = fresh();
    w._data = {};
    w._cmd = panel('cmd', log); w._picker = panel('picker', log);
    focusActor = 'root';
    w._onKeyInner(key(106));
    assert.deepEqual(log, ['picker-focus']);
});

await t('部品が閉じたら、まだ開いている部品へ、なければモードへ入力先を戻す', async () => {
    const {w, log} = fresh();
    w._cmd = panel('cmd', log); w._picker = {isOpen: false}; w._helpPanel = {isOpen: false};
    w._refocus();
    assert.deepEqual(log, ['cmd-focus']);
    w._cmd.isOpen = false;
    w._refocus();
    assert.deepEqual(log, ['cmd-focus', 'root-focus']);
});

await t('選択部品は閉じると onClose を呼び、Esc（cancel）は閉じてから onCancel を呼ぶ', async () => {
    const log = [];
    const p = new Picker({parent: {add_child() {}}, getArea: () => ({x: 0, y: 0, width: 100, height: 100}), onClose: () => log.push(['close', p.isOpen])});
    p._open = true; p._opts = {onCancel: () => log.push('cancel')};
    p.cancel();
    assert.deepEqual(log, [['close', false], 'cancel']);
    p.close();                          // 閉じているときは何もしない
    assert.equal(log.length, 2);
});

await t('補助プロセスが終わったとき、断るのはそのプロセスへの依頼だけ（起こし直したあとの依頼は残る）', async () => {
    const procs = [];
    Gio.SubprocessFlags = {STDIN_PIPE: 1, STDOUT_PIPE: 2, STDERR_SILENCE: 4};
    Gio.SubprocessLauncher = class { spawnv() {
        const p = {get_stdin_pipe: () => ({write_all() {}, flush() {}}), get_stdout_pipe: () => ({}),
                   wait_async(_c, f) { this.exit = f; }, force_exit() {}};
        procs.push(p); return p; } };
    Gio.DataInputStream = class { read_line_async() {} };
    const h = new Helper();
    const results = [];
    h.request({op: 'a'}).then(() => results.push('a ok'), e => results.push(`a: ${e.message}`));
    h.stop();
    h.request({op: 'b'}).then(() => results.push('b ok'), e => results.push(`b: ${e.message}`));
    procs[0].exit();                    // 止めた古いプロセスが、遅れて終わる
    await new Promise(r => setImmediate(r));
    assert.deepEqual(results, ['a: 補助プロセスが終わりました']);
    assert.equal(h._pending.size, 1);
    h.stop();
});

console.log(`${n} 件 ok`);
