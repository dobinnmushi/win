// win-mode の段の木をたどる計算（docs/win-mode-design.md の段の節）。GNOME Shell に依存しない純粋なモジュールなので、
// node で試験できる（tests/winmode/stages.test.mjs）。
// 木は `win slots` の "stages"（lib/win/win/appstate.py の stage_stacks）。矩形は絶対座標の [x, y, 幅, 高さ]:
//   節   {rect, stages: [段…]}            段の列の先頭が最上段
//   段   {key, expr, wins, cells: [マス…]}  expr は型の名前か式（分からなければ null）
//   マス {tile, wins} か {node: 節}        wins はそのタイルにいる窓の ID（空のタイルは []）

const TOL = 4;            // 矩形を比べるときの許容差（px。Python 側で丸めた分）

// 枠 a が枠 b の中にあるか（許容差つき）
export function inside(a, b, tol = TOL) {
    return a[0] >= b[0] - tol && a[1] >= b[1] - tol && a[0] + a[2] <= b[0] + b[2] + tol && a[1] + a[3] <= b[1] + b[3] + tol;
}

// 最上段のマスのうち、子の節（表に出ている子）
export function childNodes(node) {
    const top = node && node.stages[0];
    return top ? top.cells.filter(c => c.node).map(c => c.node) : [];
}

// 根から、枠 rect を含む、表に出ている節をたどった道（根から順の節の配列）。最後が、rect を含む最小の節。
// rect が根に入らなければ空の配列。
export function pathTo(tree, rect) {
    if (!tree || !inside(rect, tree.rect)) return [];
    const path = [tree];
    for (;;) {
        const next = childNodes(path[path.length - 1]).find(n => inside(rect, n.rect));
        if (!next) return path;
        path.push(next);
    }
}

// 段の、表に出るタイル（子の節は、その最上段を続けてたどる）。[{rect, wins}]
export function stageTiles(stage) {
    const out = [];
    for (const c of stage.cells) {
        if (c.node) { if (c.node.stages[0]) out.push(...stageTiles(c.node.stages[0])); } else out.push({rect: c.tile, wins: c.wins});
    }
    return out;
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
    return stage.expr || `${stageTiles(stage).length} タイル`;
}

// 列の i 番目から count だけ進んだ（戻った）添字（一巡する）
export function step(i, count, n) {
    return n ? (((i + count) % n) + n) % n : 0;
}

// 木のすべての段の、すべてのタイルにいる窓（段の木の順: 節ごとに段の列の順、子の節はそのマスの段の中で）。[{id, key}]
export function allStageWindows(tree) {
    const out = [];
    const walk = node => {
        for (const st of node.stages) {
            for (const c of st.cells) {
                if (c.node) walk(c.node);
                else for (const id of c.wins) out.push({id, key: st.key});
            }
        }
    };
    if (tree) walk(tree);
    return out;
}

// 段 key までの道: 根から順の [{node, stage}]（その段を含む、たどる親の段も入る）。見つからなければ空の配列。
export function stagePath(tree, key) {
    const walk = node => {
        for (const st of node.stages) {
            if (st.key === key) return [{node, stage: st}];
            for (const c of st.cells) {
                if (!c.node) continue;
                const r = walk(c.node);
                if (r) return [{node, stage: st}, ...r];
            }
        }
        return null;
    };
    return (tree && walk(tree)) || [];
}

// ---- 段の木（a・i・n・N と z でたどる木） ----
// 記録の節（範囲）は、そのままでは段の列を持つだけなので、段そのものを木の節にした形を作る。
//   範囲の節 {kind: 'range', rect, node, parent, children: [段の節…]}
//     同じ範囲に重ねた段の、仮想の親（その範囲を 1 枚で覆う段）。子は、その範囲の段（段の列の順。先頭が最上段）。
//   段の節   {kind: 'stage', rect, node, stage, parent, children: [範囲の節か段の節…]}
//     子は、その段のマスにある範囲（入れ子の範囲）。
// 段が 1 つしかない範囲は、範囲の節を作らず、その段の節をじかに置く（範囲と段が同じものなので、a・i で 2 回たどらずにすむ）。
//   例: 1,1 の左を (1/1) に分けた形 → 段 1,1 の子が、左半分の段 (1/1)。
// 根は、モニタ全体の範囲の節（lr と thirds が両方あれば、その 2 つが根の子になる）。モニタ全体に段が 1 つだけなら、その段の節。
export function stageTree(tree) {
    if (!tree) return null;
    const stageNode = (node, st, parent) => {
        const s = {kind: 'stage', rect: node.rect, node, stage: st, parent, children: []};
        s.children = st.cells.filter(c => c.node).map(c => range(c.node, s));
        return s;
    };
    const range = (node, parent) => {
        if (node.stages.length === 1) return stageNode(node, node.stages[0], parent);
        const r = {kind: 'range', rect: node.rect, node, parent, children: []};
        r.children = node.stages.map(st => stageNode(node, st, r));
        return r;
    };
    return range(tree, null);
}

// 枠 rect を含む、表に出ている最小の範囲の、最上段（段の節）。rect が木に入らなければ null。
export function stageAt(root, rect) {
    if (!root || !inside(rect, root.rect)) return null;
    let cur = root;
    for (;;) {
        const top = cur.kind === 'range' ? cur.children[0] : cur;
        const next = top && top.children.find(c => inside(rect, c.rect));
        if (!next) return top || null;
        cur = next;
    }
}

// 段の木で、段 key の段の節（なければ null）
export function findStageNode(root, key) {
    if (!root) return null;
    if (root.kind === 'stage' && root.stage.key === key) return root;
    for (const c of root.children) { const r = findStageNode(c, key); if (r) return r; }
    return null;
}

// 節が切り替えたときに前に出す段（段の節はその段、範囲の節はその最上段）
export function nodeStage(n) {
    return n.kind === 'stage' ? n.stage : n.node.stages[0];
}

// 段 key が、いま表に出ているか（根からたどる親の段も含め、どれも段の列の先頭）
export function isShown(tree, key) {
    const path = stagePath(tree, key);
    return path.length > 0 && path.every(({node, stage}) => node.stages[0] === stage);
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

// 節の 1 行の短い名前。範囲の節は、段がいくつ重なった範囲か
export function nodeTitle(n) {
    return n.kind === 'stage' ? stageTitle(n.stage) : `範囲（${n.children.length} 段）`;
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
