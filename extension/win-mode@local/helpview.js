// `?` のキー一覧の、表示の中身（左の分類の列と、右の見出しつきの行）を作る。Shell に依存しない純粋なモジュール（tests/winmode/helpview.test.mjs）。
//
// 中身は keys.js の helpSections() の形（分類 → 節 → 行）。
//   ・左の列: 「すべて」と各分類。件数は、絞り込みに一致した行の数（0 件の分類は薄く出し、Tab では飛ばす）
//   ・右の列: 選んだ分類の行を、節の見出しの下に並べる。「すべて」では、分類の見出しも出す
//   ・絞り込み（あいまい一致。キー・説明・分類・節・動作の文字のどれでも）: 一致の良い行が上に来るよう、
//     分類・節・行を、それぞれの中のいちばん良い一致の順に並べ替える（見出しの下にまとめたまま）。打った文字と同じキー列の行は先頭
import {fuzzyScore} from './fuzzy.js';

export const ALL = 'すべて';

function searchText(cat, sub, r) {
    return `${r.keys.join(' ')} ${r.text} ${cat} ${sub} ${r.action}${r.custom ? ' 自分の割り当て' : ''}`;
}

// 行の点数（一致しなければ null）。打った文字がキー列そのもの（大文字小文字も同じ）なら、いちばん上に出す（gt と gT を取り違えない）
function score(q, cat, sub, r) {
    const s = fuzzyScore(q, searchText(cat, sub, r));
    return s !== null && r.keys.includes(q) ? s + 10000 : s;
}

// → {tabs: [{title, count}], lines: [{type: 'cat'|'sub', title} | {type: 'row', cat, sub, keys, text, action, custom}]}
export function helpView(sections, query, cat = ALL) {
    const q = (query || '').trim();
    let cats = sections.map(c => ({title: c.title, subs: c.subs.map(s => ({title: s.title, rows: s.rows}))}));
    if (q) {
        cats = cats.map(c => {
            const subs = c.subs.map(s => {
                const rows = s.rows.map((r, i) => [score(q, c.title, s.title, r), i, r]).filter(x => x[0] !== null);
                rows.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
                return {title: s.title, best: rows.length ? rows[0][0] : null, rows: rows.map(x => x[2])};
            }).filter(s => s.rows.length);
            const order = subs.map((s, i) => [s, i]).sort((a, b) => b[0].best - a[0].best || a[1] - b[1]).map(x => x[0]);
            return {title: c.title, subs: order, best: order.length ? order[0].best : null};
        });
    }
    const count = c => c.subs.reduce((n, s) => n + s.rows.length, 0);
    const tabs = [{title: ALL, count: cats.reduce((n, c) => n + count(c), 0)}, ...cats.map(c => ({title: c.title, count: count(c)}))];
    let shown = cats.filter(c => count(c) > 0);
    if (q) shown = shown.map((c, i) => [c, i]).sort((a, b) => b[0].best - a[0].best || a[1] - b[1]).map(x => x[0]);
    if (cat !== ALL) shown = shown.filter(c => c.title === cat);
    const lines = [];
    for (const c of shown) {
        if (cat === ALL) lines.push({type: 'cat', title: c.title});
        for (const s of c.subs) {
            if (s.title) lines.push({type: 'sub', title: s.title});
            for (const r of s.rows) lines.push({type: 'row', cat: c.title, sub: s.title, ...r});
        }
    }
    return {tabs, lines};
}

// 行（type が 'row'）の位置の一覧
export function rowIndexes(lines) {
    return lines.flatMap((l, i) => l.type === 'row' ? [i] : []);
}

// 分類を d（±1）だけ進める。件数 0 の分類は飛ばす（「すべて」は常に選べる）。一周する
export function stepTab(tabs, cur, d) {
    const n = tabs.length;
    let i = Math.max(0, tabs.findIndex(t => t.title === cur));
    for (let k = 0; k < n; k++) {
        i = (i + d + n) % n;
        if (tabs[i].title === ALL || tabs[i].count > 0) return tabs[i].title;
    }
    return cur;
}

// 選択中の行（lines の位置 hl）から、次（d=1）・前（d=-1）の節の最初の行へ。節がなければ hl のまま。
// 「前」は、今の節の途中にいるなら今の節の最初へ、最初の行にいるなら前の節の最初へ（vim の [[ と同じ）
export function stepSection(lines, hl, d) {
    const rows = rowIndexes(lines);
    if (!rows.length) return hl;
    const key = i => `${lines[i].cat}\u0001${lines[i].sub}`;
    const firsts = rows.filter((i, k) => k === 0 || key(rows[k - 1]) !== key(i));
    if (d > 0) return firsts.find(i => i > hl) ?? hl;
    const before = firsts.filter(i => i < hl);
    return before.length ? before[before.length - 1] : (firsts[0] ?? hl);
}
