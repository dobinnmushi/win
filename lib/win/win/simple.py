"""list・focus・move・size・state・close など。"""

import json
import time

from .common import CONFIG, WinError
from .i18n import tr
from .screen import load_config
from .layouts import LayoutParser, leaf_rects
from .dbus import WindowCalls, find_windows, is_multi, normal_windows, targets
from .screen import Screen, display_state, logical_rect
from .placement import place_settled
from .undo import begin, entries, redo_last, undo_last
from .placement import describe, launch, parse_window_spec
from .store import launch_for_class
from .desktop import desktops, switch_desktop, switch_relative


def cmd_slots(args):
    """いまの並びのタイル（番号・枠・重なった窓）を JSON で出す（ウィンドウ操作モードの拡張が使う。補助プロセスの slots と同じ形）。"""
    from .cmdline import CmdLine        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    print(json.dumps(CmdLine().slots(), ensure_ascii=False))
    return 0


def place_text(pl):
    """窓の置かれている場所の短い表記。例: `2`（タイル 2）・`2 (1/3)`（タイル 2 に重なった 3 枚の 1 枚目）・`-`（並びにない）。"""
    if not pl or not pl.get("slot"):
        return "-"
    return str(pl["slot"]) + (f" ({pl['layer']}/{pl['layers']})" if pl["layers"] > 1 else "")


def cmd_list(args):
    from .appstate import window_places        # 逆向きの依存: 循環インポートを避けて、使うときに読み込む
    from .screen import all_screens
    wc = WindowCalls()
    rows = []
    with wc.snapshot():
        allw = wc.list()
        normals = [w for w in allw if w.get("window_type") == 0 and w in normal_windows(wc)]
        try:
            places = window_places(wc, all_screens())
        except WinError:
            places = {}
        front = {w["id"]: k for k, w in enumerate(reversed(normals), 1)}            # 前面から何枚目か
        for w in (allw if args.all else normals):
            d = wc.details(w["id"])
            cls = w.get("wm_class") or ""
            same = [x for x in normals if (x.get("wm_class") or "") == cls]
            if len(same) > 1 and w in same:                                      # 同じアプリの窓が複数: ID の昇順の通し番号を付けて、区別できるようにする
                cls += f" #{sorted(x['id'] for x in same).index(w['id']) + 1}"
            pl = places.get(w["id"])
            flags = ("*" if w.get("focus") else "") + ("m" if d.get("minimized") else "")
            rows.append((str(w["id"]), cls[:30], (w.get("title") or "")[:60], (pl or {}).get("mon") or "-", place_text(pl), str(front.get(w["id"], "-")),
                         str(w.get("workspace")), str(d["x"]), str(d["y"]), str(d["width"]), str(d["height"]), flags))
    head = ("ID", "CLASS", "TITLE", "MON", "SLOT", "Z", "WS", "X", "Y", "W", "H", "")
    widths = [max(len(r[k]) for r in rows + [head]) for k in range(len(head))]
    for r in [head] + rows:
        print("  ".join(c.ljust(widths[k]) for k, c in enumerate(r)).rstrip())
    return 0


def cmd_layouts(args):
    cfg = load_config()
    for name, expr in cfg["layouts"].items():
        n = len(leaf_rects(LayoutParser(expr).parse(), (0, 0, 1, 1)))
        print(tr("{0:<10} {1:<24} タイル {2} 枚").format(name, expr, n))
    print(tr("\n作業領域の余白: {0}  タイル間の隙間: {1}px  設定: {2}").format(cfg['insets'], cfg['gap'], CONFIG))
    return 0


def cmd_focus(args):
    wc = WindowCalls()
    base, optional, fallback = parse_window_spec(args.selector)       # クラス名?＝アプリへ飛ぶ（窓がなければ起動、あれば巡回）
    found = find_windows(wc, base, normal_windows(wc)[::-1])
    if optional and not args.selector.startswith("@"):
        if not found:
            cmdline = fallback or launch_for_class(base)
            if not cmdline:
                raise WinError(tr("窓が見つからず、起動コマンドも分かりません: {0}").format(base))
            found = [launch(wc, cmdline)]
        else:
            front = next((w for w in normal_windows(wc) if w.get("focus")), None)
            ordered = sorted(found, key=lambda w: w["id"])             # すでにそのアプリにいるなら、次の窓へ（ID の昇順で一巡）
            if front is not None and front["id"] in {w["id"] for w in ordered} and len(ordered) > 1:
                found = [ordered[([w["id"] for w in ordered].index(front["id"]) + 1) % len(ordered)]]
    if not found:
        raise WinError(tr("窓が見つかりません: {0}").format(args.selector))
    group = found if is_multi(args.selector) else found[:1]       # 複数の指定なら全部を前面へ（先頭がいちばん上）
    for w in reversed(group):
        if wc.details(w["id"]).get("minimized"):
            wc.simple("Unminimize", w["id"])
        wc.simple("Activate", w["id"])
    for w in group:
        print(describe(w))
    return 0


def cmd_desktop(args):
    """デスクトップ（ワークスペース）の表示・切り替え。N（1 から）・next・prev・list。切り替えには拡張 win-helper@local が要る。"""
    t = args.target
    if t == "list":                                        # 窓の一覧から数えるので、拡張がなくても動く
        wc = WindowCalls()
        by = {}
        for w in normal_windows(wc):
            by.setdefault(w.get("workspace", 0) + 1, []).append(w)
        here = next((w.get("workspace", 0) + 1 for w in normal_windows(wc) if w.get("in_current_workspace")), None)
        for n in sorted(by):
            names = ", ".join((w.get("wm_class") or "?") for w in by[n])
            print(tr("デスクトップ {0}{1}: {2} 枚  {3}").format(n, (tr('（いま）') if n == here else ''), len(by[n]), names))
        return 0
    if t in ("next", "prev"):
        switch_relative(1 if t == "next" else -1)
    elif t:
        try:
            n = int(t)
        except ValueError:
            raise WinError(tr("デスクトップの番号（1 から）か next・prev・list を指定してください: {0}").format(t))
        switch_desktop(n)
    cur, count = desktops()
    print(tr("デスクトップ {0}/{1}").format(cur, count))
    return 0


def cmd_stats(args):
    """使用の集計。win stats [日数|on|off|reset|path]。"""
    import os
    from .usage import OFF_FILE, USAGE_FILE, read_usage, summarize
    w = args.what
    if w == "off":
        os.makedirs(os.path.dirname(OFF_FILE), exist_ok=True)
        open(OFF_FILE, "w").close()
        print(tr("記録を止めました（再開は win stats on）"))
        return 0
    if w == "on":
        if os.path.exists(OFF_FILE):
            os.remove(OFF_FILE)
        print(tr("記録を再開しました"))
        return 0
    if w == "reset":
        if os.path.exists(USAGE_FILE):
            os.remove(USAGE_FILE)
        print(tr("記録を消しました"))
        return 0
    if w == "path":
        print(USAGE_FILE)
        return 0
    try:
        days = int(w)
    except ValueError:
        raise WinError(tr("日数（整数）か on・off・reset・path を指定してください: {0}").format(w))
    rows = read_usage(days)
    state = tr("止めています") if os.path.exists(OFF_FILE) else tr("記録中")
    if not rows:
        print(tr("直近 {0} 日の記録はありません（{1}。記録の場所: {2}）").format(days, state, USAGE_FILE))
        return 0
    summary = summarize(rows)
    print(tr("直近 {0} 日: {1} 回（{2}）").format(days, len(rows), state))
    print(f"  {tr('コマンド'):<14}{tr('合計'):>6}{tr('キー'):>6}{tr('手入力'):>7}{tr('日数'):>6}")
    for c, s in summary:
        print(f"  {c:<14}{s['total']:>6}{s['key']:>6}{s['typed']:>7}{s['days']:>6}")
    return 0


def cmd_shortcuts(args):
    """ショートカット（キーの割り当て）。list・export（shortcuts.toml の形で出す）・apply（ファイルを反映）・move（GNOME → win mode の拡張）。"""
    from .shortcuts import SHORTCUTS_FILE, accel_label, apply_shortcuts, bindings, export_shortcuts, mode_settings, move_to_mode
    act, path = args.action, args.file
    if act == "export":
        text = export_shortcuts()
        if path:
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
            print(tr("書き出しました: {0}（{1} 件）").format(path, text.count('[[shortcut]]')))
        else:
            print(text)
        return 0
    if act == "apply":
        changes = apply_shortcuts(path, dry_run=args.dry_run, prune=args.prune)
        for c in changes:
            print((tr("（反映しない）") if args.dry_run else "") + c)
        print(tr("{0}: {1} 件（ファイル: {2}）").format((tr('変更の予定') if args.dry_run else tr('変更')), len(changes), (path or SHORTCUTS_FILE)))
        return 0
    if act == "move":
        if mode_settings() is None:
            raise WinError(tr("win mode の拡張が入っていない（または古い）ので、移せません"))
        print(tr("移しました: {0} 件").format(move_to_mode()))
        return 0
    where = {"mode": "win mode", "gnome": "GNOME", "tap": "win mode"}
    for b in sorted(bindings(), key=lambda b: (b["command"], b["accel"])):
        print(f"{accel_label(b['accel']):28s} {where[b['store']]:9s} {b['command']}")
    return 0


def cmd_send(args):
    """前面の窓（-w で指定した窓）を、別のモニタへ送る。モニタの作業領域に対する位置と大きさの割合を保つ（最大化の窓は、最大化のまま）。"""
    wc = WindowCalls()
    cfg = load_config()
    monitors, logical = display_state()
    screens = [Screen(r, lm[4], lm[5][0][0]) for lm, r in sorted(((lm, logical_rect(lm, monitors)) for lm in logical),
                                                                  key=lambda t: (t[1][0], t[1][1]))]      # 左から右へ
    if len(screens) < 2:
        raise WinError(tr("モニタが 1 枚だけです"))
    wins = targets(wc, args.window)
    ent = begin(wc, "send")
    ent.add(wc, wins)                                                  # 動かす前の状態。実際に動かしたときだけ記録する
    moved = False
    for w in wins:
        d = wc.details(w["id"])
        x, y, rw, rh = d["x"], d["y"], d["width"], d["height"]
        cx, cy = x + rw / 2, y + rh / 2
        cur = next((k for k, s in enumerate(screens) if s.rect[0] <= cx < s.rect[0] + s.rect[2] and s.rect[1] <= cy < s.rect[1] + s.rect[3]),
                   min(range(len(screens)), key=lambda k: abs(screens[k].rect[0] + screens[k].rect[2] / 2 - cx)))
        t = args.target
        if t == "next":
            dst = (cur + 1) % len(screens)
        elif t == "prev":
            dst = (cur - 1) % len(screens)
        elif t == "primary":
            dst = next((k for k, s in enumerate(screens) if s.primary), 0)
        else:
            dst = next((k for k, s in enumerate(screens) if s.name == t), None)
            if dst is None:
                raise WinError(tr("モニタが見つかりません: {0}（使えるのは next・prev・primary・{1}）").format(t, tr('・').join(s.name for s in screens)))
        if dst == cur:
            print(tr("すでに {0} にあります").format(screens[dst].name))
            continue
        moved = True
        sx, sy, sw, sh = screens[cur].work_area(cfg)
        tx, ty, tw, th = screens[dst].work_area(cfg)
        maximized = bool(d.get("maximized_horizontally") and d.get("maximized_vertically"))
        if maximized:
            wc.simple("Unmaximize", w["id"])
            rect = (tx, ty, tw, th)
        else:
            rel = lambda v, o, size: min(max((v - o) / size, 0.0), 1.0)
            fw, fh = min(rw / sw, 1.0), min(rh / sh, 1.0)
            rx, ry = min(rel(x, sx, sw), 1.0 - fw), min(rel(y, sy, sh), 1.0 - fh)
            rect = (round(tx + rx * tw), round(ty + ry * th), round(fw * tw), round(fh * th))
        place_settled(wc, w["id"], rect)
        if maximized:
            wc.simple("Maximize", w["id"])
        else:
            ent.placed([(rect, w["id"])])                                  # 段の記録（送った先のモニタに置いた窓）
        wc.simple("Activate", w["id"])
        print(f"{describe(w)} → {screens[dst].name}")
    if moved:
        ent.commit()
    return 0


def cmd_redo(args):
    """元に戻した操作（win undo）を、やり直す。"""
    what, n, gone = redo_last(WindowCalls())
    print(tr("やり直しました: {0}（{1} 枚").format(what, n) + (tr("、閉じていた {0} 枚は戻せません").format(gone) if gone else "") + "）")
    return 0


def cmd_undo(args):
    """直前の操作（layout・place・here・group・set・send・min・max など）を元に戻す。win undo list で記録の一覧。"""
    wc = WindowCalls()
    if args.what == "list":
        rows = entries()
        if not rows:
            print(tr("元に戻せる操作はありません"))
        for k, e in enumerate(rows):
            print(tr("{0}{1}  {2}（{3} 枚）").format(('→ ' if k == 0 else '  '), time.strftime('%H:%M:%S', time.localtime(e['t'])), e['what'], len(e['windows'])))
        return 0
    what, n, gone = undo_last(wc)
    print(tr("元に戻しました: {0}（{1} 枚").format(what, n) + (tr("、閉じていた {0} 枚は戻せません").format(gone) if gone else "") + "）")
    return 0
