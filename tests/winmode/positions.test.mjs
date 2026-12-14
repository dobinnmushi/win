// positions.js（位置にもとづく計算）の単体試験。node tests/winmode/positions.test.mjs
import assert from 'node:assert/strict';
import {assignHints, monitorInDirection, naturalLayout, pickInDirection} from '../../extension/win-mode@local/positions.js';

let n = 0;
const t = (name, f) => { f(); n++; console.log('ok', name); };
const pick = (rects, from, dir, rank = null) => pickInDirection(rects[from], rects, dir, {skip: from, rank});

// 2×2 の格子
const grid = [[0, 0, 960, 540], [960, 0, 960, 540], [0, 540, 960, 540], [960, 540, 960, 540]];
t('2×2 の格子は従来どおり', () => {
    assert.equal(pick(grid, 0, 'right'), 1); assert.equal(pick(grid, 0, 'down'), 2);
    assert.equal(pick(grid, 3, 'left'), 2); assert.equal(pick(grid, 3, 'up'), 1);
    assert.equal(pick(grid, 0, 'left'), -1); assert.equal(pick(grid, 0, 'up'), -1);
});

// 左が縦長、右が上下 2 枚
const lr = [[0, 0, 960, 1080], [960, 0, 960, 540], [960, 540, 960, 540]];
t('縦長の窓から右へ: 同点は、最近使った窓', () => {
    assert.equal(pick(lr, 0, 'right', new Map([[2, 0], [1, 1]])), 2);
    assert.equal(pick(lr, 0, 'right', new Map([[1, 0], [2, 1]])), 1);
    assert.equal(pick(lr, 0, 'right'), 1);          // 順位がなければ、並びの先のほう
});
t('右下から左へは、縦長の窓', () => assert.equal(pick(lr, 2, 'left'), 0));

// 従来の採点（中心の距離 + 直交のずれの 2 倍）。変わった点を試験で示すために置く
const oldPick = (rects, from, dir) => {
    const c = r => [r[0] + r[2] / 2, r[1] + r[3] / 2];
    const [cx, cy] = c(rects[from]);
    let best = -1, bs = Infinity;
    rects.forEach((r, i) => {
        if (i === from) return;
        const [x, y] = c(r), dx = x - cx, dy = y - cy;
        const [al, ac] = {right: [dx, dy], left: [-dx, dy], down: [dy, dx], up: [-dy, dx]}[dir];
        if (al <= 0) return;
        if (al + 2 * Math.abs(ac) < bs) { best = i; bs = al + 2 * Math.abs(ac); }
    });
    return best;
};
// 真横にある窓を、斜め下の近い窓より優先する
//   A: 左端の細い窓（上の段）  B: 右上の窓（現在）  C: B のすぐ左下の窓（中心は近いが、B と縦の範囲が重ならない）
const diag = [[0, 0, 100, 200], [1500, 0, 400, 200], [900, 210, 800, 180]];
t('真横の窓（縦の範囲が重なる）を、中心の近い斜めの窓より優先する（従来は斜めの窓）', () => {
    assert.equal(oldPick(diag, 1, 'left'), 2);
    assert.equal(pick(diag, 1, 'left'), 0);
});
t('ふつうの並び（左右・上下の 2 分割、3 列）では従来と同じ', () => {
    const layouts = [grid, lr,
        [[0, 0, 640, 1080], [640, 0, 640, 540], [640, 540, 640, 540], [1280, 0, 640, 1080]],
        [[0, 0, 1920, 540], [0, 540, 960, 540], [960, 540, 960, 540]]];
    for (const L of layouts) for (let i = 0; i < L.length; i++) for (const d of ['left', 'right', 'up', 'down'])
        assert.equal(pick(L, i, d), oldPick(L, i, d), `${JSON.stringify(L)} ${i} ${d}`);
});
t('重なる候補がなければ、従来の採点で斜めの窓へ', () => {
    const r = [[0, 600, 400, 400], [1500, 0, 400, 200]];
    assert.equal(pick(r, 1, 'left'), 0);
});

// モニタ: 左 1920×1080、右 2560×1440（上端そろえ）
const mons = [{x: 0, y: 0, width: 1920, height: 1080}, {x: 1920, y: 0, width: 2560, height: 1440}];
t('隣のモニタ', () => {
    assert.equal(monitorInDirection(mons, 0, 'right'), 1);
    assert.equal(monitorInDirection(mons, 1, 'left'), 0);
    assert.equal(monitorInDirection(mons, 0, 'left'), -1);
    assert.equal(monitorInDirection(mons, 0, 'down'), -1);
});
t('上下に並んだモニタ', () => {
    const v = [{x: 0, y: 0, width: 1920, height: 1080}, {x: 0, y: 1080, width: 1920, height: 1080}];
    assert.equal(monitorInDirection(v, 0, 'down'), 1); assert.equal(monitorInDirection(v, 1, 'up'), 0); assert.equal(monitorInDirection(v, 0, 'right'), -1);
});
t('モニタを越えた先の窓: 来た窓と高さの重なる、入り口に近い窓', () => {
    const from = [960, 0, 960, 540];                 // 左のモニタの右上
    const right = [[1920, 0, 1280, 1440], [3200, 0, 1280, 720], [3200, 720, 1280, 720]];
    assert.equal(pickInDirection(from, right, 'right'), 0);
});

t('札: 左右 2 枚は中段の左寄り・右寄りのキー', () => {
    const h = assignHints([[0.25, 0.5], [0.75, 0.5]]);
    assert.deepEqual(h, ['d', 'k']);
});
t('札: 2×2 は 4 隅に近いキー', () => {
    const h = assignHints([[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]);
    assert.equal(new Set(h).size, 4);
    assert.ok('qwert'.includes(h[0]), h[0]); assert.ok('yuiop'.includes(h[1]), h[1]);
    assert.ok('zxcv'.includes(h[2]), h[2]); assert.ok('bnm'.includes(h[3]), h[3]);
});
t('札: 1 枚なら中段', () => assert.ok('asdfghjkl'.includes(assignHints([[0.5, 0.5]])[0])));
t('札: 26 枚までは 1 文字で重複なし、27 枚からは 2 文字', () => {
    const pts = k => Array.from({length: k}, (_, i) => [(i % 6) / 6 + 0.08, Math.floor(i / 6) / 5 + 0.1]);
    const h26 = assignHints(pts(26)); assert.equal(new Set(h26).size, 26); assert.ok(h26.every(s => s.length === 1));
    const h30 = assignHints(pts(30)); assert.equal(new Set(h30).size, 30); assert.ok(h30.every(s => s.length === 2));
});

const area = {x: 40, y: 70, w: 1840, h: 920};
const noOverlap = (cells) => cells.every((a, i) => cells.every((b, j) => j <= i ||
    !(Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 0.5 && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0.5)));
t('並べ直し: 重なりがなくなり、領域に収まる', () => {
    const rects = [[0, 0, 1200, 900], [600, 200, 1200, 800], [300, 500, 800, 500]];
    const {cells, scale} = naturalLayout(rects, area);
    assert.ok(noOverlap(cells), JSON.stringify(cells));
    assert.ok(scale > 0 && scale <= 1);
    for (const c of cells) assert.ok(c.x >= area.x - 0.5 && c.y >= area.y - 0.5 && c.x + c.w <= area.x + area.w + 0.5 && c.y + c.h <= area.y + area.h + 0.5);
});
t('並べ直し: 左右・上下の関係を保つ', () => {
    const rects = [[0, 0, 1000, 800], [700, 100, 1000, 800]];        // 右の窓が左の窓に食い込む
    const {cells} = naturalLayout(rects, area);
    assert.ok(cells[0].x < cells[1].x);
    const v = naturalLayout([[100, 0, 1600, 600], [200, 400, 1500, 600]], area).cells;
    assert.ok(v[0].y < v[1].y);
});
t('並べ直し: 大きさの比は変えない', () => {
    const rects = [[0, 0, 1600, 900], [400, 300, 800, 450]];
    const {cells} = naturalLayout(rects, area);
    assert.ok(Math.abs(cells[0].w / cells[1].w - 2) < 1e-9);
});
t('並べ直し: 同じ位置の 2 枚でも離れる', () => {
    const {cells} = naturalLayout([[0, 0, 800, 600], [0, 0, 800, 600]], area);
    assert.ok(noOverlap(cells));
});
console.log(`${n} 件 ok`);
