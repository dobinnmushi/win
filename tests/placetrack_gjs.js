// win-helper@local の placetrack.js（モニタをつなぎ直したときに窓を戻す）の流れを、Shell の外（gjs）で確かめる。
// 使い方: gjs -m tests/placetrack_gjs.js（模擬のモニタ・窓で、外す → 一画面で動かす → つなぎ直す、を流す。10 秒ほどかかる）
// Shell の本物の動き（mutter が窓をどう動かすか、Pin が効くか）は確かめられない。
import GLib from 'gi://GLib';
import System from 'system';

const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const extDir = GLib.build_filenamev([here, '..', 'extension', 'win-helper@local']);
const tmp = GLib.dir_make_tmp('placetrack-XXXXXX');
for (const name of ['placetrack.js', 'placemem.js']) {
    let text = new TextDecoder().decode(GLib.file_get_contents(GLib.build_filenamev([extDir, name]))[1]);
    text = text.replace("import Meta from 'gi://Meta';", 'const Meta = {WindowType: {NORMAL: 0}};');
    GLib.file_set_contents(GLib.build_filenamev([tmp, name]), text);
}
const {PlacementTracker} = await import(`file://${tmp}/placetrack.js`);

let fails = 0;
const check = (label, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    fails += !ok;
    print(`${ok ? 'OK ' : 'NG '} ${label}: ${JSON.stringify(got)}${ok ? '' : `（期待 ${JSON.stringify(want)}）`}`);
};

// 信号を出せる模擬
class Emitter {
    constructor() { this._h = new Map(); this._n = 0; }
    connect(sig, fn) {
        if (this.signals && !this.signals.includes(sig))
            throw new TypeError(`No signal '${sig}'`);
        this._h.set(++this._n, [sig, fn]);
        return this._n;
    }
    disconnect(id) { this._h.delete(id); }
    emit(sig, ...args) {
        for (const [s, fn] of [...this._h.values()]) {
            if (s === sig)
                fn(this, ...args);
        }
    }
    count() { return this._h.size; }
}

// モニタ: [ID の材料, 番号, 作業領域]
let monitors = [];
const setMonitors = list => { monitors = list; };
const mm = new Emitter();
mm.signals = ['monitors-changed', 'monitors-changing'];
mm.get_logical_monitors = () => monitors.map(([m, index]) => ({
    get_number: () => index,
    get_monitors: () => [{get_connector: () => m.connector, get_vendor: () => m.vendor, get_product: () => m.product, get_serial: () => m.serial}],
}));
const workArea = i => {
    const m = monitors.find(([, index]) => index === i);
    const [x, y, width, height] = m[2];
    return {x, y, width, height};
};

const log = [];
let nextId = 1;
const ws = n => ({index: () => n});
class Win extends Emitter {
    constructor(mon, rect, {max = false, full = false, min = false, desk = 0} = {}) {
        super();
        this.id = nextId++; this.mon = mon; this.rect = rect; this.max = max; this.full = full; this.minimized = min; this.desk = desk;
    }
    get_id() { return this.id; }
    get_window_type() { return 0; }
    get_monitor() { return this.mon; }
    get_frame_rect() { const [x, y, width, height] = this.rect; return {x, y, width, height}; }
    is_maximized() { return this.max; }
    is_fullscreen() { return this.full; }
    is_on_all_workspaces() { return false; }
    get_workspace() { return ws(this.desk); }
    // 利用者や mutter が動かした（信号も出す）
    moveTo(mon, rect) { this.mon = mon; this.rect = rect; this.emit('position-changed'); this.emit('size-changed'); }
    move_resize_frame(user, x, y, w, h) { log.push(['move', this.id, x, y, w, h]); this.rect = [x, y, w, h]; }
    move_to_monitor(i) { log.push(['monitor', this.id, i]); this.mon = i; }
    maximize() { log.push(['max', this.id]); this.max = true; }
    unmaximize() { log.push(['unmax', this.id]); this.max = false; }
    change_workspace_by_index(i) { log.push(['desk', this.id, i]); this.desk = i; }
}

const display = new Emitter();
const wins = [];
globalThis.global = {
    backend: {get_monitor_manager: () => mm},
    display,
    workspace_manager: {
        get_active_workspace: () => ({get_work_area_for_monitor: workArea}),
        get_n_workspaces: () => 4,
    },
    get_window_actors: () => wins.map(w => ({meta_window: w})),
};

const wait = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return GLib.SOURCE_REMOVE; }));

// 内蔵（EDID が読めない → 差し口の名前で見分ける）と外付け（EDID あり）
const LAPTOP = {connector: 'eDP-1', vendor: 'unknown', product: 'unknown', serial: 'unknown'};
const EXT = {connector: 'DP-1', vendor: 'LEN', product: 'E27Q-40', serial: 'V1'};
const EXT_DOCK = {...EXT, connector: 'DP-5'};            // 同じモニタを、ドックの別の差し口に挿した
setMonitors([[LAPTOP, 0, [0, 0, 1000, 1000]], [EXT, 1, [1000, 0, 1000, 1000]]]);

const w1 = new Win(1, [1000, 0, 500, 1000]);              // 外付けの左半分
const w2 = new Win(1, [1000, 0, 1000, 1000], {max: true}); // 外付けで最大化（解いたら戻る枠は知らない）
const w3 = new Win(0, [0, 0, 1000, 500], {desk: 2});      // 内蔵の上半分、3 番目のデスクトップ
const w4 = new Win(1, [1500, 0, 500, 500], {min: true});  // 外付けの右上で最小化
wins.push(w1, w2, w3, w4);

let stages = 'S-two';
const sets = [];
const pins = [];
const tr = new PlacementTracker({
    getStages: () => stages,
    setStages: json => { sets.push(json); stages = json; },
    pin: (id, x, y, w, h, ms) => { pins.push([id, x, y, w, h]); const win = wins.find(v => v.id === id); win.rect = [x, y, w, h]; return true; },
});
tr.enable();
const TWO = 'CONNECTOR:eDP-1|EDID:LEN:E27Q-40:V1';
const ONE = 'CONNECTOR:eDP-1';
check('はじめの構成の名前', tr.info().key, TWO);
check('今ある窓をすぐ覚える', tr.info().layouts, {[TWO]: {wins: 4, stages: false}});
check('窓ごとに信号を繋ぐ（7 種＋閉じた）', w1.count(), 8);

// 1. 外付けを外す。mutter 50 は monitors-changing を出してから窓を動かし、monitors-changed を出す
w1.moveTo(1, [1000, 0, 600, 1000]);                       // 外す直前に利用者が少し広げた（まだ落ち着き待ち）
mm.emit('monitors-changing');
check('外す直前の動きも、記録を止める前に覚える', tr.info().frozen, true);
setMonitors([[LAPTOP, 0, [0, 0, 1000, 1000]]]);
w1.moveTo(0, [0, 0, 600, 1000]);                          // mutter が内蔵へ寄せる
w2.moveTo(0, [0, 0, 1000, 1000]);
w4.moveTo(0, [500, 0, 500, 500]);
mm.emit('monitors-changed');
await wait(800);
check('初めての構成（一画面）では窓を動かさない', [pins, log], [[], []]);
check('段の記録は差し替えない', sets, []);
check('一画面に変わったと覚える', [tr.info().key, tr.info().last.known], [ONE, false]);
stages = 'S-one';                                         // 一画面のあいだに win が段の記録を作り直した
await wait(2700);
check('落ち着いたら一画面の配置を覚える（二画面の記憶は残す）', tr.info().layouts, {[TWO]: {wins: 4, stages: true}, [ONE]: {wins: 4, stages: false}});

// 2. 一画面のあいだに窓を動かす・新しい窓を開く・窓を閉じる
w1.moveTo(0, [0, 500, 500, 500]);
const w5 = new Win(0, [100, 100, 300, 300]);
wins.push(w5);
display.emit('window-created', w5);
await wait(800);
check('一画面のあいだの動きは一画面の記憶へ（新しい窓も）', tr.info().layouts[ONE].wins, 5);
w3.emit('unmanaged');
wins.splice(wins.indexOf(w3), 1);
check('閉じた窓は、どの構成からも忘れる', [tr.info().layouts[TWO].wins, tr.info().layouts[ONE].wins], [3, 4]);

// 3. 同じ外付けを、ドックの別の差し口に、横に広くしてつなぎ直す（monitors-changing のない古い mutter の流れ）
mm.emit('monitors-changed');
setMonitors([[LAPTOP, 0, [0, 0, 1000, 1000]], [EXT_DOCK, 1, [1000, 0, 2000, 1000]]]);
w1.moveTo(1, [1000, 500, 500, 500]);                      // mutter が割合で寄せる（大きさはそのまま）
await wait(800);
check('差し口が変わっても同じ構成とみなす', tr.info().key, TWO);
check('二画面のときの段の記録に差し替える', sets, ['S-two']);
check('普通の窓は、二画面のときの割合の場所へ Pin で戻す（作業領域が広がった分だけ広げる）', pins, [[w1.id, 1000, 0, 1200, 1000]]);
check('最大化の窓は外付けへ移して最大化のまま。最小化の窓は出さずに位置だけ', log,
    [['monitor', w2.id, 1], ['move', w4.id, 2000, 0, 1000, 500]]);
check('二画面のときになかった窓（w5）は動かさない', pins.some(p => p[0] === w5.id) || log.some(l => l[1] === w5.id), false);
check('戻した直後は記録を止めている（Pin の置き直しを覚えない）', tr.info().frozen, true);
await wait(2700);
check('落ち着いたら記録を再開', tr.info().frozen, false);

// 4. また外す: 一画面の記憶で戻す（w1 は一画面のあいだに置いた下半分へ）
pins.length = 0; log.length = 0;
mm.emit('monitors-changing');
setMonitors([[LAPTOP, 0, [0, 0, 1000, 1000]]]);
mm.emit('monitors-changed');
await wait(800);
check('一画面の構成へ戻ると、一画面のときの場所へ', pins.find(p => p[0] === w1.id), [w1.id, 0, 500, 500, 500]);
check('一画面のときの段の記録へ差し替える', sets, ['S-two', 'S-one']);

tr.disable();
check('止めたら信号を全部外す', [mm.count(), display.count(), w1.count()], [0, 0, 0]);
print(`不一致: ${fails}`);
System.exit(fails ? 1 : 0);
