#!/bin/sh
# win の GNOME Shell 拡張を導入する（ルートの install.sh --extension からも呼ばれる）。
#   install.sh [win-helper|win-mode|all]   省くと win-helper（デスクトップの取得・切り替えの D-Bus）だけ。
#   win-mode は、Super の単押しで入るウィンドウ操作モード（docs/win-mode-design.md）。導入しても、有効にするまでは何も変わらない。
# 導入後、再ログインして読み込ませ（Wayland では再起動の代わりに必要）、gnome-extensions enable <名前> で有効にする。
# 取り消し: gnome-extensions disable <名前>（無効にするだけなら、元の動作に戻る）。
set -e
here="$(cd "$(dirname "$0")" && pwd)"
install_one() {
    name="$1"
    dst="$HOME/.local/share/gnome-shell/extensions/$name@local"
    mkdir -p "$dst"
    cp -r "$here/$name@local/." "$dst/"
    [ -d "$dst/schemas" ] && glib-compile-schemas "$dst/schemas"
    echo "導入しました: $dst"
    echo "  有効にする: gnome-extensions enable $name@local   （再ログイン後。取り消し: gnome-extensions disable $name@local）"
}
case "${1:-win-helper}" in
    win-helper) install_one win-helper ;;
    win-mode)   install_one win-mode ;;
    all)        install_one win-helper; install_one win-mode ;;
    *) echo "使い方: $0 [win-helper|win-mode|all]" >&2; exit 2 ;;
esac
