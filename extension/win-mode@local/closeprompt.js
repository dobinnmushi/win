// d で閉じようとした窓が、閉じずに確認（「変更を保存しますか？」など）を出したときの扱い。
//
// 閉じる要求を出してから CLOSE_WAIT_MS 待っても窓が残っていれば、閉じなかったとみなす。そのとき:
//   B: 確認の見出し・本文とボタンを補助プロセス（AT-SPI、lib/win/win/closeprompt.py）で読み、win mode の一覧に出す。
//      選んだボタンを押す。Esc なら何も押さず、窓はそのまま。
//   A: 読めなければ（アクセシビリティに出ないアプリなど）、モードを抜けて、確認の窓（なければ、その窓）を前面に出す。
// visual mode の d で複数の窓が残ったときは、1 つずつ順に尋ねる。途中で A になったら、残りは尋ねない（モードを抜けるため）。
// 確認の窓（別の窓として出たもの）は、Shell が知っている「その窓に従属する窓」（transient）から探す。
// 窓の中に出る確認（libadwaita の AdwAlertDialog など）は、窓を出したプロセスの中の dialog・alert の役割のものから探す。
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const CLOSE_WAIT_MS = 1200;      // 閉じる要求のあと、残っていれば確認が出たとみなすまでの時間
const RETRY_MS = 500;                   // 確認がまだアクセシビリティに出ていないときに、もう一度読むまでの時間
const SLOW_US = 2000 * 1000;            // 1 回目の読み取りがこれより長くかかったら、読み直さない（補助プロセス側で 4 秒で打ち切る）

const sleep = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { resolve(); return GLib.SOURCE_REMOVE; }));

function alive(w) {
    return global.get_window_actors().some(a => a.meta_window === w);
}

// w に従属する窓（確認の窓）のうち、いちばん手前のもの。なければ null
function promptWindow(w) {
    let found = null;
    for (const a of global.get_window_actors()) {          // 奥から手前の順
        const m = a.meta_window;
        if (m !== w && m.find_root_ancestor() === w) found = m;
    }
    return found;
}

// 閉じる要求を出した直後に呼ぶ
export function watchClose(ext, w) {
    if (!w || typeof w.connect !== 'function') return;     // 試験の偽の窓など
    let gone = false;
    const sid = w.connect('unmanaged', () => { gone = true; });
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_WAIT_MS, () => {
        if (!gone) {
            try { w.disconnect(sid); } catch (_e) { /* もう壊れている */ }
        }
        if (!gone && ext._root && alive(w)) {
            ext._closeQueue = ext._closeQueue || [];
            if (!ext._closeQueue.includes(w)) ext._closeQueue.push(w);
            next(ext);
        }
        return GLib.SOURCE_REMOVE;
    });
}

// 選択部品・コマンドライン（:）・キー一覧（?）のどれかを使っている間は、確認の一覧を出さない（入力先を横取りしない）
function busy(ext) {
    return [ext._picker, ext._cmd, ext._helpPanel].some(p => p && p.isOpen);
}

async function next(ext) {
    if (ext._closeBusy) return;
    ext._closeBusy = true;
    try {
        while (ext._closeQueue && ext._closeQueue.length && ext._root) {
            if (busy(ext)) { await sleep(RETRY_MS); continue; }   // 別の一覧・: ・? を使っている間は待つ
            const w = ext._closeQueue.shift();
            if (alive(w)) await ask(ext, w);
        }
    } finally {
        ext._closeBusy = false;
        if (!ext._root) ext._closeQueue = [];
    }
}

// 前面に出す方法（試験では差し替える）
export const deps = {activate: m => Main.activateWindow(m)};

// A: モードを抜けて、確認（なければ窓）を前面に出す
function focusPrompt(ext, m) {
    ext._closeQueue = [];
    if (ext._root) ext._leave();
    deps.activate(m);
}

async function ask(ext, w) {
    const dlg = promptWindow(w);
    const req = {op: 'closeprompt', pid: w.get_pid(), title: dlg ? dlg.get_title() : null};
    let prompt = null;
    for (let k = 0; k < 2 && !prompt; k++) {
        if (k) await sleep(RETRY_MS);
        const t0 = GLib.get_monotonic_time();
        try { prompt = (await ext._helper.request(req)).prompt; } catch (_e) { prompt = null; }
        if (!alive(w) || !ext._root) return;
        if (!prompt && GLib.get_monotonic_time() - t0 > SLOW_US) break;     // 読むのに時間がかかった（打ち切られた）: 読み直さず、確認の画面へ
    }
    while (busy(ext)) {                    // 読んでいる間に : や ? を開いた: 閉じるまで待つ（一覧も、モードを抜ける A も）
        await sleep(RETRY_MS);
        if (!alive(w) || !ext._root) return;
    }
    if (!prompt || !prompt.buttons || !prompt.buttons.length) {
        focusPrompt(ext, dlg || w);
        return;
    }
    const name = w.get_title() || w.get_wm_class() || '窓';
    const pid = w.get_pid();
    await new Promise(resolve => {
        let done = false, showing = true;
        const finish = () => {
            if (done) return;
            done = true;
            ext._closeAbort = null;
            try { w.disconnect(sid); } catch (_e) { /* もう壊れている */ }
            resolve();
        };
        ext._closeAbort = () => { showing = false; finish(); };     // モードを抜けたとき（_leave）に、待つのをやめる
        // 一覧を出している間に、窓が閉じた（確認に直接答えたなど）: 一覧をしまう
        const sid = w.connect('unmanaged', () => { if (!done && showing && ext._picker && ext._picker.isOpen) ext._picker.close(); finish(); });
        ext._picker.open({
            title: 'まだ閉じていません',
            placeholder: 'ボタンを絞り込み',
            message: `${name}\n${prompt.text || prompt.title || '確認が出ています'}`,
            items: prompt.buttons.map((label, index) => ({label, desc: '押す', icon: null, value: {index, label}})),
            hint: '↑↓ 選ぶ   Enter 押す   Esc 押さずにそのまま',
            onSelect: async it => {
                showing = false;
                let ok = false;
                try {
                    ok = (await ext._helper.request({op: 'closepress', pid, title: req.title, index: it.value.index, label: it.value.label})).ok;
                } catch (_e) { ok = false; }
                if (ok) {
                    if (ext._refreshSoon) ext._refreshSoon(CLOSE_WAIT_MS);
                } else if (alive(w)) {
                    focusPrompt(ext, promptWindow(w) || w);    // 押せなかった（確認が変わった・消えたなど）: 確認の画面へ
                }
                finish();
            },
            onCancel: () => { showing = false; finish(); },
        });
    });
}
