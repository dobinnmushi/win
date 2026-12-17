// win mode の対話型の流れ。旧来は、モードを抜けて GTK の小窓を別プロセスで起こしていた命令（layout・here・pick・set・run・stack list・group select）を、
// モードの上で、拡張の選択部品（picker.js）で行う。実際の処理は、補助プロセス（Python、常駐）に、引数の揃った `win` の命令として頼む。
//
// 入口は routeNative(ext, argv): `win layout`（型を省いたとき）などを受け取って、この流れで処理したら true を返す。
import Gio from 'gi://Gio';
import {appIcon} from './picker.js';
import {fuzzyScore} from './fuzzy.js';

// シェルの引数にする（空白や記号を含む窓の指定を、そのまま渡せるように）
export function quote(s) {
    return /^[\w@:.\-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function routeNative(ext, argv) {
    const flow = nativeFlow(argv);
    if (!flow) return false;
    flow(ext);
    return true;
}

// argv の命令が、選択の小窓を開く流れなら、その流れ（ext を受け取る関数）。そうでなければ null。
// モードの外のキーから呼ばれたときは、これに当たる命令を、win を起動して GTK の小窓で開く（extension.js の _runShortcut）。
export function nativeFlow(argv) {
    const [cmd, ...rest] = argv;
    const positional = rest.filter(a => !a.startsWith('-'));
    const interactive = rest.some(a => a === '-i' || a === '--interactive');
    switch (cmd) {
    case 'here':
        if (!positional.length) return here;
        break;
    case 'pick':
        if (!rest.length) return pick;
        break;
    case 'layout':
        if (!positional.length && !interactive) return ext => layout(ext, null);
        if (interactive && positional.length === 1) return ext => layout(ext, positional[0]);
        break;
    case 'set':
        if (!positional.length) return ext => named(ext, 'sets', 'セット', 'set');
        break;
    case 'run':
        if (!positional.length) return ext => named(ext, 'commands', '実行', 'run');
        break;
    case 'save':
        if (!positional.length) return saveFlow;
        break;
    case 'group':
        if (rest.length === 1) {
            switch (rest[0]) {
            case 'select': return ext => named(ext, 'groups', 'グループ', 'group show');
            case 'new': return groupNew;
            case 'add': return groupAdd;
            case 'remove': return groupRemove;
            case 'delete': return groupDelete;
            default:
            }
        }
        break;
    case 'stack':
        if (rest.includes('list')) return stackList;
        break;
    default:
    }
    return null;
}

// ---- 窓の一覧 ----

async function windowItems(ext, {skipFocus = false} = {}) {
    const {windows} = await ext._helper.request({op: 'windows'});
    // 同じアプリの窓を見分けられるよう、通し番号・モニタ・位置（タイルの番号と重なりの何枚目か）を添える
    const place = w => [w.mon, w.slot ? `位置 ${w.slot}${w.layers > 1 ? `（重なり ${w.layer}/${w.layers}）` : ''}` : (w.min ? '最小化' : '')].filter(Boolean).join(' ');
    return windows.filter(w => !(skipFocus && w.focus)).map(w => ({
        label: (w.cls || w.title) + (w.ord ? ` #${w.ord}` : ''), desc: `${place(w)}   ${w.title}`.trim(), icon: appIcon(w.cls), value: w,
    }));
}

// ---- 新しく起動するアプリ ----
// ! を打たなくても、窓の一覧の下に、名前が一致するアプリが出る。! で始めると、アプリだけを出す（コマンドとして実行する行も添える）。

// 起動できるアプリの一覧（初回だけ補助プロセスに尋ね、以後は覚えておく）。モードに入ったときに先に呼んでおく。
// 起動できるアプリの一覧（補助プロセスの op 'apps'）。
// 一覧を開くたびに取り直す（アプリの追加・削除や、win config で付けた通称を、再ログインなしで反映するため）。
// 取り直しが届くまでは前回の一覧を使い、届いたら onFresh で一覧を作り直す。
export function ensureApps(ext, onFresh) {
    const p = ext._helper.request({op: 'apps'}).then(r => {
        ext._apps = r.apps.map(a => {
            let icon = null;
            try { icon = a.icon ? Gio.Icon.new_for_string(a.icon) : null; } catch (_e) { /* アイコンなしで出す */ }
            return {label: a.name, desc: a.desc, icon, aliases: a.aliases || [], value: {sel: `!${a.cmd}`}, app: true};
        });
        if (onFresh) onFresh();
    }).catch(() => {});
    return p;
}

// アプリの一致の点: 名前と通称（win config で付けた別名）のうち、いちばん良いもの。text が null なら名前・通称だけ
function appScore(q, a, text = null) {
    let best = fuzzyScore(q, text ?? a.label);
    for (const al of a.aliases || []) {
        const s = fuzzyScore(q, al);
        if (s !== null && (best === null || s > best)) best = s;
    }
    return best;
}

// 一覧の右の説明: 通称があれば添える
function appDesc(a, prefix = '') {
    const al = (a.aliases || []).join(' / ');
    return prefix + [al, a.desc || ''].filter(Boolean).join(' · ');
}

// picker の extra / tail に渡す。flush: 材料が届いたときに一覧を作り直す
export function launchProviders(ext, picker) {
    ensureApps(ext, () => { if (ext._picker === picker) picker.refresh(); });
    const apps = () => ext._apps || [];
    return {
        extra: text => {
            if (!text.startsWith('!')) return [];
            const q = text.slice(1).trim();
            const scored = [];
            apps().forEach((a, i) => {
                const s = q ? appScore(q, a, `${a.label} ${a.desc || ''}`) : 0;
                if (s !== null) scored.push([s, i, a]);
            });
            scored.sort((x, y) => y[0] - x[0] || x[1] - y[1]);
            const rows = scored.slice(0, 40).map(([, , a]) => ({...a, desc: appDesc(a)}));
            if (q) rows.push({label: `コマンドとして実行: ${q}`, desc: '', extra: true, value: {sel: `!${q}`}});
            return rows;
        },
        tail: text => {
            const q = text.trim();
            if (!q) return [];
            return apps().map(a => [appScore(q, a) ?? 0, a]).filter(([s]) => s >= 2000)
                .sort((x, y) => y[0] - x[0]).slice(0, 4)
                .map(([, a]) => ({...a, desc: appDesc(a, '起動 · ')}));
        },
    };
}

// visual mode で範囲を選んでいれば、命令に --area を足す（extension.js の _withArea）
function withArea(ext, line) {
    return ext._withArea ? ext._withArea(line) : line;
}

function failed(ext, e) {
    ext._notify(`選択肢を取れません: ${e.message.split('\n')[0]}`);
}

// o: 選んだ窓を、いまの窓と同じ位置・大きさにして前面に出す（win here）
async function here(ext) {
    let items;
    try { items = await windowItems(ext, {skipFocus: true}); } catch (e) { failed(ext, e); return; }
    if (!ext._root) return;
    ext._picker.open({
        title: ext._visualArea && ext._visualArea() ? '選んだ範囲に置く' : '重ねる', placeholder: '窓を絞り込み（アプリ名で新規起動も。! はアプリだけ）', items, ...launchProviders(ext, ext._picker),
        hint: '↑↓ 選択   Enter 重ねる   Esc 取り消し',
        onHighlight: it => ext._preview(it && it.value && it.value.id ? it.value.id : null),
        onSelect: it => { ext._preview(null); ext._runLine(withArea(ext, `here ${quote(it.value.sel)}`), true); },
        onCancel: () => ext._preview(null),
    });
}

// /: 窓を名前で絞り込んで選ぶ（win pick）。選ぶと、その窓に移る（モードは続く）
async function pick(ext) {
    let items;
    try { items = await windowItems(ext); } catch (e) { failed(ext, e); return; }
    if (!ext._root) return;
    ext._picker.open({
        title: '窓', placeholder: '窓を絞り込み', items,
        hint: '↑↓ 選択   Enter 移る   Esc 取り消し',
        onHighlight: it => ext._preview(it && it.value ? it.value.id : null),
        onSelect: it => { ext._preview(null); ext._goToWindow(it.value.id); ext._leave(); },
        onCancel: () => ext._preview(null),
    });
}

// ---- 名前の一覧（セット・登録コマンド・グループ） ----

async function named(ext, op, title, cmd) {
    let res;
    try { res = await ext._helper.request({op}); } catch (e) { failed(ext, e); return; }
    if (!ext._root) return;
    if (!res.items.length) { ext._notify(`${title}は、まだ登録されていません`); return; }
    ext._picker.open({
        title, placeholder: `${title}を絞り込み`, items: res.items.map(i => ({label: i.name, desc: i.desc, value: i})),
        hint: '↑↓ 選択   Enter 実行   Esc 取り消し',
        onSelect: it => ext._runLine(`${cmd} ${quote(it.value.name)}`, true),
    });
}

// ---- 重なった窓（スタック）の一覧 ----

async function stackList(ext) {
    const tile = ext._tiles && ext._tiles[ext._sel];
    if (!tile || tile.layers.length < 2) { ext._notify('選んでいる窓に、重なりはありません'); return; }
    let items;
    try {
        const all = await windowItems(ext);
        const byId = new Map(all.map(i => [i.value.id, i]));
        items = tile.layers.map((id, k) => {
            const it = byId.get(id);
            return it ? {...it, label: `${k + 1}. ${it.label}`, desc: it.desc + (id === tile.top ? '  ← いま手前' : '')} : null;
        }).filter(Boolean);
    } catch (e) { failed(ext, e); return; }
    if (!ext._root) return;
    ext._picker.open({
        title: '層', placeholder: '層を絞り込み', items,
        hint: '↑↓ 選択   Enter 手前に出す   Esc 取り消し',
        onSelect: it => { ext._goToWindow(it.value.id); ext._leave(); },
    });
}

// ---- t: 型を選んで窓を並べる（win layout） ----
// 型の一覧（背後に、タイルの位置を実際の大きさで示す）→ Enter でタイルごとに窓を選ぶ／Tab で前面の窓から自動配置。

async function layout(ext, fixedName) {
    let res;
    const area = ext._visualArea ? ext._visualArea() : null;           // visual mode で選んだ範囲（あれば、その範囲だけを分ける）
    try { res = await ext._helper.request(area ? {op: 'layouts', area} : {op: 'layouts'}); } catch (e) { failed(ext, e); return; }
    if (!ext._root) return;
    const layouts = res.layouts;
    if (fixedName) {
        const l = layouts.find(x => x.name === fixedName);
        if (l) { tileLoop(ext, l); return; }
        ext._notify(`その型はありません: ${fixedName}`);
        return;
    }
    // 型の式（略記 2,1 や 1,h(1,1) など）として読める入力は、そのまま式として使う行を先頭に出す
    const looksLikeExpr = t => /^[\d\s.,/():]+$/.test(t) || /^(full|v\(|h\()/.test(t);
    const exprCache = new Map();                       // 式 → 当てはめた結果（{rects, n, ...} か {error}）
    const resolveExpr = async text => {
        if (!exprCache.has(text)) {
            try { exprCache.set(text, await ext._helper.request(area ? {op: 'layout_expr', expr: text, area} : {op: 'layout_expr', expr: text})); }
            catch (e) { exprCache.set(text, {error: String(e)}); }
        }
        return exprCache.get(text);
    };
    let current = null;                                // いま強調している行（非同期の結果が古い行のものなら捨てる）
    ext._picker.open({
        title: '型', placeholder: '型を絞り込み／式をそのまま入力（例: 2,1  1,2:1/1）', tab: true,
        items: layouts.map(l => ({label: l.name, desc: `${l.expr}   ·   タイル ${l.n} 枚`, value: l})),
        extra: text => {
            const t = text.trim();
            return t && looksLikeExpr(t) ? [{label: `式として使う: ${t}`, desc: '入力をそのまま型の式として読む', extra: true, value: {expr: t}}] : [];
        },
        hint: '↑↓ 選択（位置が背後に出る）   Enter タイルごとに窓を選ぶ   Tab 前面の窓から自動   Esc 取り消し',
        onHighlight: async it => {
            current = it;
            if (!it) { ext._clearPreview(); return; }
            if (!it.value.expr) { ext._previewTiles(it.value.rects, -1); return; }
            const r = await resolveExpr(it.value.expr);
            if (current !== it || !ext._root) return;
            if (r.error) ext._clearPreview(); else ext._previewTiles(r.rects, -1);
        },
        onSelect: async (it, via) => {
            let l = it.value;
            if (l.expr) {
                const r = await resolveExpr(l.expr);
                if (r.error) { ext._clearPreview(); ext._notify(r.error); return; }
                if (!ext._root) return;
                l = r;
            }
            if (via === 'tab') { ext._clearPreview(); ext._runLine(withArea(ext, `layout ${quote(l.name)}`), true); } else tileLoop(ext, l);
        },
        onCancel: () => ext._clearPreview(),
    });
}

// タイルごとに窓を選ぶ。Tab は「残りは前面の窓から自動」（win layout の `...`）。
async function tileLoop(ext, l) {
    let wins;
    try { wins = await windowItems(ext); } catch (e) { failed(ext, e); ext._clearPreview(); return; }
    if (!ext._root) return;
    const assigned = [];
    const step = k => {
        if (k >= l.n) { finish(false); return; }
        const used = new Set(assigned.filter(s => !s.startsWith('!') && s !== '-'));
        const items = [{label: '（空ける）', desc: 'このタイルには何も置かない', value: {sel: '-'}},
            ...wins.filter(i => !used.has(i.value.sel))];
        ext._previewTiles(l.rects, k);
        ext._picker.open({
            title: `タイル ${k + 1} / ${l.n}`, placeholder: '置く窓を絞り込み（アプリ名で新規起動も。! はアプリだけ）', items, ...launchProviders(ext, ext._picker), tab: true,
            hint: '↑↓ 選択   Enter 置いて次へ   Tab 残りは前面の窓から自動   Esc 取り消し',
            onSelect: (it, via) => {
                assigned.push(it.value.sel);
                if (via === 'tab') finish(true); else step(k + 1);
            },
            onCancel: () => ext._clearPreview(),
        });
    };
    const finish = auto => {
        ext._clearPreview();
        ext._runLine(withArea(ext, `layout ${quote(l.name)} ${assigned.map(quote).join(' ')}${auto ? ' ...' : ''}`.trim()), true);
    };
    step(0);
}

// ---- 作る・直す（セットの保存、グループの作成・追加・外す・消す）。どれも、終わったらモードに残る ----

// 作ったあとに、結果を一言で知らせて、窓の並びを取り直す（出力は開かない）
function runQuiet(ext, line, okText) {
    ext._runLine(line, false, true).then(r => {
        if (!r) return;
        if (r.kind === 'error') ext._notify(r.text.split('\n')[0]);
        else ext._notify(okText);
    });
}

// はい／いいえ。いいえの行を先に置き、うっかり Enter でも壊さない
function confirm(ext, {title, message, yes, onYes}) {
    ext._picker.open({
        title, placeholder: message, items: [{label: 'やめる', desc: '', value: false}, {label: yes, desc: '', value: true}],
        hint: '↑↓ 選択   Enter 決定   Esc 取り消し',
        onSelect: it => { if (it.value) onYes(); },
    });
}

// 名前を打って決める入力。すでにある名前は一覧に出し、打った名前が新しければ、先頭に「作る」の行を出す。
function nameEntry(ext, {title, placeholder, existing, verb, hint, onNew, onExisting}) {
    ext._picker.open({
        title, placeholder, hint,
        items: existing.map(n => ({label: n.name, desc: n.desc || '（すでにあります）', value: {name: n.name, old: true}})),
        extra: text => {
            const t = text.trim();
            return t && !existing.some(n => n.name === t) ? [{label: `${verb}: ${t}`, desc: '', extra: true, value: {name: t, old: false}}] : [];
        },
        onSelect: it => (it.value.old ? onExisting : onNew)(it.value.name),
    });
}

// S: いまの並びをセットとして保存。保存される中身を案内に出し、同じ名前なら、確かめてから上書きする。
async function saveFlow(ext) {
    let res, sets;
    try { [res, sets] = await Promise.all([ext._helper.request({op: 'save_preview'}), ext._helper.request({op: 'sets'})]); } catch (e) { failed(ext, e); return; }
    if (!ext._root) return;
    if (!res.count) { ext._notify('保存できる窓がありません'); return; }
    const gist = res.lines.join(' ').replace(/\s+/g, ' ');
    const hint = `窓 ${res.count} 枚を保存: ${gist.length > 70 ? `${gist.slice(0, 70)}…` : gist}`;
    const save = (name, force) => runQuiet(ext, `save ${quote(name)}${force ? ' -f' : ''}`, `セット「${name}」を保存しました（s で呼べます）`);
    nameEntry(ext, {
        title: 'セット保存', placeholder: 'セットの名前（いまの並びを保存）', verb: '保存', hint,
        existing: sets.items.map(i => ({name: i.name, desc: `上書き  ·  ${i.desc || ''}`})),
        onNew: name => save(name, false),
        onExisting: name => confirm(ext, {title: '上書き', message: `セット「${name}」を、いまの並びで上書きしますか`, yes: '上書きする', onYes: () => save(name, true)}),
    });
}

// gn: グループを作る（前面の窓が入る。窓を足すのは ga）
async function groupNew(ext) {
    let res;
    try { res = await ext._helper.request({op: 'groups'}); } catch (e) { failed(ext, e); return; }
    if (!ext._root) return;
    nameEntry(ext, {
        title: 'グループ作成', placeholder: 'グループの名前（前面の窓が入る）', verb: '作る',
        hint: '窓を足すのは ga   Enter 作る   Esc 取り消し',
        existing: res.items.map(i => ({name: i.name, desc: `すでにあります（ga で窓を足せます）  ·  ${i.desc}`})),
        onNew: name => runQuiet(ext, `group new ${quote(name)}`, `グループ「${name}」を作りました（} で切り替え）`),
        onExisting: name => ext._notify(`グループ「${name}」は、すでにあります（ga で窓を足せます）`),
    });
}

// グループを 1 つ選ぶ（なければ知らせる）
async function chooseGroup(ext, title, hint, then) {
    let res;
    try { res = await ext._helper.request({op: 'groups'}); } catch (e) { failed(ext, e); return; }
    if (!ext._root) return;
    if (!res.items.length) { ext._notify('グループが、まだありません（gn で作れます）'); return; }
    ext._picker.open({
        title, placeholder: 'グループを絞り込み', hint,
        items: res.items.map(i => ({label: i.name, desc: i.desc, value: i})),
        onSelect: it => then(it.value.name),
    });
}

// ga: グループに窓を足す。グループを選び、窓に印（Tab）を付けて Enter
function groupAdd(ext) {
    chooseGroup(ext, 'グループに足す', '↑↓ 選択   Enter 次へ（窓を選ぶ）   Esc 取り消し', async name => {
        let wins, groups;
        try { [wins, groups] = await Promise.all([windowItems(ext), ext._helper.request({op: 'group_members'})]); } catch (e) { failed(ext, e); return; }
        if (!ext._root) return;
        const have = new Set((groups.groups.find(g => g.name === name) || {members: []}).members.map(m => m.id));
        const items = wins.filter(i => !have.has(i.value.id));
        if (!items.length) { ext._notify('足せる窓がありません'); return; }
        ext._picker.open({
            title: `${name} に足す`, placeholder: '窓を絞り込み', items, multi: true,
            hint: '↑↓ 選択   Tab 印を付ける   Enter 足す（印がなければ選択中の窓）   Esc 取り消し',
            onSelect: picked => runQuiet(ext, `group add ${quote(name)} ${picked.map(p => quote(p.value.sel)).join(' ')}`,
                `グループ「${name}」に ${picked.length} 枚を足しました`),
        });
    });
}

// gd: 選んでいる窓のグループから、窓を外す（印を付けて Enter）
async function groupRemove(ext) {
    let res;
    try { res = await ext._helper.request({op: 'group_members'}); } catch (e) { failed(ext, e); return; }
    if (!ext._root) return;
    const f = global.display.focus_window;
    const g = f ? res.groups.find(x => x.members.some(m => m.id === f.get_id())) : null;
    if (!g) { ext._notify('選んでいる窓は、どのグループにも入っていません'); return; }
    const byId = new Map((await windowItems(ext)).map(i => [i.value.id, i]));
    const items = g.members.map(m => ({label: m.cls || m.title, desc: m.title, icon: byId.get(m.id) ? byId.get(m.id).icon : null, value: m}));
    ext._picker.open({
        title: `${g.name} から外す`, placeholder: '外す窓を絞り込み', items, multi: true,
        hint: '↑↓ 選択   Tab 印を付ける   Enter 外す（印がなければ選択中の窓）   Esc 取り消し',
        onSelect: picked => runQuiet(ext, `group remove ${picked.map(p => quote(p.value.sel)).join(' ')}`, `${picked.length} 枚を、グループ「${g.name}」から外しました`),
    });
}

// gD: グループを消す（窓は閉じない）。確かめてから
function groupDelete(ext) {
    chooseGroup(ext, 'グループを消す', '↑↓ 選択   Enter 次へ（確認）   Esc 取り消し', name =>
        confirm(ext, {title: '消す', message: `グループ「${name}」を消しますか（窓は閉じません）`, yes: '消す',
            onYes: () => runQuiet(ext, `group delete ${quote(name)}`, `グループ「${name}」を消しました`)}));
}
