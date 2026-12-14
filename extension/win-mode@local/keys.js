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


// `?` の一覧に出す、動作の日本語の説明と分類。標準の割り当ての動作だけを載せる（自分で足した動作は「自分の割り当て」に、動作の文字をそのまま出す）。
const DOC = {
    'focus left': ['移る', '左の窓へ'], 'focus down': ['移る', '下の窓へ'], 'focus up': ['移る', '上の窓へ'], 'focus right': ['移る', '右の窓へ'],
    'focus next': ['移る', '次の窓へ（並びの順）'], 'focus prev': ['移る', '前の窓へ（並びの順）'], 'focus last': ['移る', '直前にいた窓へ'],
    'go first': ['移る', '最初の窓へ（3G は 3 番の窓）'], 'go last': ['移る', '最後の窓へ'],
    'hint': ['移る', '窓に出る札の文字で選んで、モードを抜ける（df と札で、その窓を閉じる）'], 'hint stay': ['移る', '窓に出る札の文字で選ぶ（モードに残る）'],
    'win pick': ['移る', '窓を名前で絞り込んで選ぶ'], 'mark set': ['移る', '今の窓に印を付ける（続けて印の名前 1 文字）'], 'mark jump': ['移る', '印の窓へ飛ぶ（続けて印の名前 1 文字）'],
    'exit': ['決める・戻る', '今の窓に決めて、モードを抜ける'], 'cancel': ['決める・戻る', '元の窓に戻して、モードを抜ける'], 'undo': ['決める・戻る', '直前の操作を元に戻す（3u で 3 回）'], 'redo': ['決める・戻る', '元に戻した操作をやり直す'],
    'monitor next': ['モニタ', '操作の対象のモニタを切り替える'], 'monitor prev': ['モニタ', '操作の対象のモニタを前へ'],
    'operator close': ['窓の操作', '窓を閉じる（続けて移動。dj で下の窓、dd で今の窓）'], 'win min': ['窓の操作', '最小化'], 'win! max': ['窓の操作', '最大化して、モードを抜ける'],
    'win layout': ['並べる', '型を選んで分割配置'], 'win here': ['並べる', '選んだ窓を、今の窓と同じ位置に重ねる'],
    'win send prev': ['並べる', '前のモニタへ送る'], 'win send next': ['並べる', '次のモニタへ送る'],
    'stack next': ['重なり・グループ', '重なりの次の層へ（2] で 2 層先）'], 'stack prev': ['重なり・グループ', '重なりの前の層へ'],
    'loop stack next': ['重なり・グループ', '重なりの次の層へ（Python 経由）'], 'loop stack prev': ['重なり・グループ', '重なりの前の層へ（Python 経由）'],
    'loop group next': ['重なり・グループ', '次のグループへ'], 'loop group prev': ['重なり・グループ', '前のグループへ'],
    'win stack list': ['重なり・グループ', '重なりの層を一覧から選ぶ'], 'win group select': ['重なり・グループ', 'グループを選んで表示'],
    'win group new': ['重なり・グループ', 'グループを作る（前面の窓が入る）'], 'win group add': ['重なり・グループ', 'グループに窓を足す'],
    'win group remove': ['重なり・グループ', '選んでいる窓を、グループから外す'], 'win group delete': ['重なり・グループ', 'グループを消す（窓は閉じない）'],
    'win set': ['保存・実行', '保存した窓の並び（セット）を適用'], 'win save': ['保存・実行', 'いまの窓の並びを、セットとして保存'], 'win run': ['保存・実行', '登録したコマンドを一覧から実行'],
    'desktop next': ['デスクトップ', '次のデスクトップへ（3gt で 3 番）'], 'desktop prev': ['デスクトップ', '前のデスクトップへ'],
    'cmdline': ['その他', 'コマンドラインを開く（Tab で補完）'], 'help': ['その他', 'このキー一覧'],
};
const DOC_ORDER = ['移る', '決める・戻る', 'モニタ', '窓の操作', '並べる', '重なり・グループ', '保存・実行', 'デスクトップ', 'その他', '自分の割り当て'];

// 割り当ての表から、`?` の一覧の行（{keys, text, group}）を、分類の順に作る
export function helpRows(map) {
    const rows = [...map.values()].map(e => {
        const d = DOC[e.action.text];
        return {keys: describeSeq(e.seq), text: d ? d[1] : e.action.text, group: d ? d[0] : '自分の割り当て', action: e.action.text};
    });
    return DOC_ORDER.flatMap(g => rows.filter(r => r.group === g));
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
//   {type:'operate', action, count, motion, target}  操作。motion は移動の動作（target==='current' なら今の窓）
export class KeyEngine {
    constructor(map) { this.map = map; this.reset(); }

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
