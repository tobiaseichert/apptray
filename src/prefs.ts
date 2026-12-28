// SPDX-License-Identifier: GPL-2.0-or-later
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {APP_INTERFACE, APP_PATH, APP_TYPE, type AppInfo, place, saveLayout, splitApps} from './placement.js';

interface App {
    id: string;
    name: string;
    icon: string;
}

function draggable(row: Adw.ActionRow, drag: (active: boolean) => void,
    step: (offset: number) => void) {
    const source = new Gtk.DragSource({actions: Gdk.DragAction.MOVE});
    source.connect('prepare', (_source, x, y) => {
        source.set_icon(new Gtk.WidgetPaintable({widget: row}), Math.round(x), Math.round(y));
        return Gdk.ContentProvider.new_for_value(row);
    });
    source.connect('drag-begin', () => {
        row.add_css_class('apptray-dragging');
        drag(true);
    });
    source.connect('drag-end', () => {
        row.remove_css_class('apptray-dragging');
        drag(false);
    });
    row.add_controller(source);

    const keys = new Gtk.EventControllerKey();
    keys.connect('key-pressed', (_keys, key, _code, state) => {
        if (!(state & Gdk.ModifierType.ALT_MASK) || (key !== Gdk.KEY_Up && key !== Gdk.KEY_Down))
            return false;
        step(key === Gdk.KEY_Up ? -1 : 1);
        return true;
    });
    row.add_controller(keys);
}

// Return the gap between rows where a drop would land, from 0 to rows.length.
// Within a list, a row dropped on another takes its place. A row from the
// other list lands before or after it, depending on the half it is over.
function gapAt(group: Adw.PreferencesGroup, rows: Adw.ActionRow[], y: number, from: number) {
    for (const [index, row] of rows.entries()) {
        const [, bounds] = row.compute_bounds(group);
        const top = bounds.get_y();
        const height = bounds.get_height();
        if (y >= top + height)
            continue;
        if (from < 0 || y < top)
            return y < top + height / 2 ? index : index + 1;
        return index > from ? index + 1 : index;
    }
    return rows.length;
}

// Offer every move without dragging or knowing the keyboard shortcuts.
function moveMenu(name: string, items: [label: string, enabled: boolean, run: () => void][]) {
    const menu = new Gio.Menu();
    const group = new Gio.SimpleActionGroup();
    items.forEach(([label, enabled, run], index) => {
        const action = new Gio.SimpleAction({name: `move${index}`, enabled});
        action.connect('activate', run);
        group.add_action(action);
        menu.append(label, `row.move${index}`);
    });
    // Translators: %s is the application name.
    const menuLabel = _('%s Menu').replace('%s', () => name);
    const button = new Gtk.MenuButton({
        icon_name: 'view-more-symbolic', menu_model: menu, tooltip_text: menuLabel,
        valign: Gtk.Align.CENTER, css_classes: ['flat'],
    });
    button.update_property([Gtk.AccessibleProperty.LABEL], [menuLabel]);
    button.insert_action_group('row', group);
    // GTK highlights the first item for keyboard use, then drops it once the
    // pointer moves. Hide that highlight unless the keyboard is in use.
    const popover = button.popover!;
    const press = new Gtk.GestureClick({propagation_phase: Gtk.PropagationPhase.CAPTURE});
    press.connect('pressed', () => popover.add_css_class('apptray-pointer'));
    button.add_controller(press);
    for (const widget of [button, popover]) {
        const keys = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
        keys.connect('key-pressed', () => {
            popover.remove_css_class('apptray-pointer');
            return false;
        });
        widget.add_controller(keys);
    }
    return button;
}

export default class Preferences extends ExtensionPreferences {
    override async fillPreferencesWindow(window: Adw.PreferencesWindow) {
        const settings = this.getSettings();
        settings.delay();
        const cancel = new Gio.Cancellable();
        window.add_css_class('apptray-prefs');
        const page = new Adw.PreferencesPage({
            title: _('App Placement'),
            icon_name: 'view-list-symbolic',
        });
        const outside = new Adw.PreferencesGroup({
            title: _('Panel'),
            description: _('Give your favourite apps their own icons on the top bar'),
        });
        const inside = new Adw.PreferencesGroup({
            title: _('Tray Menu'),
            description: _('Keep your top bar tidy by grouping apps in the tray menu'),
        });
        page.add(outside);
        page.add(inside);
        const hint = new Adw.PreferencesGroup();
        hint.add(new Gtk.Label({
            label: _('Drag apps or use Alt + ↑ and Alt + ↓ to arrange both lists'),
            css_classes: ['dim-label'],
            wrap: true,
            xalign: 0,
        }));
        page.add(hint);
        const resetGroup = new Adw.PreferencesGroup();
        const resetRow = new Adw.ButtonRow({title: _('Reset Layout')});
        resetGroup.add(resetRow);
        page.add(resetGroup);
        window.add(page);
        window.set_default_size(540, 565);
        const css = new Gtk.CssProvider();
        css.load_from_string(`
            .apptray-prefs .apptray-icon { filter: grayscale(1); }
            .apptray-prefs .apptray-dragging {
                opacity: 0.7;
                background-color: var(--window-bg-color);
                border-radius: 12px;
                box-shadow: inset 0 0 0 2px var(--accent-color);
            }
            .apptray-prefs .apptray-pointer modelbutton:not(:hover) { background: none; }
            .apptray-prefs .apptray-drop list { box-shadow: 0 0 0 2px var(--accent-color); }
            .apptray-prefs .apptray-before { box-shadow: inset 0 3px var(--accent-color); }
            .apptray-prefs .apptray-after { box-shadow: inset 0 -3px var(--accent-color); }
            /* Suppress GTK's own outline in favor of the markers above. */
            .apptray-prefs preferencesgroup:drop(active) { box-shadow: none; }
        `);
        Gtk.StyleContext.add_provider_for_display(window.get_display(), css,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

        let apps: App[] = [];
        let available = false;
        let focus: string | undefined;
        let focusMenu = false;
        const contents = new Map<Adw.PreferencesGroup, Adw.ActionRow[]>();
        const split = () => splitApps(apps, settings.get_strv('outside'), settings.get_strv('inside'));
        const visible = (group: Adw.PreferencesGroup) =>
            split()[group === outside ? 'outside' : 'inside'].map(a => a.id);
        let saving = false;
        let undo: Adw.Toast | undefined;
        let pendingMove = 0;
        let dragged: string | undefined;
        let pendingApps: App[] | undefined;
        let layoutChanged = false;

        const setLayout = (panel: string[], tray: string[]) => {
            saving = true;
            try {
                return saveLayout(settings, panel, tray);
            } finally {
                saving = false;
                render();
            }
        };

        // Move an app to a gap in a list. Without one, append it to the panel
        // or let the tray menu sort it.
        const move = (id: string, group: Adw.PreferencesGroup, gap?: number) => {
            const [to, other] = group === outside ? ['outside', 'inside'] : ['inside', 'outside'];
            const shown = visible(group);
            const from = shown.indexOf(id);
            if (from >= 0 && (gap === undefined || gap === from || gap === from + 1))
                return;
            // Undoing an earlier reset would discard this move.
            undo?.dismiss();
            focus = id;
            const order = settings.get_strv(to);
            const next = gap !== undefined || group === outside
                ? place(order, shown, id, gap ?? shown.length) : order;
            const rest = settings.get_strv(other).filter(app => app !== id);
            if (group === outside)
                setLayout(next, rest);
            else
                setLayout(rest, next);
        };

        resetRow.connect('activated', () => {
            const panel = settings.get_strv('outside');
            const tray = settings.get_strv('inside');
            if (!setLayout([], []))
                return;
            const toast = undo = new Adw.Toast({title: _('Layout reset'), button_label: _('Undo')});
            toast.connect('button-clicked', () => setLayout(panel, tray));
            toast.connect('dismissed', () => {
                if (undo === toast)
                    undo = undefined;
            });
            window.add_toast(toast);
        });

        const acceptDrops = (group: Adw.PreferencesGroup) => {
            const drop = Gtk.DropTarget.new(Adw.ActionRow.$gtype, Gdk.DragAction.MOVE);
            const target = (y: number) => {
                const shown = visible(group);
                const rows = shown.length ? contents.get(group)! : [];
                const from = shown.indexOf(dragged!);
                return {rows, from, gap: gapAt(group, rows, y, from)};
            };
            const unmark = () => {
                group.remove_css_class('apptray-drop');
                for (const row of contents.get(group) ?? []) {
                    row.remove_css_class('apptray-before');
                    row.remove_css_class('apptray-after');
                }
            };
            const mark = (y: number) => {
                unmark();
                if (!dragged || layoutChanged)
                    return 0 as Gdk.DragAction;
                const {rows, from, gap} = target(y);
                if (!rows.length)
                    group.add_css_class('apptray-drop');
                else if (from >= 0 && (gap === from || gap === from + 1))
                    return Gdk.DragAction.MOVE;
                else if (gap < rows.length)
                    rows[gap].add_css_class('apptray-before');
                else
                    rows[gap - 1].add_css_class('apptray-after');
                return Gdk.DragAction.MOVE;
            };
            drop.connect('enter', (_drop, _x, y) => mark(y));
            drop.connect('motion', (_drop, _x, y) => mark(y));
            drop.connect('leave', unmark);
            drop.connect('drop', (_drop, _value, _x, y) => {
                unmark();
                if (!dragged || layoutChanged)
                    return false;
                move(dragged, group, target(y).gap);
                return true;
            });
            group.add_controller(drop);
        };
        acceptDrops(outside);
        acceptDrops(inside);

        // Wait for the popover to close. Rendering or closing the window
        // removes this source before the originating row can become stale.
        const viaMenu = (run: () => void) => () => {
            if (pendingMove || cancel.is_cancelled())
                return;
            pendingMove = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                pendingMove = 0;
                focusMenu = true;
                try {
                    run();
                } finally {
                    focusMenu = false;
                }
                return GLib.SOURCE_REMOVE;
            });
        };

        const render = () => {
            if (saving || dragged || cancel.is_cancelled())
                return;
            if (pendingMove) {
                GLib.source_remove(pendingMove);
                pendingMove = 0;
            }
            resetRow.sensitive = ['outside', 'inside'].some(key => settings.get_strv(key).length > 0);
            const groups = split();
            for (const [group, rows] of contents) {
                for (const row of rows)
                    group.remove(row);
            }
            const section = (group: Adw.PreferencesGroup, items: App[], empty: string) => {
                const rows: Adw.ActionRow[] = [];
                contents.set(group, rows);
                if (items.length === 0) {
                    const row = new Adw.ActionRow({title: empty, sensitive: false});
                    rows.push(row);
                    group.add(row);
                }
                items.forEach((app, index) => {
                    const row = new Adw.ActionRow({title: app.name, use_markup: false, title_lines: 1});
                    row.add_prefix(new Gtk.Image({
                        pixel_size: 20, gicon: Gio.Icon.new_for_string(app.icon),
                        css_classes: ['apptray-icon'], use_fallback: true,
                    }));
                    row.add_prefix(new Gtk.Image({
                        icon_name: 'list-drag-handle-symbolic', css_classes: ['dim-label'],
                    }));
                    const last = index === items.length - 1;
                    const up = () => move(app.id, group, index - 1);
                    const down = () => move(app.id, group, index + 2);
                    draggable(row, active => {
                        dragged = active ? app.id : undefined;
                        if (!active) {
                            if (pendingApps)
                                apps = pendingApps;
                            pendingApps = undefined;
                            layoutChanged = false;
                            render();
                        }
                    }, offset => {
                        // Stepping past the end of a list continues in the other.
                        if (offset < 0 && index > 0)
                            up();
                        else if (offset > 0 && !last)
                            down();
                        else if (offset < 0 && group === inside)
                            move(app.id, outside);
                        else if (offset > 0 && group === outside)
                            move(app.id, inside, 0);
                    });
                    const other = group === outside ? inside : outside;
                    const button = moveMenu(app.name, [
                        [_('Move Up'), index > 0, viaMenu(up)],
                        [_('Move Down'), !last, viaMenu(down)],
                        [other === inside ? _('Move to Tray Menu') : _('Move to Panel'), true,
                            viaMenu(() => move(app.id, other))],
                    ]);
                    row.add_suffix(button);
                    rows.push(row);
                    group.add(row);
                    if (focus === app.id)
                        (focusMenu ? button : row).grab_focus();
                });
            };
            section(outside, groups.outside, apps.length ? _('Drag apps here') : _('No apps on the panel'));
            const empty = available ? _('No background apps') : _('Enable appTRAY to see running apps');
            section(inside, groups.inside, apps.length ? _('All apps are on the panel') : empty);
            focus = undefined;
        };

        const changed = ['outside', 'inside'].map(key => settings.connect(`changed::${key}`, () => {
            if (saving)
                return;
            undo?.dismiss();
            layoutChanged = !!dragged;
            render();
        }));
        let proxy: Gio.DBusProxy | undefined;
        let signal = 0;
        window.connect('close-request', () => {
            Gtk.StyleContext.remove_provider_for_display(window.get_display(), css);
            cancel.cancel();
            if (pendingMove) {
                GLib.source_remove(pendingMove);
                pendingMove = 0;
            }
            for (const id of changed)
                settings.disconnect(id);
            if (signal)
                proxy?.disconnect(signal);
            return false;
        });
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, 'org.gnome.Shell', APP_PATH, APP_INTERFACE, cancel, (_source, result) => {
                if (cancel.is_cancelled())
                    return;
                try {
                    proxy = Gio.DBusProxy.new_for_bus_finish(result);
                } catch {
                    render();
                    return;
                }
                const refresh = () => {
                    available = proxy?.get_cached_property('Available')?.unpack() === true;
                    const value = proxy?.get_cached_property('Apps');
                    const list = available && value?.get_type_string() === APP_TYPE
                        ? value.deepUnpack() as AppInfo[] : [];
                    const next = list.map(([id, name, icon]) => ({id, name, icon}));
                    if (dragged) {
                        pendingApps = next;
                    } else {
                        apps = next;
                        render();
                    }
                };
                signal = proxy.connect('g-properties-changed', refresh);
                refresh();
            });
    }
}
