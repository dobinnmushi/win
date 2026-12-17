// keys.js（キーの解釈・設定の読み込み）の単体試験。node tests/winmode/keys.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildKeymap, helpRows, KeyEngine, parseSeq} from '../../extension/win-mode@local/keys.js';

const defaults = fs.readFileSync(new URL('../../extension/win-mode@local/default-keys', import.meta.url), 'utf8');
const mk = (...extra) => { const {map, errors} = buildKeymap(defaults, ...extra); return {eng: new KeyEngine(map), errors}; };
const feedAll = (eng, keys) => keys.flatMap(k => eng.feed(k)).filter(r => r.type !== 'pending');
const one = (eng, keys) => { const r = feedAll(eng, keys); assert.equal(r.length, 1, JSON.stringify(r)); return r[0]; };
let n = 0;
const t = (name, f) => { f(); n++; console.log('ok', name); };

t('標準の設定に誤りがない', () => assert.deepEqual(mk().errors, []));
t('回数つきの移動 3j', () => { const r = one(mk().eng, ['3', 'j']); assert.equal(r.type, 'run'); assert.equal(r.action.text, 'focus down'); assert.equal(r.count, 3); });
t('回数なしは null', () => assert.equal(one(mk().eng, ['j']).count, null));
t('複数桁 10j', () => assert.equal(one(mk().eng, ['1', '0', 'j']).count, 10));
t('gg は最初・G は最後・3G は 3 番', () => {
    const {eng} = mk();
    assert.equal(one(eng, ['g', 'g']).action.text, 'go first');
    const g = one(eng, ['G']); assert.equal(g.action.text, 'go last'); assert.equal(g.count, null);
    const g3 = one(eng, ['3', 'G']); assert.equal(g3.count, 3);
});
t('操作 dj は下の窓を閉じる', () => {
    const r = one(mk().eng, ['d', 'j']);
    assert.equal(r.type, 'operate'); assert.equal(r.action.verb, 'close'); assert.equal(r.motion.text, 'focus down'); assert.equal(r.target, 'motion');
});
t('visual mode では d が移動を待たずに範囲へ', () => { const {eng} = mk(); eng.visual = true; const r = one(eng, ['d']); assert.equal(r.type, 'operate'); assert.equal(r.target, 'visual'); assert.equal(r.motion, null); });
t('dd は今の窓', () => { const r = one(mk().eng, ['d', 'd']); assert.equal(r.type, 'operate'); assert.equal(r.target, 'current'); });
t('回数は操作の前後どちらでも 2dj・d2j', () => {
    assert.equal(one(mk().eng, ['2', 'd', 'j']).count, 2);
    assert.equal(one(mk().eng, ['d', '2', 'j']).count, 2);
    assert.equal(one(mk().eng, ['2', 'd', '3', 'j']).count, 6);
});
t('操作のあとの gg（移動）', () => assert.equal(one(mk().eng, ['d', 'g', 'g']).motion.text, 'go first'));
t('操作のあとに、移動でないキーは当たらない', () => { const r = one(mk().eng, ['d', 'u']); assert.equal(r.type, 'none'); });
t('印 ma・\'a', () => {
    const {eng} = mk();
    const a = one(eng, ['g', 'm', 'a']); assert.equal(a.action.kind, 'reg'); assert.equal(a.action.args[0], 'set'); assert.equal(a.reg, 'a');
    const b = one(eng, ["'", 'b']); assert.equal(b.action.args[0], 'jump'); assert.equal(b.reg, 'b');
});
t('印の途中の Esc は捨てる', () => { const {eng} = mk(); assert.equal(one(eng, ['g', 'm', 'Escape']).type, 'cleared'); assert.equal(one(eng, ['j']).type, 'run'); });
t('途中の Esc は入力を捨てる。何もなければ cancel', () => {
    const {eng} = mk();
    assert.equal(one(eng, ['3', 'Escape']).type, 'cleared');
    assert.equal(one(eng, ['j']).count, null);
    assert.equal(one(eng, ['Escape']).action.text, 'cancel');
});
t('どれにも当たらない', () => { const r = one(mk().eng, ['Q']); assert.equal(r.type, 'none'); });
t('0 だけは回数にならない', () => assert.equal(one(mk().eng, ['0']).type, 'none'));
t('undo と回数', () => { const r = one(mk().eng, ['3', 'u']); assert.equal(r.action.verb, 'undo'); assert.equal(r.count, 3); });
t('設定: 足す・外す・全消し・注釈・誤り', () => {
    const {eng, errors} = mk(`
        # 注釈
        map x focus left   # 行末の注釈
        unmap j
        map <C-o> focus last
        map foo
        bogus
    `);
    assert.equal(errors.length, 2);
    assert.equal(one(eng, ['x']).action.text, 'focus left');
    assert.equal(one(eng, ['j']).type, 'none');
    assert.equal(one(eng, ['C-o']).action.text, 'focus last');
    const {eng: e2} = mk('unmapAll\nmap q exit');
    assert.equal(one(e2, ['q']).action.text, 'exit');
    assert.equal(one(e2, ['h']).type, 'none');
});
t('同じキー列は上書き', () => assert.equal(one(mk('map j focus up').eng, ['j']).action.text, 'focus up'));
t('前置きになるキーと単独の動作が両立する（g と gg）', () => {
    const {eng} = mk('map g go last');
    assert.equal(one(eng, ['g', 'g']).action.text, 'go first');
    const r = feedAll(eng, ['g', 'x']);               // g のあとに gg にならなかった → g を実行して、x を入れ直す（x は未割り当て）
    assert.deepEqual(r.map(x => x.type), ['run', 'none']);
    assert.equal(r[0].action.text, 'go last');
});
t('キー列の読み取り', () => {
    assert.deepEqual(parseSeq("gg"), ['g', 'g']);
    assert.deepEqual(parseSeq('<C-o>x<lt>'), ['C-o', 'x', '<']);
    assert.deepEqual(parseSeq('<Esc><Tab><CR><Space>'), ['Escape', 'Tab', 'Return', 'space']);
});
t('入力途中の表示', () => { const {eng} = mk(); eng.feed('3'); eng.feed('d'); assert.equal(eng.label, '3d'); });
t('win の命令・loop・desktop・help の割り当て', () => {
    const {eng} = mk();
    assert.equal(one(eng, ['t']).action.text, 'win layout');
    assert.deepEqual(one(eng, ['H']).action.args, ['send', 'prev']);
    const r = one(eng, ['3', ']']); assert.equal(r.action.verb, 'stack'); assert.deepEqual(r.action.args, ['next']); assert.equal(r.count, 3);       // ] は Python を介さない動作
    const d = one(eng, ['3', 'g', 't']); assert.equal(d.action.verb, 'desktop'); assert.equal(d.count, 3);
    assert.equal(one(eng, ['g', 'T']).action.args[0], 'prev');
    assert.equal(one(eng, ['?']).action.verb, 'help');
    assert.equal(one(eng, ['d', ']']).type, 'none');          // 操作のあとに続けられるのは、移動だけ
});
t('C-r でやり直し・Space でモニタ切り替え', () => {
    const {eng} = mk();
    assert.equal(one(eng, ['C-r']).action.verb, 'redo');
    const m = one(eng, ['space']); assert.equal(m.action.verb, 'monitor'); assert.deepEqual(m.action.args, ['next']);
});
t('m 最小化・M 最大化・登録の入口', () => {
    const {eng} = mk();
    assert.equal(one(eng, ['m']).action.text, 'win min');
    assert.equal(one(eng, ['M']).action.text, 'win! max');
    const s = one(eng, ['S']); assert.equal(s.action.verb, 'win'); assert.deepEqual(s.action.args, ['save']);
    assert.deepEqual(one(eng, ['g', 'n']).action.args, ['group', 'new']);
    assert.equal(one(eng, ['g', 'l']).action.text, 'win stack list');
    assert.equal(one(eng, ['g', 'g']).action.text, 'go first');            // g で始まる割り当てが増えても、gg は変わらない
});
t('f・F は札で選ぶ（f は抜ける・F は残る）', () => {
    const {eng} = mk();
    const f = one(eng, ['f']); assert.equal(f.action.verb, 'hint'); assert.deepEqual(f.action.args, []);
    const F = one(eng, ['F']); assert.equal(F.action.verb, 'hint'); assert.deepEqual(F.action.args, ['stay']);
});
t('df は札で選んだ窓を閉じる（札は移動になれる）', () => {
    const r = one(mk().eng, ['d', 'f']);
    assert.equal(r.type, 'operate'); assert.equal(r.action.verb, 'close'); assert.equal(r.motion.verb, 'hint'); assert.equal(r.target, 'motion');
});
t('? の一覧で、f・F は「窓を選ぶ・移る」の「位置・札で」に入る', () => {
    const rows = helpRows(buildKeymap(defaults).map);
    const f = rows.find(r => r.keys === 'f'); assert.equal(f.group, '窓を選ぶ・移る'); assert.equal(f.sub, '位置・札で'); assert.equal(f.custom, false);
    assert.equal(rows.find(r => r.keys === 'F').group, '窓を選ぶ・移る');
});
t('d のあとのクリック（takeOperator）は、その操作を返して入力を捨てる', () => {
    const {eng} = mk();
    assert.equal(eng.takeOperator(), null);
    feedAll(eng, ['2', 'd']);
    const r = eng.takeOperator(); assert.equal(r.action.verb, 'close'); assert.equal(r.count, 2); assert.equal(r.target, 'click');
    assert.equal(eng.active, false); assert.equal(one(eng, ['j']).type, 'run');
});
console.log(`${n} 件 通過`);
