// win-mode の、画面上の位置にもとづく計算（docs/win-mode-design.md §15）。GNOME Shell に依存しない純粋なモジュールなので、
// node で試験できる（tests/winmode/positions.test.mjs）。枠は [x, y, 幅, 高さ]。
//   - pickInDirection: hjkl の移動先（その向きにある窓のうち、縦横の範囲が重なる窓を優先。同点は最近使った窓）
//   - monitorInDirection: その向きの隣のモニタ（hjkl で端を越えたとき）
//   - assignHints: 札の文字（f）。窓の画面上の位置に、キーボード上の位置が近いキーを割り当てる
//   - gridLayout: f の格子（全部の窓を、いちばん大きく見える列の数で並べる）
//   - stageLayout: 段の最上段のタイルと、段の外の窓（棚）の置き場所（最上段は位置のまま。棚は画面の下に小さく一列）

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

// 段の最上段のタイル（tiles）と、段の外の窓（shelf）の置き場所（各 {x, y, w, h}）。mon は {x, y, width, height}。
// map は、本当の位置の枠 → 描く位置の枠（段の範囲を示すときに使う）。
//   最上段のタイルは重ならない（段は領域の分け方）ので、並べ直さず位置のまま。
//   棚があるときだけ、最上段を棚の上に収まるよう、縦横同じ倍率（k）で縮めて上の中央に寄せ、棚は画面の下に一列に並べる（高さをそろえ、入らなければ全体を縮める）。
export function stageLayout(tiles, shelf, mon, {shelfH = 150, pad = 12, gap = 16} = {}) {
    if (!shelf.length)
        return {k: 1, map: r => [...r], tiles: tiles.map(r => ({x: r[0], y: r[1], w: r[2], h: r[3]})), shelf: []};
    const k = Math.max(0.1, (mon.height - shelfH) / mon.height);
    const ox = mon.x + mon.width * (1 - k) / 2;
    const map = r => [ox + (r[0] - mon.x) * k, mon.y + (r[1] - mon.y) * k, r[2] * k, r[3] * k];       // 本当の位置 → 描く位置
    const cells = tiles.map(r => (([x, y, w, h]) => ({x, y, w, h}))(map(r)));
    const h0 = shelfH - 2 * pad;
    const ws = shelf.map(r => r[2] * h0 / Math.max(1, r[3]));
    const avail = mon.width - 2 * pad - gap * (shelf.length - 1);
    const s = Math.min(1, avail / Math.max(1, ws.reduce((a, b) => a + b, 0)));
    const total = ws.reduce((a, b) => a + b * s, 0) + gap * (shelf.length - 1);
    let x = mon.x + (mon.width - total) / 2;
    const out = ws.map(w0 => {
        const c = {x, y: mon.y + mon.height - pad - h0 * s, w: w0 * s, h: h0 * s};
        x += c.w + gap;
        return c;
    });
    return {k, map, tiles: cells, shelf: out};
}

// f の格子: 大きさ sizes（[幅, 高さ]）の窓を、area（{x, y, w, h}）に、いちばん大きく見える列の数で並べる（各窓の上に名前の札の高さ labelH を空ける）。
// 返り値は、各窓の置き場所 {x, y, w, h, s}（s は縮める倍率。1 より大きくはしない）。
export function gridLayout(sizes, area, {gap = 16, labelH = 26} = {}) {
    const n = sizes.length;
    if (!n) return [];
    let best = null;
    for (let c = 1; c <= n; c++) {
        const rows = Math.ceil(n / c);
        const sw = (area.w - gap * (c - 1)) / c, sh = (area.h - gap * (rows - 1)) / rows;
        const s = Math.min(...sizes.map(([w, h]) => Math.min(sw / Math.max(1, w), (sh - labelH) / Math.max(1, h), 1)));
        if (!best || s > best.s) best = {c, rows, sw, sh, s};
    }
    return sizes.map(([w, h], k) => {
        const col = k % best.c, row = Math.floor(k / best.c);
        const s = Math.min(best.sw / Math.max(1, w), (best.sh - labelH) / Math.max(1, h), 1);
        const cw = w * s, ch = h * s;
        return {x: area.x + col * (best.sw + gap) + (best.sw - cw) / 2, y: area.y + row * (best.sh + gap) + labelH + (best.sh - labelH - ch) / 2, w: cw, h: ch, s};
    });
}
