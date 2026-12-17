#!/bin/bash
# win-mode を、画面なしの GNOME Shell（本番とは別のセッション・設定・実行用ディレクトリ）で動かし、Super 単押しから撮影・Esc までを試す。
# 使い方: tests/winmode/run.sh <作業ディレクトリ>   結果: <作業>/out.txt・shot.png・shell.log
# 本番の設定を壊さないための決まり: 隔離する環境変数は、セッションバス（dbus-run-session）を起こす「前」に決める。
# バスを起こしたあとに XDG_CONFIG_HOME を切り替えると、バスが起こす設定の保存サービス（dconf）は本番の設定に書いてしまう（2026-12-02 に起きた）。
set -u
if [ -z "${WINMODE_ISOLATED:-}" ]; then
    [ -n "${1:-}" ] || { echo "使い方: $0 <作業ディレクトリ>" >&2; exit 2; }
    W0=$(realpath "$1")
    RUN0=$(mktemp -d "${TMPDIR:-/tmp}/wr.XXXX"); chmod 700 "$RUN0"        # Wayland のソケットのパスは 108 バイトまでなので、短い場所に置く
    rm -rf "$W0/data" "$W0/cfg" "$W0/state"; mkdir -p "$W0/data" "$W0/cfg" "$W0/state"             # 前回の設定や、エディタの下書きを持ち越さない
    export XDG_CONFIG_HOME=$W0/cfg XDG_DATA_HOME=$W0/data XDG_STATE_HOME=$W0/state XDG_RUNTIME_DIR=$RUN0
    # win 自身の設定の置き場所も隔離する（これらは XDG ではなく ~/.config/win を既定にしているので、環境変数で差し替える）。
    # 隔離しないと、試験の save・group などが、本番の sets.toml などを書き換えてしまう（2026-12-02 に起きた）
    export WIN_COMMANDS=$W0/cfg/win/commands.toml WIN_SETS=$W0/cfg/win/sets.toml WIN_EXT=$W0/cfg/win/ext WIN_GROUPS=$W0/state/win/groups.json WIN_UNDO=$W0/state/win/undo.json WIN_USAGE=$W0/state/win/usage.log WIN_APPS=$W0/cfg/win/apps.toml WIN_ALIASES=$W0/cfg/win/aliases.toml
    mkdir -p "$W0/cfg/win" "$W0/state/win"
    export GSETTINGS_BACKEND=keyfile WINMODE_ISOLATED=1 WINMODE_RUN_DIR=$RUN0
    export WIN_WINMODE_DIR=$(cd "$(dirname "$0")/../.." && pwd)/extension/win-mode@local      # 設定アプリが読む拡張のスキーマも、作業中の版にする（既定は本番の導入先）
    [ "${WINMODE_ISOLATED:-}" = 1 ] || { echo "内部エラー: 隔離の印が立っていません" >&2; exit 4; }       # 再実行が繰り返されないようにする
    dbus-run-session -- "$0" "$@"
    rc=$?; rm -rf "$RUN0"; exit $rc
fi
# ここから先は、隔離したバスの中。本番の設定を指していたら、何もせず止める
[ -n "${WIN_SETS:-}" ] && case "$WIN_SETS" in "$HOME"/.config/*|"$HOME"/projects/win-config/*) echo "WIN_SETS が本番の場所です。止めます" >&2; exit 3;; esac
case "$XDG_CONFIG_HOME:$XDG_STATE_HOME" in "$HOME"/.config*|*:"$HOME"/.local/state*|:*|*:) echo "隔離されていないので止めます（XDG_CONFIG_HOME=$XDG_CONFIG_HOME）" >&2; exit 3;; esac
[ "$GSETTINGS_BACKEND" = keyfile ] || { echo "GSETTINGS_BACKEND が keyfile ではないので止めます" >&2; exit 3; }
W=$(realpath "$1"); HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd); RUN=$XDG_RUNTIME_DIR
mkdir -p "$W/data/gnome-shell/extensions"
glib-compile-schemas "$ROOT/extension/win-mode@local/schemas"         # 作業中のスキーマで試す（コンパイル済みのファイルは git に入れていないので、古いまま残る）
if [ -n "${WINMODE_TEST_USERKEYS:-}" ]; then mkdir -p "$XDG_CONFIG_HOME/win"; printf "%s\n" "$WINMODE_TEST_USERKEYS" > "$XDG_CONFIG_HOME/win/keys"; fi      # 利用者のキー設定（~/.config/win/keys）の試験
W=$(realpath "$1"); HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
for e in "$ROOT/extension/win-mode@local" "$ROOT/extension/win-helper@local" "$HERE/winmode-test@local" "$HOME/.local/share/gnome-shell/extensions/window-calls@domandoman.xyz"; do
    ln -sfn "$e" "$W/data/gnome-shell/extensions/$(basename "$e")"
done
rm -f "$W/out.txt" "$W/shot.png"; : > "$W/out.txt"
export WINMODE_TEST_OUT=$W/out.txt WINMODE_TEST_SHOT=$W/shot.png
# 設定は keyfile（ファイル）に置く（dconf のサービスを使わない）
mkdir -p "$XDG_CONFIG_HOME/glib-2.0/settings"
cat > "$XDG_CONFIG_HOME/glib-2.0/settings/keyfile" <<KEYS
[org/gnome/shell]
enabled-extensions=['window-calls@domandoman.xyz', 'win-helper@local', 'win-mode@local', 'winmode-test@local']

[org/gnome/shell/extensions/win-mode]
takeover-super=${WINMODE_TEST_TAKEOVER:-true}
shortcuts=${WINMODE_TEST_SHORTCUTS:-[('<Super><Alt>m', 'win mode'), ('<Super>i', 'win mode :'), ('<Super>j', 'win nav next'), ('<Super>k', 'win nav prev')]}
KEYS
# WINMODE_TEST_BAREKEY=1: 変換・無変換のカスタムショートカット（本番と同じ作り）を隔離した設定に入れる。押すと $W/bare.log に 1 行足す（モード中も効くかの試験）
if [ -n "${WINMODE_TEST_BAREKEY:-}" ]; then
    printf '#!/bin/sh\necho "$1" >> "%s"\n' "$W/bare.log" > "$W/bare.sh"; chmod +x "$W/bare.sh"; : > "$W/bare.log"
    CK=/org/gnome/settings-daemon/plugins/media-keys
    cat >> "$XDG_CONFIG_HOME/glib-2.0/settings/keyfile" <<KEYS2
[${CK#/}]
custom-keybindings=['$CK/custom-keybindings/custom0/', '$CK/custom-keybindings/custom1/']

[${CK#/}/custom-keybindings/custom0]
name='henkan'
binding='Henkan'
command='$W/bare.sh on'

[${CK#/}/custom-keybindings/custom1]
name='muhenkan'
binding='Muhenkan'
command='$W/bare.sh off'
KEYS2
fi
# WINMODE_TEST_KEYFILE_EXTRA: 隔離した設定に足す keyfile の断片（本番の GNOME のショートカットの写しなど）
[ -n "${WINMODE_TEST_KEYFILE_EXTRA:-}" ] && cat "$WINMODE_TEST_KEYFILE_EXTRA" >> "$XDG_CONFIG_HOME/glib-2.0/settings/keyfile"
# WINMODE_TEST_WINCFG: win の設定（commands.toml・sets.toml）の写しを、隔離した場所へ入れる元のディレクトリ（読むだけ）
if [ -n "${WINMODE_TEST_WINCFG:-}" ]; then cp "$WINMODE_TEST_WINCFG"/commands.toml "$WINMODE_TEST_WINCFG"/sets.toml "$XDG_CONFIG_HOME/win/" 2>/dev/null; fi
# モニタの数（WINMODE_TEST_MONITORS。既定 1）。並べると、2 枚目は x=1600 から
MONS=; for _ in $(seq 1 ${WINMODE_TEST_MONITORS:-1}); do MONS="$MONS --virtual-monitor 1600x900"; done
gnome-shell --headless --wayland --no-x11 --wayland-display=wayland-winmode $MONS > "$W/shell.log" 2>&1 &
SP=$!
for i in $(seq 1 40); do [ -S "$XDG_RUNTIME_DIR/wayland-winmode" ] && break; sleep 0.5; done
sleep 4
{ gnome-extensions list --enabled; gnome-extensions info win-mode@local | grep -E "状態|エラー"; } > "$W/enabled.txt" 2>&1
PIDS=""
N=${WINMODE_TEST_WINDOWS:-3}
for i in $(seq 1 $N); do
    WAYLAND_DISPLAY=wayland-winmode GDK_BACKEND=wayland gnome-text-editor --new-window >/dev/null 2>&1 & PIDS="$PIDS $!"
    sleep 1.5
done
# 窓を並べ直す（Window Calls の D-Bus で動かす）。stack: 全部同じ位置（重なり）／ grid: 2×2 ／ overlap: 部分的に重なる
mv() { gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Extensions/Windows \
        --method org.gnome.Shell.Extensions.Windows.$1 $2 $3 $4 >/dev/null 2>&1; }
sleep 1
k=0
for id in $(win list | awk 'NR>1 {print $1}'); do
    if [ "${WINMODE_TEST_SCENE:-stack}" = overlap ]; then       # 部分的に重なる（並べ直して見せる表示の試験）
        mv Move $id $(( ${WINMODE_TEST_XOFF:-0} + 80 + k * 260 )) $(( 100 + k * 70 )); mv Resize $id 700 450
    elif [ "${WINMODE_TEST_SCENE:-stack}" = grid ]; then
        mv Move $id $(( ${WINMODE_TEST_XOFF:-0} + (k % 2) * 800 )) $(( 40 + (k / 2) * 430 )); mv Resize $id 780 400
    else
        mv Move $id 300 150; mv Resize $id 700 450
    fi
    k=$((k + 1))
done
win slots > "$W/slots.json" 2>&1
# WINMODE_TEST_APP: 窓を並べたあとに、この命令を裏で起こす（設定アプリなど。並べ直しの対象にしない。出力は $W/app.log。終わりに止める）
if [ -n "${WINMODE_TEST_APP:-}" ]; then
    WAYLAND_DISPLAY=wayland-winmode GDK_BACKEND=wayland sh -c "exec $WINMODE_TEST_APP" > "$W/app.log" 2>&1 & PIDS="$PIDS $!"
fi
# WINMODE_TEST_CMD: 窓を並べたあとに、この命令を実行して、出力と実行後の窓の一覧を $W/cmd.txt に残す（起動した窓の配置などの試験）
if [ -n "${WINMODE_TEST_CMD:-}" ]; then
    { echo "\$ $WINMODE_TEST_CMD"; ( export WAYLAND_DISPLAY=wayland-winmode GDK_BACKEND=wayland; time eval "$WINMODE_TEST_CMD" ) 2>&1; sleep 2; win list; } > "$W/cmd.txt" 2>&1
fi
sleep ${WINMODE_TEST_WAIT:-14}
kill $PIDS $SP 2>/dev/null; wait $SP 2>/dev/null
