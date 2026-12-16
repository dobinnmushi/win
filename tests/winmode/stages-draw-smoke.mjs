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

{ // 段を選ぶ: a で範囲の段の一覧、n で次、Enter で切り替える（窓を前面に出し、補助プロセスに知らせ、取り直す）
  frames[7] = [0, 0, 960, 1080]; frames[8] = [960, 0, 960, 1080];
  order = [7, 8, 1, 2, 3, 5];
  const raised = [], asked = [];
  const base = global.get_window_actors;
  global.get_window_actors = () => order.map(id => { const a = actor(id); a.meta_window.raise = () => raised.push(id);
                                                    a.meta_window.activate = () => raised.push(`act${id}`); return a; });
  const w = fresh();
  w._helper = {request: async r => { asked.push(r); return {ok: true}; }};
  let refreshed = 0;
  w._refreshNow = async () => { refreshed++; };
  const tree = {rect: [0, 0, 1920, 1080], stages: [
    {key: 's2', expr: null, wins: [1, 2, 3], cells: [{tile: [0, 0, 960, 1080], wins: [1]}, {tile: [960, 0, 480, 1080], wins: [2, 3]},
                                                   {tile: [1440, 0, 480, 1080], wins: []}]},
    {key: 's1', expr: 'lr', wins: [7, 8], cells: [{tile: [0, 0, 960, 1080], wins: [7]}, {tile: [960, 0, 960, 1080], wins: [8]}]},
  ]};
  w._draw({...data, extras: [], stages: tree});
  raised.length = 0;                                  // 描いたときに前面の窓を選んだ分は数えない
  const act = (verb, arg) => w._runAction({action: {verb, args: arg ? [arg] : []}, count: null});
  act('stage', 'next');
  assert.equal(w._stagePick, null, 'a の前の n は何もしない');
  act('stage', 'up');
  assert.deepEqual([w._stagePick.mode, w._stagePick.idx, w._stagePick.path.length], ['stages', 0, 1]);
  const list = w._layer.children.find(x => x.style_class === 'winmode-stagelist');
  assert.equal(list.children.length, 3, '段 2 つと案内');
  act('stage', 'child');
  assert.equal(w._stagePick.mode, 'stages', '子の範囲がなければ、そのまま');
  act('stage', 'next');
  assert.equal(w._stagePick.idx, 1);
  act('exit');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(w._stagePick, null);
  assert.deepEqual(raised, [7, 8, 'act7'], 'lr の窓を前面に出し、選んでいた位置（左）の窓を前面の窓に');
  assert.deepEqual(asked, [{op: 'stage', key: 's1'}]);
  assert.equal(refreshed, 1);
  // Esc は選ぶのをやめるだけ（モードは抜けない）。ほかの動作を打つと、やめてからその動作
  act('stage', 'up');
  let left = false;
  w._leave = () => { left = true; };
  act('cancel');
  assert.equal(w._stagePick, null);
  assert.equal(left, false);
  act('stage', 'up');
  act('focus', 'right');
  assert.equal(w._stagePick, null);
  assert.equal(w._sel, 1);
  global.get_window_actors = base;
  console.log('ok 段を選んで切り替える');
}

{ // z: 段の一覧のモード。番号でたどり（中心が変わる）、Enter で中心の段に切り替える。Esc はやめるだけ
  order = [7, 8, 1, 2, 3, 5];
  const raised = [], asked = [];
  const base = global.get_window_actors;
  global.get_window_actors = () => order.map(id => { const a = actor(id); a.meta_window.raise = () => raised.push(id);
                                                    a.meta_window.activate = () => raised.push(`act${id}`); return a; });
  const left = {rect: [0, 0, 1440, 1080], stages: [
    {key: 's3', expr: null, wins: [1, 2], cells: [{tile: [0, 0, 960, 1080], wins: [1]}, {tile: [960, 0, 480, 1080], wins: [2]}]},
  ]};
  const tree = {rect: [0, 0, 1920, 1080], stages: [
    {key: 's2', expr: null, wins: [3], cells: [{node: left}, {tile: [1440, 0, 480, 1080], wins: [3]}]},
    {key: 's1', expr: 'lr', wins: [7, 8], cells: [{tile: [0, 0, 960, 1080], wins: [7]}, {tile: [960, 0, 960, 1080], wins: [8]}]},
  ]};
  const w = fresh();
  w._helper = {request: async r => { asked.push(r); return {ok: true}; }};
  w._refreshNow = async () => {};
  w._pendingLabel = {text: '', visible: false};
  w._draw({tiles: [{index: 1, rect: [0, 0, 960, 1080], layers: [1], top: 1, tile: [0, 0, 960, 1080]},
                   {index: 2, rect: [960, 0, 480, 1080], layers: [2], top: 2, tile: [960, 0, 480, 1080]},
                   {index: 3, rect: [1440, 0, 480, 1080], layers: [3], top: 3, tile: [1440, 0, 480, 1080]}],
           extras: [], focus: 1, stages: tree});
  raised.length = 0;
  w._runAction({action: {verb: 'stage', args: ['list']}, count: null});
  assert.equal(w._stageList.key, 's3', '選んでいるタイルを含む最小の範囲の段が中心');
  const rows = () => w._layer.children.find(x => x.style_class === 'winmode-stagelist').children
      .filter(x => typeof x.style_class === 'string' && x.style_class.startsWith('winmode-stagerow')).length;
  assert.equal(rows(), 2, '親 s2 と中心 s3 の 2 行（lr の s1 は親の範囲の段なので、親を中心にすると並ぶ）');
  assert.deepEqual(w._stageList.entries.map(e => [e.stage.key, e.num]), [['s2', 1]]);
  w._stageListKey('1');
  assert.equal(w._stageList.key, 's2', '番号で中心が変わる');
  assert.deepEqual(w._stageList.entries.map(e => [e.stage.key, e.num]), [['s1', 1], ['s3', 2]]);
  w._stageListKey('5');
  assert.equal(w._stageList.key, 's2', 'ない番号は知らせるだけ');
  w._stageListKey('1');
  w._stageListKey('Return');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(w._stageList, null);
  assert.deepEqual(asked, [{op: 'stage', key: 's1'}], 'Enter で中心の段（lr）に切り替える');
  assert.ok(raised.includes(7) && raised.includes(8));
  asked.length = 0;
  w._runAction({action: {verb: 'stage', args: ['list']}, count: null});
  w._stageListKey('Escape');
  assert.equal(w._stageList, null);
  assert.ok(w._layer.children.filter(x => x.style_class === 'winmode-stagelist').every(x => x.destroyed), '一覧は消える');
  assert.deepEqual(asked, []);
  global.get_window_actors = base;
  console.log('ok z で段の一覧をたどって切り替える');
}

{ // v: visual mode。hjkl・番号で動いた窓をすべて覆う範囲を選び、layout・here・place に --area を足す
  order = [1, 2, 3, 5];
  const w = fresh();
  w._pendingLabel = {text: '', visible: false};
  w._draw({...data, extras: []});                       // 棚なし: 描いた位置は本当の位置のまま
  const act = (verb, arg, count = null) => w._runAction({action: {verb, args: arg ? [arg] : []}, count});
  act('visual');
  assert.deepEqual(w._visualArea(), [0, 0, 960, 1080], '始まりは今のタイル（左半分の窓 1）');
  assert.ok(w._pendingLabel.visible && w._pendingLabel.text.includes('範囲'));
  act('focus', 'right');
  assert.deepEqual(w._visualArea(), [0, 0, 1440, 1080], 'l で動いた先の窓まで覆う');
  const vis = () => w._layer.children.filter(x => x.style_class === 'winmode-visual' && !x.destroyed);
  assert.equal(vis().length, 1, '青い範囲は 1 枚');
  assert.deepEqual([vis()[0].x, vis()[0].width], [0, 1440]);
  act('go', null, 1);                                     // 1G: 番号の窓へ（visual mode は抜けない）
  assert.ok(w._visual, '番号で動いても visual mode のまま');
  assert.deepEqual(w._visualArea(), [0, 0, 1440, 1080]);
  w._draw({...data, extras: []});                         // 描き直しても範囲は残る
  assert.equal(vis().length, 1);
  assert.equal(w._withArea('layout'), 'layout --area 0,0,1440,1080', '範囲に効く命令に --area を足す');
  assert.equal(w._visual, null, '足したら選ぶのをやめる');
  assert.equal(w._withArea('layout lr'), 'layout lr', '選んでいなければそのまま');
  act('visual');
  assert.equal(w._withArea('min'), 'min', '範囲に効かない命令には足さない');
  assert.equal(w._withArea("win place 1 'firefox'"), "win place --area 0,0,960,1080 1 'firefox'");
  act('visual'); act('visual');
  assert.equal(w._visual, null, 'もう一度 v でやめる');
  act('visual');
  assert.equal(w._withArea('here --area 1,2,3,4'), 'here --area 1,2,3,4', 'すでに --area があれば足さない');
  act('cancel');
  assert.equal(w._visual, null, 'Esc は選ぶのをやめるだけ');
  assert.ok(w._root, 'モードは抜けない');
  // 型の小窓（t）: 範囲を添えて型の位置を尋ね、決めたら --area つきで実行する
  const {nativeFlow} = await import(dir + '/flows.js');
  const asked = [], ran = [];
  w._helper = {request: async r => { asked.push(r); return {layouts: [{name: 'lr', expr: 'lr', n: 2, rects: [[0, 0, 720, 1080], [720, 0, 720, 1080]]}]}; }};
  w._runLine = (line) => { ran.push(line); return Promise.resolve(null); };
  w._clearPreview = () => {}; w._previewTiles = () => {};
  let opened = null;
  w._picker = {open: o => { opened = o; }};
  act('visual'); act('focus', 'right');
  await nativeFlow(['layout'])(w);
  assert.deepEqual(asked[0], {op: 'layouts', area: [0, 0, 1440, 1080]});
  await opened.onSelect({value: {name: 'lr', expr: null}}, 'tab');
  assert.deepEqual(ran, ['layout --area 0,0,1440,1080 lr']);
  console.log('ok v で範囲を選び、layout・here・place に渡す');
}

{ // f の格子: 下の段の窓にも札。ふつうに打つと段ごと、Shift 付きはその窓だけ（棚に浮いて描く）
  order = [7, 8, 1, 2, 3, 5];
  const raised = [], asked = [];
  const base = global.get_window_actors;
  global.get_window_actors = () => order.map(id => {
    const a = actor(id);
    Object.assign(a.meta_window, {raise: () => raised.push(id), activate: () => raised.push(`act${id}`), get_title: () => ''});
    return a;
  });
  const tree = {rect: [0, 0, 1920, 1080], stages: [
    {key: 's2', expr: null, wins: [1, 2, 3], cells: [{tile: [0, 0, 960, 1080], wins: [1]}, {tile: [960, 0, 480, 1080], wins: [2, 3]},
                                                   {tile: [1440, 0, 480, 1080], wins: []}]},
    {key: 's1', expr: 'lr', wins: [7, 8], cells: [{tile: [0, 0, 960, 1080], wins: [7]}, {tile: [960, 0, 960, 1080], wins: [8]}]},
  ]};
  const mk = () => {
    const w = fresh();
    w._helper = {request: async r => { asked.push(r); return {ok: true}; }};
    w._refreshNow = async () => {};
    w._leave = () => { w._root = null; };
    w._pendingLabel = {text: '', visible: false};
    w._draw({...data, stages: tree});
    raised.length = 0; asked.length = 0;
    return w;
  };
  const act = (w, verb, arg) => w._runAction({action: {verb, args: arg ? [arg] : []}, count: null});
  let w = mk();
  act(w, 'hint', 'stay');
  assert.deepEqual(w._hints.items.map(it => it.id), [1, 3, 2, 7, 8, 5], '最上段（重なりは手前から）→ 下の段 → 棚');
  const lab = id => w._hints.items.find(it => it.id === id).label;
  w._hintKey(lab(7));
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(raised, [7, 8, 'act7'], 'ふつうの札: 窓 7 のいる段（lr）ごと前に出し、窓 7 を前面に');
  assert.deepEqual(asked, [{op: 'stage', key: 's1'}]);
  assert.equal(w._hints, null);
  assert.ok(w._root, 'F は残る');

  w = mk();
  act(w, 'hint', 'stay');
  w._hintKey(lab(8).toUpperCase());
  assert.deepEqual(raised, ['act8', 'act8'], 'Shift 付き: 窓 8 だけを前に出す（描き直して、棚の窓 8 を選ぶ）');
  assert.deepEqual(asked, [], '段の記録は変えない');
  const fl = w._tiles.find(t => t.float);
  assert.deepEqual([fl.index, fl.top, fl.shelf], [5, 8, true], '浮いた窓は棚の続きの番号');
  assert.equal(w._tiles[w._sel], fl);
  assert.ok(w._layer.children.some(x => typeof x.style_class === 'string' && x.style_class.includes('winmode-badge-float')));
  // 次に段を切り替えると、浮いている扱いをやめる
  w._switchStage(tree.stages[1]);
  assert.equal(w._floating.size, 0);

  w = mk();                                          // f は選んで抜ける
  act(w, 'hint');
  w._hintKey(lab(1));
  assert.equal(w._root, null);
  // df は、下の段の窓も閉じられる
  w = mk();
  let closed = null;
  w._actors.get(7).meta_window.delete = () => { closed = 7; };
  w._refreshSoon = () => {};
  w._operate({action: {verb: 'close'}, count: null, motion: {verb: 'hint'}, target: null});
  w._hintKey(lab(7));
  assert.equal(closed, 7);
  global.get_window_actors = base;
  console.log('ok f の格子・Shift で窓だけ・df');
}
console.log('stages draw smoke ok');
