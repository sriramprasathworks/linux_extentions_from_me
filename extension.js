import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const APP_BUS_NAME = 'org.sriram.ChatGPTChatbox';
const APP_OBJ_PATH = '/org/sriram/ChatGPTChatbox';
const APP_IFACE    = 'org.freedesktop.Application';
const WM_CLASS     = 'chatgpt-mini-chatbox';

const ChatboxButton = GObject.registerClass(
    class ChatboxButton extends PanelMenu.Button {
        _init(iconPath, onPrimaryClick) {
            // dontCreateMenu = true -> clicking directly opens chatbox, no options dropdown
            super._init(0.0, 'ChatGPT', true);
            this._onPrimaryClick = onPrimaryClick;

            const box = new St.BoxLayout({
                style_class: 'cb-panel-box',
                y_align: Clutter.ActorAlign.CENTER,
            });

            this._icon = new St.Icon({
                gicon: Gio.icon_new_for_string(iconPath),
                style_class: 'system-status-icon cb-icon',
            });
            box.add_child(this._icon);

            this.add_child(box);

            // Replace default PanelMenu click gesture (GNOME 49/50) with direct toggle
            if (this._clickGesture)
                this.remove_action(this._clickGesture);

            if (Clutter.ClickGesture) {
                this._toggleAction = new Clutter.ClickGesture({
                    required_button: Clutter.BUTTON_PRIMARY,
                });
                this._toggleAction.connect('recognize', () => this._onPrimaryClick?.());
            } else {
                this._toggleAction = new Clutter.ClickAction();
                this._toggleAction.connect('clicked', () => this._onPrimaryClick?.());
            }
            this.add_action(this._toggleAction);
        }

        setActiveStyle(active) {
            if (active)
                this._icon.add_style_class_name('cb-active-dot');
            else
                this._icon.remove_style_class_name('cb-active-dot');
        }
    });

export default class ChatboxExtension extends Extension {
    enable() {
        this._win = null;
        this._winSignals = [];
        this._posIdleId = 0;
        this._snapping = false;
        this._openedAtUs = 0;
        this._lastHideUs = 0;
        this._proc = null;
        this._procPid = 0;
        this._cancellable = new Gio.Cancellable();

        const iconPath = GLib.build_filenamev([this.path, 'icons', 'chatgpt-symbolic.svg']);
        this._button = new ChatboxButton(iconPath, () => this._toggleChatbox());

        // Place on the left side of the top bar (no popup menu/options)
        Main.panel.addToStatusArea(this.uuid, this._button, 2, 'left');

        this._winCreatedId = global.display.connect('window-created', (_disp, win) => {
            this._maybeAttachWindow(win);
        });
        this._focusWinId = global.display.connect('notify::focus-window', () => {
            this._onFocusWindowChanged();
        });
        this._stageCaptureId = global.stage.connect('captured-event', (_stage, event) => {
            return this._onStageCapturedEvent(event);
        });

        for (const actor of global.get_window_actors()) {
            const win = actor.meta_window;
            if (win) this._maybeAttachWindow(win);
        }
    }

    disable() {
        if (this._winCreatedId) {
            global.display.disconnect(this._winCreatedId);
            this._winCreatedId = 0;
        }
        if (this._focusWinId) {
            global.display.disconnect(this._focusWinId);
            this._focusWinId = 0;
        }
        if (this._stageCaptureId) {
            global.stage.disconnect(this._stageCaptureId);
            this._stageCaptureId = 0;
        }
        this._cancellable?.cancel();
        this._cancellable = null;
        this._detachWindow();
        this._button?.destroy();
        this._button = null;
        this._proc = null;
        this._procPid = 0;
    }

    // ── Static window locking directly beneath the panel button ───────────────

    _matchesChatbox(win) {
        if (!win || win.get_transient_for()) return false;
        const wmClass = (win.get_wm_class() ?? '').toLowerCase();
        const wmInst = (win.get_wm_class_instance() ?? '').toLowerCase();
        if (wmClass === WM_CLASS || wmInst === WM_CLASS)
            return true;
        return this._procPid > 0 && win.get_pid() === this._procPid;
    }

    _isOwnWindow(win) {
        if (!win || !this._win) return false;
        if (win === this._win) return true;
        if (win.get_transient_for() === this._win) return true;
        const pid = this._win.get_pid();
        return pid > 0 && win.get_pid() === pid;
    }

    _isEventInsideChatbox(event) {
        const target = event.get_source?.() ?? null;
        if (!target) return false;
        if (this._button && (target === this._button || this._button.contains(target)))
            return true;
        const winActor = this._win?.get_compositor_private?.();
        if (winActor && (target === winActor || winActor.contains(target)))
            return true;

        let cur = target;
        while (cur) {
            if (cur.meta_window && this._isOwnWindow(cur.meta_window))
                return true;
            cur = cur.get_parent?.();
        }
        return false;
    }

    _onStageCapturedEvent(event) {
        if (!this._win || this._win.minimized)
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();
        if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
            return Clutter.EVENT_PROPAGATE;

        if (!this._isEventInsideChatbox(event))
            this._hideChatbox();

        return Clutter.EVENT_PROPAGATE;
    }

    _onFocusWindowChanged() {
        if (!this._win || this._win.minimized) return;
        if ((GLib.get_monotonic_time() - this._openedAtUs) < 250_000) return;

        const focused = global.display.focus_window;
        if (focused && !this._isOwnWindow(focused))
            this._hideChatbox();
    }

    _anchorWindow(win) {
        if (!win || !this._button || this._snapping) return;

        const [bx, by] = this._button.get_transformed_position();
        const [, bh] = this._button.get_transformed_size();
        const monIdx = Main.layoutManager.findIndexForActor(this._button);
        const workArea = Main.layoutManager.getWorkAreaForMonitor(
            monIdx >= 0 ? monIdx : Main.layoutManager.primaryIndex);
        const frame = win.get_frame_rect();

        const maxX = workArea.x + Math.max(0, workArea.width - frame.width);
        const targetX = Math.max(workArea.x, Math.min(Math.round(bx), maxX));
        const targetY = Math.max(workArea.y, Math.round(by + bh + 4));

        if (frame.x !== targetX || frame.y !== targetY) {
            this._snapping = true;
            try {
                win.move_frame(true, targetX, targetY);
            } finally {
                this._snapping = false;
            }
        }
    }

    _maybeAttachWindow(win) {
        if (!this._matchesChatbox(win)) return;
        this._detachWindow();

        this._win = win;
        this._openedAtUs = GLib.get_monotonic_time();
        this._button?.setActiveStyle(true);

        this._winSignals.push(
            win.connect('unmanaged', () => this._detachWindow()),
            win.connect('position-changed', () => this._anchorWindow(this._win)),
            win.connect('size-changed', () => this._anchorWindow(this._win))
        );

        this._posIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._posIdleId = 0;
            if (!this._win) return GLib.SOURCE_REMOVE;
            this._win.make_above();
            this._anchorWindow(this._win);
            Main.activateWindow(this._win);
            return GLib.SOURCE_REMOVE;
        });
    }

    _detachWindow() {
        if (this._posIdleId) {
            GLib.source_remove(this._posIdleId);
            this._posIdleId = 0;
        }
        if (this._win) {
            for (const id of this._winSignals)
                this._win.disconnect(id);
        }
        this._winSignals = [];
        this._win = null;
        this._button?.setActiveStyle(false);
    }

    // ── Direct open / hide toggle ─────────────────────────────────────────────

    _hideChatbox() {
        if (!this._win) return;
        this._lastHideUs = GLib.get_monotonic_time();
        this._callDbusAction('hide').catch(() => {
            this._win?.minimize();
        });
    }

    _toggleChatbox() {
        if ((GLib.get_monotonic_time() - this._lastHideUs) < 200_000)
            return;

        if (this._win) {
            if (this._win.minimized) {
                this._openedAtUs = GLib.get_monotonic_time();
                this._win.unminimize();
                this._win.make_above();
                this._anchorWindow(this._win);
                Main.activateWindow(this._win);
                return;
            }
            this._hideChatbox();
            return;
        }

        this._activateApp().catch(() => this._spawnApp());
    }

    _spawnApp() {
        const script = GLib.build_filenamev([this.path, 'chatbox.js']);
        try {
            const proc = Gio.Subprocess.new(
                ['gjs', '-m', script],
                Gio.SubprocessFlags.NONE
            );
            this._proc = proc;
            const pidStr = proc.get_identifier();
            this._procPid = pidStr ? parseInt(pidStr, 10) || 0 : 0;

            proc.wait_async(this._cancellable, (_p, res) => {
                try { proc.wait_finish(res); } catch { /* ignore */ }
                if (this._proc === proc) {
                    this._proc = null;
                    this._procPid = 0;
                }
            });
        } catch (e) {
            logError(e, 'ChatGPTChatbox');
        }
    }

    _activateApp() {
        return new Promise((resolve, reject) => {
            Gio.DBus.session.call(
                APP_BUS_NAME, APP_OBJ_PATH, APP_IFACE, 'Activate',
                new GLib.Variant('(a{sv})', [{}]),
                null, Gio.DBusCallFlags.NO_AUTO_START, 1500, null,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                        resolve();
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _callDbusAction(actionName) {
        return new Promise((resolve, reject) => {
            Gio.DBus.session.call(
                APP_BUS_NAME, APP_OBJ_PATH, APP_IFACE, 'ActivateAction',
                new GLib.Variant('(sava{sv})', [actionName, [], {}]),
                null, Gio.DBusCallFlags.NO_AUTO_START, 1500, null,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                        resolve();
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }
}
