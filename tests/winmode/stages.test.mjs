// extension/win-mode@local/stages.js（段の木をたどる計算）の試験。使い方: node tests/winmode/stages.test.mjs
import assert from 'node:assert/strict';
import {allStageWindows, childNodes, inside, pathTo, raiseList, relatives, stagePath, stageTiles, stageTitle, step} from '../../extension/win-mode@local/stages.js';

let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${name}`); };

// thirds の左に半分を置いた木（左 2 列の範囲に二段: 左半分 と thirds の 1・2 列目）。その下に lr の段（窓 7・8）
const left = {rect: [0, 0, 1280, 1080], stages: [
    {key: 's3', expr: null, wins: [4], cells: [{tile: [0, 0, 960, 1080], wins: [4]}, {tile: [960, 0, 320, 1080], wins: []}]},
    {key: 's2', expr: null, wins: [1, 2], cells: [{tile: [0, 0, 640, 1080], wins: [1]}, {tile: [640, 0, 640, 1080], wins: [2, 5]}]},
]};
const tree = {rect: [0, 0, 1920, 1080], stages: [
    {key: 's1', expr: 'thirds', wins: [3], cells: [{node: left}, {tile: [1280, 0, 640, 1080], wins: [3]}]},
    {key: 's0', expr: 'lr', wins: [7, 8], cells: [{tile: [0, 0, 960, 1080], wins: [7]}, {tile: [960, 0, 960, 1080], wins: [8]}]},
]};

t('inside: 許容差つきで中にある', () => {
    assert.ok(inside([2, 0, 958, 1080], [0, 0, 960, 1080]));
    assert.ok(!inside([0, 0, 970, 1080], [0, 0, 960, 1080]));
});
t('childNodes: 最上段の子の節だけ', () => {
    assert.deepEqual(childNodes(tree), [left]);
    assert.deepEqual(childNodes(left), []);
});
t('pathTo: タイルを含む最小の節までの道', () => {
    assert.deepEqual(pathTo(tree, [0, 0, 960, 1080]), [tree, left]);
    assert.deepEqual(pathTo(tree, [1280, 0, 640, 1080]), [tree]);
    assert.deepEqual(pathTo(tree, [3000, 0, 10, 10]), []);
    assert.deepEqual(pathTo(null, [0, 0, 1, 1]), []);
});
t('stageTiles: 子の節は最上段をたどる', () => {
    assert.deepEqual(stageTiles(tree.stages[0]).map(x => x.wins), [[4], [], [3]]);
    assert.deepEqual(stageTiles(tree.stages[1]).map(x => x.wins), [[7], [8]]);
});
t('raiseList: 各タイルの手前の窓（重なりは今の重なり順で手前のもの）。空のタイルは飛ばす', () => {
    const z = new Map([[1, 0], [2, 1], [5, 3], [4, 9]]);
    assert.deepEqual(raiseList(left.stages[1], z), [1, 5]);
    assert.deepEqual(raiseList(left.stages[0], z), [4]);
    assert.deepEqual(raiseList(tree.stages[1], new Map()), [7, 8]);
});
t('stageTitle: 型の名前、なければタイルの数', () => {
    assert.equal(stageTitle(tree.stages[0]), 'thirds');
    assert.equal(stageTitle(left.stages[1]), '2 タイル');
});
t('step: 一巡する', () => {
    assert.equal(step(0, 1, 3), 1);
    assert.equal(step(0, -1, 3), 2);
    assert.equal(step(2, 4, 3), 0);
    assert.equal(step(0, 1, 0), 0);
});
t('allStageWindows: すべての段の窓と、その段', () => {
    assert.deepEqual(allStageWindows(tree).map(x => [x.id, x.key]), [[4, 's3'], [1, 's2'], [2, 's2'], [5, 's2'], [3, 's1'], [7, 's0'], [8, 's0']]);
    assert.deepEqual(allStageWindows(null), []);
});
t('stagePath: 根から、その段を含む親の段をたどる', () => {
    assert.deepEqual(stagePath(tree, 's2').map(x => x.stage.key), ['s1', 's2']);
    assert.deepEqual(stagePath(tree, 's0').map(x => x.stage.key), ['s0']);
    assert.deepEqual(stagePath(tree, 'nope'), []);
});
t('relatives: 中心の段・親・同じ範囲の段・子の枝に、近い順に番号', () => {
    const r = relatives(tree, 's3');
    assert.equal(r.stage.key, 's3');
    assert.deepEqual(r.parents.map(e => [e.stage.key, e.num]), [['s1', 1]]);
    assert.deepEqual(r.here.map(e => [e.stage.key, e.num]), [['s3', 0], ['s2', 2]]);
    assert.deepEqual(r.children, []);
    const top = relatives(tree, 's1');
    assert.deepEqual(top.parents, []);
    assert.deepEqual(top.here.map(e => [e.stage.key, e.num]), [['s1', 0], ['s0', 1]]);
    assert.deepEqual(top.children.map(g => g.stages.map(e => [e.stage.key, e.num])), [[['s3', 2], ['s2', 3]]]);
    assert.equal(relatives(tree, 'nope'), null);
});
t('relatives: 番号は max まで。尽きた段は並べない', () => {
    const top = relatives(tree, 's1', {max: 2});
    assert.deepEqual(top.children.map(g => g.stages.map(e => e.num)), [[2]]);
    assert.deepEqual(relatives(tree, 's1', {max: 1}).children, []);
});
console.log(`${n} 件 ok`);
