// モニタをつなぎ直したときに、窓を元の場所へ戻す（Shell の中の働き。計算は placemem.js）。
//
// 流れ:
//   ふだん      窓が動いた・大きさが変わった・最大化した・デスクトップを移ったら、落ち着くのを待って（SETTLE_MS）、今の構成の記憶に覚える。
//   変わる直前  mutter の monitors-changing（GNOME 50 にある。窓を動かす前に出る）で、待っている分を覚えてから記録を止め、
//               段の記録（win-helper の StagesGet の JSON）を、変わる前の構成の記憶に写す。
//   変わった後  monitors-changed から少し待って（RESTORE_DELAY_MS。作業領域が決まり直るのを待つ）、変わった後の構成の記憶があれば、
//               そのとおりに窓を置き直し（win-helper の Pin で、落ち着くまで置き直す）、段の記録もその構成のものに差し替える。
//               記憶がない構成（初めての組み合わせ）では何もしない（GNOME の動きのまま）。置き直しが落ち着いたら（QUIET_MS）、記録を再開して、
//               今の配置を覚える。
// 記憶は Shell のメモリだけに持つ（窓の ID はログインのたびに変わるので、ファイルに残しても使えない）。
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import {PlacementMemory, layoutKey, monitorId} from './placemem.js';

const SETTLE_MS = 600;
const RESTORE_DELAY_MS = 500;
const QUIET_MS = 2500;
const PIN_MS = 2000;

export class PlacementTracker {
    // getStages()・setStages(json): win-helper の段の記録の出し入れ。pin(winid, x, y, w, h, ms): win-helper の Pin。
    constructor({getStages, setStages, pin}) {
        this._getStages = getStages;
        this._setStages = setStages;
        this._pin = pin;
        this._memory = new PlacementMemory();
        this._wins = new Map();             // MetaWindow → 信号の ID の列
        this._pending = new Set();
        this._timers = {save: 0, restore: 0, quiet: 0};
        this._frozen = false;
        this._stashed = false;
        this._last = null;
    }

    enable() {
        this._mm = global.backend.get_monitor_manager();
        this._key = layoutKey([...this._monitors().keys()]);
        this._mmIds = [this._mm.connect('monitors-changed', () => this._onChanged())];
        try {                                   // GNOME 49 から（それより前は、窓が動かされた後の monitors-changed だけで間に合わせる）
            this._mmIds.push(this._mm.connect('monitors-changing', () => this._freeze(true)));
        } catch (_e) { /* この mutter にはない */ }
        this._createdId = global.display.connect('window-created', (_d, w) => { this._track(w); this._schedule(w); });
        for (const a of global.get_window_actors())
            this._track(a.meta_window);
        this._saveAll();
    }

    disable() {
        for (const id of this._mmIds ?? [])
            this._mm.disconnect(id);
        this._mmIds = [];
        if (this._createdId)
            global.display.disconnect(this._createdId);
        this._createdId = 0;
        for (const w of [...this._wins.keys()])
            this._untrack(w);
        for (const k of Object.keys(this._timers))
            this._clear(k);
        this._pending.clear();
    }

    // 調べもの用（D-Bus の PlacementsGet）。
    info() {
        return {key: this._key, frozen: this._frozen, layouts: this._memory.summary(), last: this._last};
    }

    // ---------------------------------------------------------------- モニタ

    // 今のモニタ: Map(モニタの ID → {index: 番号, area: 作業領域 [x, y, w, h]})
    _monitors() {
        const out = new Map();
        const ws = global.workspace_manager.get_active_workspace();
        for (const lm of this._mm.get_logical_monitors()) {
            const mon = lm.get_monitors()[0];
            if (!mon)
                continue;
            const id = monitorId({connector: mon.get_connector(), vendor: mon.get_vendor(), product: mon.get_product(), serial: mon.get_serial()});
            const index = lm.get_number();
            const r = ws.get_work_area_for_monitor(index);
            out.set(id, {index, area: [r.x, r.y, r.width, r.height]});
        }
        return out;
    }

    // ---------------------------------------------------------------- 窓を覚える

    _track(win) {
        if (!win || this._wins.has(win))
            return;
        const poke = () => this._schedule(win);
        const ids = ['position-changed', 'size-changed', 'workspace-changed', 'notify::minimized', 'notify::fullscreen',
            'notify::maximized-horizontally', 'notify::maximized-vertically'].map(s => win.connect(s, poke));
        ids.push(win.connect('unmanaged', () => { this._memory.forget(win.get_id()); this._untrack(win); }));
        this._wins.set(win, ids);
    }

    _untrack(win) {
        for (const id of this._wins.get(win) ?? []) {
            try { win.disconnect(id); } catch (_e) { /* 窓がもうない */ }
        }
        this._wins.delete(win);
        this._pending.delete(win);
    }

    _schedule(win) {
        if (this._frozen)
            return;
        this._pending.add(win);
        if (!this._timers.save) {
            this._timers.save = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
                this._timers.save = 0;
                this._flush();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _flush() {
        const wins = [...this._pending];
        this._pending.clear();
        if (!wins.length)
            return;
        const mons = this._monitors();
        const byIndex = new Map([...mons].map(([id, m]) => [m.index, {id, area: m.area}]));
        for (const w of wins)
            this._save(w, byIndex);
    }

    _saveAll() {
        for (const w of this._wins.keys())
            this._pending.add(w);
        this._flush();
    }

    _isMax(win) {
        return typeof win.is_maximized === 'function' ? win.is_maximized() : (win.maximized_horizontally && win.maximized_vertically);
    }

    _save(win, byIndex) {
        if (!this._wins.has(win) || win.get_window_type() !== Meta.WindowType.NORMAL)
            return;
        const m = byIndex.get(win.get_monitor());
        if (!m)
            return;
        const r = win.get_frame_rect();
        this._memory.record(this._key, win.get_id(), {
            mon: m.id, area: m.area, rect: [r.x, r.y, r.width, r.height],
            max: this._isMax(win), full: win.is_fullscreen(), min: win.minimized,
            ws: win.is_on_all_workspaces() ? -1 : (win.get_workspace()?.index() ?? -1),
        });
    }

    // ---------------------------------------------------------------- 構成が変わったとき

    // 記録を止める。flush なら、落ち着き待ちの窓を先に覚える（monitors-changing のときは、まだ窓が動いていないので正しい位置）。
    // monitors-changed のときは、窓はもう mutter に動かされているので、待っている分は捨てる。
    _freeze(flush) {
        this._clear('save');
        if (flush && !this._frozen)
            this._flush();
        this._pending.clear();
        this._frozen = true;
        this._clear('quiet');
        if (!this._stashed) {
            this._memory.setStages(this._key, this._getStages());
            this._stashed = true;
        }
    }

    _onChanged() {
        this._freeze(false);
        this._clear('restore');
        this._timers.restore = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESTORE_DELAY_MS, () => {
            this._timers.restore = 0;
            try {
                this._restore();
            } catch (e) {
                console.error(`win-helper: 窓を戻せませんでした: ${e}`);
            }
            this._timers.quiet = GLib.timeout_add(GLib.PRIORITY_DEFAULT, QUIET_MS, () => {
                this._timers.quiet = 0;
                this._frozen = false;
                this._stashed = false;
                this._saveAll();
                return GLib.SOURCE_REMOVE;
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _restore() {
        const mons = this._monitors();
        const old = this._key, key = layoutKey([...mons.keys()]);
        this._key = key;
        const known = this._memory.has(key);
        if (key !== old) {
            const st = this._memory.stages(key);
            if (st !== undefined)
                this._setStages(st);
        }
        const byId = new Map([...this._wins.keys()].map(w => [w.get_id(), w]));
        const plan = known ? this._memory.plan(key, [...byId.keys()], mons) : [];
        let moved = 0;
        for (const [id, a] of plan) {
            const w = byId.get(id);
            try {
                if (this._apply(w, a))
                    moved++;
            } catch (e) {
                console.error(`win-helper: 窓 ${id} を戻せませんでした: ${e}`);
            }
        }
        this._last = {from: old, to: key, known, windows: moved, at: GLib.DateTime.new_now_local().format('%F %T')};
        console.log(`win-helper: モニタの構成が変わりました（${old} → ${key}）。` +
            (known ? `覚えていた配置へ窓 ${moved} 枚を戻しました` : '初めての構成なので、窓は動かしません'));
    }

    // 窓 w を置き直す。動かしたら true。
    _apply(w, a) {
        if (!w || w.get_window_type() !== Meta.WindowType.NORMAL)
            return false;
        const n = global.workspace_manager.get_n_workspaces();
        if (a.ws >= 0 && a.ws < n && !w.is_on_all_workspaces() && w.get_workspace()?.index() !== a.ws)
            w.change_workspace_by_index(a.ws, false);
        if (a.full) {
            if (w.get_monitor() !== a.index)
                w.move_to_monitor(a.index);
            return true;
        }
        if (w.is_fullscreen())                  // 覚えたときは全画面でなかったが、今は全画面: 利用者が後から全画面にしたので触らない
            return false;
        const [x, y, width, height] = a.rect;
        if (a.max) {
            if (this._isMax(w)) {
                if (w.get_monitor() !== a.index)
                    w.move_to_monitor(a.index);
                return true;
            }
            w.move_resize_frame(true, x, y, width, height);       // 最大化を解いたときに戻る枠を、先に置いておく
            w.maximize();
            return true;
        }
        if (this._isMax(w))
            w.unmaximize();
        if (w.minimized) {                      // 最小化した窓は、出さずに位置だけ戻す（Pin は最小化を解くので使わない）
            w.move_resize_frame(true, x, y, width, height);
            return true;
        }
        this._pin(w.get_id(), x, y, width, height, PIN_MS);
        return true;
    }

    _clear(k) {
        if (this._timers[k]) {
            GLib.source_remove(this._timers[k]);
            this._timers[k] = 0;
        }
    }
}
