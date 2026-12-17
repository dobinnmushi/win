#!/usr/bin/env python3
"""アプリの通称（aliases.toml）の単体試験: 読み書き・アプリの一覧への付与・! での検索。窓も D-Bus も使わない。
設定とアプリの置き場所は、一時ディレクトリに差し替える（本番の ~/.config/win は触らない）。"""
import os
import sys
import tempfile

TMP = tempfile.mkdtemp()
os.environ["WIN_ALIASES"] = os.path.join(TMP, "cfg", "aliases.toml")
os.environ["XDG_DATA_HOME"] = os.path.join(TMP, "data")
os.environ["XDG_DATA_DIRS"] = os.path.join(TMP, "none")          # 本番のアプリは読まない
APPDIR = os.path.join(TMP, "data", "applications")
os.makedirs(APPDIR)
with open(os.path.join(APPDIR, "floorp-test.desktop"), "w", encoding="utf-8") as f:
    f.write("[Desktop Entry]\nType=Application\nName=音律譜\nComment=音律譜\nExec=/usr/bin/true --start-ssb x\n")
with open(os.path.join(APPDIR, "calc.desktop"), "w", encoding="utf-8") as f:
    f.write("[Desktop Entry]\nType=Application\nName=Calculator\nComment=電卓\nExec=/usr/bin/true\n")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "lib", "win"))
from win import store                                   # noqa: E402
from win.tilepick import list_apps, tile_candidates     # noqa: E402

fails = 0


def check(label, got, want):
    global fails
    ok = got == want
    fails += not ok
    print(f"{'OK ' if ok else 'NG '} {label}: {got!r}" + ("" if ok else f"（期待 {want!r}）"))


check("ファイルがなければ空", store.load_aliases(), {})
check("区切り（, と 、）", store.split_aliases(" onritsufu、onri , 音律 ,"), ["onritsufu", "onri", "音律"])
store.save_aliases({"floorp-test.desktop": ["onritsufu", "onri"], "empty.desktop": []})
check("保存して読み戻す（空は書かない）", store.load_aliases(), {"floorp-test.desktop": ["onritsufu", "onri"]})
with open(os.environ["WIN_ALIASES"], "a", encoding="utf-8") as f:
    f.write('"calc.desktop" = "keisan"\n')
check("文字列 1 つでも読める", store.load_aliases().get("calc.desktop"), ["keisan"])

apps = {a["id"]: a for a in list_apps()}
check("一覧に通称が付く", apps["floorp-test.desktop"]["aliases"], ["onritsufu", "onri"])
mode, rows = tile_candidates("!onri", [], list(apps.values()))
check("! で通称から探せる", [r["title"] for r in rows][:1], ["音律譜"])
check("2 行目に通称を添える", rows[0]["sub"], "onritsufu / onri · 音律譜")
mode, rows = tile_candidates("!calcu", [], list(apps.values()))
check("名前での検索は今までどおり", [r["title"] for r in rows][:1], ["Calculator"])

with open(os.environ["WIN_ALIASES"], "w", encoding="utf-8") as f:
    f.write("[alias\n")
check("通称のファイルが壊れていても、一覧は出る", sorted(a["name"] for a in list_apps()), ["Calculator", "音律譜"])
print(f"失敗 {fails}")
sys.exit(1 if fails else 0)
