// extension/win-mode@local/stages.js（段の木をたどる計算）の試験。使い方: node tests/winmode/stages.test.mjs
import assert from 'node:assert/strict';
import {allStageWindows, ancestors, thumbLayout, childNodes, findStageNode, inside, isShown, nodeStage, nodeTitle, pathTo, raiseList, relatives, siblings, stageAt, stagePath, stageTiles, stageTitle, stageTree, step} from '../../extension/win-mode@local/stages.js';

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
t('stageTree: 同じ範囲の段の上に仮想の親（範囲の節）を立て、段そのものを節にする', () => {
    const root = stageTree(tree);
    assert.equal(root.kind, 'range');
    assert.deepEqual(root.children.map(s => s.stage.key), ['s1', 's0'], 'thirds と lr は、全体の範囲（仮想の親）の兄弟');
    const s1 = root.children[0];
    assert.equal(s1.children.length, 1);
    assert.equal(s1.children[0].kind, 'range');
    assert.deepEqual(s1.children[0].children.map(s => s.stage.key), ['s3', 's2']);
    assert.equal(stageTree(null), null);
});
t('stageAt・findStageNode・ancestors・siblings・nodeStage・nodeTitle', () => {
    const root = stageTree(tree);
    assert.equal(stageAt(root, [0, 0, 960, 1080]).stage.key, 's3', '表に出ている最小の範囲の最上段');
    assert.equal(stageAt(root, [1280, 0, 640, 1080]).stage.key, 's1');
    assert.equal(stageAt(root, [3000, 0, 1, 1]), null);
    const s2 = findStageNode(root, 's2');
    assert.deepEqual(ancestors(s2).map(n => (n.kind === 'stage' ? n.stage.key : n.kind)), ['range', 's1', 'range']);
    assert.deepEqual(siblings(s2).map(n => n.stage.key), ['s3', 's2']);
    assert.deepEqual(siblings(root), [root]);
    assert.equal(nodeStage(s2.parent).key, 's3', '範囲の節はその最上段');
    assert.equal(nodeTitle(root), '範囲（2 段）');
    assert.equal(nodeTitle(findStageNode(root, 's1')), 'thirds');
    assert.equal(findStageNode(root, 'nope'), null);
});
t('stageTree: 段が 1 つの範囲は範囲の節を作らない（1,1 の左を (1/1) に分けた形で、1,1 から i で左の段へ）', () => {
    const left = {rect: [0, 0, 960, 1080], stages: [
        {key: 'k', expr: null, wins: [1, 3], cells: [{tile: [0, 0, 960, 540], wins: [1]}, {tile: [0, 540, 960, 540], wins: [3]}]}]};
    const one = {rect: [0, 0, 1920, 1080], stages: [
        {key: 'p', expr: '1,1', wins: [1, 3, 2], cells: [{node: left}, {tile: [960, 0, 960, 1080], wins: [2]}]}]};
    const root = stageTree(one);
    assert.equal(root.kind, 'stage', 'モニタ全体に段が 1 つなら、根はその段');
    assert.equal(root.parent, null);
    assert.deepEqual(root.children.map(n => [n.kind, n.stage.key]), [['stage', 'k']], '1,1 の子は左の段');
    assert.equal(root.children[0].parent, root);
    assert.equal(stageAt(root, [960, 0, 960, 1080]), root, '右のタイルにいれば 1,1');
    assert.equal(stageAt(root, [0, 0, 960, 540]).stage.key, 'k', '左上にいれば左の段');
    assert.equal(findStageNode(root, 'p'), root);
    assert.equal(findStageNode(root, 'k'), root.children[0]);
    assert.deepEqual(ancestors(root.children[0]), [root]);
    const r = relatives(root);
    assert.deepEqual(r.children.map(e => e.node.stage.key), ['k']);
});
t('isShown: たどる親の段も含めて、どれも段の列の先頭', () => {
    assert.ok(isShown(tree, 's3'));
    assert.ok(!isShown(tree, 's2'));
    assert.ok(!isShown(tree, 's0'));
    assert.ok(!isShown(tree, 'nope'));
});
t('relatives: 親（近い順に番号）→ 兄弟 → 子 → 孫（子ごと）', () => {
    const root = stageTree(tree);
    const key = n => (n.kind === 'stage' ? n.stage.key : `r${n.rect[2]}`);
    const r = relatives(findStageNode(root, 's1'));
    assert.deepEqual(r.parents.map(e => [key(e.node), e.num]), [['r1920', 1]]);
    assert.deepEqual(r.siblings.map(e => [key(e.node), e.num]), [['s1', 0], ['s0', 2]]);
    assert.deepEqual(r.children.map(e => [key(e.node), e.num]), [['r1280', 3]]);
    assert.deepEqual(r.grand.map(g => g.map(e => [key(e.node), e.num])), [[['s3', 4], ['s2', 5]]]);
    const few = relatives(findStageNode(root, 's1'), {max: 3});
    assert.deepEqual(few.grand, [], '番号が尽きたら並べない');
    assert.equal(relatives(null), null);
});
t('relatives: 出しきれなかった側の次の節（more）', () => {
    const root = stageTree(tree);
    const key = n => (n && (n.kind === 'stage' ? n.stage.key : `r${n.rect[2]}`));
    const all = relatives(findStageNode(root, 's1'));
    assert.deepEqual(Object.values(all.more), [null, null, null, null], '全部出せれば続きはない');
    const few = relatives(findStageNode(root, 's1'), {max: 2});
    assert.equal(key(few.more.children), 'r1280', '番号が尽きた子');
    const s2 = findStageNode(root, 's2');
    const p1 = relatives(s2, {parents: 1});
    assert.deepEqual(p1.parents.map(e => key(e.node)), ['r1280']);
    assert.equal(key(p1.more.parents), 's1', '親を出しきれなければ、その次の親');
    const sib = relatives(s2, {max: 0});
    assert.equal(key(sib.more.siblings), 's3');
});
t('thumbLayout: モニタ全体を縮めた座標（左上が原点）。範囲とタイルも同じ縮尺', () => {
    const mon = {x: 1920, y: 0, width: 1920, height: 1080};
    const L = thumbLayout([{rect: [1920, 0, 960, 1080], wins: [1]}, {rect: [2880, 0, 960, 540], wins: []}], [1920, 0, 1920, 1080], mon, 120);
    assert.equal(L.width, 120); assert.equal(L.height, 68);
    assert.deepEqual(L.range, [0, 0, 120, 68]);
    assert.deepEqual(L.tiles.map(t => t.thumb), [[0, 0, 60, 68], [60, 0, 60, 34]]);
    assert.deepEqual(L.tiles.map(t => t.wins), [[1], []]);
    const tiny = thumbLayout([{rect: [1920, 0, 2, 2], wins: []}], [1920, 0, 2, 2], mon, 120);
    assert.deepEqual(tiny.tiles[0].thumb, [0, 0, 1, 1], '小さすぎても 1 px');
});
console.log(`${n} 件 ok`);
