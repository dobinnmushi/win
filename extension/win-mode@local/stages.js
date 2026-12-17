// win-mode の段の一覧の計算（docs/win-mode-design.md の段の節）。GNOME Shell に依存しない純粋なモジュールなので、
// node で試験できる（tests/winmode/stages.test.mjs）。
// 一覧は `win slots` の "stages"（lib/win/win/appstate.py の stage_stacks）。矩形は絶対座標の [x, y, 幅, 高さ]:
//   一覧 {rect, front, stages: [段…]}   rect はモニタ全体、front は前面の段の key、段は使った順（新しい順）
//   段   {key, expr, wins, cells: [マス…]}
//        段はどれもモニタ全体を分けた並び。段どうしに親子はない。expr は型の名前か式（分からなければ null）
//   マス {tile, wins}   wins はそのタイルにいる窓の ID（空のタイルは []）。同じ位置のタイルは、どの段でも同じ窓を持つ

const TOL = 4;            // 矩形を比べるときの許容差（px。Python 側で丸めた分）

// 枠 a が枠 b の中にあるか（許容差つき）
export function inside(a, b, tol = TOL) {
    return a[0] >= b[0] - tol && a[1] >= b[1] - tol && a[0] + a[2] <= b[0] + b[2] + tol && a[1] + a[3] <= b[1] + b[3] + tol;
}

// 枠 a と b が同じか（許容差つき）
export function sameRect(a, b, tol = TOL) {
    return a.every((v, i) => Math.abs(v - b[i]) <= tol);
}

// 枠の列を囲む最小の枠
export function bboxOf(rects) {
    const x0 = Math.min(...rects.map(r => r[0])), y0 = Math.min(...rects.map(r => r[1]));
    const x1 = Math.max(...rects.map(r => r[0] + r[2])), y1 = Math.max(...rects.map(r => r[1] + r[3]));
    return [x0, y0, x1 - x0, y1 - y0];
}

// 段のタイル。[{rect, wins}]
export function stageTiles(stage) {
    return stage.cells.map(c => ({rect: c.tile, wins: c.wins}));
}

// 段の一覧に添える縮図の配置。モニタ mon（{x, y, width, height}）全体を幅 width に縮め、範囲 range（[x, y, w, h]）と、
// 段のタイル tiles（stageTiles の形）を縮めた矩形にする（縮図の左上が原点）。幅・高さは 1 px 以上。
export function thumbLayout(tiles, range, mon, width) {
    const s = width / mon.width;
    const map = r => {
        const x0 = Math.round((r[0] - mon.x) * s), y0 = Math.round((r[1] - mon.y) * s);
        const x1 = Math.round((r[0] + r[2] - mon.x) * s), y1 = Math.round((r[1] + r[3] - mon.y) * s);
        return [x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)];
    };
    return {width, height: Math.max(1, Math.round(mon.height * s)), range: map(range), tiles: tiles.map(t => ({...t, thumb: map(t.rect)}))};
}

// 段を切り替えるときに前面に出す窓（各タイルの手前の窓。重なりなら、いまの重なり順 z で手前のもの）。空のタイルは飛ばす。
// z は窓 ID → 重なり順（大きいほど手前）。知らない窓は奥とみなす。
export function raiseList(stage, z) {
    const rank = id => (z.has(id) ? z.get(id) : -1);
    return stageTiles(stage).filter(t => t.wins.length).map(t => t.wins.reduce((a, b) => (rank(b) > rank(a) ? b : a)));
}

// 段の 1 行の短い名前: 型の名前か式。なければタイルの数
export function stageTitle(stage) {
    return stage.expr || `${stage.cells.length} タイル`;
}

// 段の記録にいる窓と、その窓のいる段。[{id, key}]（段の並びの順。同じ位置のタイルを共有する窓は、先に出てきた段）
export function allStageWindows(tree) {
    const out = [], seen = new Set();
    if (!tree) return out;
    for (const st of tree.stages) for (const c of st.cells) for (const id of c.wins) if (!seen.has(id)) { seen.add(id); out.push({id, key: st.key}); }
    return out;
}

// 段 key の段（なければ null）
export function findStage(tree, key) {
    return (tree && tree.stages.find(st => st.key === key)) || null;
}

// 段 key が、いま前面の段か
export function isShown(tree, key) {
    return !!tree && tree.front === key;
}

// ---- 段の一覧（z）: 段をタイルの数ごとの行に並べる ----
// 行は、タイルの少ない段から多い段へ（上から下）。行の中の順は、型の形だけで決まる固定の順（shapeKey）なので、
// 段を使っても並びは動かない。番号 1〜9 は、使った順（新しい順。一覧の stages の順）に振る。

// 型の形の並べ方の鍵: タイルをモニタに対する割合（0〜1000 の整数）にし、左端・上端の順に並べたものを、
// 左端・上端・右端・下端の順に比べる。たとえば 2 タイルなら、左右に分けた型（最初のタイルの右端が真ん中）が、
// 上下に分けた型（最初のタイルの右端がモニタの右端）より先。
export function shapeKey(stage, rect) {
    const n = (v, o, w) => Math.round(((v - o) / w) * 1000);
    return stage.cells.map(c => {
        const [x, y, w, h] = c.tile;
        return [n(x, rect[0], rect[2]), n(y, rect[1], rect[3]), n(x + w, rect[0], rect[2]), n(y + h, rect[1], rect[3])];
    }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

function cmpKey(a, b) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) for (let j = 0; j < 4; j++) if (a[i][j] !== b[i][j]) return a[i][j] - b[i][j];
    return a.length - b.length;
}

// 一覧 tree の段を行に分ける。[[段…], …]（行はタイルの数の昇順、行の中は shapeKey の順）
export function stageRows(tree) {
    if (!tree || !tree.stages.length) return [];
    const by = new Map();
    for (const st of tree.stages) {
        const k = st.cells.length;
        if (!by.has(k)) by.set(k, []);
        by.get(k).push(st);
    }
    return [...by.keys()].sort((a, b) => a - b).map(k => by.get(k)
        .map(st => ({st, key: shapeKey(st, tree.rect)})).sort((a, b) => cmpKey(a.key, b.key) || (a.st.key < b.st.key ? -1 : 1)).map(x => x.st));
}

// 段の番号（1〜max）: 使った順（一覧 tree.stages の順）。Map 段 key → 番号
export function stageNumbers(tree, max = 9) {
    return new Map((tree ? tree.stages : []).slice(0, max).map((st, k) => [st.key, k + 1]));
}

// 行の並びの配置。各段は幅 w・高さ h の箱で、行の中は gapX おき、行は gapY おき。行は全体の幅の中で真ん中にそろえる。
// 返り値 {items: [{stage, row, col, x, y}], width, height}（x・y は箱の左上。全体の左上が原点）
export function rowsLayout(rows, {w, h, gapX = 20, gapY = 24} = {}) {
    if (!rows.length) return {items: [], width: 0, height: 0};
    const rowW = r => r.length * w + (r.length - 1) * gapX;
    const width = Math.max(...rows.map(rowW));
    const items = [];
    rows.forEach((r, i) => {
        const x0 = Math.round((width - rowW(r)) / 2);
        r.forEach((stage, j) => items.push({stage, row: i, col: j, x: x0 + j * (w + gapX), y: i * (h + gapY)}));
    });
    return {items, width, height: rows.length * h + (rows.length - 1) * gapY};
}

// 行の並びでの、hjkl の移動先（items は rowsLayout の items、cur はそのうちの 1 つ）。h・l は行の中で左右へ（端では止まる）。
// j・k は下・上の行へ移り、その行で、箱の中心の横の位置が今の箱にいちばん近い段へ（同じ近さなら左）。行がなければ止まる。
// count 回くり返す。移れなければ cur のまま。
export function rowsStep(items, cur, dir, count = 1) {
    let at = cur;
    for (let k = 0; k < count; k++) {
        let next = null;
        if (dir === 'left' || dir === 'right') {
            next = items.find(it => it.row === at.row && it.col === at.col + (dir === 'right' ? 1 : -1)) || null;
        } else {
            const row = at.row + (dir === 'down' ? 1 : -1);
            const cands = items.filter(it => it.row === row);
            if (cands.length) next = cands.reduce((a, b) => (Math.abs(b.x - at.x) < Math.abs(a.x - at.x) ? b : a));
        }
        if (!next) break;
        at = next;
    }
    return at;
}

// 大きさ size の図を、大きさ area の窓に置くときのずらし。図が窓に収まる向きは真ん中に、収まらない向きは
// 注目する位置 focus を窓の真ん中に寄せる（ただし図の端より外の空きは作らない）。はみ出した節は窓の端で見切れる。
export function fitOffset(size, focus, area) {
    const one = (s, f, a) => (s <= a ? Math.round((a - s) / 2) : Math.round(Math.min(0, Math.max(a - s, a / 2 - f))));
    return [one(size[0], focus[0], area[0]), one(size[1], focus[1], area[1])];
}
