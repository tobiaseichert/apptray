// SPDX-License-Identifier: GPL-2.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {OpenApps} from './windows.js';

const WATCHER = 'org.kde.StatusNotifierWatcher';
const PATH = '/StatusNotifierWatcher';
const ITEM = 'org.kde.StatusNotifierItem';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const MONITOR = 'org.freedesktop.background.Monitor';
const PERMISSIONS = 'org.freedesktop.impl.portal.PermissionStore';
const PERMISSIONS_PATH = '/org/freedesktop/impl/portal/PermissionStore';
export const ONE_PASSWORD = 'com.onepassword.OnePassword';
const MENU = 'com.canonical.dbusmenu';
const XML = `<node><interface name="${WATCHER}">
  <method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>
  <method name="RegisterStatusNotifierHost"><arg type="s" direction="in"/></method>
  <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
  <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
  <property name="ProtocolVersion" type="i" access="read"/>
  <signal name="StatusNotifierItemRegistered"><arg type="s"/></signal>
  <signal name="StatusNotifierItemUnregistered"><arg type="s"/></signal>
  <signal name="StatusNotifierHostRegistered"/>
</interface></node>`;

export function address(service: string, sender = '') {
    const slash = service.indexOf('/');
    const name = slash < 0 ? service : service.slice(0, slash) || sender;
    const path = slash < 0 ? '/StatusNotifierItem' : service.slice(slash);
    return Gio.dbus_is_name(name) && GLib.Variant.is_object_path(path)
        ? {name, path, key: name + path} : null;
}

type Props = Record<string, GLib.Variant>;
// Only unpack the variant types defined by the indicator and menu protocols.
export function stringProperty(value?: GLib.Variant) {
    return value?.get_type_string() === 's' ? value.unpack() as string : '';
}

export function menuPath(target?: Target) {
    const value = target?.props?.Menu;
    // Some indicators send an object path as a string.
    const path = value?.get_type_string() === 'o' ? value.unpack() as string : stringProperty(value);
    return path && path !== '/' && path !== '/NO_DBUSMENU' && GLib.Variant.is_object_path(path)
        ? path : null;
}

type MenuItem = [number, Props];
export interface Target {
    key: string;
    name: string;
    path: string;
    owner?: string;
    watch?: number;
    signal?: number;
    loading?: boolean;
    dirty?: boolean;
    props?: Props;
}

function call(name: string, path: string, iface: string, method: string,
    params: GLib.Variant, reply: string, cancellable: Gio.Cancellable): Promise<GLib.Variant> {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(name, path, iface, method, params, new GLib.VariantType(reply),
            Gio.DBusCallFlags.NO_AUTO_START, 4000, cancellable, (bus, result) => {
                try {
                    resolve(bus!.call_finish(result));
                } catch (error) {
                    reject(error);
                }
            });
    });
}

export class Tray {
    items = new Map<string, Target>();
    private portalApps: string[] = [];
    private allowed: string[] = [];
    private openAllowed: string[] = [];
    private permissionWatch = 0;
    private permissionSignal = 0;
    private onePasswordRunning = false;
    private onePasswordWatch = 0;
    cancel = new Gio.Cancellable();
    bus = Gio.DBus.session;
    monitorWatch = 0;
    watcherWatch = 0;
    monitorSignal = 0;
    watcherSignal = 0;
    ownership = 0;
    monitorRequest: object | null = null;
    listRequest: object | null = null;
    exported: Gio.DBusExportedObject | null = null;

    private exportFailed = false;
    private permissionRequest: object | null = null;
    readonly openApps = new OpenApps(() => this.updateOpen());

    constructor(public changed: () => void) {
        try {
            this.start();
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    private start() {
        // 1Password can own its application name without exporting an
        // indicator or appearing in the portal. Never start it for discovery.
        this.onePasswordWatch = Gio.bus_watch_name_on_connection(this.bus, ONE_PASSWORD,
            Gio.BusNameWatcherFlags.NONE, () => this.setOnePasswordRunning(true),
            () => this.setOnePasswordRunning(false));
        // The portal omits apps with open windows from its monitor. Its saved
        // permissions identify the apps that can run in the background.
        this.permissionWatch = Gio.bus_watch_name_on_connection(this.bus, PERMISSIONS,
            Gio.BusNameWatcherFlags.AUTO_START, (_bus, _name, owner) => this.permissions(owner),
            () => this.permissions(null));
        this.monitorWatch = Gio.bus_watch_name_on_connection(this.bus, MONITOR, 0,
            (_bus, _name, owner) => this._monitor(owner), () => this._monitor(null));
        this.watcherWatch = Gio.bus_watch_name_on_connection(this.bus, WATCHER, 0,
            (_bus, _name, owner) => this._watcher(owner), () => this._watcher(null));
    }

    private setOnePasswordRunning(running: boolean) {
        if (this.onePasswordRunning === running)
            return;
        this.onePasswordRunning = running;
        this.changed();
    }

    get background() {
        return [...new Set([...this.portalApps, ...this.openAllowed,
            ...this.onePasswordRunning ? [ONE_PASSWORD] : []])];
    }

    private permissions(owner: string | null) {
        if (this.cancel.is_cancelled())
            return;
        this.permissionRequest = null;
        if (this.permissionSignal)
            this.bus.signal_unsubscribe(this.permissionSignal);
        this.permissionSignal = 0;
        if (!owner) {
            this.allowed = [];
            this.updateOpen();
            return;
        }
        // Changed already carries the complete permission map. A newer signal
        // supersedes any outstanding initial Lookup for this service owner.
        this.permissionSignal = this.bus.signal_subscribe(owner, PERMISSIONS,
            'Changed', PERMISSIONS_PATH, 'background', 0, (_bus, _sender, _path, _iface, _name, data) => {
                if (data.get_type_string() !== '(ssbva{sas})' ||
                    stringProperty(data.get_child_value(1)) !== 'background')
                    return;
                this.permissionRequest = null;
                this.setPermissions(data.get_child_value(2).get_boolean() ? null : data.get_child_value(4));
            });
        this.loadPermissions(owner);
    }

    private async loadPermissions(owner: string) {
        const request = this.permissionRequest = {};
        try {
            const result = await call(owner, PERMISSIONS_PATH, PERMISSIONS, 'Lookup',
                new GLib.Variant('(ss)', ['background', 'background']), '(a{sas}v)', this.cancel);
            if (request === this.permissionRequest)
                this.setPermissions(result.get_child_value(0));
        } catch (error) {
            // An absent entry is normal. Transient errors are not revocations.
            if (request === this.permissionRequest && error instanceof GLib.Error &&
                Gio.DBusError.get_remote_error(error) === 'org.freedesktop.portal.Error.NotFound')
                this.setPermissions(null);
        }
    }

    private setPermissions(value: GLib.Variant | null) {
        const permissions = (value?.deepUnpack() ?? {}) as Record<string, string[]>;
        this.allowed = Object.keys(permissions).filter(id => permissions[id][0] === 'yes');
        this.updateOpen();
    }

    private updateOpen() {
        const open = this.allowed.filter(id => this.openApps.has(id));
        if (open.join() === this.openAllowed.join())
            return;
        this.openAllowed = open;
        this.changed();
    }

    _monitor(owner: string | null) {
        if (this.cancel.is_cancelled())
            return;
        if (this.monitorSignal)
            this.bus.signal_unsubscribe(this.monitorSignal);
        this.monitorSignal = 0;
        this.portalApps = [];
        this.changed();
        const path = '/org/freedesktop/background/monitor';
        const refresh = async () => {
            const request = this.monitorRequest = {};
            try {
                const result = await call(owner!, path, PROPERTIES, 'Get',
                    new GLib.Variant('(ss)', [MONITOR, 'BackgroundApps']), '(v)', this.cancel);
                const apps = result.get_child_value(0).get_variant();
                if (request === this.monitorRequest && !this.cancel.is_cancelled()) {
                    if (apps.get_type_string() !== 'aa{sv}')
                        return;
                    this.portalApps = (apps.deepUnpack() as Props[])
                        .map(a => stringProperty(a.app_id)).filter(Boolean);
                    this.changed();
                }
            } catch {
                // The portal may stop between the notification and the read.
            }
        };
        this.monitorRequest = null;
        if (owner) {
            this.monitorSignal = this.bus.signal_subscribe(owner, PROPERTIES,
                'PropertiesChanged', path, MONITOR, 0, refresh);
            refresh();
        }
    }

    _watcher(owner: string | null) {
        if (this.cancel.is_cancelled())
            return;
        if (this.watcherSignal)
            this.bus.signal_unsubscribe(this.watcherSignal);
        this.watcherSignal = 0;
        this.listRequest = null;
        if (!owner) {
            for (const key of this.items.keys())
                this._remove(key);
            if (!this.ownership && !this.exportFailed) {
                this.ownership = Gio.bus_own_name_on_connection(this.bus, WATCHER,
                    Gio.BusNameOwnerFlags.DO_NOT_QUEUE, () => this._export(), () => {
                        this._unexport();
                    });
            }
        } else if (owner !== this.bus.get_unique_name() || !this.ownership) {
            this.exportFailed = false;
            // Another host owns the watcher. Subscribe before taking the snapshot.
            const refresh = async () => {
                const request = this.listRequest = {};
                try {
                    const result = await call(owner!, PATH, PROPERTIES, 'Get',
                        new GLib.Variant('(ss)', [WATCHER, 'RegisteredStatusNotifierItems']),
                        '(v)', this.cancel);
                    if (this.listRequest !== request || this.cancel.is_cancelled())
                        return;
                    const value = result.get_child_value(0).get_variant();
                    if (value.get_type_string() !== 'as')
                        return;
                    const keys = new Set<string>();
                    for (const service of value.deepUnpack() as string[]) {
                        const target = address(service);
                        if (target) {
                            keys.add(target.key);
                            if (!this.items.has(target.key))
                                this._add(target);
                        }
                    }
                    for (const key of this.items.keys()) {
                        if (!keys.has(key))
                            this._remove(key);
                    }
                } catch {
                    // A disappearing watcher is handled by the name watch.
                }
            };
            this.watcherSignal = this.bus.signal_subscribe(owner, WATCHER, null,
                PATH, null, 0, refresh);
            refresh();
        }
    }

    _export() {
        if (this.cancel.is_cancelled())
            return;
        const {items} = this;
        const register = (target: Target) => this._add(target);
        const watcher = Gio.DBusExportedObject.wrapJSObject(XML, {
            get RegisteredStatusNotifierItems() {
                return [...items.keys()];
            },
            IsStatusNotifierHostRegistered: true,
            ProtocolVersion: 0,
            RegisterStatusNotifierHost() {},
            RegisterStatusNotifierItemAsync([service]: [string], invocation: Gio.DBusMethodInvocation) {
                const target = address(service, invocation.get_sender() ?? '');
                if (!target) {
                    invocation.return_dbus_error('org.freedesktop.DBus.Error.InvalidArgs',
                        'Expected a bus name or object path');
                    return;
                }
                register(target);
                invocation.return_value(null);
            },
        });
        try {
            watcher.export(this.bus, PATH);
            this.exported = watcher;
            watcher.emit_signal('StatusNotifierHostRegistered', new GLib.Variant('()', []));
        } catch (error) {
            // Releasing the name triggers another vanished notification. Avoid a retry loop.
            this.exportFailed = true;
            this._unexport();
            logError(error);
        }
    }

    _unexport() {
        this.exported?.unexport();
        this.exported = null;
        if (this.ownership)
            Gio.bus_unown_name(this.ownership);
        this.ownership = 0;
    }

    _announce(key: string, event: string) {
        this.exported?.emit_property_changed('RegisteredStatusNotifierItems',
            new GLib.Variant('as', [...this.items.keys()]));
        this.exported?.emit_signal(`StatusNotifierItem${event}`, new GLib.Variant('(s)', [key]));
    }

    _add(target: Target) {
        if (this.cancel.is_cancelled())
            return;
        const {key, name, path} = target;
        if (this.items.has(key)) {
            this._refresh(this.items.get(key)!);
            return;
        }
        this.items.set(key, target);
        target.watch = Gio.bus_watch_name_on_connection(this.bus, name, 0,
            (_bus, _name, owner) => {
                if (this.items.get(key) !== target)
                    return;
                target.owner = owner;
                target.signal = this.bus.signal_subscribe(owner, null, null, path, null,
                    0, (_conn, _sender, _path, iface) => {
                        if (iface === ITEM || iface === PROPERTIES)
                            this._refresh(target);
                    });
                this._refresh(target);
            }, () => {
                if (this.items.get(key) === target)
                    this._remove(key);
            });
        this._announce(key, 'Registered');
    }

    async _refresh(target: Target) {
        if (!target.owner)
            return;
        if (target.loading) {
            target.dirty = true;
            return;
        }
        target.loading = true;
        try {
            const result = await call(target.owner!, target.path, PROPERTIES, 'GetAll',
                new GLib.Variant('(s)', [ITEM]), '(a{sv})', this.cancel);
            if (this.items.get(target.key) === target) {
                target.props = result.get_child_value(0).deepUnpack() as Props;
                this.changed();
            }
        } catch {
            // An indicator can disappear while its properties are in flight.
        } finally {
            target.loading = false;
            if (target.dirty && this.items.get(target.key) === target) {
                target.dirty = false;
                this._refresh(target);
            }
        }
    }

    _remove(key: string) {
        const target = this.items.get(key);
        if (!target)
            return;
        if (target.watch)
            Gio.bus_unwatch_name(target.watch);
        if (target.signal)
            this.bus.signal_unsubscribe(target.signal);
        this.items.delete(key);
        this._announce(key, 'Unregistered');
        this.changed();
    }

    context(target: Target, x: number, y: number, cancel: Gio.Cancellable) {
        return call(target.owner!, target.path, ITEM, 'ContextMenu',
            new GLib.Variant('(ii)', [x, y]), '()', cancel);
    }

    activate(target: Target) {
        return call(target.owner!, target.path, ITEM, 'Activate',
            new GLib.Variant('(ii)', [0, 0]), '()', this.cancel);
    }

    async menu(target: Target, path: string, id: number, limit: number, cancel: Gio.Cancellable) {
        await call(target.owner!, path, MENU, 'AboutToShow',
            new GLib.Variant('(i)', [id]), '(b)', cancel).catch(() => {});
        if (cancel.is_cancelled())
            return [];
        const result = await call(target.owner!, path, MENU, 'GetLayout',
            new GLib.Variant('(iias)', [id, 1, ['label', 'visible', 'enabled',
                'type', 'children-display', 'toggle-state']]), '(u(ia{sv}av))', cancel);
        // Read only the requested level and budget, even if a service returned its whole tree.
        const children = result.get_child_value(1).get_child_value(2);
        const count = Math.min(children.n_children(), limit);
        const items: MenuItem[] = [];
        for (let i = 0; i < count; i++) {
            const child = children.get_child_value(i).get_variant();
            if (child.get_type_string() === '(ia{sv}av)') {
                items.push([child.get_child_value(0).get_int32(),
                    child.get_child_value(1).deepUnpack() as Props]);
            }
        }
        return items;
    }

    click(target: Target, path: string, id: number, time: number) {
        return call(target.owner!, path, MENU, 'Event',
            new GLib.Variant('(isvu)', [id, 'clicked', new GLib.Variant('i', 0), time]),
            '()', this.cancel);
    }

    destroy() {
        if (this.cancel.is_cancelled())
            return;
        this.permissionRequest = null;
        this.cancel.cancel();
        this.changed = () => {};
        this.openApps.destroy();
        if (this.permissionSignal)
            this.bus.signal_unsubscribe(this.permissionSignal);
        for (const id of [this.permissionWatch, this.onePasswordWatch, this.monitorWatch, this.watcherWatch]) {
            if (id)
                Gio.bus_unwatch_name(id);
        }
        if (this.monitorSignal)
            this.bus.signal_unsubscribe(this.monitorSignal);
        if (this.watcherSignal)
            this.bus.signal_unsubscribe(this.watcherSignal);
        this._unexport();
        for (const key of this.items.keys())
            this._remove(key);
    }
}
