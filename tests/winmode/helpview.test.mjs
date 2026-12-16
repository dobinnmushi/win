// `?` のキー一覧（keys.js の helpSections・helpview.js）の単体試験。node tests/winmode/helpview.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildKeymap, helpRows, helpSections, inferHelpPlace, HELP_CUSTOM} from '../../extension/win-mode@local/keys.js';
import {ALL, helpView, rowIndexes, stepSection, stepTab} from '../../extension/win-mode@local/helpview.js';

const defaults = fs.readFileSync(new URL('../../extension/win-mode@local/default-keys', import.meta.url), 'utf8');
const secs = (...extra) => helpSections(buildKeymap(defaults, ...extra).map);
const rowsOf = v => v.lines.filter(l => l.type === 'row');
let n = 0;
const t = (name, f) => { f(); n++; console.log('ok', name); };

t('標準の割り当ては、すべて説明つきで、どれも「自分の割り当て」に落ちない', () => {
    const {map} = buildKeymap(defaults);
    const rows = helpRows(map);
    assert.ok(rows.every(r => !r.custom), JSON.stringify(rows.filter(r => r.custom)));
    const keys = new Set(rows.flatMap(r => r.keys.split(' ')));
    assert.equal(keys.size, map.size);                         // キーの取りこぼしがない
});
t('分類の順と名前（設定アプリのグループ名とそろえる）', () => {
    assert.deepEqual(secs().map(c => c.title),
        ['窓を選ぶ・移る', '窓を並べる・置く', '保存した並び（セット）', 'グループを作る・直す', 'コマンド', 'win mode']);
});
t('節の見出し', () => {
    assert.deepEqual(secs()[0].subs.map(s => s.title), ['方向・順番', '位置・札で', '名前・印で', '重なり・グループの中で', '段', 'モニタ・デスクトップ']);
});
t('同じ動作のキーは 1 行にまとめる', () => {
    const r = helpRows(buildKeymap(defaults, 'map <C-h> focus left').map).find(x => x.action === 'focus left');
    assert.equal(r.keys, 'h <C-h>');
    assert.equal(r.text, '左の窓へ');
});
t('自分で足した動作は、前置きから分類を推し量る', () => {
    assert.deepEqual(inferHelpPlace('win layout 2,1'), ['窓を並べる・置く', '型で並べる・重ねる']);
    assert.deepEqual(inferHelpPlace('win! max'), ['窓を並べる・置く', '最小化・最大化・閉じる']);
    assert.deepEqual(inferHelpPlace('win group next'), ['窓を選ぶ・移る', '重なり・グループの中で']);
    assert.deepEqual(inferHelpPlace('win group rename'), ['グループを作る・直す', '']);
    assert.equal(inferHelpPlace('win frobnicate'), null);
    const rows = helpRows(buildKeymap(defaults, 'map x win layout 2,1\nmap X win frobnicate').map);
    const a = rows.find(r => r.action === 'win layout 2,1');
    assert.equal(a.group, '窓を並べる・置く'); assert.equal(a.sub, '型で並べる・重ねる'); assert.equal(a.text, 'win layout 2,1'); assert.ok(a.custom);
    assert.equal(rows.find(r => r.action === 'win frobnicate').group, HELP_CUSTOM);
    assert.equal(rows[rows.length - 1].action, 'win frobnicate');     // 「自分の割り当て」は最後
});
t('外した割り当ては出ない', () => {
    assert.ok(!helpRows(buildKeymap(defaults, 'unmap j').map).some(r => r.action === 'focus down'));
    assert.deepEqual(helpSections(buildKeymap('').map), []);
});
t('絞り込みなし・すべて: 分類と節の見出しの下に全部の行', () => {
    const s = secs(), v = helpView(s, '');
    assert.equal(v.tabs[0].title, ALL);
    assert.equal(v.tabs[0].count, rowsOf(v).length);
    assert.equal(v.lines[0].type, 'cat'); assert.equal(v.lines[1].type, 'sub');
    assert.equal(v.lines.filter(l => l.type === 'cat').length, s.length);
});
t('分類を選ぶと、その分類の行だけ（分類の見出しは出さない）', () => {
    const v = helpView(secs(), '', '窓を並べる・置く');
    assert.ok(rowsOf(v).every(r => r.cat === '窓を並べる・置く'));
    assert.ok(!v.lines.some(l => l.type === 'cat'));
    assert.equal(v.lines[0].title, '型で並べる・重ねる');
});
t('絞り込み: 説明・キー・動作・分類名のどれでも当たる（前と同じ）', () => {
    const s = secs();
    assert.ok(rowsOf(helpView(s, '閉じる')).some(r => r.action === 'operator close'));
    assert.equal(rowsOf(helpView(s, 'gt'))[0].action, 'desktop next');
    assert.equal(rowsOf(helpView(s, 'layout'))[0].action, 'win layout');
    assert.ok(rowsOf(helpView(s, 'セット')).some(r => r.action === 'win save'));
    assert.ok(rowsOf(helpView(secs('map X win frobnicate'), '自分')).some(r => r.action === 'win frobnicate'));
});
t('打った文字と同じキー列は、大文字小文字まで見て先頭（gt と gT）', () => {
    assert.equal(rowsOf(helpView(secs(), 'gT'))[0].action, 'desktop prev');
    assert.equal(rowsOf(helpView(secs(), 'G'))[0].action, 'go last');
});
t('絞り込み: いちばん良い一致が最初の行（見出しはその分類・節）', () => {
    const v = helpView(secs(), 'gt');
    assert.equal(v.lines[0].type, 'cat'); assert.equal(v.lines[0].title, '窓を選ぶ・移る');
    assert.equal(rowsOf(v)[0].keys[0], 'gt');
});
t('絞り込みの件数は分類ごと。0 件の分類も左の列には残る', () => {
    const v = helpView(secs(), 'セット');
    assert.equal(v.tabs.length, secs().length + 1);
    assert.ok(v.tabs.find(x => x.title === '保存した並び（セット）').count >= 2);
    assert.equal(v.tabs.find(x => x.title === 'win mode').count, 0);
});
t('Tab の分類送りは 0 件を飛ばして一周する', () => {
    const tabs = [{title: ALL, count: 3}, {title: 'a', count: 0}, {title: 'b', count: 3}, {title: 'c', count: 0}];
    assert.equal(stepTab(tabs, ALL, 1), 'b');
    assert.equal(stepTab(tabs, 'b', 1), ALL);
    assert.equal(stepTab(tabs, ALL, -1), 'b');
    assert.equal(stepTab(tabs, 'b', -1), ALL);
});
t('PgDn・PgUp で節の最初の行へ', () => {
    const v = helpView(secs(), '');
    const rows = rowIndexes(v.lines);
    const first = rows[0];
    const next = stepSection(v.lines, first, 1);
    assert.equal(v.lines[next].sub, '位置・札で');
    assert.equal(stepSection(v.lines, next, -1), first);
    assert.equal(stepSection(v.lines, next + 1, -1), next);          // 節の途中からは、その節の最初へ
    const last = rows[rows.length - 1];
    assert.equal(stepSection(v.lines, last, 1), last);                // 最後の節から先はない
});
console.log(`${n} 件すべて通りました`);
