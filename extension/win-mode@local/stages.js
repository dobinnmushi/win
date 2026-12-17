// win-mode の段の木をたどる計算（docs/win-mode-design.md の段の節）。GNOME Shell に依存しない純粋なモジュールなので、
// node で試験できる（tests/winmode/stages.test.mjs）。
// 木は `win slots` の "stages"（lib/win/win/appstate.py の stage_stacks）。矩形は絶対座標の [x, y, 幅, 高さ]:
//   木   {rect, front, stages: [段…]}   rect はモニタ全体、front は前面の段の key、段は根から深さ優先の順（兄弟は手前の順）
//   段   {key, expr, virtual, parent, wins, cells: [マス…]}
//        段はどれもモニタ全体を分けた並び。parent は親の段の key（根は null）。親は、この段が細分している段
//        （この段のタイルがどれも親のどれかのタイルの中にある）。virtual は、記録にない仮想の親（2 つの段に共通の粗い分け方）。
//        expr は型の名前か式（分からなければ null）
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

// 列の i 番目から count だけ進んだ（戻った）添字（一巡する）
export function step(i, count, n) {
    return n ? (((i + count) % n) + n) % n : 0;
}

// 段の記録にいる窓と、その窓のいる段。[{id, key}]（木の順。同じ位置のタイルを共有する窓は、最初に出てきた記録の段。
// 仮想の段にしかいない窓はない（仮想の段のタイルの窓は、同じ位置のタイルを持つ記録の段にもいる）が、念のため最後に足す）
export function allStageWindows(tree) {
    const out = [], seen = new Set();
    if (!tree) return out;
    for (const virt of [false, true]) {
        for (const st of tree.stages) {
            if (!!st.virtual !== virt) continue;
            for (const c of st.cells) for (const id of c.wins) if (!seen.has(id)) { seen.add(id); out.push({id, key: st.key}); }
        }
    }
    return out;
}

// 根から段 key までの段（親から順）。[{stage}]。見つからなければ空の配列。
export function stagePath(tree, key) {
    if (!tree) return [];
    const byKey = new Map(tree.stages.map(st => [st.key, st]));
    const out = [];
    for (let st = byKey.get(key); st; st = st.parent === null ? null : byKey.get(st.parent)) out.unshift({stage: st});
    return out;
}

// ---- 段の木（a・i・n・N と z でたどる木） ----
// 節 {kind: 'stage', rect, stage, parent, children: [節…]}。根の節は front（前面の段の key）も持つ。
// rect は、その段が親から変えた範囲（親と違うタイルを囲む最小の枠）。縮図の青い枠に使う。根はモニタ全体。
//   例: lr の子の 1,(1/1) は右半分、その子の quad は左半分。lr と thirds の仮想の親（画面全体）は、モニタ全体。
export function stageTree(tree) {
    if (!tree || !tree.stages.length) return null;
    const nodes = new Map(tree.stages.map(st => [st.key, {kind: 'stage', rect: tree.rect, stage: st, parent: null, children: []}]));
    let root = null;
    for (const st of tree.stages) {
        const n = nodes.get(st.key);
        const p = st.parent === null ? null : nodes.get(st.parent);
        if (!p) { root = root || n; continue; }
        n.parent = p;
        p.children.push(n);
        const diff = st.cells.map(c => c.tile).filter(t => !p.stage.cells.some(c => sameRect(c.tile, t)));
        if (diff.length) n.rect = bboxOf(diff);
    }
    root.front = tree.front;
    return root;
}

// 前面の段の節（枠 rect がモニタに入らなければ null）。段はどれもモニタ全体を分けた並びなので、どのタイルからでも前面の段。
export function stageAt(root, rect) {
    if (!root || !inside(rect, root.rect)) return null;
    return findStageNode(root, root.front) || root;
}

// 段の木で、段 key の段の節（なければ null）
export function findStageNode(root, key) {
    if (!root) return null;
    if (root.stage.key === key) return root;
    for (const c of root.children) { const r = findStageNode(c, key); if (r) return r; }
    return null;
}

// 節が切り替えたときに前に出す段
export function nodeStage(n) {
    return n.stage;
}

// 段 key が、いま前面の段か
export function isShown(tree, key) {
    return !!tree && tree.front === key;
}

// 根から節 n の親までの節（外側から順）
export function ancestors(n) {
    const out = [];
    for (let p = n.parent; p; p = p.parent) out.unshift(p);
    return out;
}

// 節 n の兄弟（n を含む。親がなければ [n]）
export function siblings(n) {
    return n.parent ? n.parent.children : [n];
}

// 節の 1 行の短い名前。仮想の段には「（仮想）」を添える
export function nodeTitle(n) {
    return stageTitle(n.stage) + (n.stage.virtual ? '（仮想）' : '');
}

// 段の一覧のモード（z）に並べる、節 center の近くの節。番号は 1 から max まで、近いものから（親 → 兄弟 → 子 → 孫）。
//   parents:  たどる親（外側から順。近い親から番号。parents 個まで）
//   siblings: center を含む兄弟（center は num 0）
//   children: center の子
//   grand:    番号の付いた子ごとの、その子の子 [[…], […]]
// 各要素は {node, num}。番号が尽きたものは並べない。
// more は、出しきれなかった側の次の節（見切れさせて、続きがあることを示す）: {parents, siblings, children, grand}（なければ null）
export function relatives(center, {max = 9, parents: maxParents = 3} = {}) {
    if (!center) return null;
    let num = 0;
    const take = n => (num < max ? {node: n, num: ++num} : null);
    const more = {parents: null, siblings: null, children: null, grand: null};
    const near = ancestors(center).reverse();
    const parents = [];
    for (const n of near) {
        const e = parents.length < maxParents ? take(n) : null;
        if (!e) { more.parents = n; break; }
        parents.push(e);
    }
    parents.reverse();
    const pick = (nodes, side) => {
        const out = [];
        for (const n of nodes) {
            const e = take(n);
            if (!e) { if (!more[side]) more[side] = n; break; }
            out.push(e);
        }
        return out;
    };
    const sibs = [];
    for (const n of siblings(center)) {
        if (n === center) { sibs.push({node: n, num: 0}); continue; }
        const e = take(n);
        if (!e) { more.siblings = more.siblings || n; continue; }
        sibs.push(e);
    }
    const children = pick(center.children, 'children');
    if (!more.children && children.length < center.children.length) more.children = center.children[children.length];
    const grand = [];
    for (const c of children) {
        const g = pick(c.node.children, 'grand');
        if (g.length) grand.push(g);
        if (g.length < c.node.children.length) { more.grand = more.grand || c.node.children[g.length]; break; }
    }
    return {center, parents, siblings: sibs, children, grand, more};
}
