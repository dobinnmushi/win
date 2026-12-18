// 閉じるときの確認（closeprompt.js）・アプリの通称での検索（flows.js）・変換中の判定（barekeys.js）を、GNOME Shell の部品を偽物にして試す。
// 本物の窓・アクセシビリティ（AT-SPI）は見ない（lib/win/win/closeprompt.py は別に、実機か画面なしの GTK で確かめる）。
// 使い方: node --import ./tests/winmode/stub/reg.mjs tests/winmode/closeprompt-smoke.mjs
import assert from 'node:assert/strict';
const dir = new URL('../../extension/win-mode@local', import.meta.url).href;
const GLib = (await import('gi://GLib')).default;
const cp = await import(dir + '/closeprompt.js');
const {ensureApps, launchProviders} = await import(dir + '/flows.js');
const {imeComposing} = await import(dir + '/barekeys.js');

// 時間を進める偽の GLib.timeout_add
let timers = [];
GLib.timeout_add = (_p, ms, f) => { timers.push({ms, f}); return timers.length; };
const flush = async () => { for (let k = 0; k < 20; k++) { const t = timers; timers = []; t.forEach(x => x.f()); await new Promise(r => setImmediate(r)); } };

function fakeWindow(id, {title = 'メモ', pid = 100} = {}) {
    const w = {id, handlers: {}, n: 0, get_pid: () => pid, get_title: () => title, get_wm_class: () => 'editor',
        connect(name, f) { this.handlers[++this.n] = [name, f]; return this.n; }, disconnect(i) { delete this.handlers[i]; },
        emit(name) { Object.values(this.handlers).filter(([n]) => n === name).forEach(([, f]) => f()); },
        find_root_ancestor() { return this.parent || this; }};
    return w;
}
let windows = [];
globalThis.global = {get_window_actors: () => windows.map(m => ({meta_window: m})), get_current_time: () => 0};

function fakeExt(answers) {
    const calls = [];
    const ext = {_root: {}, calls, left: 0,
        _leave() { this.left++; this._root = null; },
        _refreshSoon() {},
        _helper: {request: async req => { calls.push(req); const a = answers[req.op]; return typeof a === 'function' ? a(req) : a; }},
        _picker: {isOpen: false, opts: null, open(o) { this.isOpen = true; this.opts = o; }, close() { this.isOpen = false; }}};
    return ext;
}
let activated = [];
cp.deps.activate = m => activated.push(m.id);
let n = 0;
const t = async (name, f) => { await f(); n++; console.log('ok', name); };

await t('閉じた窓には何もしない', async () => {
    const w = fakeWindow(1); windows = [w];
    const ext = fakeExt({});
    cp.watchClose(ext, w);
    w.emit('unmanaged'); windows = [];
    await flush();
    assert.equal(ext.calls.length, 0); assert.equal(ext._picker.isOpen, false);
});

await t('残った窓の確認を一覧に出し、選んだボタンを押す', async () => {
    const w = fakeWindow(2); windows = [w];
    const ext = fakeExt({closeprompt: {prompt: {title: '', text: '変更を保存しますか？', buttons: ['キャンセル', '保存しない', '保存']}}, closepress: {ok: true}});
    cp.watchClose(ext, w);
    await flush();
    assert.deepEqual(ext.calls[0], {op: 'closeprompt', pid: 100, title: null});
    assert.equal(ext._picker.isOpen, true);
    assert.deepEqual(ext._picker.opts.items.map(i => i.label), ['キャンセル', '保存しない', '保存']);
    assert.match(ext._picker.opts.message, /変更を保存しますか/);
    ext._picker.close(); await ext._picker.opts.onSelect(ext._picker.opts.items[1]);
    await flush();
    assert.deepEqual(ext.calls[1], {op: 'closepress', pid: 100, title: null, index: 1, label: '保存しない'});
    assert.equal(ext.left, 0);
});

await t('別の窓の確認は、その題名を添えて読む', async () => {
    const w = fakeWindow(3), d = fakeWindow(4, {title: '確認'}); d.parent = w; windows = [w, d];
    const ext = fakeExt({closeprompt: {prompt: {title: '確認', text: '', buttons: ['OK']}}});
    cp.watchClose(ext, w);
    await flush();
    assert.equal(ext.calls[0].title, '確認');
    ext._picker.opts.onCancel();
});

await t('読めなければ、2 回試してから、モードを抜けて確認の窓を前に出す（A）', async () => {
    activated = [];
    const w = fakeWindow(5), d = fakeWindow(6, {title: '確認'}); d.parent = w; windows = [w, d];
    const ext = fakeExt({closeprompt: {prompt: null}});
    cp.watchClose(ext, w);
    await flush();
    assert.equal(ext.calls.filter(c => c.op === 'closeprompt').length, 2);
    assert.equal(ext.left, 1); assert.deepEqual(activated, [6]);
});

await t('1 回目の読み取りが打ち切られる長さだったら、読み直さずに A にする', async () => {
    activated = [];
    const w = fakeWindow(9); windows = [w];
    const ext = fakeExt({closeprompt: () => { globalThis.__now = (globalThis.__now ?? 0) + 4000 * 1000; return {prompt: null}; }});
    cp.watchClose(ext, w);
    await flush();
    assert.equal(ext.calls.filter(c => c.op === 'closeprompt').length, 1);
    assert.equal(ext.left, 1);
    globalThis.__now = 0;
});

await t(': や ? を開いている間は、確認の一覧を出さずに待ち、閉じたら出す', async () => {
    const w = fakeWindow(10); windows = [w];
    const ext = fakeExt({closeprompt: {prompt: {title: '', text: '保存しますか', buttons: ['保存しない']}}});
    ext._cmd = {isOpen: true};
    cp.watchClose(ext, w);
    await flush();
    assert.equal(ext._picker.isOpen, false); assert.equal(ext.left, 0);
    ext._cmd.isOpen = false; ext._helpPanel = {isOpen: true};
    await flush();
    assert.equal(ext._picker.isOpen, false);
    ext._helpPanel.isOpen = false;
    await flush();
    assert.equal(ext._picker.isOpen, true);
    ext._picker.opts.onCancel();
});

await t('複数の窓は 1 つずつ順に尋ねる', async () => {
    const a = fakeWindow(7, {pid: 1}), b = fakeWindow(8, {pid: 2}); windows = [a, b];
    const ext = fakeExt({closeprompt: req => ({prompt: {title: '', text: `pid ${req.pid}`, buttons: ['閉じる']}})});
    cp.watchClose(ext, a); cp.watchClose(ext, b);
    await flush();
    assert.equal(ext.calls.length, 1); assert.match(ext._picker.opts.message, /pid 1/);
    const o = ext._picker.opts; ext._picker.close(); o.onCancel();
    await flush();
    assert.equal(ext.calls.length, 2); assert.match(ext._picker.opts.message, /pid 2/);
    ext._picker.close(); ext._picker.opts.onCancel();
});

await t('一覧を出している間に窓が閉じたら、一覧をしまう', async () => {
    const w = fakeWindow(9); windows = [w];
    const ext = fakeExt({closeprompt: {prompt: {title: '', text: '', buttons: ['保存']}}});
    cp.watchClose(ext, w);
    await flush();
    assert.equal(ext._picker.isOpen, true);
    windows = []; w.emit('unmanaged');
    assert.equal(ext._picker.isOpen, false);
});

await t('通称で、! なしでも ! でもアプリが出る。通称のないアプリは今までどおり', async () => {
    const apps = [{name: '音律譜', desc: '音律譜', icon: '', cmd: 'floorp --start-ssb x', aliases: ['onritsufu']},
        {name: 'Calculator', desc: '電卓', icon: '', cmd: 'gnome-calculator'}];
    const ext = {_helper: {request: async () => ({apps})}};
    await ensureApps(ext);
    const picker = {refresh() {}};
    ext._picker = picker;
    const p = launchProviders(ext, picker);
    assert.deepEqual(p.tail('onri').map(a => a.label), ['音律譜']);
    assert.equal(p.tail('onri')[0].desc, '起動 · onritsufu · 音律譜');
    assert.deepEqual(p.tail('音律').map(a => a.label), ['音律譜']);
    assert.deepEqual(p.extra('!onr').map(a => a.label).slice(0, 1), ['音律譜']);
    assert.deepEqual(p.tail('calc').map(a => a.label), ['Calculator']);
    assert.equal(p.tail('calc')[0].desc, '起動 · 電卓');
    assert.deepEqual(p.extra('!').map(a => a.label), ['音律譜', 'Calculator']);
});

await t('一覧は開くたびに取り直す（通称の変更を反映）', async () => {
    let k = 0;
    const ext = {_helper: {request: async () => ({apps: [{name: 'A', desc: '', icon: '', cmd: 'a', aliases: k++ ? ['alpha'] : []}]})}};
    await ensureApps(ext);
    let refreshed = 0;
    const picker = {refresh() { refreshed++; }};
    ext._picker = picker;
    const p = launchProviders(ext, picker);
    await new Promise(r => setImmediate(r));
    assert.equal(refreshed, 1);
    assert.deepEqual(p.tail('alph').map(a => a.label), ['A']);
});

await t('変換中の判定', async () => {
    assert.equal(imeComposing({clutter_text: {has_preedit: () => true}}), true);
    assert.equal(imeComposing({clutter_text: {has_preedit: () => false}}), false);
    assert.equal(imeComposing({clutter_text: {}}), false);
    assert.equal(imeComposing(null), false);
});
console.log(`${n} 件 ok`);
