// extension/win-mode@local/stages.js（段の一覧の計算）の試験。使い方: node tests/winmode/stages.test.mjs
import assert from 'node:assert/strict';
import {allStageWindows, bboxOf, findStage, inside, isShown, raiseList, rowsLayout, rowsStep, sameRect, shapeKey, stageNumbers, stageRows, stageTiles, stageTitle, thumbLayout, fitOffset} from '../../extension/win-mode@local/stages.js';

let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${name}`); };

// 1920×1080 のモニタ。lr → 1,(1/1) → quad → thirds → 1/1 と置いた記録（win slots の stages と同じ形。使った順＝新しい順）。
// 段どうしに親子はない。同じ位置のタイルは同じ窓（lr と 1,(1/1) の左は窓 1、1,(1/1) と quad の右上は窓 3）
const L = [0, 0, 960, 1080], R = [960, 0, 960, 1080];
const LT = [0, 0, 960, 540], LB = [0, 540, 960, 540], RT = [960, 0, 960, 540], RB = [960, 540, 960, 540];
const TOP = [0, 0, 1920, 540], BOT = [0, 540, 1920, 540];
const T = [[0, 0, 640, 1080], [640, 0, 640, 1080], [1280, 0, 640, 1080]];
const st = (key, expr, cells) => ({key, expr, wins: cells.flatMap(c => c[1]), cells: cells.map(([tile, wins]) => ({tile, wins}))});
const tree = {rect: [0, 0, 1920, 1080], front: 's5', stages: [
    st('s5', '1/1', [[TOP, [10]], [BOT, [11]]]),
    st('s4', 'thirds', [[T[0], [7]], [T[1], [8]], [T[2], [9, 6]]]),
    st('s3', 'quad', [[LT, [5]], [LB, []], [RT, [3]], [RB, [4]]]),
    st('s2', '1,(1/1)', [[L, [1]], [RT, [3]], [RB, [4]]]),
    st('s1', 'lr', [[L, [1]], [R, [2]]]),
]};
const byKey = k => tree.stages.find(x => x.key === k);

t('inside・sameRect・bboxOf: 許容差つき', () => {
    assert.ok(inside([2, 0, 958, 1080], [0, 0, 960, 1080]));
    assert.ok(!inside([0, 0, 970, 1080], [0, 0, 960, 1080]));
    assert.ok(sameRect([1, 0, 959, 1080], L));
    assert.ok(!sameRect(LT, L));
    assert.deepEqual(bboxOf([LT, RB]), [0, 0, 1920, 1080]);
});
t('stageTiles: 段のタイルと、その窓', () => {
    assert.deepEqual(stageTiles(byKey('s3')).map(x => x.wins), [[5], [], [3], [4]]);
});
t('raiseList: 各タイルの手前の窓（重なりは今の重なり順で手前のもの）。空のタイルは飛ばす', () => {
    assert.deepEqual(raiseList(byKey('s3'), new Map()), [5, 3, 4]);
    assert.deepEqual(raiseList(byKey('s4'), new Map([[9, 1], [6, 5]])), [7, 8, 6]);
});
t('stageTitle: 型の名前、なければタイルの数', () => {
    assert.equal(stageTitle(byKey('s1')), 'lr');
    assert.equal(stageTitle({expr: null, cells: [{tile: L, wins: []}, {tile: R, wins: []}]}), '2 タイル');
});
t('allStageWindows: 窓ごとに 1 つ。共有のタイルの窓は、一覧で先に出てくる段（使った順）', () => {
    assert.deepEqual(allStageWindows(tree).map(x => [x.id, x.key]), [[10, 's5'], [11, 's5'], [7, 's4'], [8, 's4'], [9, 's4'], [6, 's4'], [5, 's3'], [3, 's3'], [4, 's3'], [1, 's2'], [2, 's1']]);
    assert.deepEqual(allStageWindows(null), []);
});
t('findStage・isShown', () => {
    assert.equal(findStage(tree, 's2').expr, '1,(1/1)');
    assert.equal(findStage(tree, 'nope'), null);
    assert.equal(findStage(null, 's1'), null);
    assert.ok(isShown(tree, 's5'));
    assert.ok(!isShown(tree, 's1'));
});
t('shapeKey: タイルを 0〜1000 の左上・右下に直し、左端・上端の順に並べる', () => {
    assert.deepEqual(shapeKey(byKey('s1'), tree.rect), [[0, 0, 500, 1000], [500, 0, 1000, 1000]]);
    assert.deepEqual(shapeKey(byKey('s2'), tree.rect), [[0, 0, 500, 1000], [500, 0, 1000, 500], [500, 500, 1000, 1000]]);
    const off = {cells: [{tile: [1920, 0, 960, 1080], wins: []}, {tile: [2880, 0, 960, 1080], wins: []}]};
    assert.deepEqual(shapeKey(off, [1920, 0, 1920, 1080]), shapeKey(byKey('s1'), tree.rect), '2 枚目のモニタでも同じ形は同じ値');
});
t('stageRows: タイルの数ごとの行（少ない順）。行の中は形だけで決まり、左右に分けた型が上下に分けた型より先', () => {
    const rows = stageRows(tree);
    assert.deepEqual(rows.map(r => r.map(x => x.expr)), [['lr', '1/1'], ['thirds', '1,(1/1)'], ['quad']]);
    const again = stageRows({...tree, stages: [...tree.stages].reverse()});
    assert.deepEqual(again.map(r => r.map(x => x.key)), rows.map(r => r.map(x => x.key)), '使った順が変わっても並びは同じ');
    assert.deepEqual(stageRows(null), []);
    assert.deepEqual(stageRows({rect: tree.rect, stages: []}), []);
});
t('stageRows: 3 タイルの行の例。最初に違うタイルの左端・上端・右端・下端で比べる', () => {
    const rows = stageRows({rect: tree.rect, stages: [
        st('a', '1/(1,1)', [[TOP, []], [[0, 540, 960, 540], []], [[960, 540, 960, 540], []]]),
        st('b', '(1,1)/1', [[LT, []], [RT, []], [BOT, []]]),
        st('c', '1,(1/1)', [[L, []], [RT, []], [RB, []]]),
        st('d', '(1/1),1', [[LT, []], [LB, []], [R, []]]),
    ]});
    assert.deepEqual(rows[0].map(x => x.expr), ['(1/1),1', '(1,1)/1', '1,(1/1)', '1/(1,1)']);
});
t('stageNumbers: 使った順に 1〜9', () => {
    const m = stageNumbers(tree);
    assert.deepEqual([...m], [['s5', 1], ['s4', 2], ['s3', 3], ['s2', 4], ['s1', 5]]);
    assert.equal(stageNumbers(tree, 2).size, 2);
    assert.equal(stageNumbers(null).size, 0);
});
t('rowsLayout: 行は真ん中にそろえ、行の中は gapX、行は gapY おき', () => {
    const lay = rowsLayout([['a', 'b'], ['c', 'd', 'e'], ['f']], {w: 100, h: 50, gapX: 20, gapY: 30});
    assert.equal(lay.width, 340); assert.equal(lay.height, 210);
    assert.deepEqual(lay.items.map(i => [i.stage, i.row, i.col, i.x, i.y]), [
        ['a', 0, 0, 60, 0], ['b', 0, 1, 180, 0],
        ['c', 1, 0, 0, 80], ['d', 1, 1, 120, 80], ['e', 1, 2, 240, 80],
        ['f', 2, 0, 120, 160]]);
    assert.deepEqual(rowsLayout([], {w: 1, h: 1}), {items: [], width: 0, height: 0});
});
t('rowsStep: h・l は行の中（端で止まる）、j・k は隣の行の横がいちばん近い段（同じ近さなら左）', () => {
    const lay = rowsLayout([['a', 'b'], ['c', 'd', 'e'], ['f']], {w: 100, h: 50, gapX: 20, gapY: 30});
    const at = k => lay.items.find(i => i.stage === k);
    const go = (k, dir, c) => rowsStep(lay.items, at(k), dir, c).stage;
    assert.equal(go('a', 'right'), 'b');
    assert.equal(go('b', 'right'), 'b', '右端で止まる');
    assert.equal(go('a', 'left'), 'a', '左端で止まる');
    assert.equal(go('c', 'right', 2), 'e', '回数つき');
    assert.equal(go('c', 'right', 5), 'e');
    assert.equal(go('a', 'down'), 'c', 'a(60) からは c(0) と d(120) が同じ近さ → 左');
    assert.equal(go('b', 'down'), 'd', 'b(180) からは d(120) と e(240) が同じ近さ → 左');
    assert.equal(go('e', 'up'), 'b');
    assert.equal(go('f', 'up'), 'd');
    assert.equal(go('e', 'down'), 'f');
    assert.equal(go('f', 'down'), 'f', '下の行がなければ止まる');
    assert.equal(go('a', 'up'), 'a');
    assert.equal(go('a', 'down', 2), 'f');
});
t('thumbLayout: モニタ全体を縮めた座標（左上が原点）。範囲とタイルも同じ縮尺', () => {
    const mon = {x: 1920, y: 0, width: 1920, height: 1080};
    const Lay = thumbLayout([{rect: [1920, 0, 960, 1080], wins: [1]}, {rect: [2880, 0, 960, 540], wins: []}], [1920, 0, 1920, 1080], mon, 120);
    assert.equal(Lay.width, 120); assert.equal(Lay.height, 68);
    assert.deepEqual(Lay.range, [0, 0, 120, 68]);
    assert.deepEqual(Lay.tiles.map(x => x.thumb), [[0, 0, 60, 68], [60, 0, 60, 34]]);
    assert.deepEqual(Lay.tiles.map(x => x.wins), [[1], []]);
    const tiny = thumbLayout([{rect: [1920, 0, 2, 2], wins: []}], [1920, 0, 2, 2], mon, 120);
    assert.deepEqual(tiny.tiles[0].thumb, [0, 0, 1, 1], '小さすぎても 1 px');
});
t('fitOffset: 収まれば真ん中、収まらなければ注目の節を真ん中へ（端より外は空けない）', () => {
    assert.deepEqual(fitOffset([300, 100], [50, 0], [1000, 500]), [350, 200]);
    assert.deepEqual(fitOffset([3000, 100], [1500, 50], [1000, 500]), [-1000, 200]);
    assert.deepEqual(fitOffset([3000, 100], [100, 50], [1000, 500]), [0, 200], '左端の近くなら左に寄せる');
    assert.deepEqual(fitOffset([3000, 100], [2900, 50], [1000, 500]), [-2000, 200], '右端の近くなら右に寄せる');
});
console.log(`${n} 件 ok`);
