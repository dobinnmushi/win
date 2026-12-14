// win-mode の、画面上の位置にもとづく計算（docs/win-mode-design.md §15）。GNOME Shell に依存しない純粋なモジュールなので、
// node で試験できる（tests/winmode/positions.test.mjs）。枠は [x, y, 幅, 高さ]。
//   - pickInDirection: hjkl の移動先（その向きにある窓のうち、縦横の範囲が重なる窓を優先。同点は最近使った窓）
//   - monitorInDirection: その向きの隣のモニタ（hjkl で端を越えたとき）
//   - assignHints: 札の文字（f）。窓の画面上の位置に、キーボード上の位置が近いキーを割り当てる
//   - naturalLayout: 重なった窓を、元の位置関係を保ったまま押し離して並べる（KWin の Present Windows の「natural」の考え方）

const center = r => [r[0] + r[2] / 2, r[1] + r[3] / 2];

// 区間 [a0, a1] と [b0, b1] の重なりの長さ（重ならなければ 0 以下）
const overlap1 = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);

const EDGE_TOL = 16;      // 縁の距離が、これ以内の差なら同じ近さとみなす（px）

// from の枠から見て、dir（left・right・up・down）の向きにある候補 rects の添字。なければ -1。
//   1. 候補は、中心が from の中心よりその向きにあるもの（従来と同じ。届く窓は変わらない）
//   2. 向きと直交する範囲が from と重なる候補（真横・真上下にある窓）を優先し、その中で、縁どうしが近いもの → 最近使ったもの（rank が小さい）→ 中心のずれが小さいもの
//   3. 重なる候補がなければ、従来どおり「主な向きの距離 + 直交する向きのずれの 2 倍」が小さいもの
// skip は候補から外す添字（自分自身など）。rank は添字 → 最近使った順（0 がいちばん最近。なければ順位なし）。
export function pickInDirection(from, rects, dir, {skip = -1, rank = null} = {}) {
    const [cx, cy] = center(from);
    const horiz = dir === 'left' || dir === 'right';
    const sign = dir === 'right' || dir === 'down' ? 1 : -1;
    let bestA = -1, keyA = null, bestB = -1, scoreB = Infinity;
    rects.forEach((r, i) => {
        if (i === skip) return;
        const [x, y] = center(r);
        const dx = x - cx, dy = y - cy;
        const along = sign * (horiz ? dx : dy), across = horiz ? dy : dx;
        if (along <= 0) return;
        const ov = horiz ? overlap1(from[1], from[1] + from[3], r[1], r[1] + r[3]) : overlap1(from[0], from[0] + from[2], r[0], r[0] + r[2]);
        if (ov > 0) {
            // 縁どうしの距離（from の向きの側の縁から、候補の手前の縁まで。食い込んでいれば 0）
            const gap = Math.max(0, horiz ? (sign > 0 ? r[0] - (from[0] + from[2]) : from[0] - (r[0] + r[2]))
                : (sign > 0 ? r[1] - (from[1] + from[3]) : from[1] - (r[1] + r[3])));
            const key = [Math.round(gap / EDGE_TOL), rank && rank.has(i) ? rank.get(i) : Infinity, Math.abs(across)];
            if (!keyA || key[0] < keyA[0] || (key[0] === keyA[0] && (key[1] < keyA[1] || (key[1] === keyA[1] && key[2] < keyA[2])))) {
                bestA = i;
                keyA = key;
            }
            return;
        }
        const score = along + 2 * Math.abs(across);
        if (score < scoreB) { bestB = i; scoreB = score; }
    });
    return bestA >= 0 ? bestA : bestB;
}

// monitors[cur] から見て、dir の向きに接している（または、いちばん近い）モニタの添字。なければ -1。
// その向きにあって、直交する範囲が重なるモニタだけを候補にする（斜めの位置のモニタには移らない）。
export function monitorInDirection(monitors, cur, dir) {
    const m = monitors[cur];
    if (!m) return -1;
    const rects = monitors.map(g => [g.x, g.y, g.width, g.height]);
    const from = rects[cur];
    const horiz = dir === 'left' || dir === 'right';
    const sign = dir === 'right' || dir === 'down' ? 1 : -1;
    let best = -1, bestGap = Infinity;
    rects.forEach((r, i) => {
        if (i === cur) return;
        const ov = horiz ? overlap1(from[1], from[1] + from[3], r[1], r[1] + r[3]) : overlap1(from[0], from[0] + from[2], r[0], r[0] + r[2]);
        if (ov <= 0) return;
        const gap = horiz ? (sign > 0 ? r[0] - (from[0] + from[2]) : from[0] - (r[0] + r[2]))
            : (sign > 0 ? r[1] - (from[1] + from[3]) : from[1] - (r[1] + r[3]));
        if (gap < -EDGE_TOL) return;               // その向きにない（重なっている・反対側）
        if (gap < bestGap) { best = i; bestGap = gap; }
    });
    return best;
}

// 札に使うキー。キーボードの 3 段（数字の段の下から）を、段ごとのずれ（左端の位置）とともに持つ。
// 英字だけにする（記号は JIS と US で位置が違うため）。
export const HINT_ROWS = [
    {keys: 'qwertyuiop', offset: 0},
    {keys: 'asdfghjkl', offset: 0.25},
    {keys: 'zxcvbnm', offset: 0.75},
];
const HOME_BONUS = 0.02;      // 同じくらいの近さなら、中段（ホームポジション）のキーを選ぶ

function keyPositions(rows) {
    const out = [];
    rows.forEach((row, r) => {
        [...row.keys].forEach((k, c) => out.push({k, u: (row.offset + c + 0.5) / 10, v: (r + 0.5) / rows.length, home: r === 1}));
    });
    return out;
}

// points（窓の中心を、モニタに対する割合 [u, v]（0〜1）にしたもの）に、札の文字を割り当てて、文字の配列を返す。
// 窓の位置に近いキーボード上のキーを、近い組から順に決める（左上の窓は左上のキー、右下の窓は右下のキー）。
// キーが足りなければ（27 枚以上）、2 文字の札にする（中段の文字の組み合わせを、読み順に）。
export function assignHints(points, rows = HINT_ROWS) {
    const keys = keyPositions(rows);
    const n = points.length;
    if (!n) return [];
    if (n > keys.length) {
        const home = rows[1].keys;
        const order = points.map((p, i) => i).sort((a, b) => points[a][1] - points[b][1] || points[a][0] - points[b][0]);
        const out = new Array(n);
        order.forEach((i, k) => { out[i] = home[Math.floor(k / home.length) % home.length] + home[k % home.length]; });
        return out;
    }
    const pairs = [];
    points.forEach(([u, v], i) => keys.forEach((key, j) => {
        pairs.push({i, j, d: (u - key.u) ** 2 + (v - key.v) ** 2 - (key.home ? HOME_BONUS : 0)});
    }));
    pairs.sort((a, b) => a.d - b.d || a.i - b.i || a.j - b.j);
    const out = new Array(n).fill(null), used = new Set();
    let left = n;
    for (const p of pairs) {
        if (out[p.i] !== null || used.has(p.j)) continue;
        out[p.i] = keys[p.j].k;
        used.add(p.j);
        if (--left === 0) break;
    }
    return out;
}

// 2 つの枠が、gap の隙間を含めて重なっているか
function collide(a, b, gap) {
    return overlap1(a[0], a[0] + a[2] + gap, b[0], b[0] + b[2] + gap) > 0 && overlap1(a[1], a[1] + a[3] + gap, b[1], b[1] + b[3] + gap) > 0;
}

// 重なった枠を、元の位置関係を保ったまま押し離し（大きさは変えない）、全体を area（{x, y, w, h}）に収まるよう縮めて、中央に置く。
// 押し離しは、重なりの浅い向き（横か縦）に、半分ずつ動かす（中心の左右・上下の関係は変わらない）。
// 返り値は、各枠の新しい置き場所 {x, y, w, h} の配列と、縮めた倍率 scale。
export function naturalLayout(rects, area, {gap = 32, maxIter = 200} = {}) {
    const r = rects.map(q => [...q]);
    const n = r.length;
    for (let it = 0; it < maxIter; it++) {
        let moved = false;
        for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) {
                const a = r[i], b = r[j];
                if (!collide(a, b, gap)) continue;
                const px = overlap1(a[0], a[0] + a[2] + gap, b[0], b[0] + b[2] + gap);
                const py = overlap1(a[1], a[1] + a[3] + gap, b[1], b[1] + b[3] + gap);
                const [ax, ay] = center(a), [bx, by] = center(b);
                // 横に離すか縦に離すか: 食い込みの浅い向き（同じなら、中心のずれの大きい向き）
                const horiz = px / Math.max(1, Math.min(a[2], b[2])) < py / Math.max(1, Math.min(a[3], b[3])) ||
                    (px === py && Math.abs(bx - ax) >= Math.abs(by - ay));
                if (horiz) {
                    const s = bx > ax || (bx === ax && j > i) ? 1 : -1;
                    a[0] -= s * px / 2; b[0] += s * px / 2;
                } else {
                    const s = by > ay || (by === ay && j > i) ? 1 : -1;
                    a[1] -= s * py / 2; b[1] += s * py / 2;
                }
                moved = true;
            }
        }
        if (!moved) break;
    }
    const minX = Math.min(...r.map(q => q[0])), minY = Math.min(...r.map(q => q[1]));
    const maxX = Math.max(...r.map(q => q[0] + q[2])), maxY = Math.max(...r.map(q => q[1] + q[3]));
    const bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
    const scale = Math.min(1, area.w / bw, area.h / bh);
    const ox = area.x + (area.w - bw * scale) / 2, oy = area.y + (area.h - bh * scale) / 2;
    return {
        scale,
        cells: r.map(q => ({x: ox + (q[0] - minX) * scale, y: oy + (q[1] - minY) * scale, w: q[2] * scale, h: q[3] * scale})),
    };
}
