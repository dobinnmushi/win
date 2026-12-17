// extension/win-mode@local/stages.js（段の木をたどる計算）の試験。使い方: node tests/winmode/stages.test.mjs
import assert from 'node:assert/strict';
import {allStageWindows, ancestors, bboxOf, findStageNode, inside, isShown, nodeStage, nodeTitle, raiseList, relatives, sameRect, siblings, stageAt, stagePath, stageTiles, stageTitle, stageTree, step, thumbLayout, treeLayout, fitOffset} from '../../extension/win-mode@local/stages.js';

let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${name}`); };

// 1920×1080 のモニタ。lr → 1,(1/1) → quad と置き、別に thirds も置いた記録（win slots の stages と同じ形）。
// 根は仮想の画面全体。同じ位置のタイルは同じ窓（lr と 1,(1/1) の左は窓 1、1,(1/1) と quad の右上は窓 3）
const L = [0, 0, 960, 1080], R = [960, 0, 960, 1080];
const LT = [0, 0, 960, 540], LB = [0, 540, 960, 540], RT = [960, 0, 960, 540], RB = [960, 540, 960, 540];
const T = [[0, 0, 640, 1080], [640, 0, 640, 1080], [1280, 0, 640, 1080]];
const st = (key, expr, parent, cells, virtual = false) => ({key, expr, virtual, parent, wins: cells.flatMap(c => c[1]), cells: cells.map(([tile, wins]) => ({tile, wins}))});
const tree = {rect: [0, 0, 1920, 1080], front: 's3', stages: [
    st('v:full', null, null, [[[0, 0, 1920, 1080], []]], true),
    st('s1', 'lr', 'v:full', [[L, [1]], [R, [2]]]),
    st('s2', '1,(1/1)', 's1', [[L, [1]], [RT, [3]], [RB, [4]]]),
    st('s3', 'quad', 's2', [[LT, [5]], [LB, []], [RT, [3]], [RB, [4]]]),
    st('s4', 'thirds', 'v:full', [[T[0], [7]], [T[1], [8]], [T[2], [9, 6]]]),
]};

t('inside・sameRect・bboxOf: 許容差つき', () => {
    assert.ok(inside([2, 0, 958, 1080], [0, 0, 960, 1080]));
    assert.ok(!inside([0, 0, 970, 1080], [0, 0, 960, 1080]));
    assert.ok(sameRect([1, 0, 959, 1080], L));
    assert.ok(!sameRect(LT, L));
    assert.deepEqual(bboxOf([LT, RB]), [0, 0, 1920, 1080]);
});
t('stageTiles: 段のタイルと、その窓', () => {
    assert.deepEqual(stageTiles(tree.stages[3]).map(x => x.wins), [[5], [], [3], [4]]);
});
t('raiseList: 各タイルの手前の窓（重なりは今の重なり順で手前のもの）。空のタイルは飛ばす', () => {
    assert.deepEqual(raiseList(tree.stages[3], new Map()), [5, 3, 4]);
    assert.deepEqual(raiseList(tree.stages[4], new Map([[9, 1], [6, 5]])), [7, 8, 6]);
});
t('stageTitle・nodeTitle: 型の名前、なければタイルの数。仮想の段には印', () => {
    assert.equal(stageTitle(tree.stages[1]), 'lr');
    assert.equal(stageTitle(tree.stages[0]), '1 タイル');
    const root = stageTree(tree);
    assert.equal(nodeTitle(root), '1 タイル（仮想）');
    assert.equal(nodeTitle(findStageNode(root, 's4')), 'thirds');
});
t('step: 一巡する', () => {
    assert.equal(step(0, 1, 3), 1);
    assert.equal(step(0, -1, 3), 2);
    assert.equal(step(2, 4, 3), 0);
    assert.equal(step(0, 1, 0), 0);
});
t('allStageWindows: 窓ごとに 1 つ。共有のタイルの窓は、木で先に出てくる記録の段', () => {
    assert.deepEqual(allStageWindows(tree).map(x => [x.id, x.key]), [[1, 's1'], [2, 's1'], [3, 's2'], [4, 's2'], [5, 's3'], [7, 's4'], [8, 's4'], [9, 's4'], [6, 's4']]);
    assert.deepEqual(allStageWindows(null), []);
});
t('stagePath: 根から親をたどる', () => {
    assert.deepEqual(stagePath(tree, 's3').map(x => x.stage.key), ['v:full', 's1', 's2', 's3']);
    assert.deepEqual(stagePath(tree, 'nope'), []);
});
t('stageTree: parent の key のとおりに親子をつなぐ（兄弟は記録の順）', () => {
    const root = stageTree(tree);
    assert.equal(root.stage.key, 'v:full');
    assert.equal(root.parent, null);
    assert.equal(root.front, 's3');
    assert.deepEqual(root.children.map(c => c.stage.key), ['s1', 's4'], 'lr の系統と thirds は、仮想の画面全体の兄弟');
    assert.deepEqual(findStageNode(root, 's1').children.map(c => c.stage.key), ['s2']);
    assert.deepEqual(findStageNode(root, 's2').children.map(c => c.stage.key), ['s3'], 'quad は 1,(1/1) の子（lr の孫）');
    assert.equal(stageTree(null), null);
});
t('stageTree: 節の rect は、親から変えた範囲', () => {
    const root = stageTree(tree);
    assert.deepEqual(root.rect, [0, 0, 1920, 1080], '根はモニタ全体');
    assert.deepEqual(findStageNode(root, 's1').rect, [0, 0, 1920, 1080], 'lr は画面全体を分けた');
    assert.deepEqual(findStageNode(root, 's2').rect, R, '1,(1/1) は右半分を分けた');
    assert.deepEqual(findStageNode(root, 's3').rect, L, 'quad は左半分を分けた');
});
t('stageAt・isShown・nodeStage: どのタイルからでも前面の段', () => {
    const root = stageTree(tree);
    assert.equal(stageAt(root, T[2]).stage.key, 's3');
    assert.equal(stageAt(root, [3000, 0, 1, 1]), null, 'モニタの外');
    assert.ok(isShown(tree, 's3'));
    assert.ok(!isShown(tree, 's2'));
    assert.ok(!isShown(null, 's3'));
    assert.equal(nodeStage(findStageNode(root, 's4')).expr, 'thirds');
    assert.equal(findStageNode(root, 'nope'), null);
});
t('ancestors・siblings', () => {
    const root = stageTree(tree);
    assert.deepEqual(ancestors(findStageNode(root, 's3')).map(x => x.stage.key), ['v:full', 's1', 's2']);
    assert.deepEqual(siblings(findStageNode(root, 's4')).map(x => x.stage.key), ['s1', 's4']);
    assert.deepEqual(siblings(root), [root]);
});
t('relatives: 親（近い順に番号）→ 兄弟 → 子 → 孫（子ごと）', () => {
    const root = stageTree(tree);
    const key = e => e.node.stage.key;
    const r = relatives(findStageNode(root, 's1'));
    assert.deepEqual(r.parents.map(e => [key(e), e.num]), [['v:full', 1]]);
    assert.deepEqual(r.siblings.map(e => [key(e), e.num]), [['s1', 0], ['s4', 2]]);
    assert.deepEqual(r.children.map(e => [key(e), e.num]), [['s2', 3]]);
    assert.deepEqual(r.grand.map(g => g.map(e => [key(e), e.num])), [[['s3', 4]]]);
    const few = relatives(findStageNode(root, 's1'), {max: 3});
    assert.deepEqual(few.grand, [], '番号が尽きたら並べない');
    assert.equal(few.more.grand.stage.key, 's3', '出しきれなかった孫');
    assert.equal(relatives(null), null);
});
t('relatives: 出しきれなかった側の次の節（more）', () => {
    const root = stageTree(tree);
    const s3 = findStageNode(root, 's3');
    assert.deepEqual(Object.values(relatives(s3).more), [null, null, null, null], '全部出せれば続きはない');
    const p1 = relatives(s3, {parents: 1});
    assert.deepEqual(p1.parents.map(e => e.node.stage.key), ['s2']);
    assert.equal(p1.more.parents.stage.key, 's1', '親を出しきれなければ、その次の親');
    const sib = relatives(findStageNode(root, 's1'), {max: 0});
    assert.equal(sib.more.siblings.stage.key, 's4');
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
t('treeLayout: 根を上に、兄弟は横に並べ、親は子の真ん中。部分木どうしは重ならない', () => {
    const mk = (k, kids = []) => { const o = {k, children: kids}; kids.forEach(c => { c.parent = o; }); return o; };
    const lay = r => new Map(treeLayout(r, {w: 100, h: 50, gapX: 20, gapY: 30}).items.map(i => [i.node.k, [i.x, i.y]]));
    // 利用者の例: full の子が v(1,1) と 2,1、2:1/1,1 は 2,1 の子（2,1 の真下に来る）
    const a = lay(mk('full', [mk('v11'), mk('21', [mk('2:1/1,1')])]));
    assert.deepEqual([...a], [['full', [60, 0]], ['v11', [0, 80]], ['21', [120, 80]], ['2:1/1,1', [120, 160]]]);
    // 枝の太さが違っても、同じ深さの節は gapX 以上離れる
    const r = mk('R', [mk('a', [mk('a1'), mk('a2'), mk('a3')]), mk('b'), mk('c', [mk('c1', [mk('c11'), mk('c12')])])]);
    const L2 = treeLayout(r, {w: 100, h: 50, gapX: 20, gapY: 30});
    const byDepth = new Map();
    for (const it of L2.items) { const row = byDepth.get(it.y) || []; row.push(it.x); byDepth.set(it.y, row); }
    for (const xs of byDepth.values()) { xs.sort((p, q) => p - q); for (let k = 1; k < xs.length; k++) assert.ok(xs[k] - xs[k - 1] >= 120, `重なり ${xs}`); }
    const pos = new Map(L2.items.map(i => [i.node.k, i.x]));
    assert.equal(pos.get('R'), (pos.get('a') + pos.get('c')) / 2, '親は最初と最後の子の真ん中');
    assert.equal(pos.get('a'), pos.get('a2'));
    assert.equal(Math.min(...pos.values()), 0, '左端は 0');
    assert.equal(L2.width, Math.max(...pos.values()) + 100);
    assert.equal(L2.height, 3 * 80 + 50);
    const one = treeLayout(mk('x'), {w: 100, h: 50});
    assert.deepEqual([one.items.length, one.edges.length, one.width, one.height], [1, 0, 100, 50]);
    assert.deepEqual(treeLayout(null, {w: 1, h: 1}).items, []);
});
t('treeLayout: 線は、親の下から中ほどへ・子どうしの横・中ほどから子の上へ', () => {
    const mk = (k, kids = []) => { const o = {k, children: kids}; kids.forEach(c => { c.parent = o; }); return o; };
    const E = treeLayout(mk('p', [mk('a'), mk('b')]), {w: 100, h: 50, gapX: 20, gapY: 30, t: 2}).edges;
    assert.deepEqual(E, [[109, 50, 2, 15], [49, 64, 122, 2], [49, 65, 2, 15], [169, 65, 2, 15]]);
    const E1 = treeLayout(mk('p', [mk('a')]), {w: 100, h: 50, gapX: 20, gapY: 30, t: 2}).edges;
    assert.deepEqual(E1, [[49, 50, 2, 15], [49, 65, 2, 15]], '子が 1 つなら横の線はない');
});
t('fitOffset: 収まれば真ん中、収まらなければ注目の節を真ん中へ（端より外は空けない）', () => {
    assert.deepEqual(fitOffset([300, 100], [50, 0], [1000, 500]), [350, 200]);
    assert.deepEqual(fitOffset([3000, 100], [1500, 50], [1000, 500]), [-1000, 200]);
    assert.deepEqual(fitOffset([3000, 100], [100, 50], [1000, 500]), [0, 200], '左端の近くなら左に寄せる');
    assert.deepEqual(fitOffset([3000, 100], [2900, 50], [1000, 500]), [-2000, 200], '右端の近くなら右に寄せる');
});
console.log(`${n} 件 ok`);
