// win-helper@local の placemem.js（モニタの構成ごとの窓の記憶。計算だけ）の単体試験。node tests/placemem.test.mjs
// Shell の中の流れ（信号・戻す順）は tests/placetrack_gjs.js。
import assert from 'node:assert/strict';
import {PlacementMemory, layoutKey, makeEntry, mapRect, monitorId, restoreAction} from '../extension/win-helper@local/placemem.js';

let n = 0;
const t = (name, f) => { f(); n++; console.log('ok', name); };

t('モニタの ID は mutter と同じ規則', () => {
    assert.equal(monitorId({connector: 'DP-1', vendor: 'LEN', product: 'E27Q-40', serial: 'V1'}), 'EDID:LEN:E27Q-40:V1');
    assert.equal(monitorId({connector: 'eDP-1', vendor: 'BOE', product: '0x0b9a', serial: 'unknown'}), 'CONNECTOR:eDP-1');
    assert.equal(monitorId({connector: 'HDMI-1', vendor: '', product: 'x', serial: 'y'}), 'CONNECTOR:HDMI-1');
});

t('構成の名前は並び順に依らず、重複を数えない', () => {
    assert.equal(layoutKey(['b', 'a', 'b']), 'a|b');
    assert.equal(layoutKey([]), '');
});

t('同じ作業領域なら枠をそのまま', () => {
    assert.deepEqual(mapRect([10, 20, 333, 444], [0, 0, 1000, 1000], [0, 0, 1000, 1000]), [10, 20, 333, 444]);
});

t('作業領域が変われば割合で写す（端は端に揃う）', () => {
    assert.deepEqual(mapRect([1000, 0, 500, 1000], [1000, 0, 1000, 1000], [2000, 30, 2000, 970]), [2000, 30, 1000, 970]);
    const thirds = [[0, 0, 333, 900], [333, 0, 334, 900], [667, 0, 333, 900]].map(r => mapRect(r, [0, 0, 1000, 900], [0, 0, 1920, 1050]));
    assert.equal(thirds[0][0] + thirds[0][2], thirds[1][0]);
    assert.equal(thirds[1][0] + thirds[1][2], thirds[2][0]);
    assert.equal(thirds[2][0] + thirds[2][2], 1920);
});

t('最大化のあいだは、解いたときの枠を覚え直さない', () => {
    const a = makeEntry({mon: 'M', area: [0, 0, 100, 100], rect: [0, 0, 50, 100], max: false, ws: 0});
    const b = makeEntry({mon: 'M', area: [0, 0, 100, 100], rect: [0, 0, 100, 100], max: true, ws: 0}, a);
    assert.deepEqual([b.rect, b.max], [[0, 0, 50, 100], true]);
    const c = makeEntry({mon: 'N', area: [100, 0, 100, 100], rect: [100, 0, 100, 100], max: true, ws: 0}, a);
    assert.deepEqual(c.rect, [100, 0, 100, 100]);       // 別のモニタで最大化したら、前の枠は使えない
});

t('戻し先のモニタがなければ戻さない', () => {
    const e = makeEntry({mon: 'X', area: [0, 0, 10, 10], rect: [0, 0, 5, 5], ws: 1});
    assert.equal(restoreAction(e, new Map([['Y', {index: 0, area: [0, 0, 10, 10]}]])), null);
    assert.deepEqual(restoreAction(e, new Map([['X', {index: 2, area: [0, 0, 20, 20]}]])),
        {index: 2, rect: [0, 0, 10, 10], max: false, full: false, min: false, ws: 1});
});

t('構成ごとに別々に覚え、閉じた窓は全部から忘れる', () => {
    const m = new PlacementMemory();
    const mons = new Map([['A', {index: 0, area: [0, 0, 100, 100]}]]);
    m.record('A|B', 1, {mon: 'A', area: [0, 0, 100, 100], rect: [0, 0, 50, 50], ws: 0});
    m.record('A', 1, {mon: 'A', area: [0, 0, 100, 100], rect: [50, 50, 50, 50], ws: 0});
    m.record('A', 2, {mon: 'A', area: [0, 0, 100, 100], rect: [0, 0, 10, 10], ws: 0});
    assert.deepEqual(m.plan('A|B', [1, 2], mons).map(([id, a]) => [id, a.rect]), [[1, [0, 0, 50, 50]]]);
    assert.deepEqual(m.plan('A', [1], mons).map(([id, a]) => [id, a.rect]), [[1, [50, 50, 50, 50]]]);
    assert.deepEqual(m.plan('C', [1], mons), []);
    m.forget(1);
    assert.deepEqual(m.summary(), {'A|B': {wins: 0, stages: false}, A: {wins: 1, stages: false}});
});

t('段の記録は、覚えていない構成では undefined（空文字の記録とは区別する）', () => {
    const m = new PlacementMemory();
    assert.equal(m.stages('A'), undefined);
    m.setStages('A', '');
    assert.equal(m.stages('A'), '');
});

console.log(`${n} 件 ok`);
