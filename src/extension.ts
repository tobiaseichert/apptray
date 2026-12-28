// SPDX-License-Identifier: GPL-2.0-or-later
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {AppMenu} from 'resource:///org/gnome/shell/ui/appMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {appIcon, entries, type Entry, icons, symbolic} from './apps.js';
import {APP_INTERFACE, APP_PATH, APP_TYPE, type AppInfo, splitApps} from './placement.js';
import {menuPath, stringProperty, type Target, Tray} from './tray.js';

type Action = 'separator' | {
    label: string;
    heading?: boolean;
    enabled?: boolean;
    checked?: boolean;
    run?: () => void;
};

type SectionItem = Action | {label: string; submenu: number};

interface AppView {
    entry: Entry;
    actor: St.Button | PopupMenu.PopupMenuItem;
    icon: St.Icon;
    props: Target['props'];
}

function iconChanged(view: AppView, entry: Entry) {
    if (view.entry.custom !== entry.custom)
        return true;
    const next = entry.target?.props;
    if (entry.custom || next === view.props)
        return false;
    return ['IconName', 'IconThemePath', 'IconPixmap'].some(key => {
        const before = view.props?.[key];
        const after = next?.[key];
        return before && after ? !before.equal(after) : before !== after;
    });
}

function makeScrollable({actor, box}: PopupMenu.PopupMenu) {
    // Shell 51 PopupMenu places its box directly in BoxPointer.bin.
    // No public menu API wraps an existing menu in a scroll view.
    if (actor.bin?.get_child() !== box)
        return;
    actor.bin.set_child(null);
    // The rounded background must surround the scroll view, not scroll with
    // the items, or the scrollbar ends up outside it.
    box.remove_style_class_name('popup-menu-content');
    const scroll = new St.ScrollView({
        child: box, style_class: 'apptray-list',
        hscrollbar_policy: St.PolicyType.NEVER, overlay_scrollbars: false,
    });
    actor.bin.set_child(new St.Bin({style_class: 'popup-menu-content', child: scroll}));
    // Follow keyboard focus only. Hovering also moves focus, and scrolling
    // then would shift rows away from the pointer.
    let keyed: Clutter.Actor | null = null;
    const follow = (actor: Clutter.Actor | null) => {
        keyed?.disconnectObject(scroll);
        keyed = actor;
        keyed?.connectObject('destroy', () => {
            keyed = null;
        }, scroll);
    };
    global.stage.connectObject('notify::key-focus', () => {
        const focus = global.stage.get_key_focus();
        if (focus === keyed)
            return;
        const event = Clutter.get_current_event();
        const inside = !!focus && box.contains(focus);
        if (inside && event?.type() === Clutter.EventType.KEY_PRESS) {
            follow(focus);
            ensureActorVisibleInScrollView(scroll, focus);
        } else if (inside && !event && keyed) {
            // Scrolling moved a row under a resting pointer.
            keyed.grab_key_focus();
        } else {
            follow(null);
        }
    }, scroll);
}

export default class AppTray extends Extension {
    private button?: PanelMenu.Button;
    private tray?: Tray;
    private settings?: Gio.Settings;
    private panelApps?: St.BoxLayout;
    private appList?: Gio.DBusExportedObject;
    private published: AppInfo[] = [];
    private panelMenu?: {menu: PopupMenu.PopupMenu; entry: Entry; path: string | null};
    private menuRequest?: {button: St.Button; cancellable: Gio.Cancellable};
    private pending = new Set<number>();
    private updateQueued = false;
    private views = new Map<string, AppView>();
    private empty?: PopupMenu.PopupMenuItem;

    private get menu() {
        return this.button!.menu as PopupMenu.PopupMenu;
    }

    override enable() {
        try {
            const button = this.button = new PanelMenu.Button(0.5, _('Background Apps'));
            button.add_child(new St.Icon({
                gicon: symbolic(this.dir, 'apptray'),
                style_class: 'system-status-icon',
            }));
            // At logout, Shell destroys the panel without calling disable().
            button.connect('destroy', () => {
                this.button = undefined;
                this.cancelPending();
            });
            // Other panel extensions can temporarily detach Quick Settings.
            const controls = Main.panel.statusArea.quickSettings?.container;
            const index = controls?.get_parent()?.get_children().indexOf(controls) ?? 0;
            Main.panel.addToStatusArea(this.uuid, button, index, 'right');

            this.settings = this.getSettings();
            this.panelApps = new St.BoxLayout({style_class: 'apptray-panel'});
            button.container.get_parent()!.insert_child_below(this.panelApps, button.container);

            makeScrollable(this.menu);
            this.menu.addMenuItem(new PopupMenu.PopupMenuItem(_('Background Apps'), {
                reactive: false, can_focus: false, style_class: 'apptray-heading',
            }));
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            const settings = new PopupMenu.PopupMenuItem(_('Settings'));
            settings.connect('activate', () => this.showSettings());
            this.menu.addMenuItem(settings);
            this.appList = Gio.DBusExportedObject.wrapJSObject(
                `<node><interface name="${APP_INTERFACE}">
                    <property name="Available" type="b" access="read"/>
                    <property name="Apps" type="${APP_TYPE}" access="read"/>
                </interface></node>`, this);
            this.appList.export(Gio.DBus.session, APP_PATH);
            this.appList.emit_property_changed('Available', new GLib.Variant('b', true));
            this.appList.emit_property_changed('Apps', new GLib.Variant(APP_TYPE, []));
            this.settings.connectObject('changed::outside', () => this.queueUpdate(),
                'changed::inside', () => this.queueUpdate(), button);
            this.tray = new Tray(() => this.queueUpdate());
            this.list();
        } catch (error) {
            this.disable();
            throw error;
        }
    }

    private queueUpdate() {
        if (this.updateQueued || !this.button)
            return;
        this.updateQueued = true;
        this.defer(() => {
            this.updateQueued = false;
            this.list();
        });
    }

    private defer(callback: () => void) {
        const source = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.pending.delete(source);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this.pending.add(source);
    }

    private cancelPending() {
        for (const source of this.pending)
            GLib.source_remove(source);
        this.pending.clear();
        this.updateQueued = false;
    }

    override disable() {
        this.destroyPanelMenu();
        if (this.appList?.get_connection()) {
            this.appList.emit_property_changed('Available', new GLib.Variant('b', false));
            this.appList.emit_property_changed('Apps', new GLib.Variant(APP_TYPE, []));
            this.appList.flush();
            this.appList.unexport();
        }
        this.appList = undefined;
        this.published = [];
        this.panelApps?.destroy();
        this.panelApps = undefined;
        this.settings = undefined;
        this.tray?.destroy();
        this.tray = undefined;
        this.button?.destroy();
        this.button = undefined;
        // Destroying an open menu queues more work, so clear this last.
        this.cancelPending();
        this.views.clear();
        this.empty = undefined;
    }

    private message(text: string, menu: PopupMenu.PopupMenu) {
        const item = new PopupMenu.PopupMenuItem(text, {
            reactive: false, can_focus: false,
        });
        menu.addMenuItem(item);
        return item;
    }

    private createView(entry: Entry, panel: boolean, index: number): AppView {
        const icon = appIcon(this.dir, entry, panel);
        const props = entry.target?.props;
        const enabled = !!entry.app || !!entry.target;
        if (!panel) {
            const row = new PopupMenu.PopupMenuItem(entry.name);
            row.insert_child_below(icon, row.label);
            row.setSensitive(enabled);
            row.connect('activate', () => this.open(entry));
            this.menu.addMenuItem(row, index + 1);
            return {actor: row, entry, icon, props};
        }

        const button = new St.Button({
            style_class: 'panel-button apptray-panel-app',
            accessible_name: entry.name, child: icon,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.SECONDARY,
            reactive: enabled, can_focus: enabled,
        });
        button.connect('clicked', (_button, mouseButton) => {
            if (mouseButton === Clutter.BUTTON_SECONDARY)
                this.openPanelMenu(entry, button);
            else
                this.open(entry);
        });
        button.connect('popup-menu', () => this.openPanelMenu(entry, button, true));
        button.connect('destroy', () => {
            if (this.menuRequest?.button === button)
                this.destroyPanelMenu();
        });
        this.panelApps!.insert_child_at_index(button, index);
        return {actor: button, entry, icon, props};
    }

    private syncView(entry: Entry, panel: boolean, index: number) {
        const view = this.views.get(entry.id);
        // Callbacks capture the original activation target. Replace just this
        // actor when the target or its placement changes.
        if (!view || view.entry.app !== entry.app || view.entry.target !== entry.target ||
            (view.actor instanceof St.Button) !== panel) {
            view?.actor.destroy();
            this.views.set(entry.id, this.createView(entry, panel, index));
            return;
        }
        const {actor, entry: old} = view;
        if (actor instanceof St.Button) {
            if (old.name !== entry.name)
                actor.accessible_name = entry.name;
            if (this.panelApps!.get_child_at_index(index) !== actor)
                this.panelApps!.set_child_at_index(actor, index);
        } else {
            if (old.name !== entry.name)
                actor.label.text = entry.name;
            if (this.menu.box.get_child_at_index(index + 1) !== actor)
                this.menu.moveMenuItem(actor, index + 1);
        }
        if (iconChanged(view, entry))
            view.icon.set(icons(this.dir, entry));
        view.props = entry.target?.props;
        old.name = entry.name;
        old.custom = entry.custom;
    }

    // Prefer the app's tray menu, then GNOME's standard app menu.
    private openPanelMenu(entry: Entry, button: St.Button, keyboard = false) {
        this.destroyPanelMenu();
        const {target, app} = entry;
        const path = menuPath(target);
        const tray = this.tray!;
        const cancel = new Gio.Cancellable();
        this.menuRequest = {button, cancellable: cancel};
        const showApp = () => {
            if (!app) {
                Main.notify(entry.name, _('No tray menu available.'));
                return;
            }
            const menu = new AppMenu(button, St.Side.TOP);
            menu.setApp(app);
            if (this.showPanelMenu(menu, entry, null) && keyboard)
                menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
        };

        if (!target) {
            showApp();
        } else if (!path) {
            // A native menu failure can arrive after the anchor or item was replaced.
            const [x, y] = global.get_pointer();
            tray.context(target, x, y, cancel).catch(() => {
                if (!cancel.is_cancelled() && tray.items.get(target.key) === target &&
                    !menuPath(target))
                    showApp();
            }).catch(logError);
        } else {
            const menu = new PopupMenu.PopupMenu(button, 0.5, St.Side.TOP);
            makeScrollable(menu);
            const loading = this.message(_('Loading…'), menu);
            if (!this.showPanelMenu(menu, entry, path))
                return;
            menu.connect('open-state-changed', (_menu, open) => {
                if (!open)
                    cancel.cancel();
            });
            this.trayActions(tray, target, path, cancel).then(actions => {
                if (cancel.is_cancelled() || this.panelMenu?.menu !== menu)
                    return;
                loading.destroy();
                this.fill(menu, actions);
                if (keyboard)
                    menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
            }).catch(logError);
        }
    }

    private showPanelMenu(menu: PopupMenu.PopupMenu, entry: Entry, path: string | null) {
        this.panelMenu = {menu, entry, path};
        menu.actor.hide();
        Main.uiGroup.add_child(menu.actor);
        Main.panel.menuManager.addMenu(menu);
        menu.connect('menu-closed', () => this.defer(() => {
            if (this.panelMenu?.menu !== menu || menu.isOpen)
                return;
            this.destroyPanelMenu();
        }));
        try {
            menu.open();
            return menu.isOpen;
        } finally {
            if (!menu.isOpen)
                this.destroyPanelMenu();
        }
    }

    private destroyPanelMenu() {
        this.menuRequest?.cancellable.cancel();
        this.menuRequest = undefined;
        const menu = this.panelMenu?.menu;
        this.panelMenu = undefined;
        menu?.destroy();
    }

    // Read-only snapshot for prefs.js. Keep transient app data out of dconf.
    get Available() {
        return !!this.appList;
    }

    get Apps() {
        return this.published;
    }

    private list() {
        const apps = entries(this.tray!);
        const snapshot: AppInfo[] = apps.map(({id, name, custom, app, target}) => {
            const icon = custom ? symbolic(this.dir, custom) : app?.get_icon();
            const iconName = stringProperty(target?.props?.IconName);
            const fallback = 'application-x-executable-symbolic';
            const image = icon ?? new Gio.ThemedIcon({name: iconName || fallback});
            return [id, name, image.to_string() ?? fallback];
        });
        if (JSON.stringify(snapshot) !== JSON.stringify(this.published)) {
            this.published = snapshot;
            this.appList!.emit_property_changed('Apps', new GLib.Variant(APP_TYPE, snapshot));
        }
        const groups = splitApps(apps, this.settings!.get_strv('outside'),
            this.settings!.get_strv('inside'));
        if (this.panelMenu) {
            const {entry, path} = this.panelMenu;
            if (!groups.outside.some(e => e.id === entry.id && e.app === entry.app &&
                e.target === entry.target && menuPath(e.target) === path))
                this.destroyPanelMenu();
        }
        const ids = new Set(apps.map(entry => entry.id));
        for (const [id, view] of this.views) {
            if (!ids.has(id)) {
                view.actor.destroy();
                this.views.delete(id);
            }
        }
        this.panelApps!.visible = groups.outside.length > 0;
        groups.outside.forEach((entry, index) => this.syncView(entry, true, index));
        groups.inside.forEach((entry, index) => this.syncView(entry, false, index));
        if (groups.inside.length) {
            this.empty?.destroy();
            this.empty = undefined;
        } else {
            const text = groups.outside.length ? _('All apps are on the panel') : _('No background apps');
            if (!this.empty) {
                this.empty = new PopupMenu.PopupMenuItem(text, {reactive: false, can_focus: false});
                this.menu.addMenuItem(this.empty, 1);
            } else {
                this.empty.label.text = text;
            }
        }
    }

    private showSettings() {
        Main.overview.hide();
        // GNOME refuses to open extension settings twice, so focus an open window.
        const window = global.display.list_all_windows().find(w =>
            w.get_title() === this.metadata.name &&
            w.get_wm_class() === 'org.gnome.Shell.Extensions');
        if (window)
            Main.activateWindow(window);
        else
            this.openPreferences();
    }

    private async open({app, target}: Entry) {
        Main.overview.hide();
        const tray = this.tray!;
        // Menu-only indicators often implement Activate as a no-op. Use the
        // desktop entry when available so the app can reopen its main window.
        if (app) {
            app.activate();
        } else if (target) {
            try {
                await tray.activate(target);
            } catch {
                if (tray !== this.tray || tray.items.get(target.key) !== target)
                    return;
                Main.notify(_('App Tray'), _('The app could not be opened.'));
            }
        }
    }

    // Fetch in bounded batches. Assemble in menu order, independent of reply order.
    private async trayActions(tray: Tray, target: Target, path: string, cancel: Gio.Cancellable) {
        const queue = [{id: 0, depth: 0}];
        const seen = new Set([0]);
        const sections = new Map<number, SectionItem[]>();
        let remaining = 512;
        while (queue.length && remaining && !cancel.is_cancelled()) {
            const batch = queue.splice(0, 4);
            const limit = remaining;
            const results = await Promise.all(batch.map(({id}) =>
                tray.menu(target, path, id, limit, cancel).catch(() => [])));
            for (const [index, {id, depth}] of batch.entries()) {
                const section: SectionItem[] = [];
                sections.set(id, section);
                for (const [child, props] of results[index]) {
                    if (!remaining || cancel.is_cancelled())
                        break;
                    remaining--;
                    if (props.visible?.get_type_string() === 'b' && !props.visible.unpack())
                        continue;
                    if (stringProperty(props.type) === 'separator') {
                        section.push('separator');
                        continue;
                    }
                    const label = stringProperty(props.label).replace(/_(_?)/g, '$1');
                    if (!label)
                        continue;
                    const enabled = props.enabled?.get_type_string() !== 'b' || !!props.enabled.unpack();
                    if (stringProperty(props['children-display']) === 'submenu') {
                        if (enabled && depth < 4 && seen.size <= 64 && !seen.has(child)) {
                            seen.add(child);
                            queue.push({id: child, depth: depth + 1});
                            section.push({label, submenu: child});
                        }
                        continue;
                    }
                    const toggle = props['toggle-state'];
                    section.push({
                        label, enabled, checked: toggle?.get_type_string() === 'i' && toggle.unpack() === 1,
                        run: () => {
                            if (tray.items.get(target.key) === target && menuPath(target) === path)
                                tray.click(target, path, child, global.get_current_time()).catch(logError);
                        },
                    });
                }
            }
        }
        const flatten = (id: number): Action[] => (sections.get(id) ?? []).flatMap((item): Action[] => {
            if (item === 'separator' || !('submenu' in item))
                return [item];
            const nested = flatten(item.submenu);
            return nested.length ? [{label: item.label, heading: true}, ...nested, 'separator'] : [];
        });
        return flatten(0);
    }

    private fill(menu: PopupMenu.PopupMenu, actions: Action[]) {
        let count = 0;
        let separate = false;
        for (const action of actions) {
            if (action === 'separator') {
                separate = count > 0;
                continue;
            }
            if (action.heading) {
                menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(action.label));
                separate = false;
                continue;
            }
            if (separate)
                menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            separate = false;
            const item = new PopupMenu.PopupMenuItem(action.label);
            item.setSensitive(action.enabled !== false);
            if (action.checked)
                item.setOrnament(PopupMenu.Ornament.CHECK);
            item.connect('activate', () => action.run?.());
            menu.addMenuItem(item);
            count++;
        }
        if (!count)
            this.message(_('No actions available'), menu);
    }
}
