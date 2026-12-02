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
// 移動になれる動作: focus <left|right|up|down|next|prev|last>・go <first|last|N>。操作のあとに続けられる。
// 数字は回数（3j）。操作の前後どちらにも付けられる（2dj・d2j）。操作のキーをもう一度（dd）で、今の窓に作用する。

const SEP = '\u0001';
const MOTION_VERBS = new Set(['focus', 'go']);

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
