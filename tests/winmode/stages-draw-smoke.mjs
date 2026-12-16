// 段の最上段の描き方（_draw）を、GNOME Shell の部品を偽物にして試す（段の実装の手順 3）。
// 見た目そのものは見ない（実機か tests/winmode/run.sh で確かめる）。置き場所・空のタイル・重なりのアイコン・棚の番号と hjkl の届き方を見る。
// 使い方: node --import ./tests/winmode/stub/reg.mjs tests/winmode/stages-draw-smoke.mjs
import assert from 'node:assert/strict';
const dir = new URL('../../extension/win-mode@local', import.meta.url).href;
const {default: WinMode} = await import(dir + '/extension.js');

// 窓 ID → 外枠。重なり順は配列の順（奥 → 手前）
const frames = {1: [0, 0, 960, 1080], 2: [960, 0, 480, 1080], 3: [960, 0, 480, 1080], 5: [300, 300, 800, 600]};
let order = [1, 2, 3, 5];
const actor = id => ({x: frames[id][0], y: frames[id][1], width: frames[id][2], height: frames[id][3],
  meta_window: {get_id: () => id, get_frame_rect: () => ({x: frames[id][0], y: frames[id][1], width: frames[id][2], height: frames[id][3]}),
                get_wm_class: () => `app${id}`, activate: () => {}}});
globalThis.global = {
  get_current_time: () => 0,
  get_window_actors: () => order.map(actor),
  display: {get_tab_list: () => [], focus_window: null},
  workspace_manager: {get_active_workspace: () => null},
};

function fresh() {
  const w = new WinMode();
  w._root = {}; w._token = {};
  w._mon = {x: 0, y: 0, width: 1920, height: 1080, index: 0};
  w._layer = {children: [], add_child(c) { this.children.push(c); }, destroy_all_children() { this.children = []; }};
  w._forcedTop = new Map();
  w._pendingLabel = null; w._emptyLabel = null;
  w._notify = () => {};
  return w;
}
// 最上段: 左半分に窓 1、真ん中の列に重なり（窓 2・3）、右の列は空のタイル。段の外に窓 5（棚）
const data = {
  tiles: [
    {index: 1, rect: [0, 0, 960, 1080], layers: [1], top: 1, tile: [0, 0, 960, 1080]},
    {index: 2, rect: [960, 0, 480, 1080], layers: [2, 3], top: 3, tile: [960, 0, 480, 1080]},
    {index: 3, rect: [1440, 0, 480, 1080], layers: [], top: null, empty: true, tile: [1440, 0, 480, 1080]},
  ],
  extras: [{index: 4, rect: [300, 300, 800, 600], layers: [5], top: 5, shelf: true}],
  focus: 1,
};

{ const w = fresh();
  w._draw(data);
  assert.deepEqual(w._tiles.map(t => [t.index, t.top, !!t.shelf]), [[1, 1, false], [2, 3, false], [3, null, false], [4, 5, true]]);
  assert.equal(w._sel, 0, '初めの選択は前面の窓のタイル');
  // 最上段は位置関係のまま（縦横同じ倍率）、棚は最上段より下
  const [a, b, c, s] = w._tiles.map(t => t.rect);
  assert.ok(Math.abs(a[0] + a[2] - b[0]) < 1e-6 && Math.abs(b[0] + b[2] - c[0]) < 1e-6, '最上段のタイルは隣り合ったまま');
  assert.ok(Math.abs(a[2] / a[3] - 960 / 1080) < 1e-6, '縦横同じ倍率');
  assert.ok(s[1] >= a[1] + a[3], '棚は最上段の下');
  // 重なりは手前の窓だけ描く（複製は 1 枚）、空のタイルは複製なしで枠（box）
  assert.deepEqual([...w._tiles[1].thumbs.keys()], [3]);
  assert.equal(w._tiles[2].thumbs.size, 0);
  assert.ok(w._tiles[2].box && w._tiles[2].box.w > 0);
  // 番号: 4 つ（棚の 4 番まで）。棚の番号の札は小さい
  const badges = w._layer.children.filter(x => typeof x.style_class === 'string' && x.style_class.startsWith('winmode-badge'));
  assert.deepEqual(badges.map(x => x.text), ['1', '2', '3', '4']);
  assert.ok(badges[3].style_class.includes('winmode-badge-shelf'));
  // 空の枠と棚の帯
  assert.equal(w._layer.children.filter(x => x.style_class === 'winmode-cell winmode-cell-empty').length, 1);
  assert.equal(w._layer.children.filter(x => x.style_class === 'winmode-shelf').length, 1);
  // 重なりのアイコンの札（窓 2・3、手前の 3 を強調）
  const icons = w._layer.children.find(x => x.style_class === 'winmode-stackicons');
  assert.deepEqual(icons.children.map(x => x.style_class), ['winmode-stackicon', 'winmode-stackicon active']);
  // hjkl: 左下のタイルから j で棚へ、空のタイルにも l で届く
  const go = (i, arg) => { w._sel = i; return w._resolve({verb: 'focus', args: [arg]}, null); };
  assert.equal(go(0, 'down'), 3, 'j で棚');
  assert.equal(go(1, 'right'), 2, 'l で空のタイル');
  assert.equal(w._resolve({verb: 'go', args: ['4']}, null), 3, '4 は棚の窓');
  // 空のタイルを選ぶと、枠はタイルの枠に
  let framed = null;
  w._frame = {set_position: (x, y) => { framed = [x, y]; }, set_size: () => {}, show: () => {}};
  w._select(2);
  assert.deepEqual(framed, [w._tiles[2].box.x, w._tiles[2].box.y]);
  console.log('ok 最上段・空のタイル・重なりのアイコン・棚');
}

{ const w = fresh();
  w._draw(data);
  // 重なりの手前を替える（[ ]）: 描き直して、窓 2 を手前に描く
  w._goToWindow(2);
  assert.deepEqual([...w._tiles[1].thumbs.keys()], [2]);
  assert.equal(w._sel, 1);
  console.log('ok 重なりの手前を替えると描き直す');
}

{ const w = fresh();
  // 棚がなければ、最上段は位置そのまま（縮めない）。窓がいなくなったタイルは空のタイルとして残る
  order = [1, 2];
  w._draw({tiles: data.tiles.map(t => ({...t, layers: t.layers.filter(i => i !== 3)})).map(t => t.index === 2 ? {...t, top: 2} : t),
           extras: [{index: 4, rect: [0, 0, 10, 10], layers: [9], top: 9, shelf: true}], focus: 1});
  assert.deepEqual(w._tiles.map(t => t.rect), [[0, 0, 960, 1080], [960, 0, 480, 1080], [1440, 0, 480, 1080]]);
  order = [2];
  w._draw({...data, focus: 2});
  assert.deepEqual(w._tiles.filter(t => !t.shelf).map(t => t.top), [null, 2, null], '閉じた窓 1 のタイルは空に');
  console.log('ok 棚がなければ位置のまま・閉じた窓のタイルは空');
}
console.log('stages draw smoke ok');
