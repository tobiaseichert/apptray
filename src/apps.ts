// SPDX-License-Identifier: GPL-2.0-or-later
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {ONE_PASSWORD, stringProperty, type Target, type Tray} from './tray.js';

export interface Entry {
    id: string;
    name: string;
    app?: Shell.App;
    target?: Target;
    custom?: string;
}

const known = [
    {id: '1password', name: '1Password', desktop: ONE_PASSWORD},
    {id: 'steam', name: 'Steam', desktop: 'com.valvesoftware.Steam'},
];

// Match these by exact app ID. Their names are too generic for aliases, and
// their desktop IDs must stay the saved panel IDs.
const artwork = new Map([
    ['io.github.kolunmi.Bazaar', 'bazaar'],
    ['org.gnome.Calendar', 'calendar'],
    ['org.gnome.NautilusPreviewer', 'sushi'],
    ['org.gnome.World.PikaBackup', 'pika-backup'],
    ['org.gnome.clocks', 'clocks'],
]);

function normalize(value: string) {
    return value.toLowerCase().replace(/\.desktop$/, '').split('.').pop()!
        .replace(/[-_ ](status[-_ ]icon|tray|indicator|symbolic)([-_]\d+)?$/, '')
        .replace(/[-_ ]/g, '');
}

export function entries(tray: Tray) {
    const system = Shell.AppSystem.get_default();
    const running = system.get_running();
    const result = new Map<string, Entry>();
    const aliases = new Map<string, Entry>();

    function add(id: string, title: string, target?: Target) {
        const ids = [id, title].filter(Boolean);
        const keys = ids.map(normalize);
        const custom = known.find(k => keys.includes(k.id) || keys.includes(normalize(k.desktop)));
        if (custom)
            ids.unshift(custom.id, custom.desktop);
        // Native packages may install both 1password.desktop and the
        // reverse-DNS launcher. Prefer the one that owns the open window.
        let app = custom && running.find(candidate =>
            ids.includes(candidate.get_id().replace(/\.desktop$/, '')));
        for (const candidate of ids) {
            if (app)
                break;
            app = system.lookup_app(`${candidate.replace(/\.desktop$/, '')}.desktop`) ??
                system.lookup_desktop_wmclass(candidate);
        }
        // Prefer stable identities over instance numbers and D-Bus addresses
        // so an app can reclaim its position after a restart.
        const key = custom?.id || app?.get_id() ||
            id.replace(/_status_icon_\d+$/i, '') || title || target!.key;
        let entry = result.get(key);
        if (target && !entry)
            entry = keys.map(k => aliases.get(k)).find(e => e && (!custom || !e.custom));
        if (!entry) {
            entry = {id: key, app, name: app?.get_name() || title || id || target!.name};
            result.set(key, entry);
        }
        // A custom match can arrive after a generic entry from the portal.
        if (custom) {
            entry.name = custom.name;
            entry.id = custom.id;
            entry.custom = custom.id;
            entry.app = app ?? entry.app;
        }
        entry.custom ??= artwork.get((app?.get_id() ?? id).replace(/\.desktop$/, ''));
        if (target) {
            entry.target ??= target;
            entry.app ??= app;
        } else {
            for (const alias of [...keys, normalize(entry.name)])
                aliases.set(alias, entry);
        }
    }

    for (const id of tray.background)
        add(id, '');
    for (const target of tray.items.values()) {
        const p = target.props;
        if (p && stringProperty(p.Status) !== 'Passive')
            add(stringProperty(p.Id), stringProperty(p.Title), target);
    }
    return [...result.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function symbolic(dir: Gio.File, id: string) {
    return new Gio.FileIcon({file: dir.get_child('icons').get_child(`${id}-symbolic.svg`)});
}

// StatusNotifierItem sends network-order ARGB. GdkPixbuf consumes RGBA.
export function pixmap(value?: GLib.Variant) {
    if (value?.get_type_string() !== 'a(iiay)')
        return null;
    // Pick a size before copying pixels into JS. Icon packs normally contain
    // just a few sizes, so cap the number of descriptors we inspect as well.
    let best: GLib.Variant | undefined;
    let distance = Infinity;
    const count = Math.min(value.n_children(), 64);
    for (let i = 0; i < count; i++) {
        const size = value.get_child_value(i);
        const w = size.get_child_value(0).get_int32();
        const h = size.get_child_value(1).get_int32();
        if (w <= 0 || h <= 0 || w > 1024 || h > 1024 ||
            size.get_child_value(2).n_children() !== w * h * 4)
            continue;
        if (Math.abs(w - 32) < distance) {
            distance = Math.abs(w - 32);
            best = size;
        }
    }
    if (!best)
        return null;
    const [w, h, data] = best.deepUnpack() as [number, number, Uint8Array];
    const rgba = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 4) {
        rgba[i] = data[i + 1];
        rgba[i + 1] = data[i + 2];
        rgba[i + 2] = data[i + 3];
        rgba[i + 3] = data[i];
    }
    return GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(rgba),
        GdkPixbuf.Colorspace.RGB, true, 8, w, h, w * 4);
}

export function icons(dir: Gio.File, entry: Entry) {
    const fallback = entry.app?.get_icon() ??
        new Gio.ThemedIcon({name: 'application-x-executable-symbolic'});
    if (entry.custom)
        return {gicon: symbolic(dir, entry.custom), fallback_gicon: fallback};
    const props = entry.target?.props;
    let name = stringProperty(props?.IconName);
    const path = stringProperty(props?.IconThemePath);
    if (path && name && GLib.path_is_absolute(path) && !name.includes('/')) {
        const theme = new St.IconTheme();
        theme.prepend_search_path(path);
        name = theme.lookup_icon(name, 32, 0 as St.IconLookupFlags)?.get_filename() ?? name;
    }
    const image = pixmap(props?.IconPixmap);
    if (!name)
        return {gicon: image ?? fallback, fallback_gicon: fallback};
    const gicon = GLib.path_is_absolute(name)
        ? new Gio.FileIcon({file: Gio.File.new_for_path(name)})
        : new Gio.ThemedIcon({name});
    return {gicon, fallback_gicon: image ?? fallback};
}

export function appIcon(dir: Gio.File, entry: Entry, panel = false) {
    const icon = new St.Icon({
        ...icons(dir, entry),
        style_class: panel ? 'system-status-icon' : 'apptray-icon',
        y_align: Clutter.ActorAlign.CENTER,
    });
    icon.add_effect(new Clutter.DesaturateEffect({factor: 1}));
    return icon;
}
