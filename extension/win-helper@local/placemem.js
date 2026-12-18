// モニタの構成ごとの、窓の配置の記憶（計算だけ。Shell には触らない。node でも動く）。
// 使うのは placetrack.js（Shell の中で信号を受けて、ここへ覚えさせ、ここが決めたとおりに窓を置く）。
//
// 言葉:
//   モニタの ID   GNOME（mutter）が窓の「元のモニタ」を覚えるのと同じ見分け方。EDID のメーカー・型番・シリアル番号が
//                 そろっていれば "EDID:メーカー:型番:シリアル"、どれかが分からなければ "CONNECTOR:差し口の名前"。
//                 ドックで差し口の名前が変わっても、シリアル番号のあるモニタは同じモニタとみなす。
//   構成          今つながっているモニタの ID の組（並べる位置や解像度は含めない。位置は作業領域に対する割合で覚えるので、
//                 解像度や拡大率が変わっても同じ構成として戻せる）。
//   覚え書き      窓 1 枚の、ある構成での置き場所: {mon: モニタの ID, area: 覚えたときの作業領域 [x, y, w, h],
//                 rect: 枠 [x, y, w, h]（最大化・全画面でないときの枠）, max, full, min, ws: デスクトップの番号（全部のデスクトップなら -1）}
//
// 構成ごとに、窓の覚え書きと、段の記録（win-helper の StagesGet の JSON）を別々に持つ。構成が変わったら、変わる前の
// 構成の記憶は残したまま、変わった後の構成の記憶があれば、その記憶どおりに戻す（KDE の KWin の PlacementTracker と同じ考え方。
// KWin は座標で覚えるが、ここでは作業領域が変わったときだけ割合で写す）。

// mutter の src/backends/meta-logical-monitor.c の generate_id と同じ規則。
export function monitorId({connector, vendor, product, serial}) {
    const unknown = v => v === undefined || v === null || v === '' || v === 'unknown';
    if (unknown(vendor) || unknown(product) || unknown(serial))
        return `CONNECTOR:${connector}`;
    return `EDID:${vendor}:${product}:${serial}`;
}

// モニタの ID の組から、構成の名前を作る（順に依らない）。
export function layoutKey(ids) {
    return [...new Set(ids)].sort().join('|');
}

const sameRect = (a, b) => !!a && !!b && a.length === 4 && b.length === 4 && a.every((v, i) => v === b[i]);

// 覚えたときの作業領域 from の中の枠 rect を、作業領域 to の中へ、割合を保って写す。同じ作業領域なら、そのまま（丸めの誤差を足さない）。
export function mapRect(rect, from, to) {
    if (sameRect(from, to))
        return [...rect];
    const [fx, fy, fw, fh] = from, [tx, ty, tw, th] = to;
    const x0 = tx + Math.round((rect[0] - fx) / fw * tw);
    const y0 = ty + Math.round((rect[1] - fy) / fh * th);
    const x1 = tx + Math.round((rect[0] + rect[2] - fx) / fw * tw);
    const y1 = ty + Math.round((rect[1] + rect[3] - fy) / fh * th);
    return [x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)];
}

// 覚え書き entry の窓を、今のモニタ mons（Map: モニタの ID → {index, area}）でどう戻すか。戻せない（モニタがない）なら null。
// 返り値 {index: モニタの番号, rect: 置く枠（作業領域を写したもの）, max, full, min, ws}。
export function restoreAction(entry, mons) {
    const m = mons.get(entry.mon);
    if (!m)
        return null;
    return {index: m.index, rect: mapRect(entry.rect, entry.area, m.area),
        max: !!entry.max, full: !!entry.full, min: !!entry.min, ws: entry.ws ?? -1};
}

// 窓の今の状態 now（{mon, area, rect, max, full, min, ws}）から、覚え書きを作る。最大化・全画面の間は枠を覚え直さず、前の覚え書き prev の枠
// （最大化を解いたときに戻る枠）を残す。前の覚え書きがなければ、今の枠（最大化した大きさ）を使う。
export function makeEntry(now, prev = null) {
    const keepRect = (now.max || now.full) && prev && prev.mon === now.mon;
    return {
        mon: now.mon,
        area: keepRect ? [...prev.area] : [...now.area],
        rect: keepRect ? [...prev.rect] : [...now.rect],
        max: !!now.max, full: !!now.full, min: !!now.min, ws: now.ws ?? -1,
    };
}

// 構成ごとの記憶。窓は ID（MetaWindow の get_id）で持つ。閉じた窓は forget で全部の構成から消す。
export class PlacementMemory {
    constructor() {
        this._layouts = new Map();          // 構成 → {wins: Map(窓の ID → 覚え書き), stages: 段の記録の JSON か undefined（覚えていない）}
    }

    _layout(key, create = true) {
        let l = this._layouts.get(key);
        if (!l && create) {
            l = {wins: new Map(), stages: undefined};
            this._layouts.set(key, l);
        }
        return l ?? null;
    }

    has(key) {
        return this._layouts.has(key);
    }

    entry(key, id) {
        return this._layout(key, false)?.wins.get(id) ?? null;
    }

    record(key, id, now) {
        const l = this._layout(key);
        l.wins.set(id, makeEntry(now, l.wins.get(id) ?? null));
        return l.wins.get(id);
    }

    forget(id) {
        for (const l of this._layouts.values())
            l.wins.delete(id);
    }

    setStages(key, json) {
        this._layout(key).stages = json;
    }

    // 構成 key で覚えた段の記録。覚えていなければ undefined。
    stages(key) {
        return this._layout(key, false)?.stages;
    }

    // 構成 key に戻すときの、窓ごとの置き方: [[窓の ID, restoreAction の結果], ...]（ids は今ある窓。記憶のない窓・モニタのない窓は除く）。
    plan(key, ids, mons) {
        const l = this._layout(key, false);
        if (!l)
            return [];
        const out = [];
        for (const id of ids) {
            const e = l.wins.get(id);
            const a = e && restoreAction(e, mons);
            if (a)
                out.push([id, a]);
        }
        return out;
    }

    // 試験・調べもの用: {構成: {窓の数, 段の記録があるか}}
    summary() {
        return Object.fromEntries([...this._layouts].map(([k, l]) => [k, {wins: l.wins.size, stages: l.stages !== undefined}]));
    }
}
