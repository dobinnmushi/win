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

// 段の一覧のモード（z）に並べる、段 key の近くの段。番号は 1 から max まで（近いものから: 親 → 同じ範囲の段 → 子 → 孫）。
//   parents:  たどる親の段（外側から順。近い親から番号）   here: [その段, 同じ範囲のほかの段…]
//   children: 子の範囲ごとの段の列 [{node, stages: [...]}]   grand: 孫の範囲ごと（子の範囲の各段の、子の範囲）
// 各段は {stage, num}（num は番号。番号が尽きたものは並べない。中心の段は num が 0）。見つからなければ null。
export function relatives(tree, key, {max = 9, parents: maxParents = 3} = {}) {
    const path = stagePath(tree, key);
    if (!path.length) return null;
    const {node, stage} = path[path.length - 1];
    let num = 0;
    const take = st => (num < max ? {stage: st, num: ++num} : null);
    const parents = path.slice(0, -1).reverse().slice(0, maxParents).map(x => take(x.stage)).filter(Boolean).reverse();
    const here = [{stage, num: 0}, ...node.stages.filter(st => st !== stage).map(take).filter(Boolean)];
    const kids = st => st.cells.filter(c => c.node).map(c => c.node);
    const children = kids(stage).map(n => ({node: n, stages: n.stages.map(take).filter(Boolean)})).filter(g => g.stages.length);
    const grand = [];
    for (const g of children)
        for (const {stage: st} of g.stages)
            for (const n of kids(st)) {
                const stages = n.stages.map(take).filter(Boolean);
                if (stages.length) grand.push({node: n, stages});
            }
    return {node, stage, parents, here, children, grand};
}
