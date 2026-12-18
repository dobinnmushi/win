import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {PlacementTracker} from './placetrack.js';

// win（~/projects/win）が使う D-Bus。名前 org.local.WinHelper、パス /org/local/WinHelper。
// 窓の操作は Window Calls（window-calls@domandoman.xyz）が持っているので、ここには Window Calls にないものだけを置く。
const IFACE = `<node>
  <interface name="org.local.WinHelper">
    <method name="Workspaces">
      <arg type="i" direction="out" name="current"/>
      <arg type="u" direction="out" name="count"/>
    </method>
    <method name="Switch">
      <arg type="i" direction="in" name="index"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="SwitchRelative">
      <arg type="i" direction="in" name="delta"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="Pin">
      <arg type="u" direction="in" name="winid"/>
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="i" direction="in" name="width"/>
      <arg type="i" direction="in" name="height"/>
      <arg type="u" direction="in" name="duration"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="Flash">
      <arg type="s" direction="in" name="color"/>
      <arg type="i" direction="in" name="width"/>
      <arg type="i" direction="in" name="duration"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="StagesGet">
      <arg type="s" direction="out" name="json"/>
    </method>
    <method name="StagesSet">
      <arg type="s" direction="in" name="json"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="StagesSnapshot">
      <arg type="u" direction="out" name="id"/>
      <arg type="s" direction="out" name="json"/>
    </method>
    <method name="StagesRestore">
      <arg type="u" direction="in" name="id"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="PlacementsGet">
      <arg type="s" direction="out" name="json"/>
    </method>
  </interface>
</node>`;

const STAGE_SNAPSHOTS = 64;

export default class WinHelper extends Extension {
    enable() {
        this._impl = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._impl.export(Gio.DBus.session, '/org/local/WinHelper');
        this._nameId = Gio.bus_own_name_on_connection(
            Gio.DBus.session, 'org.local.WinHelper',
            Gio.BusNameOwnerFlags.NONE, null, null);
        // モニタをつなぎ直したときに窓を戻す（placetrack.js）。段の記録も構成ごとに出し入れする。
        this._placements = new PlacementTracker({
            getStages: () => this._stages ?? '',
            setStages: json => { this._stages = json; },
            pin: (id, x, y, w, h, ms) => this.Pin(id, x, y, w, h, ms),
        });
        try {
            this._placements.enable();
        } catch (e) {
            console.error(`win-helper: モニタの構成の見張りを始められませんでした: ${e}`);
        }
    }

    disable() {
        this._placements?.disable();
        this._placements = null;
        for (const p of [...(this._pins?.values() ?? [])])
            this._unpin(p);
        if (this._flashTimer) {
            GLib.source_remove(this._flashTimer);
            this._flashTimer = 0;
        }
        this._flashActor?.destroy();
        this._flashActor = null;
        if (this._nameId) {
            Gio.bus_unown_name(this._nameId);
            this._nameId = 0;
        }
        this._impl?.unexport();
        this._impl = null;
    }

    // 段（win mode の段）の記録。win（lib/win/win/stages.py）が求めた JSON を、そのまま覚えておくだけで、中身は読まない。
    // ファイルには書かない（Shell を再起動すると消え、win は今の配置から読み直す）。layout などは win mode の補助プロセスからも、
    // ターミナルやキーの win（別のプロセス）からも走るので、どちらからも届く Shell の中に置く。
    StagesGet() {
        return this._stages ?? '';
    }

    StagesSet(json) {
        this._stages = json;
        return true;
    }

    // undo のための写し。今の記録の写しを取って、その番号と、今の記録を返す（win は窓を動かす前にこれを呼ぶ）。
    // 写しは新しいほうから STAGE_SNAPSHOTS 個だけ残す（undo・redo の記録はそれぞれ 10 件）。
    StagesSnapshot() {
        this._snaps ??= new Map();
        this._snapNext = (this._snapNext ?? 0) + 1;
        const json = this._stages ?? '';
        this._snaps.set(this._snapNext, json);
        while (this._snaps.size > STAGE_SNAPSHOTS)
            this._snaps.delete(this._snaps.keys().next().value);
        return [this._snapNext, json];
    }

    // 写し id に戻す。写しがなければ（古くて捨てた・Shell を再起動した）false。
    StagesRestore(id) {
        if (!this._snaps?.has(id))
            return false;
        this._stages = this._snaps.get(id);
        return true;
    }

    // モニタの構成ごとの窓の記憶の要約（調べもの用。gdbus call で見る）。
    PlacementsGet() {
        return JSON.stringify(this._placements?.info() ?? null);
    }

    // いまのデスクトップの番号（0 から）と、デスクトップの数（動的ワークスペースでは、末尾の空のものを含む）。
    Workspaces() {
        const wm = global.workspace_manager;
        return [wm.get_active_workspace_index(), wm.get_n_workspaces()];
    }

    // index（0 から）のデスクトップへ切り替える。なければ false。
    Switch(index) {
        const wm = global.workspace_manager;
        if (index < 0 || index >= wm.get_n_workspaces())
            return false;
        wm.get_workspace_by_index(index).activate(global.get_current_time());
        return true;
    }

    // いまのデスクトップから delta 個ずれたデスクトップへ切り替える（端で一巡はしない）。なければ false。
    SwitchRelative(delta) {
        return this.Switch(global.workspace_manager.get_active_workspace_index() + delta);
    }

    // 窓 winid を (x, y, width, height) に置き、窓が出きって落ち着くまで、動かされるたびに置き直す（最長 duration ミリ秒）。
    // 起動直後の窓は、Mutter が最初の表示のときに自分で置き直したり、アプリが保存した大きさに戻したりする。外から時間を空けて見に行くより、
    // Shell の中で窓の動きの信号を受けて、その場で置き直すほうが、取りこぼさない。
    //   終わる条件: 位置が合い、大きさが要求以上（最小サイズで縮まらないだけ）の状態が 1.2 秒続いた・利用者が窓をつかんで動かした・
    //   最大化・全画面にされた・窓が閉じた・時間切れ・置き直しが 60 回を超えた（最小サイズなどで合わせられない窓で、延々と争わないため）。
    Pin(winid, x, y, width, height, duration) {
        const actor = global.get_window_actors().find(a => a.meta_window.get_id() === winid);
        if (!actor)
            return false;
        this._pins ??= new Map();
        const old = this._pins.get(winid);
        if (old)
            this._unpin(old);
        const win = actor.meta_window;
        const pin = {win, rect: [x, y, width, height], tries: 0, goodSince: 0, ids: [], timer: 0, check: 0, deadline: GLib.get_monotonic_time() / 1000 + duration};
        this._pins.set(winid, pin);
        const poke = () => {
            if (!pin.check)
                pin.check = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { pin.check = 0; this._pinCheck(winid); return GLib.SOURCE_REMOVE; });
        };
        pin.ids.push(win.connect('position-changed', poke), win.connect('size-changed', poke), win.connect('unmanaged', () => this._unpin(pin)),
            win.connect('notify::maximized-horizontally', poke), win.connect('notify::fullscreen', poke));
        pin.grabId = global.display.connect('grab-op-begin', (_d, w) => { if (w === win) this._unpin(pin); });
        pin.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => { this._pinCheck(winid); return this._pins?.get(winid) === pin ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE; });
        this._pinCheck(winid);
        return true;
    }

    _pinCheck(winid) {
        const pin = this._pins?.get(winid);
        if (!pin)
            return;
        const win = pin.win, [x, y, w, h] = pin.rect;
        const now = GLib.get_monotonic_time() / 1000;
        if (now > pin.deadline || win.fullscreen || (win.maximized_horizontally && win.maximized_vertically)) {
            this._unpin(pin);
            return;
        }
        const r = win.get_frame_rect();
        const ok = r.x === x && r.y === y && r.width >= w && r.height >= h;
        if (ok) {
            pin.goodSince ||= now;
            if (now - pin.goodSince > 1200)
                this._unpin(pin);
            return;
        }
        pin.goodSince = 0;
        if (++pin.tries > 60) {
            this._unpin(pin);
            return;
        }
        if (win.minimized)
            win.unminimize();
        win.move_resize_frame(true, x, y, w, h);
    }

    _unpin(pin) {
        if (!this._pins)
            return;
        for (const [id, p] of this._pins) {
            if (p === pin)
                this._pins.delete(id);
        }
        if (pin.check) { GLib.source_remove(pin.check); pin.check = 0; }
        if (pin.timer) { GLib.source_remove(pin.timer); pin.timer = 0; }
        for (const id of pin.ids) { try { pin.win.disconnect(id); } catch (_e) { /* 窓がもうない */ } }
        pin.ids = [];
        if (pin.grabId) { global.display.disconnect(pin.grabId); pin.grabId = 0; }
    }

    // いま前面の窓の枠を、color（CSS の色）・width（px）の縁取りで一瞬光らせ、duration（ミリ秒）かけて消す。
    // Activate の直後に呼ばれるので、フォーカスが移るのを少し待ってから前面の窓を読む。光らせる窓がなければ false。
    Flash(color, width, duration) {
        if (this._flashTimer)
            GLib.source_remove(this._flashTimer);
        this._flashTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            this._flashTimer = 0;
            this._flash(color, width, duration);
            return GLib.SOURCE_REMOVE;
        });
        return global.display.focus_window !== null;
    }

    _flash(color, width, duration) {
        const win = global.display.focus_window;
        if (!win)
            return;
        this._flashActor?.destroy();
        const r = win.get_frame_rect();
        const full = win.maximized_horizontally && win.maximized_vertically;
        const actor = new St.Widget({
            style: `border: ${width}px solid ${color}; border-radius: ${full ? 0 : 12}px;`,
            x: r.x, y: r.y, width: r.width, height: r.height,
            reactive: false, opacity: 255,
        });
        Main.uiGroup.add_child(actor);
        this._flashActor = actor;
        actor.ease({
            opacity: 0, duration, delay: 80,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                actor.destroy();
                if (this._flashActor === actor)
                    this._flashActor = null;
            },
        });
    }
}
