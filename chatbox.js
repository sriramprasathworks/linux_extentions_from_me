#!/usr/bin/env -S gjs -m
/**
 * Static, non-movable mini AI chatbox (ChatGPT, Claude, Perplexity, Gemini, Grok).
 * Single-instance Gtk.Application with icon-only switcher and persistent WebKit2 sessions.
 */

import Gdk from 'gi://Gdk?version=3.0';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=3.0';
import WebKit2 from 'gi://WebKit2?version=4.1';
import System from 'system';

const APP_ID = 'org.sriram.ChatGPTChatbox';
const WIN_W = 360;
const WIN_H = 520;
const WEB_ZOOM = 0.74;
const ICON_PX = 14;

const PROVIDERS = [
    { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/', icon: 'chatgpt.svg' },
    { id: 'claude', name: 'Claude', url: 'https://claude.ai/', icon: 'claude.svg' },
    { id: 'perplexity', name: 'Perplexity', url: 'https://www.perplexity.ai/', icon: 'perplexity.svg' },
    { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/', icon: 'gemini.svg' },
    { id: 'grok', name: 'Grok', url: 'https://grok.com/', icon: 'grok.svg' },
];

const TOOLBAR_CSS = `
.cb-win {
    background-color: #171717;
    border: 1px solid rgba(255, 255, 255, 0.16);
}
.cb-bar {
    background-color: #1f1f1f;
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    padding: 3px 5px;
}
.cb-btn, .cb-ai-btn {
    padding: 3px 5px;
    min-height: 20px;
    min-width: 22px;
    border-radius: 5px;
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    color: #a8a8a8;
}
.cb-btn:hover, .cb-ai-btn:hover {
    background-color: rgba(255, 255, 255, 0.1);
    color: #ffffff;
}
.cb-ai-active {
    background-color: rgba(255, 255, 255, 0.12);
    border-bottom: 2px solid #10a37f;
}
.cb-sep {
    background-color: rgba(255, 255, 255, 0.12);
    min-width: 1px;
    margin: 3px 2px;
}
tooltip label {
    font-size: 10px;
}
`;

class ChatboxApp {
    constructor() {
        GLib.set_prgname('chatgpt-mini-chatbox');
        GLib.set_application_name('AI Chatbox');

        const selfDir = GLib.path_get_dirname(Gio.File.new_for_uri(import.meta.url).get_path());
        this._iconsDir = GLib.build_filenamev([selfDir, 'icons']);

        this._app = new Gtk.Application({
            application_id: APP_ID,
            flags: Gio.ApplicationFlags.FLAGS_NONE,
        });

        this._win = null;
        this._stack = null;
        this._context = null;
        this._webSettings = null;
        this._views = new Map();
        this._aiButtons = new Map();
        this._activeId = PROVIDERS[0].id;
        this._backBtn = null;

        this._app.connect('startup', () => this._onStartup());
        this._app.connect('activate', () => this._onActivate());
    }

    run(argv) {
        return this._app.run([System.programInvocationName, ...argv]);
    }

    _onStartup() {
        const gtkSettings = Gtk.Settings.get_default();
        if (gtkSettings)
            gtkSettings.gtk_application_prefer_dark_theme = true;

        const screen = Gdk.Screen.get_default();
        if (screen) {
            const css = new Gtk.CssProvider();
            css.load_from_data(TOOLBAR_CSS);
            Gtk.StyleContext.add_provider_for_screen(
                screen, css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        }

        this._addAction('new-chat', () => {
            this._ensureWindow();
            const provider = PROVIDERS.find(p => p.id === this._activeId) ?? PROVIDERS[0];
            this._currentView()?.load_uri(provider.url);
            this._win.show_all();
            this._win.present();
        });

        this._addAction('reload', () => {
            this._ensureWindow();
            this._currentView()?.reload();
            this._win.show_all();
            this._win.present();
        });

        this._addAction('hide', () => {
            this._win?.hide();
        });

        this._addAction('quit', () => {
            this._app.quit();
        });
    }

    _onActivate() {
        this._ensureWindow();
        this._win.show_all();
        this._win.present();
    }

    _addAction(name, handler) {
        const action = new Gio.SimpleAction({ name });
        action.connect('activate', handler);
        this._app.add_action(action);
    }

    _createWebContext() {
        const dataDir = GLib.build_filenamev([GLib.get_user_data_dir(), 'chatbox-sriram', 'data']);
        const cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'chatbox-sriram']);
        GLib.mkdir_with_parents(dataDir, 0o700);
        GLib.mkdir_with_parents(cacheDir, 0o700);

        const manager = new WebKit2.WebsiteDataManager({
            base_data_directory: dataDir,
            base_cache_directory: cacheDir,
        });
        const context = WebKit2.WebContext.new_with_website_data_manager(manager);
        const cookieMgr = context.get_cookie_manager();
        cookieMgr.set_persistent_storage(
            GLib.build_filenamev([dataDir, 'cookies.sqlite']),
            WebKit2.CookiePersistentStorage.SQLITE
        );
        // Needed for Google / Microsoft / Apple / X OAuth redirects
        cookieMgr.set_accept_policy(WebKit2.CookieAcceptPolicy.ALWAYS);
        return context;
    }

    _makeSvgBtn(iconFile, tooltip, onClick) {
        const path = GLib.build_filenamev([this._iconsDir, iconFile]);
        let widget;
        try {
            const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, ICON_PX, ICON_PX, true);
            widget = Gtk.Image.new_from_pixbuf(pixbuf);
        } catch {
            widget = Gtk.Image.new_from_icon_name('web-browser-symbolic', Gtk.IconSize.MENU);
        }
        const btn = new Gtk.Button({ image: widget });
        btn.get_style_context().add_class('cb-ai-btn');
        btn.set_tooltip_text(tooltip);
        btn.set_can_focus(false);
        btn.connect('clicked', onClick);
        return btn;
    }

    _makeIconBtn(iconName, tooltip, onClick) {
        const btn = Gtk.Button.new_from_icon_name(iconName, Gtk.IconSize.MENU);
        btn.get_style_context().add_class('cb-btn');
        btn.set_tooltip_text(tooltip);
        btn.set_can_focus(false);
        btn.connect('clicked', onClick);
        return btn;
    }

    _currentView() {
        return this._views.get(this._activeId) ?? null;
    }

    _getOrCreateView(provider) {
        if (this._views.has(provider.id))
            return this._views.get(provider.id);

        const view = WebKit2.WebView.new_with_context(this._context);
        view.set_settings(this._webSettings);
        view.set_zoom_level(WEB_ZOOM);

        // Handle OAuth / sign-in popups in the same WebContext
        view.connect('create', () => {
            const popup = WebKit2.WebView.new_with_related_view(view);
            popup.set_settings(this._webSettings);
            popup.set_zoom_level(WEB_ZOOM);

            const popWin = new Gtk.Window({
                title: `${provider.name} Sign In`,
                default_width: 440,
                default_height: 580,
                transient_for: this._win,
            });
            popWin.add(popup);
            popup.connect('ready-to-show', () => popWin.show_all());
            popup.connect('close', () => popWin.destroy());
            return popup;
        });

        view.connect('load-changed', () => {
            if (this._activeId === provider.id && this._backBtn)
                this._backBtn.sensitive = view.can_go_back();
        });

        view.show();
        this._stack.add_named(view, provider.id);
        this._views.set(provider.id, view);
        view.load_uri(provider.url);
        return view;
    }

    _switchProvider(id) {
        const provider = PROVIDERS.find(p => p.id === id);
        if (!provider) return;

        this._activeId = id;
        const view = this._getOrCreateView(provider);
        this._stack.set_visible_child_name(id);

        for (const [pid, btn] of this._aiButtons) {
            const ctx = btn.get_style_context();
            if (pid === id) ctx.add_class('cb-ai-active');
            else ctx.remove_class('cb-ai-active');
        }

        if (this._backBtn)
            this._backBtn.sensitive = view.can_go_back();
    }

    _ensureWindow() {
        if (this._win) return;

        this._context = this._createWebContext();
        this._webSettings = new WebKit2.Settings({
            enable_javascript: true,
            javascript_can_access_clipboard: true,
            enable_smooth_scrolling: true,
            enable_webgl: true,
            enable_developer_extras: false,
        });

        this._stack = new Gtk.Stack({
            transition_type: Gtk.StackTransitionType.NONE,
        });

        // Icon-only top bar: [5 AI icons] | [Back, New, Reload, Browser, Hide]
        const bar = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 2,
        });
        bar.get_style_context().add_class('cb-bar');

        for (const p of PROVIDERS) {
            const btn = this._makeSvgBtn(p.icon, p.name, () => this._switchProvider(p.id));
            this._aiButtons.set(p.id, btn);
            bar.pack_start(btn, false, false, 0);
        }

        const spacer = new Gtk.Box({ hexpand: true });
        bar.pack_start(spacer, true, true, 0);

        this._backBtn = this._makeIconBtn('go-previous-symbolic', 'Back', () => {
            const v = this._currentView();
            if (v?.can_go_back()) v.go_back();
        });
        this._backBtn.sensitive = false;

        const newBtn = this._makeIconBtn('list-add-symbolic', 'New Chat', () => {
            const p = PROVIDERS.find(item => item.id === this._activeId) ?? PROVIDERS[0];
            this._currentView()?.load_uri(p.url);
        });

        const reloadBtn = this._makeIconBtn('view-refresh-symbolic', 'Reload', () => {
            this._currentView()?.reload();
        });

        const extBtn = this._makeIconBtn('web-browser-symbolic', 'Open in browser', () => {
            const p = PROVIDERS.find(item => item.id === this._activeId) ?? PROVIDERS[0];
            const uri = this._currentView()?.get_uri() || p.url;
            Gio.AppInfo.launch_default_for_uri(uri, null);
        });

        const closeBtn = this._makeIconBtn('window-close-symbolic', 'Hide', () => {
            this._win.hide();
        });

        bar.pack_end(closeBtn, false, false, 0);
        bar.pack_end(extBtn, false, false, 0);
        bar.pack_end(reloadBtn, false, false, 0);
        bar.pack_end(newBtn, false, false, 0);
        bar.pack_end(this._backBtn, false, false, 0);

        const root = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
        root.pack_start(bar, false, false, 0);
        root.pack_start(this._stack, true, true, 0);

        this._win = new Gtk.ApplicationWindow({
            application: this._app,
            title: 'AI Chatbox',
            default_width: WIN_W,
            default_height: WIN_H,
            decorated: false,
            resizable: false,
            skip_taskbar_hint: true,
            skip_pager_hint: true,
        });
        this._win.get_style_context().add_class('cb-win');
        this._win.set_wmclass('chatgpt-mini-chatbox', 'AI Mini Chatbox');
        this._win.set_size_request(WIN_W, WIN_H);
        this._win.add(root);

        this._win.connect('delete-event', () => {
            this._win.hide();
            return true;
        });
        this._win.connect('key-press-event', (_w, ev) => {
            const [, keyval] = ev.get_keyval();
            if (keyval === Gdk.KEY_Escape) {
                this._win.hide();
                return true;
            }
            return false;
        });

        // Start on ChatGPT cleanly
        this._switchProvider(PROVIDERS[0].id);
    }
}

const app = new ChatboxApp();
app.run(ARGV);
