// SPDX-License-Identifier: GPL-2.0-or-later
import type Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Shell and the GTK preferences process share IDs and order, never actors.
export const APP_PATH = '/org/gnome/Shell/Extensions/AppTray';
export const APP_INTERFACE = 'org.gnome.Shell.Extensions.AppTray';
export const APP_TYPE = 'a(sss)';
export type AppInfo = [id: string, name: string, icon: string];

export function splitApps<T extends {id: string}>(apps: T[], outside: string[], inside: string[]) {
    const byId = new Map(apps.map(app => [app.id, app]));
    const take = (order: string[]) => order.flatMap(id => {
        const app = byId.get(id);
        byId.delete(id);
        return app ? [app] : [];
    });
    const onPanel = take(outside);
    // entries() supplies alphabetical order for apps nobody has arranged.
    return {outside: onPanel, inside: [...take(inside), ...byId.values()]};
}

// Place an app in a gap between the visible apps of a list, from 0 to
// shown.length. Closed apps in the saved order retain their positions.
export function place(saved: string[], shown: string[], id: string, gap: number) {
    const order = [...new Set([...saved, ...shown])];
    const from = shown.indexOf(id);
    if (from < 0) {
        const rest = order.filter(other => other !== id);
        return rest.toSpliced(gap < shown.length ? rest.indexOf(shown[gap]) : rest.length, 0, id);
    }
    const next = shown.toSpliced(from, 1);
    next.splice(gap > from ? gap - 1 : gap, 0, id);
    const active = new Set(shown);
    let i = 0;
    return order.map(other => active.has(other) ? next[i++] : other);
}

// The preferences window owns this delayed GSettings instance. Never publish
// half a move if the other key is locked or a write fails.
export function saveLayout(settings: Gio.Settings, panel: string[], tray: string[]) {
    try {
        for (const [key, ids] of Object.entries({outside: panel, inside: tray})) {
            if (GLib.strv_equal(settings.get_strv(key), ids))
                continue;
            if (!settings.is_writable(key) || !settings.set_strv(key, ids))
                return false;
        }
        settings.apply();
        return true;
    } finally {
        if (settings.get_has_unapplied())
            settings.revert();
    }
}
