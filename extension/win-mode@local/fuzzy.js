// コマンドラインの候補の絞り込み（あいまい一致・並べ替え・一致部分の強調）。Shell に依存しない純粋なモジュール（tests/winmode/fuzzy.test.mjs）。
//
// 点数（大きいほど上）: 前方一致 > 語頭一致（- _ . : / @ 空白のあとから始まる）> 部分文字列 > 部分列（lyt → layout）。一致しなければ null。
// 同じ点数のときは、もとの並び（Python の suggest の並び）を保つ。

const BOUNDARY = /[-_.:/@\s]/;

function wordStart(t, q) {
    for (let i = 1; i + q.length <= t.length; i++)
        if (BOUNDARY.test(t[i - 1]) && t.startsWith(q, i)) return i;
    return -1;
}

// q の各文字を、t の中で順に探した位置（見つからなければ null）。語頭の文字を優先して拾う。
function subsequence(t, q) {
    const pos = [];
    let from = 0;
    for (const ch of q) {
        let i = -1;
        for (let k = from; k < t.length; k++) {
            if (t[k] === ch && (k === 0 || BOUNDARY.test(t[k - 1]))) { i = k; break; }
        }
        if (i < 0) i = t.indexOf(ch, from);
        if (i < 0) return null;
        pos.push(i);
        from = i + 1;
    }
    return pos;
}

export function fuzzyScore(query, text) {
    if (!query) return 0;
    const q = query.toLowerCase(), t = text.toLowerCase();
    if (t.startsWith(q)) return 4000 - (t.length - q.length);
    const w = wordStart(t, q);
    if (w >= 0) return 3000 - w * 2 - (t.length - q.length);
    const s = t.indexOf(q);
    if (s >= 0) return 2000 - s * 3 - (t.length - q.length);
    const pos = subsequence(t, q);
    if (!pos) return null;
    const gaps = pos[pos.length - 1] - pos[0] + 1 - q.length;
    return 1000 - gaps * 4 - pos[0] * 2;
}

export function matchPositions(query, text) {
    if (!query) return [];
    const q = query.toLowerCase(), t = text.toLowerCase();
    let s = t.startsWith(q) ? 0 : wordStart(t, q);
    if (s < 0) s = t.indexOf(q);
    if (s >= 0) return Array.from({length: q.length}, (_, k) => s + k);
    return subsequence(t, q) || [];
}

// items を、query に一致するものだけ、点数の高い順（同点はもとの順）に並べる
export function rank(query, items, textOf = x => x) {
    if (!query) return items.slice();
    const scored = [];
    items.forEach((it, i) => {
        const s = fuzzyScore(query, textOf(it));
        if (s !== null) scored.push([s, i, it]);
    });
    scored.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    return scored.map(x => x[2]);
}

// 候補の語すべてに共通する前置き（大文字小文字は区別せず、もとの綴りは 1 つめのものを使う）。cur より短くなるなら cur を返す。
export function commonPrefix(words, cur) {
    if (!words.length) return cur;
    let n = words[0].length;
    for (const w of words) {
        let k = 0;
        while (k < n && k < w.length && w[k].toLowerCase() === words[0][k].toLowerCase()) k++;
        n = k;
    }
    const p = words[0].slice(0, n);
    return p.length >= cur.length && p.toLowerCase().startsWith(cur.toLowerCase()) ? p : cur;
}

// Pango のマーカップ用に、一致した位置を強調した文字列にする
export function highlightMarkup(text, positions, color = '#78aeed') {
    const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const set = new Set(positions);
    let out = '', open = false;
    [...text].forEach((ch, i) => {
        const on = set.has(i);
        if (on && !open) { out += `<span foreground="${color}" weight="bold">`; open = true; }
        if (!on && open) { out += '</span>'; open = false; }
        out += esc(ch);
    });
    return out + (open ? '</span>' : '');
}
