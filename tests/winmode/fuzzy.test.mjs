// fuzzy.js の単体試験。node tests/winmode/fuzzy.test.mjs
import assert from 'node:assert/strict';
import {commonPrefix, fuzzyScore, highlightMarkup, matchPositions, rank} from '../../extension/win-mode@local/fuzzy.js';

let n = 0;
const t = (name, f) => { f(); n++; console.log('ok', name); };
const names = ['here', 'place', 'stack', 'group', 'layout', 'layouts', 'focus', 'nav', 'max', 'unmax', 'close', 'pick', 'list', 'prompt'];

t('空の問い合わせは全部（もとの順）', () => assert.deepEqual(rank('', names), names));
t('前方一致が先、短い方が先', () => assert.deepEqual(rank('lay', names), ['layout', 'layouts']));
t('部分列 lyt → layout', () => assert.equal(rank('lyt', names)[0], 'layout'));
t('一致しないものは出ない', () => assert.deepEqual(rank('zzz', names), []));
t('前方一致 > 部分文字列', () => assert.deepEqual(rank('max', names), ['max', 'unmax']));
t('語頭一致は部分文字列より上（org.gnome.Ptyxis の Ptyxis）', () => {
    const r = rank('pty', ['xptyx', 'org.gnome.Ptyxis']);
    assert.deepEqual(r, ['org.gnome.Ptyxis', 'xptyx']);
});
t('大文字小文字は区別しない', () => assert.ok(fuzzyScore('PTY', 'org.gnome.Ptyxis') > 0));
t('同点はもとの順', () => assert.deepEqual(rank('a', ['bab', 'cac']), ['bab', 'cac']));
t('一致位置', () => {
    assert.deepEqual(matchPositions('lay', 'layout'), [0, 1, 2]);
    assert.deepEqual(matchPositions('lyt', 'layout'), [0, 2, 5]);
    assert.deepEqual(matchPositions('pty', 'org.gnome.Ptyxis'), [10, 11, 12]);
});
t('共通の前置き', () => {
    assert.equal(commonPrefix(['layout', 'layouts'], 'lay'), 'layout');
    assert.equal(commonPrefix(['next', 'prev'], 'n'), 'n');
    assert.equal(commonPrefix(['Ptyxis', 'ptyxis2'], 'pt'), 'Ptyxis');
    assert.equal(commonPrefix([], 'x'), 'x');
});
t('強調のマーカップ（特殊文字は退避）', () => {
    assert.equal(highlightMarkup('a<b', [0]), '<span foreground="#78aeed" weight="bold">a</span>&lt;b');
});
console.log(`${n} 件 通過`);
