"""閉じようとした窓が出した確認（未保存の変更など）を、アクセシビリティ（AT-SPI）で読み、選んだボタンを押す。

win mode の d で窓を閉じようとして、窓が閉じずに確認を出したとき、拡張が helper（win _cmdline）に頼む:
  find(pid, title)  確認の見出し・本文とボタンを読む。見つからなければ None（拡張は、確認の画面へ移るだけにする）
  press(pid, index, label)  find で読んだボタンを押す。読んだときと名前が違えば押さない

探すもの（窓を出したプロセス pid のアプリの中だけ）:
  - 役割が dialog・alert のもの（libadwaita の AdwAlertDialog のように、窓の中に出る確認も含む）
  - 別の窓として出た確認（GTK4 では役割が frame）は、Shell が知っている確認の窓の題名 title と同じ名前の最上位のもの
  本体の窓そのもの（道具ボタンが並ぶ）は、確認と取り違えないよう選ばない。

AT-SPI の 1 回の問い合わせは TIMEOUT_MS で打ち切り、全体も DEADLINE 秒・MAX_NODES 個までしか見ない（応答しないアプリで止まらないように）。
"""

import time

MAX_NODES = 4000
DEADLINE = 2.5            # 秒
TIMEOUT_MS = 800
TEXT_LIMIT = 400

_last = {"pid": None, "buttons": []}       # 最後に読んだ確認のボタン（press で、同じものかを確かめて押す）


def _atspi():
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
    try:
        Atspi.set_timeout(TIMEOUT_MS, -1)
    except Exception:          # 古い libatspi には無い
        pass
    return Atspi


def _children(acc):
    try:
        n = acc.get_child_count()
    except Exception:
        return []
    out = []
    for i in range(n):
        try:
            c = acc.get_child_at_index(i)
        except Exception:
            c = None
        if c is not None:
            out.append(c)
    return out


def _showing(Atspi, acc):
    try:
        return acc.get_state_set().contains(Atspi.StateType.SHOWING)
    except Exception:
        return False


def _enabled(Atspi, acc):
    try:
        st = acc.get_state_set()
        return st.contains(Atspi.StateType.SENSITIVE) or st.contains(Atspi.StateType.ENABLED)
    except Exception:
        return False


def _walk(Atspi, top, limit):
    """top の下の、見えているものを先頭から順に（top を含む）。limit = [残りの個数, 打ち切りの時刻]。"""
    stack = [top]
    while stack:
        if limit[0] <= 0 or time.monotonic() > limit[1]:
            return
        acc = stack.pop()
        limit[0] -= 1
        yield acc
        stack.extend(reversed([c for c in _children(acc) if _showing(Atspi, c)]))


def _role(acc):
    try:
        return acc.get_role()
    except Exception:
        return None


def _name(acc):
    try:
        return (acc.get_name() or "").strip()
    except Exception:
        return ""


def _text_of(Atspi, acc):
    """見出し・本文の文字。名前がなければ Text の中身。"""
    s = _name(acc)
    if s:
        return s
    try:
        t = acc.get_text_iface()
        if t is not None:
            return (t.get_text(0, min(t.get_character_count(), TEXT_LIMIT)) or "").strip()
    except Exception:
        pass
    return ""


def _press_action(acc):
    """押す動作の (Action, 添字)。click・press・activate の順に探し、なければ先頭。"""
    try:
        act = acc.get_action_iface()
    except Exception:
        act = None
    if act is None:
        return None
    try:
        names = [(act.get_action_name(k) or "").lower() for k in range(act.get_n_actions())]
    except Exception:
        return None
    if not names:
        return None
    for want in ("click", "press", "activate"):
        if want in names:
            return act, names.index(want)
    return act, 0


def _read(Atspi, box, limit):
    """確認の入れ物 box から、本文の文字とボタンを読む。"""
    R = Atspi.Role
    text_roles = {R.LABEL, R.HEADING, R.STATIC, R.PARAGRAPH, R.TEXT}
    texts, buttons = [], []
    for acc in _walk(Atspi, box, limit):
        role = _role(acc)
        if role == R.PUSH_BUTTON:
            label = _name(acc)
            if label and _enabled(Atspi, acc) and _press_action(acc):
                buttons.append((label, acc))
        elif role in text_roles and acc is not box:
            if role == R.TEXT:
                try:
                    if acc.get_state_set().contains(Atspi.StateType.EDITABLE):
                        continue
                except Exception:
                    continue
            s = _text_of(Atspi, acc)
            if s and s != _name(box) and s not in texts and s not in [b[0] for b in buttons]:     # 確認の窓の題名（題名の行の文字）は除く
                texts.append(s)
    return texts, buttons


def find(pid, title=None):
    """窓を出したプロセス pid の、いま出ている確認。{"title", "text", "buttons": [名前…]} か None。"""
    _last["pid"], _last["buttons"] = None, []
    try:
        Atspi = _atspi()
        desk = Atspi.get_desktop(0)
    except Exception:
        return None
    limit = [MAX_NODES, time.monotonic() + DEADLINE]
    R = Atspi.Role
    boxes = []
    for app in _children(desk):
        try:
            if app.get_process_id() != pid:
                continue
        except Exception:
            continue
        for top in _children(app):
            if title and _name(top) == title.strip() and _showing(Atspi, top):
                boxes.append(top)                         # 別の窓として出た確認
                continue
            for acc in _walk(Atspi, top, limit):
                if _role(acc) in (R.DIALOG, R.ALERT):
                    boxes.append(acc)
    for box in boxes:
        texts, buttons = _read(Atspi, box, [MAX_NODES, time.monotonic() + DEADLINE])
        if buttons:
            _last["pid"], _last["buttons"] = pid, buttons
            text = "\n".join(texts)
            if len(text) > TEXT_LIMIT:
                text = text[:TEXT_LIMIT] + "…"
            return {"title": _name(box), "text": text, "buttons": [b[0] for b in buttons]}
    return None


def press(pid, index, label):
    """find で読んだ index 番目のボタンを押す。名前が読んだときと同じで、まだ見えているときだけ。押せたら True。"""
    bs = _last["buttons"]
    if _last["pid"] != pid or not (0 <= index < len(bs)) or bs[index][0] != label:
        return False
    try:
        Atspi = _atspi()
    except Exception:
        return False
    acc = bs[index][1]
    if _name(acc) != label or not _showing(Atspi, acc):
        return False
    pa = _press_action(acc)
    if not pa:
        return False
    try:
        ok = bool(pa[0].do_action(pa[1]))
    except Exception:
        return False
    _last["pid"], _last["buttons"] = None, []
    return ok
