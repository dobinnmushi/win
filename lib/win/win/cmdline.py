"""ウィンドウ操作モード（GNOME Shell の拡張 win-mode）の補助プロセス（win _cmdline）。拡張が常駐で起こす。

標準入力から 1 行 1 JSON の依頼を読み、標準出力へ 1 行 1 JSON で答える（どの答えにも、依頼の "id" を付ける）。
  {"op": "complete", "line": "入力中の行"}  → {"start": 最後の語の始まり, "cands": [{"ins", "label", "desc", "wid"?}], "sig": 書式 | null}
  {"op": "run", "line": "実行する行", "via"?: "key"} → {"kind": "done" | "show" | "error", "text": 出力か理由}（via: モードの外のキーから）
  {"op": "history"}                         → {"lines": [履歴（古い順）]}
  {"op": "stage", "key": 段の名前}           → {"ok": 真偽}（その段を最上段として記録する。窓を前面に出すのは拡張）
  {"op": "slots", "floating"?: [窓の ID]}    → いまの並び {"tiles", "extras", "focus", "base": {"name", "rect"}, "stages"}（tiles は段の最上段のタイル。extras は段の外の窓（棚）。stages は段の一覧）
  {"op": "monitors"}                        → {"monitors": [{"name", "rect", "primary"}]}（左から右の順）
  {"op": "monitor", "x": 左上の x, "y": 左上の y} → 以後の依頼の基準のモニタを固定する（x を省くと、前面の窓のいるモニタに従う）。答えは monitors と同じ
  {"op": "windows"}                         → {"windows": [{"id", "sel", "cls", "title", "focus", "min", "mon", "slot", "layer", "layers", "ord"}]}（前面に近い順）
  {"op": "layouts"}                         → {"layouts": [{"name", "expr", "n", "rects": [[x, y, w, h]…]}]}（基準のモニタの作業領域に当てはめた、タイルの位置。
                                              "area": [x, y, w, h] を添えると、その範囲に当てはめる。layout_expr も同じ）
  {"op": "save_preview"} / {"op": "group_members"} → セット保存の中身 / グループごとのメンバー
  {"op": "apps"}                            → {"apps": [{"name", "desc", "icon", "cmd"}]}（起動できるアプリ）
  {"op": "sets"} / {"op": "commands"} / {"op": "groups"} → 選択の一覧に出す行 [{"name", "desc"}]
候補は win prompt・win lsp と同じ suggest()、実行は win prompt と同じ prompt_execute() で、内容が食い違わない。
Python を起こす費用（約 0.3 秒）を、キー 1 回ごとに払わないために、常駐させる。
"""

import difflib
import json
import queue
import re
import shlex
import sys
import threading

from .appstate import extra_stacks, tile_stacks, window_places
from .common import WinError
from .dbus import WindowCalls, normal_windows, selector_for
from .ext import EXT, load_extensions
from .groups import load_groups
from .i18n import tr
from .layouts import compute_rects, resolve_layout
from .lsp import WinLsp
from . import placement
from .prompt import SUBCOMMANDS, load_history, prompt_execute, suggest
from .screen import _DEFAULT_SCREEN, all_screens, default_screen, find_screen, load_config, screen_at, use_screen
from .sets import set_summary
from .tilepick import app_commandline, list_apps
from .usage import record
from .store import describe_command, load_commands, load_sets, signature_parts


class CmdLine:
    def __init__(self):
        load_extensions()
        self.lsp = WinLsp()                       # 候補の材料（型・登録コマンド・セット・拡張の命令）を持つ
        self.wc = WindowCalls()
        self.win_ids = {}                         # 候補の挿入文字列 → 窓の ID（窓を指す候補の、画面でのプレビューに使う）
        self.monitor = None                       # 拡張が固定した基準のモニタの左上 (x, y)。None なら、前面の窓のいるモニタ
        self.deferred = None                      # いま実行した layout が後回しにした確かめ（job(cancel)）。答えたあとに走らせる

    def refresh_windows(self):
        try:
            ws = normal_windows(self.wc)
        except WinError:
            ws = []
        self.lsp.spec["windows"] = [{"sel": selector_for(w, ws), "cls": w.get("wm_class") or "",
                                     "title": (w.get("title") or "")[:60]} for w in reversed(ws)]
        self.win_ids = {shlex.quote(selector_for(w, ws)): w["id"] for w in ws}

    def complete(self, line):
        body = self.lsp.strip_win(line.lstrip())
        self.refresh_windows()
        cands = []
        for ins, desc in suggest(body, self.lsp.spec):
            word = ins.rstrip(" ")
            try:
                label = shlex.split(word)[0] if word.startswith(("'", '"')) else word        # 表示は引用符なし、挿入は引用符つき
            except (ValueError, IndexError):
                label = word
            c = {"ins": ins, "label": label, "desc": desc}
            if word in self.win_ids:
                c["wid"] = self.win_ids[word]
            cands.append(c)
        sp = signature_parts(body)
        sig = None if sp is None else {"cmd": sp["cmd"], "summary": sp["summary"], "active": sp["active"],
                                       "items": [list(t) for t in sp["items"]]}
        return {"start": line.rfind(" ") + 1, "cands": cands, "sig": sig}

    def run(self, line, via=None):
        """via == "key": モードの外のキーから（使用の記録に、キー経由として数える）。"""
        try:
            argv = shlex.split(line)
        except ValueError:
            argv = []
        argv = argv[1:] if argv and argv[0] == "win" else argv
        known = [c for c, _ in SUBCOMMANDS] + list(EXT) + ["slots"]
        if argv and argv[0] not in known:             # 知らない命令は、argparse の長い usage ではなく、近い命令を添えた 1 行にする
            near = difflib.get_close_matches(argv[0], known, n=3)
            return {"kind": "error", "text": tr("知らない命令です: {0}").format(argv[0]) + (tr("（近い命令: {0}）").format(" ".join(near)) if near else "")}
        if via == "key" and argv:
            record(argv[0], via="key")
        defer = bool(argv) and argv[0] == "layout"    # 打った layout だけ（セット・登録コマンドの中の layout は、続く配置と食い違わないよう、これまでどおり待つ）
        if defer:
            placement.DEFER_POST_CHECK = self._keep_deferred
        try:
            kind, text = prompt_execute(self.wc, line, settle=0)
        finally:
            placement.DEFER_POST_CHECK = None
        text = text or ""
        if kind == "error" and text.startswith("usage:"):           # 引数の誤り: usage の行は省き、理由の行だけ
            text = re.sub(r"^.*?error: ", "", text.strip().splitlines()[-1])
        return {"kind": kind, "text": text}

    def _keep_deferred(self, job):
        self.deferred = job

    # ---- 窓の並び・一覧 ----

    def slots(self, wc=None, screen=None, floating=()):
        """wc・screen を渡すと、それを使う（命令の実行中に、別のスレッドから答えるとき。基準のモニタの共有の値を書き換えない）。
        floating は win mode で Shift 付きの札で浮かせた窓（段の並びを重なり順に合わせるとき、数えない）。"""
        wc = wc or self.wc
        with wc.snapshot():
            screen = screen or default_screen()
            stacks = tile_stacks(wc, screen, floating)
            extras = extra_stacks(wc, stacks, screen)
            focus = next((w["id"] for w in normal_windows(wc) if w.get("focus")), None)
        pack = lambda sts: [{"index": st["index"], "rect": list(st["rect"]), "layers": [w["id"] for w in st["layers"]], "top": st["top"],
                             **({"empty": True} if st.get("empty") else {}), **({"shelf": True} if st.get("shelf") else {}),
                             **({"tile": list(st["tile"])} if st.get("tile") else {})} for st in sts]
        return {"tiles": pack(stacks), "extras": pack(extras), "focus": focus, "base": {"name": screen.name, "rect": list(screen.rect)},
                "stages": getattr(stacks, "stages", None)}

    def slots_during_run(self, floating=()):
        """命令（run）の実行中に頼まれた slots に、実行を待たずに答える。命令のほうとは別の D-Bus の窓口を使い、
        基準のモニタも共有の値（_DEFAULT_SCREEN）を使わず、ここで決める（実行中の命令の基準を変えないため）。"""
        if getattr(self, "_rwc", None) is None:
            self._rwc = WindowCalls()
        screen = None
        if self.monitor is not None:
            try:
                screen = screen_at(*self.monitor)
            except WinError:
                screen = None
        return self.slots(self._rwc, screen or find_screen(), [int(x) for x in floating or []])

    def monitors(self):
        return {"monitors": [{"name": s.name, "rect": list(s.rect), "primary": s.primary} for s in all_screens()]}

    def set_monitor(self, x, y):
        self.monitor = None if x is None else (x, y)
        return self.monitors()

    def windows(self):
        with self.wc.snapshot():
            ws = normal_windows(self.wc)
            places = window_places(self.wc, all_screens())
            ords = {}
            for w in sorted(ws, key=lambda w: w["id"]):                    # 同じクラスの窓の通し番号（ID の昇順。窓が閉じない限り変わらない）
                ords[w["id"]] = sum(1 for x in ws if x.get("wm_class") == w.get("wm_class") and x["id"] <= w["id"])
            same = {c: sum(1 for x in ws if x.get("wm_class") == c) for c in {w.get("wm_class") for w in ws}}
            out = []
            for w in reversed(ws):
                d = self.wc.details(w["id"])
                pl = places.get(w["id"], {})
                out.append({"id": w["id"], "sel": selector_for(w, ws), "cls": w.get("wm_class") or "", "title": (w.get("title") or "")[:80],
                            "focus": bool(w.get("focus")), "min": bool(d.get("minimized")), "mon": pl.get("mon"), "slot": pl.get("slot"),
                            "layer": pl.get("layer", 0), "layers": pl.get("layers", 0), "ord": ords[w["id"]] if same[w.get("wm_class")] > 1 else 0})
        return {"windows": out}

    def layouts(self, area=None):
        cfg = load_config()
        area = tuple(area) if area else default_screen().work_area(cfg)
        items = []
        for name, expr in cfg["layouts"].items():
            try:
                rects = compute_rects(expr, area, cfg["gap"])
            except WinError:
                continue
            items.append({"name": name, "expr": expr, "n": len(rects), "rects": [list(r) for r in rects]})
        return {"layouts": items, "area": list(area)}

    def layout_expr(self, expr, area=None):
        """打たれた型の名前・式を、基準のモニタの作業領域（area があれば、その範囲）に当てはめる。読めない式は {"error"}。"""
        cfg = load_config()
        try:
            rects = compute_rects(resolve_layout(cfg, expr), tuple(area) if area else default_screen().work_area(cfg), cfg["gap"])
        except WinError as e:
            return {"error": str(e)}
        return {"name": expr, "expr": resolve_layout(cfg, expr), "n": len(rects), "rects": [list(r) for r in rects]}

    def sets(self):
        return {"items": [{"name": n, "desc": set_summary(c)} for n, c in load_sets().items()]}

    def commands(self):
        return {"items": [{"name": n, "desc": describe_command(c)} for n, c in load_commands().items()]}

    def groups(self):
        out = []
        for name, g in load_groups(self.wc).items():
            out.append({"name": name, "desc": tr("{0} 枚: ").format(len(g["members"])) + " ".join(m.get("cls", "") for m in g["members"])})
        return {"items": out}

    def save_preview(self):
        """win save が保存する中身（書き込まずに）。保存の前に見せる。"""
        from .appstate import arrangement_lines
        lines, notes, count = arrangement_lines(self.wc, ())
        return {"lines": lines, "notes": notes, "count": count, "existing": list(load_sets())}

    def group_members(self):
        ws = normal_windows(self.wc)
        byid = {w["id"]: w for w in ws}
        out = []
        for name, g in load_groups(self.wc).items():
            out.append({"name": name, "members": [
                {"id": m["id"], "sel": selector_for(byid[m["id"]], ws), "cls": m.get("cls", ""), "title": (byid[m["id"]].get("title") or "")[:60]}
                for m in g["members"] if m["id"] in byid]})
        return {"groups": out}

    def apps(self):
        """起動できるアプリ（名前順）。cmd は、窓の指定に使う `!コマンド` の中身。"""
        import shlex as _sh
        from gi.repository import Gio
        out = []
        for a in list_apps():
            info = Gio.DesktopAppInfo.new(a["id"])
            cmd = app_commandline(info) if info else ""
            if cmd:
                out.append({"name": a["name"], "desc": a["desc"], "icon": a["icon"], "cmd": cmd, "aliases": a.get("aliases", [])})
        return {"apps": out}

    def handle(self, req):
        _DEFAULT_SCREEN[0] = None                 # 基準のモニタは、依頼ごとに決め直す（常駐なので、前の依頼のものを引きずらない）
        if self.monitor is not None:              # 拡張が固定していれば、それ（型の配置・保存・セットの適用も、そのモニタを基準にする）
            try:
                use_screen(screen_at(*self.monitor))
            except WinError:
                self.monitor = None
        op = req.get("op")
        if op == "monitor":
            return self.set_monitor(req.get("x"), req.get("y"))
        if op == "complete":
            return self.complete(req.get("line", ""))
        if op == "run":
            return self.run(req.get("line", ""), req.get("via"))
        if op == "layout_expr":
            return self.layout_expr(req.get("expr", ""), req.get("area"))
        if op == "history":
            return {"lines": load_history()}
        if op == "stage":                         # 段の切り替え（win mode の z の一覧の Enter）: 段 key を最上段として記録する
            from . import stagerec
            return {"ok": bool(stagerec.raise_stage(str(req.get("key", ""))))}
        if op == "layouts" and req.get("area"):    # visual mode で選んだ範囲に当てはめた位置
            return self.layouts(req.get("area"))
        if op == "closeprompt":                   # d で閉じようとした窓が出した確認を読む（win mode が、選べる一覧にする）
            from . import closeprompt             # 別のプロセスで、上限つきで（アプリ側で止まっても、ほかの依頼を待たせない）
            res = closeprompt.run_isolated({"op": "find", "pid": req.get("pid"), "title": req.get("title")})
            return {"prompt": (res or {}).get("prompt")}
        if op == "closepress":                    # 読んだ確認のボタンを押す（読み直して、名前が同じときだけ）
            from . import closeprompt
            res = closeprompt.run_isolated({"op": "press", "pid": req.get("pid"), "title": req.get("title"),
                                            "index": req.get("index", -1), "label": req.get("label", "")})
            return {"ok": bool((res or {}).get("ok"))}
        if op == "slots":
            return self.slots(floating=[int(x) for x in req.get("floating") or []])
        if op in ("monitors", "windows", "layouts", "sets", "commands", "groups", "apps", "save_preview", "group_members"):
            return getattr(self, op)()
        return {"error": f"知らない依頼です: {op}"}


# 命令（run）の実行中でも、待たずに答える依頼。拡張は、命令の実行中に窓が動いて落ち着くたびに slots を頼んで描き直す
# （窓を置き終えてからの確かめの待ち・起動した窓の見張りが終わるのを待たずに、画面の枠が窓に付いていく）。
READ_DURING_RUN = ("slots",)
ANSWER_ASIDE = ("closeprompt", "closepress")   # これが待ち行列にある・処理中の間も、READ_DURING_RUN は待たずに答える（アプリの応答しだいで数秒かかる）


# 窓を動かさない命令。これ以外の命令（知らない語・拡張の命令も）は、layout が後回しにした確かめを止めてから実行する
# （確かめが、直後の命令で動かした窓を、layout の枠へ戻さないように）。
KEEPS_POSITIONS = frozenset(("list", "slots", "layouts", "focus", "nav", "stats", "help", "desktop", "pick", "config", "shortcuts", "lsp"))


def moves_windows(line):
    try:
        argv = shlex.split(line)
    except ValueError:
        return True
    argv = argv[1:] if argv and argv[0] == "win" else argv
    return bool(argv) and argv[0] not in KEEPS_POSITIONS


def run_cmdline():
    sys.argv = sys.argv[:1]                   # cli.main は sys.argv の先頭を見て _cmdline などへ振り分けるので、命令を中で実行するとき入れ子にならないよう外す
    cl = CmdLine()
    out = sys.stdout                          # 命令の実行中は sys.stdout が出力の取り込みに差し替わるので、答えはここへ書く
    wlock = threading.Lock()
    jobs = queue.Queue()                      # 依頼は、これまでどおり 1 つずつ、来た順に処理する（別のスレッドで）
    running = threading.Event()               # いま run を実行中か
    aside = [0]                               # 待ち行列に入れてから、まだ終わっていない ANSWER_ASIDE の依頼の数
    aside_lock = threading.Lock()

    def answer(req, fn):
        try:
            res = fn()
        except Exception as e:                    # 1 つの依頼の失敗で止まらない
            res = {"error": f"{type(e).__name__}: {e}"}
        res["id"] = req.get("id")
        with wlock:
            out.write(json.dumps(res, ensure_ascii=False) + "\n")
            out.flush()

    checking = [None, None]                   # 後回しにした確かめ: [スレッド, 止める合図]

    def stop_checking():
        th, cancel = checking
        if th is not None:
            cancel.set()
            th.join()
            checking[:] = [None, None]

    def start_checking(job):
        def body():
            try:
                job(cancel)
            except Exception:                         # 確かめの失敗（窓が閉じたなど）は、知らせる先がないので捨てる
                pass
        cancel = threading.Event()
        th = threading.Thread(target=body, daemon=True)
        checking[:] = [th, cancel]
        th.start()

    def worker():
        while True:
            req = jobs.get()
            if req is None:
                th = checking[0]
                if th is not None:
                    th.join()                     # 終わる前に、残りの確かめは最後まで行う
                return
            if req.get("op") == "run":
                if moves_windows(req.get("line", "")):
                    stop_checking()
                running.set()
            try:
                answer(req, lambda: cl.handle(req))
            finally:
                running.clear()
                if req.get("op") in ANSWER_ASIDE:
                    with aside_lock:
                        aside[0] -= 1
                if cl.deferred is not None:
                    job, cl.deferred = cl.deferred, None
                    start_checking(job)

    th = threading.Thread(target=worker, daemon=True)
    th.start()
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
        except ValueError as e:
            answer({}, lambda e=e: {"error": f"{type(e).__name__}: {e}"})
            continue
        if not isinstance(req, dict):
            answer({}, lambda: {"error": "依頼は JSON のオブジェクトにしてください"})
            continue
        if req.get("op") in READ_DURING_RUN and (running.is_set() or aside[0] > 0):
            answer(req, lambda req=req: cl.slots_during_run(req.get("floating")))
        else:
            if req.get("op") in ANSWER_ASIDE:     # 入れた時点から数える（処理が始まる前に届いた slots も待たせない）
                with aside_lock:
                    aside[0] += 1
            jobs.put(req)
    jobs.put(None)
    th.join()
    return 0
