// 拡張（extension.js）の札（f・F・df）・クリック・hjkl とモニタ越えの流れを、GNOME Shell の部品を偽物にして試す（§15）。
// 描画・本物の窓は見ない（見た目と実機の動きは tests/winmode/run.sh か実機で確かめる）。
// 使い方: node --import ./tests/winmode/stub/reg.mjs tests/winmode/positional-smoke.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
const dir = new URL('../../extension/win-mode@local', import.meta.url).href;
const {default: WinMode} = await import(dir + '/extension.js');
const {buildKeymap, KeyEngine} = await import(dir + '/keys.js');
const {map} = buildKeymap(fs.readFileSync(new URL(dir + '/default-keys'), 'utf8'));

let tabList = [];
globalThis.global = {
  get_current_time: () => 0,
  display: {get_tab_list: () => tabList, get_n_monitors: () => 2,
            get_monitor_geometry: i => [{x: 0, y: 0, width: 1920, height: 1080}, {x: 1920, y: 0, width: 1920, height: 1080}][i]},
  workspace_manager: {get_active_workspace: () => null},
};
const mkWin = id => ({get_id: () => id});
const ev = (btn = 1) => ({get_button: () => btn});

function fresh() {
  const w = new WinMode();
  const log = [];
  w._root = {}; w._token = {};
  w._mon = {x: 0, y: 0, width: 1920, height: 1080, index: 0};
  w._layer = {children: [], add_child(c) { this.children.push(c); }};
  w._pendingLabel = {text: '', visible: false};
  w._msgLabel = null;
  w._notify = t => log.push(['notify', t]);
  w._engine = new KeyEngine(map);
  w._data = {};
  // 左半分に 1 枚（id 1）、右半分に重なり 2 枚（id 2, 3）
  w._tiles = [
    {index: 1, layers: [1], top: 1, rect: [0, 0, 960, 1080], real: [0, 0, 960, 1080], thumbs: new Map([[1, {x: 0, y: 0, w: 900, h: 1000}]])},
    {index: 2, layers: [2, 3], top: 2, rect: [960, 0, 960, 1080], real: [960, 0, 960, 1080],
     thumbs: new Map([[2, {x: 970, y: 30, w: 440, h: 500}], [3, {x: 1450, y: 30, w: 440, h: 500}]])},
  ];
  w._sel = 0;
  w._actors = new Map([1, 2, 3].map(id => [id, {x: 0, y: 0, width: 960, height: 1080,
    meta_window: {delete: () => log.push(['close', id]), get_id: () => id, get_frame_rect: () => ({x: 0, y: 0, width: 960, height: 1080}),
                  get_wm_class: () => `app${id}`, get_title: () => ''}}]));
  w._goToWindow = id => log.push(['go', id]);
  w._select = i => { w._sel = i; log.push(['select', i]); };
  w._leave = () => { log.push(['leave']); w._root = null; };
  w._refreshSoon = () => {};
  w._crossMonitor = d => log.push(['cross', d]);
  return {w, log};
}
const keys = (w, ks) => ks.forEach(k => (w._hints ? w._hintKey(k) : w._feed(k)));

{ const {w, log} = fresh();
  keys(w, ['f']);
  assert.ok(w._hints, '札が出る'); assert.equal(w._hints.items.length, 3, '重なりの奥の窓にも札（格子に全部の窓）');
  assert.ok(w._pendingLabel.visible && w._pendingLabel.text.startsWith('札'), '札の案内が残る');
  const lab = Object.fromEntries(w._hints.items.map(it => [it.id, it.label]));
  console.log('札', lab);
  keys(w, [lab[3].toUpperCase()]);           // 大文字（Shift 付き）でも当たる。見えている窓なら、ふつうと同じ
  assert.deepEqual(log, [['go', 3], ['leave']]); assert.equal(w._hints, null);
  console.log('ok f → 札で移って抜ける'); }

{ const {w, log} = fresh();
  keys(w, ['F']); const lab = w._hints.items.find(it => it.id === 2).label;
  keys(w, ['1']); assert.equal(log[0][0], 'notify');           // 当たらない文字は知らせて、札は残る
  assert.ok(w._hints);
  keys(w, [lab]); assert.deepEqual(log.slice(1), [['go', 2]]); assert.ok(w._root, 'F は残る');
  console.log('ok F → 選んで残る・当たらない文字'); }

{ const {w, log} = fresh();
  keys(w, ['f', 'Escape']); assert.equal(w._hints, null); assert.equal(w._pendingLabel.visible, false); assert.deepEqual(log, []);
  keys(w, ['j']);                            // 札を閉じたあとは、ふつうのキー
  console.log('ok Esc で札を取り消し'); }

{ const {w, log} = fresh();
  keys(w, ['d', 'f']); assert.ok(w._hints);
  const lab = w._hints.items.find(it => it.id === 1).label;
  keys(w, [lab]); assert.deepEqual(log, [['close', 1]]);
  console.log('ok df → 札の窓を閉じる'); }

{ const {w, log} = fresh();
  w._onThumbClick(3, ev()); assert.deepEqual(log, [['go', 3]]); assert.ok(w._root);
  globalThis.__now = 1_000_000; w._onThumbClick(3, ev()); assert.deepEqual(log.slice(1), [['go', 3]]);     // 1 秒あいた 2 回目は、また 1 回目
  globalThis.__now = 1_200_000; w._onThumbClick(3, ev()); assert.deepEqual(log.slice(2), [['go', 3], ['leave']]);   // 0.2 秒以内の 2 回目は、選んで抜ける
  globalThis.__now = 0;
  console.log('ok クリック 1 回は選ぶだけ・すばやく 2 回で抜ける'); }

{ const {w, log} = fresh();
  keys(w, ['d']); w._onThumbClick(2, ev()); assert.deepEqual(log, [['close', 2]]); assert.equal(w._engine.active, false);
  console.log('ok d → クリックで、その窓を閉じる'); }

{ const {w, log} = fresh();
  keys(w, ['f']); w._onThumbClick(2, ev()); assert.deepEqual(log, [['go', 2], ['leave']]);
  console.log('ok f → クリックで、その窓へ'); }

{ const {w, log} = fresh();
  assert.equal(w._onThumbClick(2, ev(3)), false); assert.deepEqual(log, []);
  console.log('ok 右クリックは何もしない'); }

{ const {w, log} = fresh();
  tabList = [mkWin(3), mkWin(1), mkWin(2)];
  keys(w, ['l']); assert.deepEqual(log, [['select', 1]]);
  keys(w, ['l']); assert.deepEqual(log.slice(1), [['cross', 'right']]);    // 右端: 隣のモニタへ
  keys(w, ['h', 'h']); assert.deepEqual(log.slice(2), [['select', 0], ['cross', 'left']]);
  keys(w, ['d', 'l']); assert.deepEqual(log.slice(4), [['close', 2]]);       // 操作は、モニタを越えない（dl は右の窓）
  console.log('ok hjkl と端でのモニタ越え'); }
console.log('smoke ok');
