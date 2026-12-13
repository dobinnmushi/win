// モード中（pushModal の間）は、GNOME のカスタムショートカットが全部止まる。そのうち、修飾キーなしの 1 キー
// （変換・無変換など、日本語入力の切り替えに使うもの）だけは、モード中も効かせたい。
// 止められたキーは、そのまま入力欄などに届くので、ここで受け取り、利用者が設定した「カスタムショートカットの命令」を実行する。
// 設定の読み方: gsettings の media-keys の custom-keybindings（設定アプリの「キーボード → ショートカット」と同じ場所）。
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MEDIA = 'org.gnome.settings-daemon.plugins.media-keys';
const ITEM = `${MEDIA}.custom-keybinding`;

// 押されたキー（keysym）に、修飾キーなしで割り当てられたカスタムショートカットがあれば、その命令を実行して true を返す。
// 毎回の打鍵で読み直す（設定の読み取りだけで軽い）。モードに入るときに読んで持つと、設定を変えた直後に食い違うため。
export function runBareKeyShortcut(sym) {
    let name;
    try {
        name = Clutter.keyval_name(sym);
        if (!name) return false;
        const paths = new Gio.Settings({schema_id: MEDIA}).get_strv('custom-keybindings');
        for (const path of paths) {
            const s = Gio.Settings.new_with_path(ITEM, path);
            if (s.get_string('binding') !== name) continue;       // '<' を含む（修飾キーつき）の割り当ては一致しない
            const command = s.get_string('command');
            if (!command) return false;
            GLib.spawn_command_line_async(command);
            return true;
        }
    } catch (e) {
        console.error(`win-mode: 1 キーのショートカットを読めません（${name}）: ${e.message}`);
    }
    return false;
}
