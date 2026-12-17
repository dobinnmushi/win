// win-mode のキー解釈（vim 風）。GNOME Shell に依存しない純粋なモジュールなので、node で試験できる（tests/winmode/keys.test.mjs）。
//
// 設定は Vimium 風の 1 行形式:
//   map <キー列> <動作>      キー列に動作を割り当てる（同じキー列は上書き）
//   unmap <キー列>           割り当てを外す
//   unmapAll                 それまでの割り当てをすべて外す
//   # から行末は注釈
// キー列は、文字をそのまま並べる（gg・dd・'a）。特別なキーは <Esc> <Tab> <CR> <Space> <C-o> <lt>（< そのもの）。
//
// 動作の書き方:
//   <動詞> <引数…>            ふつうの動作（例: focus left・go last・undo・exit・cancel・win max）
//   operator <動詞>           操作（あとに移動を続けて、その先の窓に作用する。例: operator close → d の次に j で「下の窓を閉じる」）
//   mark set | mark jump      次の 1 文字（印の名前）を受け取る動作
// 移動になれる動作: focus <left|right|up|down|next|prev|last>・go <first|last|N>・hint（札の文字で選ぶ。§15）。操作のあとに続けられる。
// 数字は回数（3j）。操作の前後どちらにも付けられる（2dj・d2j）。操作のキーをもう一度（dd）で、今の窓に作用する。

const SEP = '\u0001';
const MOTION_VERBS = new Set(['focus', 'go', 'hint']);

const SPECIAL = {
    Esc: 'Escape', Escape: 'Escape', Tab: 'Tab', CR: 'Return', Return: 'Return', Enter: 'Return',
    Space: 'space', lt: '<', Bar: '|', BS: 'BackSpace',
};

// "gg"・"<C-o>"・"'a" などを、キーの名前の配列にする
export function parseSeq(text) {
    const out = [];
    for (let i = 0; i < text.length;) {
        if (text[i] === '<') {
            const j = text.indexOf('>', i);
            if (j > i + 1) {
                const inner = text.slice(i + 1, j);
                const m = /^C-(.)$/i.exec(inner);
                if (m) { out.push(`C-${m[1].toLowerCase()}`); i = j + 1; continue; }
                if (SPECIAL[inner]) { out.push(SPECIAL[inner]); i = j + 1; continue; }
            }
        }
        const cp = text.codePointAt(i);
        const ch = String.fromCodePoint(cp);
        out.push(ch === ' ' ? 'space' : ch);
        i += ch.length;
    }
    return out;
}

export function describeSeq(tokens) {
    const rev = {Escape: '<Esc>', Tab: '<Tab>', Return: '<CR>', space: '<Space>'};
    return tokens.map(t => rev[t] || (t.startsWith('C-') ? `<${t}>` : t)).join('');
}


// `?` の一覧の分類（役割ごとの 2 段: 大きな分類 → 節）と、動作の日本語の説明。
// 大きな分類の名前は、設定アプリのショートカット画面のグループ（lib/win/win/shortcuts.py の G_MOVE など）と同じものを使う
// （「窓を選ぶ・移る」「窓を並べる・置く」「保存した並び（セット）」「コマンド」「win mode」）。モードにしかない操作（グループの編集）は、分類を足している。
// 標準の割り当ての動作を、ここに書いた順に並べる。ここにない動作（自分で足したもの）は、HELP_INFER の前置きで分類を推し量り、
// それでも決まらなければ「自分の割り当て」に入れる。どちらも説明の代わりに、動作の文字をそのまま出す。
export const HELP_CUSTOM = '自分の割り当て';
const HELP = [
    ['窓を選ぶ・移る', [
        ['方向・順番', [
            ['focus left', '左の窓へ'], ['focus down', '下の窓へ'], ['focus up', '上の窓へ'], ['focus right', '右の窓へ'],
            ['focus next', '次の窓へ（並びの順）'], ['focus prev', '前の窓へ（並びの順）'], ['focus last', '直前にいた窓へ'],
            ['go first', '最初の窓へ（3G は 3 番の窓）'], ['go last', '最後の窓へ'],
        ]],
        ['位置・札で', [
            ['hint', '奥の窓も含めた全部の窓を格子に並べ、札の文字で選んで、モードを抜ける（段ごと前に出す。Shift 付きで打つとその窓だけ。df と札で、その窓を閉じる）'],
            ['hint stay', '格子の札の文字で選ぶ（モードに残る）'],
        ]],
        ['名前・印で', [
            ['win pick', '窓を名前で絞り込んで選ぶ'],
            ['mark set', '今の窓に印を付ける（続けて印の名前 1 文字）'], ['mark jump', '印の窓へ飛ぶ（続けて印の名前 1 文字）'],
        ]],
        ['重なり・グループの中で', [
            ['stack next', '重なりの次の層へ（2] で 2 層先）'], ['stack prev', '重なりの前の層へ'],
            ['loop stack next', '重なりの次の層へ（Python 経由）'], ['loop stack prev', '重なりの前の層へ（Python 経由）'],
            ['win stack list', '重なりの層を一覧から選ぶ'],
            ['loop group next', '次のグループへ'], ['loop group prev', '前のグループへ'], ['win group select', 'グループを選んで表示'],
        ]],
        ['段', [
            ['stage up', '段の木で親へ移る（一覧は出さない。同じ範囲に重ねた段の親は、その範囲を 1 枚で覆う仮想の段）'], ['stage child', '段の木で子へ移り、兄弟を横に並べて出す'],
            ['stage next', '兄弟の段の、次へ移る（Enter で切り替える。Esc でやめる）'], ['stage prev', '兄弟の段の、前へ移る'],
            ['stage list', '段の木の一覧のモード（今の段を中心に、親を上・兄弟を横・子と孫を下に番号つきで並べる。番号でたどり、Enter で切り替える）'],
        ]],
        ['モニタ・デスクトップ', [
            ['monitor next', '操作の対象のモニタを切り替える'], ['monitor prev', '操作の対象のモニタを前へ'],
            ['desktop next', '次のデスクトップへ（3gt で 3 番）'], ['desktop prev', '前のデスクトップへ'],
        ]],
    ]],
    ['窓を並べる・置く', [
        ['型で並べる・重ねる', [
            ['win layout', '型を選んで分割配置'], ['win here', '選んだ窓を、今の窓と同じ位置に重ねる'],
            ['visual', '範囲を選ぶ（hjkl・番号で動いた窓をすべて覆う範囲。layout・here・place はその範囲に、d・m・M・H・L などはその中の窓すべてに効く。v か Esc でやめる）'],
        ]],
        ['別のモニタへ送る', [
            ['win send prev', '前のモニタへ送る'], ['win send next', '次のモニタへ送る'],
        ]],
        ['最小化・最大化・閉じる', [
            ['win min', '最小化'], ['win! max', '最大化して、モードを抜ける'],
            ['operator close', '窓を閉じる（続けて移動。dj で下の窓、dd で今の窓）'],
        ]],
        ['元に戻す・やり直す', [
            ['undo', '直前の操作を元に戻す（3u で 3 回）'], ['redo', '元に戻した操作をやり直す'],
        ]],
    ]],
    ['保存した並び（セット）', [
        ['', [['win set', '保存した窓の並び（セット）を適用'], ['win save', 'いまの窓の並びを、セットとして保存']]],
    ]],
    ['グループを作る・直す', [
        ['', [
            ['win group new', 'グループを作る（前面の窓が入る）'], ['win group add', 'グループに窓を足す'],
            ['win group remove', '選んでいる窓を、グループから外す'], ['win group delete', 'グループを消す（窓は閉じない）'],
        ]],
    ]],
    ['コマンド', [
        ['', [['cmdline', 'コマンドラインを開く（Tab で補完）'], ['win run', '登録したコマンドを一覧から実行']]],
    ]],
    ['win mode', [
        ['', [
            ['exit', '選んでいる窓を前面にして、モードを抜ける（hjkl などでたどるあいだは、窓を前面に出さない）'], ['cancel', '元の窓に戻して、モードを抜ける'], ['help', 'このキー一覧'],
        ]],
    ]],
];
// 自分で足した動作の分類の推し量り（動作の文字の前置き → [分類, 節]。長い前置きを先に見る）。win! は win と同じに扱う。
const HELP_INFER = [
    ['win group select', '窓を選ぶ・移る', '重なり・グループの中で'], ['win group next', '窓を選ぶ・移る', '重なり・グループの中で'],
    ['win group prev', '窓を選ぶ・移る', '重なり・グループの中で'], ['win group', 'グループを作る・直す', ''],
    ['win stack', '窓を選ぶ・移る', '重なり・グループの中で'], ['loop', '窓を選ぶ・移る', '重なり・グループの中で'], ['stack', '窓を選ぶ・移る', '重なり・グループの中で'],
    ['win focus', '窓を選ぶ・移る', '方向・順番'], ['win nav', '窓を選ぶ・移る', '方向・順番'], ['focus', '窓を選ぶ・移る', '方向・順番'], ['go', '窓を選ぶ・移る', '方向・順番'],
    ['hint', '窓を選ぶ・移る', '位置・札で'], ['stage', '窓を選ぶ・移る', '段'],
    ['win pick', '窓を選ぶ・移る', '名前・印で'], ['mark', '窓を選ぶ・移る', '名前・印で'],
    ['monitor', '窓を選ぶ・移る', 'モニタ・デスクトップ'], ['desktop', '窓を選ぶ・移る', 'モニタ・デスクトップ'],
    ['visual', '窓を並べる・置く', '型で並べる・重ねる'], ['win layout', '窓を並べる・置く', '型で並べる・重ねる'], ['win here', '窓を並べる・置く', '型で並べる・重ねる'],
    ['win send', '窓を並べる・置く', '別のモニタへ送る'],
    ['win min', '窓を並べる・置く', '最小化・最大化・閉じる'], ['win max', '窓を並べる・置く', '最小化・最大化・閉じる'],
    ['win close', '窓を並べる・置く', '最小化・最大化・閉じる'], ['operator close', '窓を並べる・置く', '最小化・最大化・閉じる'],
    ['win undo', '窓を並べる・置く', '元に戻す・やり直す'], ['win redo', '窓を並べる・置く', '元に戻す・やり直す'],
    ['undo', '窓を並べる・置く', '元に戻す・やり直す'], ['redo', '窓を並べる・置く', '元に戻す・やり直す'],
    ['win set', '保存した並び（セット）', ''], ['win save', '保存した並び（セット）', ''],
    ['win run', 'コマンド', ''], ['win prompt', 'コマンド', ''], ['cmdline', 'コマンド', ''],
];
const DOC = new Map();
HELP.forEach(([cat, subs]) => subs.forEach(([sub, items]) => items.forEach(([action, text]) => DOC.set(action, {cat, sub, text}))));

// 自分で足した動作の [分類, 節]（決まらなければ null）
export function inferHelpPlace(action) {
    const a = action.trim().replace(/^win!(\s|$)/, 'win$1');
    for (const [pre, cat, sub] of HELP_INFER)
        if (a === pre || a.startsWith(pre + ' ')) return [cat, sub];
    return null;
}

// 割り当ての表から、`?` の一覧の中身を作る:
//   [{title, subs: [{title, rows: [{keys: ['h', '<C-h>'], text, action, custom}]}]}]
// 同じ動作に付いたキーは 1 行にまとめる（キーは割り当ての順）。分類・節・行は HELP の順。自分で足した動作は、その節の後ろに付ける。
// 中身のない分類・節は出さない。
export function helpSections(map) {
    const byAction = new Map();
    for (const e of map.values()) {
        const a = e.action.text;
        if (!byAction.has(a)) byAction.set(a, []);
        byAction.get(a).push(describeSeq(e.seq));
    }
    const out = HELP.map(([cat, subs]) => ({title: cat, subs: subs.map(([sub, items]) => ({
        title: sub,
        rows: items.filter(([a]) => byAction.has(a)).map(([a, text]) => ({keys: byAction.get(a), text, action: a, custom: false})),
    }))}));
    out.push({title: HELP_CUSTOM, subs: [{title: '', rows: []}]});
    for (const [a, keys] of byAction) {
        if (DOC.has(a)) continue;
        const place = inferHelpPlace(a) || [HELP_CUSTOM, ''];
        const cat = out.find(c => c.title === place[0]);
        const sub = cat.subs.find(s => s.title === place[1]);
        sub.rows.push({keys, text: a, action: a, custom: true});
    }
    return out.map(c => ({title: c.title, subs: c.subs.filter(s => s.rows.length)})).filter(c => c.subs.length);
}

// 一覧を平らにした行（{keys: 'h <C-h>', text, group: 分類, sub: 節, action, custom}）。分類・節の順。
export function helpRows(map) {
    return helpSections(map).flatMap(c => c.subs.flatMap(s => s.rows.map(r =>
        ({keys: r.keys.join(' '), text: r.text, group: c.title, sub: s.title, action: r.action, custom: r.custom}))));
}

// 動作の文字列 → {kind, verb, args, text}
export function parseAction(text) {
    const words = text.trim().split(/\s+/).filter(Boolean);
    if (!words.length) throw new Error('動作が空です');
    if (words[0] === 'operator') {
        if (!words[1]) throw new Error('operator のあとに動詞が要ります');
        return {kind: 'operator', verb: words[1], args: words.slice(2), text: text.trim()};
    }
    if (words[0] === 'mark') {
        if (!['set', 'jump'].includes(words[1])) throw new Error('mark のあとは set か jump です');
        return {kind: 'reg', verb: 'mark', args: [words[1]], text: text.trim()};
    }
    return {kind: 'command', verb: words[0], args: words.slice(1), text: text.trim(),
        motion: MOTION_VERBS.has(words[0])};
}

// 設定の文字列を、割り当ての表（Map: キー列 → {seq, action}）に足す。読めなかった行は errors に入れる（ほかの行は有効）。
export function applyConfig(map, text, errors = []) {
    text.split('\n').forEach((raw, i) => {
        const line = raw.replace(/\s#.*$/, '').replace(/^#.*$/, '').trim();
        if (!line) return;
        const m = /^(\S+)(?:\s+(\S+))?(?:\s+(.*))?$/.exec(line);
        const cmd = m[1];
        try {
            if (cmd === 'unmapAll') {
                map.clear();
            } else if (cmd === 'map') {
                if (!m[2] || !m[3]) throw new Error('map キー列 動作 の形で書いてください');
                const seq = parseSeq(m[2]);
                map.set(seq.join(SEP), {seq, action: parseAction(m[3])});
            } else if (cmd === 'unmap') {
                if (!m[2]) throw new Error('unmap キー列 の形で書いてください');
                map.delete(parseSeq(m[2]).join(SEP));
            } else {
                throw new Error(`知らない命令です: ${cmd}`);
            }
        } catch (e) {
            errors.push(`${i + 1} 行目: ${e.message}`);
        }
    });
    return map;
}

export function buildKeymap(...texts) {
    const map = new Map(), errors = [];
    for (const t of texts) applyConfig(map, t, errors);
    return {map, errors};
}

// キー入力の状態機械。feed(キー名) は結果の配列を返す:
//   {type:'pending'}                       続きを待つ
//   {type:'cleared'}                       Esc で、途中の入力を捨てた
//   {type:'none', keys}                    どれにも当たらなかった（途中の入力は捨てる）
//   {type:'run', action, count, reg?}      ふつうの動作（count は数字がなければ null。reg は mark の名前）
//   {type:'operate', action, count, motion, target}  操作。motion は移動の動作（target==='current' なら今の窓、'visual' なら visual mode の範囲）
// visual を真にしておくと（拡張が visual mode のあいだ立てる）、操作のキーは移動を待たずに target 'visual' で返る。
export class KeyEngine {
    constructor(map) { this.map = map; this.visual = false; this.reset(); }

    reset() {
        this.count = '';
        this.seq = [];
        this.op = null;
        this.opCount = '';
        this.reg = null;
        this.exactPending = null;
    }

    get active() { return !!(this.count || this.seq.length || this.op || this.reg); }

    // 画面の下に出す「入力途中の文字」（vim の showcmd）
    get label() {
        return (this.op ? this.opCount + describeSeq(this.op.seq) : '') + this.count + describeSeq(this.seq) +
            (this.reg ? describeSeq(this.reg.entry.seq) : '');
    }

    _total() {
        const a = this.opCount ? Number(this.opCount) : null, b = this.count ? Number(this.count) : null;
        return a === null && b === null ? null : (a ?? 1) * (b ?? 1);
    }

    _entries() {
        const all = [...this.map.values()];
        return this.op ? all.filter(e => e.action.kind === 'command' && e.action.motion) : all;
    }

    feed(tok) {
        if (this.reg) {
            const r = this.reg;
            this.reset();
            if (tok === 'Escape') return [{type: 'cleared'}];
            return [{type: 'run', action: r.entry.action, count: r.count, reg: tok}];
        }
        if (tok === 'Escape' && this.active) {
            this.reset();
            return [{type: 'cleared'}];
        }
        if (!this.seq.length && /^[0-9]$/.test(tok) && (tok !== '0' || this.count)) {
            this.count += tok;
            return [{type: 'pending'}];
        }
        this.seq.push(tok);
        const key = this.seq.join(SEP);
        const entries = this._entries();
        const exact = entries.find(e => e.seq.join(SEP) === key) || null;
        const ownKey = this.op && this.op.seq.join(SEP) === key;          // dd: 操作のキーをもう一度
        const longer = entries.some(e => e.seq.length > this.seq.length && e.seq.join(SEP).startsWith(key + SEP)) ||
            (this.op && this.op.seq.length > this.seq.length && this.op.seq.join(SEP).startsWith(key + SEP));
        if (ownKey && !longer) return [this._fire(null, true)];
        if (exact && !longer) return [this._fire(exact, false)];
        if (longer) {
            this.exactPending = exact || (ownKey ? 'own' : null);
            return [{type: 'pending'}];
        }
        // どれにも当たらない。手前までで決まっていた動作があれば、それを実行して、このキーを入れ直す
        if (this.exactPending) {
            const e = this.exactPending;
            this.seq.pop();
            const first = this._fire(e === 'own' ? null : e, e === 'own');
            return [first, ...this.feed(tok)];
        }
        const keys = this.label;
        this.reset();
        return [{type: 'none', keys}];
    }

    // 操作（d など）を待っているところで、移動の代わりにマウスで窓を選んだとき（拡張がクリックで呼ぶ）。
    // 待っている操作を返して、入力を捨てる。操作を待っていなければ null（入力はそのまま）。
    takeOperator() {
        if (!this.op) return null;
        const r = {type: 'operate', action: this.op.action, count: this._total(), motion: null, target: 'click'};
        this.reset();
        return r;
    }

    _fire(entry, own) {
        this.exactPending = null;
        if (this.op) {
            const op = this.op, count = this._total();
            this.reset();
            return {type: 'operate', action: op.action, count, motion: own ? null : entry.action, target: own ? 'current' : 'motion'};
        }
        if (entry.action.kind === 'operator' && this.visual) {     // visual mode: 移動を待たず、選んだ範囲にすぐ作用する（vim の v のあとの d）
            const count = this._total();
            this.reset();
            return {type: 'operate', action: entry.action, count, motion: null, target: 'visual'};
        }
        if (entry.action.kind === 'operator') {
            this.op = entry;
            this.opCount = this.count;
            this.count = '';
            this.seq = [];
            return {type: 'pending'};
        }
        if (entry.action.kind === 'reg') {
            this.reg = {entry, count: this._total()};
            this.count = '';
            this.seq = [];
            return {type: 'pending'};
        }
        const count = this._total();
        this.reset();
        return {type: 'run', action: entry.action, count};
    }
}
