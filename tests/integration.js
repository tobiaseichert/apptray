// SPDX-License-Identifier: GPL-2.0-or-later
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {entries, pixmap} from './apps.js';
import {APP_INTERFACE, APP_PATH} from './placement.js';
import {menuPath, Tray} from './tray.js';

const bus = Gio.DBus.session;
const uuid = 'apptray@apptray';
const wait = ms => new Promise(resolve => GLib.timeout_add_once(0, ms, resolve));
const str = s => new GLib.Variant('s', s);

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

async function until(condition, message, timeout = 5000) {
    const end = GLib.get_monotonic_time() + timeout * 1000;
    while (!condition()) {
        if (GLib.get_monotonic_time() >= end)
            throw new Error(message);
        await wait(50);
    }
}

async function testPermissionRace() {
    const iface = 'org.freedesktop.impl.portal.PermissionStore';
    const path = '/org/freedesktop/impl/portal/PermissionStore';
    let lookup;
    const store = Gio.DBusExportedObject.wrapJSObject(`<node><interface name="${iface}">
        <method name="Lookup"><arg type="s"/><arg type="s"/>
          <arg type="a{sas}" direction="out"/><arg type="v" direction="out"/>
        </method></interface></node>`, {
        LookupAsync(_args, invocation) {
            lookup = invocation;
        },
    });
    store.export(bus, path);
    class TestTray extends Tray {
        start() {
            this.permissions(bus.get_unique_name());
        }
    }
    const host = new TestTray(() => {});
    try {
        await until(() => lookup, 'Permission lookup missing');
        bus.emit_signal(null, path, iface, 'Changed', new GLib.Variant('(ssbva{sas})',
            ['background', 'background', false, str(''), {Current: ['yes']}]));
        await until(() => host.allowed.includes('Current'), 'New permission missing');
        lookup.return_value(new GLib.Variant('(a{sas}v)', [{Stale: ['yes']}, str('')]));
        await wait(100);
        assert(host.allowed.join() === 'Current', 'Stale lookup replaced newer permissions');
        host.permissions(null);
        assert(!host.allowed.length, 'Lost store retained permissions');
    } finally {
        host.destroy();
        store.unexport();
    }
}

async function capture(name, height = 340) {
    const file = Gio.File.new_for_path(`${GLib.getenv('APPTRAY_TMP')}/${name}.png`);
    const stream = file.create(0, null);
    await new Shell.Screenshot().screenshot_area(860, 0, 420, height, stream);
    stream.close(null);
}

async function run() {
    Main.overview.hide();
    await wait(600);
    const extension = Main.extensionManager.lookup(uuid).stateObj;
    const {button, tray} = extension;
    const controls = Main.panel.statusArea.quickSettings.container;
    assert(button.container.get_next_sibling() === controls, 'Wrong panel position');
    const rows = () => extension.button.menu.box.get_children();
    const row = label => rows().find(r => r.label?.text === label);
    assert(row('No background apps'), 'Missing empty state');

    // The native app can be open with neither a portal entry nor an indicator.
    const startOnePassword = () => Gio.bus_own_name_on_connection(bus,
        'com.onepassword.OnePassword', Gio.BusNameOwnerFlags.DO_NOT_QUEUE, null, null);
    const firstOwner = startOnePassword();
    await until(() => row('1Password')?.sensitive, '1Password was not discovered');
    assert(row('1Password')?.sensitive && rows().length === 4,
        'Missing launchable 1Password row from its bus name alone');
    Gio.bus_unown_name(firstOwner);
    await until(() => row('No background apps'), '1Password did not exit');
    assert(row('No background apps') && !row('1Password'), 'Stale 1Password row after exit');
    const owner = startOnePassword();

    const monitor = Gio.DBusExportedObject.wrapJSObject(`<node>
      <interface name="org.freedesktop.background.Monitor">
        <property name="BackgroundApps" type="aa{sv}" access="read"/>
      </interface></node>`, {
        BackgroundApps: [{app_id: str('com.valvesoftware.Steam')},
            {app_id: str('1password')}],
    });
    monitor.export(bus, '/org/freedesktop/background/monitor');
    tray._monitor(bus.get_unique_name());
    const events = {activated: 0};
    let clicked = 0;
    let extraItems = 0;
    const objects = [monitor];
    for (const id of ['Steam', 'Music', '1Password_status_icon_1']) {
        const path = `/Indicator/${id}`;
        const object = Gio.DBusExportedObject.wrapJSObject(`<node>
          <interface name="org.kde.StatusNotifierItem">
            <property name="Id" type="s" access="read"/>
            <property name="Title" type="s" access="read"/>
            <property name="Menu" type="o" access="read"/>
            <property name="IconName" type="s" access="read"/>
            <property name="IconPixmap" type="a(iiay)" access="read"/>
            <method name="Activate"><arg type="i"/><arg type="i"/></method>
          </interface></node>`, {
            Id: id, Title: id.includes('_status_icon_') ? '' : id,
            Menu: '/Menu', IconName: 'audio-x-generic',
            IconPixmap: [[1, 1, new Uint8Array([255, 255, 0, 0])]],
            Activate() {
                events.activated++;
            },
        });
        object.export(bus, path);
        objects.push(object);
        await bus.call('org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher',
            'org.kde.StatusNotifierWatcher', 'RegisterStatusNotifierItem',
            new GLib.Variant('(s)', [path]), null, 0, 3000, null);
    }
    const menu = Gio.DBusExportedObject.wrapJSObject(`<node>
      <interface name="com.canonical.dbusmenu">
        <method name="AboutToShow"><arg type="i"/><arg type="b" direction="out"/></method>
        <method name="GetLayout"><arg type="i"/><arg type="i"/><arg type="as"/>
          <arg type="u" direction="out"/><arg type="(ia{sv}av)" direction="out"/></method>
        <method name="Event"><arg type="i"/><arg type="s"/><arg type="v"/><arg type="u"/></method>
      </interface></node>`, {
        AboutToShow: () => false,
        GetLayout: parent => [1, [parent, {}, parent === 50 ? [
            new GLib.Variant('(ia{sv}av)', [8, {label: str('_Library')}, []]),
        ] : [
            str('invalid child'),
            new GLib.Variant('(ia{sv}av)', [6, {label: new GLib.Variant('i', 42)}, []]),
            new GLib.Variant('(ia{sv}av)', [7, {label: str('_Settings')}, []]),
            new GLib.Variant('(ia{sv}av)', [50, {label: str('Games'), 'children-display': str('submenu')}, []]),
            ...Array.from({length: extraItems}, (_, i) =>
                new GLib.Variant('(ia{sv}av)', [100 + i, {label: str(`Item ${i + 1}`)}, []])),
        ]]],
        Event(id) {
            clicked = id;
        },
    });
    menu.export(bus, '/Menu');
    objects.push(menu);
    await until(() => rows().length === 6 && row('Music') && row('Steam'), 'Indicators missing');
    assert(rows().length === 6 && row('Music') && row('1Password') && row('Steam'),
        `Unexpected rows: ${rows().map(r => r.label?.text)}`);
    const password = entries(tray).find(entry => entry.name === '1Password');
    assert(password?.target?.props.Id.unpack() === '1Password_status_icon_1' &&
        password.custom === '1password' && password.app,
    'The merged 1Password row must retain its indicator, custom icon and launcher');
    const bad = new GLib.Variant('i', 42);
    const malformed = {key: 'broken', name: 'broken', props: {Title: bad, Id: bad, Menu: str('invalid')}};
    assert(!menuPath(malformed) && !pixmap(bad) &&
        !pixmap(new GLib.Variant('a(iiay)', [[2, 2, new Uint8Array([0])]])), 'Invalid indicator data');
    assert(entries({background: [], items: new Map([['broken', malformed]])})[0].name === 'broken',
        'Invalid names should fall back to the bus name');
    const secondHost = new Tray(() => {});
    await until(() => secondHost.items.size === 3 &&
        [...secondHost.items.values()].every(item => item.props), 'Second host did not load');
    assert(!secondHost.exported && secondHost.items.size === 3 &&
        [...secondHost.items.values()].every(item => item.props?.Id),
    'Second host should discover the existing watcher and all items');
    secondHost.destroy();
    secondHost.destroy();
    let failed;
    class FailingTray extends Tray {
        start() {
            super.start();
            failed = this;
            throw new Error('test initialization failure');
        }
    }
    try {
        new FailingTray(() => {});
    } catch (error) {
        assert(error.message === 'test initialization failure', 'Unexpected constructor failure');
    }
    assert(failed?.cancel.is_cancelled(), 'Failed construction must release watchers');

    await testPermissionRace();
    const device = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    async function hover(actor) {
        const [x, y] = actor.get_transformed_position();
        device.notify_absolute_motion(GLib.get_monotonic_time(), x + actor.width / 2, y + actor.height / 2);
        await wait(120);
    }
    async function click(actor, key = Clutter.BUTTON_PRIMARY) {
        await hover(actor);
        device.notify_button(GLib.get_monotonic_time(), key, Clutter.ButtonState.PRESSED);
        await wait(90);
        device.notify_button(GLib.get_monotonic_time(), key, Clutter.ButtonState.RELEASED);
        await wait(500);
    }
    for (let i = 0; i < 2; i++) {
        device.notify_absolute_motion(GLib.get_monotonic_time(), 600, 400);
        await wait(100);
    }
    await click(button);
    assert(button.menu.isOpen, 'Tray did not open');
    await capture('apps');
    await hover(row('Steam'));
    await capture('steam-hover');
    const music = row('Music');
    assert(music.get_theme_node().get_transition_duration() === 0, 'Hover-out delay');
    await hover(music);
    assert(music.active && music.get_theme_node().get_transition_duration() === 0, 'Hover-in delay');
    await click(row('Music'));
    assert(!button.menu.isOpen && events.activated === 1, 'Left-click should activate once');

    const keyboard = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    async function press(key) {
        for (const state of [Clutter.KeyState.PRESSED, Clutter.KeyState.RELEASED])
            keyboard.notify_keyval(GLib.get_monotonic_time(), key, state);
        await wait(500);
    }
    await click(button);
    row('Music').grab_key_focus();
    await press(Clutter.KEY_Down);
    assert(row('Steam').active, 'Down should reach the next app');
    await press(Clutter.KEY_Up);
    await press(Clutter.KEY_Return);
    assert(!button.menu.isOpen && events.activated === 2, 'Enter should open the app');
    const panelOrder = () => extension.panelApps.get_children().map(b => b.accessible_name).join(',');
    const savedOrder = () => extension.settings.get_strv('outside').join(',');
    const labels = () => rows().map(r => r.label?.text).filter(Boolean).join(',');
    await click(button);
    assert(labels() === 'Background Apps,1Password,Music,Steam,Settings', 'Initial alphabetical order');
    assert(!row('Background Apps').reactive, 'Tray must not open settings');
    await click(button);
    await click(button);
    await click(row('Settings'));
    assert(!button.menu.isOpen, 'Settings should close the menu');
    const prefsWindow = () => global.display.list_all_windows().find(w => w.get_title() === 'appTRAY');
    await until(() => prefsWindow()?.has_focus(), 'Native preferences window missing');
    const prefs = prefsWindow();
    // Opening them again must focus the window instead of failing.
    prefs.minimize();
    await wait(400);
    await click(button);
    await click(row('Settings'));
    assert(!prefs.minimized && prefs.has_focus(), 'Settings should focus the open window');
    const frame = prefs.get_frame_rect();
    async function prefsShot(name) {
        const file = Gio.File.new_for_path(`${GLib.getenv('APPTRAY_TMP')}/${name}.png`);
        const stream = file.create(0, null);
        await new Shell.Screenshot().screenshot_area(frame.x, frame.y, frame.width, frame.height, stream);
        stream.close(null);
    }
    await prefsShot('prefs');
    // GTK rows in the test session have a 55px pitch. Use frame-relative
    // positions so window placement on the virtual monitor is immaterial.
    const point = (y, x = frame.width - 58) => ({
        width: 0, height: 0, get_transformed_position: () => [frame.x + x, frame.y + y],
    });
    async function moveWithKeyboard(direction) {
        for (const [key, state] of [
            [Clutter.KEY_Alt_L, Clutter.KeyState.PRESSED],
            [direction, Clutter.KeyState.PRESSED],
            [direction, Clutter.KeyState.RELEASED],
            [Clutter.KEY_Alt_L, Clutter.KeyState.RELEASED],
        ])
            keyboard.notify_keyval(GLib.get_monotonic_time(), key, state);
        await wait(250);
    }
    async function drag(from, to, shot = '') {
        const [x, y] = from.get_transformed_position();
        const [, endY] = to.get_transformed_position();
        await hover(from);
        device.notify_button(GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
        await wait(100);
        for (let i = 1; i <= 8; i++) {
            if (i === 4) {
                // A real snapshot change must not destroy the active drag source.
                if (shot === 'drag-in-tray')
                    tray.portalApps.push('zz-test-drag');
                tray.changed();
            }
            device.notify_absolute_motion(GLib.get_monotonic_time(),
                x + from.width / 2, y + from.height / 2 + (endY - y) * i / 8);
            await wait(45);
        }
        if (shot)
            await prefsShot(shot);
        device.notify_button(GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
        await wait(350);
    }
    // The tray menu is alphabetical until it is arranged by hand.
    await drag(point(400, 51), point(290, 51), 'drag-in-tray');
    assert(labels() === 'Background Apps,Steam,1Password,Music,zz-test-drag,Settings',
        'Tray menu should be reorderable during an update');
    await moveWithKeyboard(Clutter.KEY_Down);
    assert(labels() === 'Background Apps,1Password,Steam,Music,zz-test-drag,Settings',
        'Keyboard should reorder the tray menu');
    tray.portalApps = tray.portalApps.filter(id => id !== 'zz-test-drag');
    tray.changed();
    await until(() => !row('zz-test-drag'), 'Stale drag snapshot');
    extension.settings.reset('inside');
    await wait(300);
    assert(labels() === 'Background Apps,1Password,Music,Steam,Settings', 'Default order should be alphabetical');
    await drag(point(400, 51), point(155, 51), 'drag-empty');
    await prefsShot('first');
    assert(panelOrder() === 'Steam', 'First outside app should be the only panel icon');
    await drag(point(345, 51), point(172, 51), 'drag-to-panel');
    await prefsShot('placement');
    assert(panelOrder() === 'Steam,Music', 'Moved apps must append');

    await drag(point(210, 51), point(155, 51), 'drag');
    await prefsShot('reordered');
    assert(panelOrder() === 'Music,Steam' && savedOrder() === 'Music,steam',
        `Expected Music first after drag, got ${panelOrder()} and ${savedOrder()}`);
    await moveWithKeyboard(Clutter.KEY_Down);
    assert(panelOrder() === 'Steam,Music', 'Keyboard move down');
    await moveWithKeyboard(Clutter.KEY_Up);
    assert(panelOrder() === 'Music,Steam', 'Keyboard move up');
    await moveWithKeyboard(Clutter.KEY_Down);
    await moveWithKeyboard(Clutter.KEY_Down);
    assert(panelOrder() === 'Steam', 'Keyboard move past the end should reach the tray menu');
    await moveWithKeyboard(Clutter.KEY_Up);
    assert(panelOrder() === 'Steam,Music', 'Keyboard move up should return to the panel');
    await moveWithKeyboard(Clutter.KEY_Up);
    assert(panelOrder() === 'Music,Steam', 'Focus should follow the app between lists');
    // The row menus must work from the keyboard and return focus to the row.
    // The first item must not blink when a menu is opened with the pointer.
    const itemColor = async y => {
        const [color] = await new Shell.Screenshot().pick_color(frame.x + 410, frame.y + y);
        return [color.red, color.green, color.blue].join();
    };
    await click(point(155));
    // Sample the padding beside the disabled and the first enabled item.
    const plain = await itemColor(205);
    assert(await itemColor(237) === plain, 'Pointer should not highlight the first item');
    await hover(point(156, frame.width - 56));
    assert(await itemColor(237) === plain, 'Moving the pointer should not change the menu');
    await prefsShot('row-menu-pointer');
    await hover(point(237, 440));
    assert(await itemColor(237) !== plain, 'Hovering should highlight an item');
    await press(Clutter.KEY_Escape);
    await hover(point(450));
    await press(Clutter.KEY_space);
    assert(await itemColor(237) !== plain, 'Keyboard should highlight the first item');
    await prefsShot('row-menu-first');
    await press(Clutter.KEY_Return);
    assert(panelOrder() === 'Steam,Music', 'Menu should move the first app down');
    await press(Clutter.KEY_space);
    await prefsShot('row-menu-last');
    await press(Clutter.KEY_Return);
    assert(panelOrder() === 'Music,Steam', 'Menu should keep focus and move the app up');
    await press(Clutter.KEY_space);
    await press(Clutter.KEY_Down);
    await press(Clutter.KEY_Return);
    assert(panelOrder() === 'Steam', 'Menu should move the app to the tray menu');
    await press(Clutter.KEY_space);
    await prefsShot('row-menu-tray');
    await press(Clutter.KEY_Down);
    await press(Clutter.KEY_Return);
    assert(panelOrder() === 'Steam,Music', 'Menu should move the app to the panel');
    await moveWithKeyboard(Clutter.KEY_Up);
    assert(panelOrder() === 'Music,Steam', 'Shortcuts should work from the menu button');
    await drag(point(345, 51), point(138, 51));
    assert(panelOrder() === '1Password,Music,Steam', 'Drop above the first row should insert there');
    await drag(point(155, 51), point(400, 51), 'drag-to-tray');
    assert(panelOrder() === 'Music,Steam', 'Drop on the tray menu should leave the panel');
    assert(labels() === 'Background Apps,1Password,Settings', 'Outside apps still in tray');
    await click(extension.panelApps.get_first_child());
    assert(events.activated === 3, 'Panel icon should activate on left click');
    const panelMenuRow = label => extension.panelMenu?.menu.box.get_children()
        .find(r => r.label?.text === label);
    await click(extension.panelApps.get_first_child(), Clutter.BUTTON_SECONDARY);
    assert(events.activated === 3 && extension.panelMenu?.menu.isOpen && panelMenuRow('Settings'),
        'Right click should open the tray menu without activating the app');
    assert(panelMenuRow('Games') && panelMenuRow('Library'), 'Submenu should be listed below its heading');
    const anchor = extension.panelApps.get_first_child();
    const stableRow = row('1Password');
    const icon = anchor.child;
    for (let i = 0; i < 10; i++)
        tray.changed();
    assert(extension.pending.size === 1, 'Expected one coalesced update');
    await until(() => !extension.pending.size, 'Update did not run');
    assert(row('1Password') === stableRow && anchor.child === icon, 'Unchanged actors were rebuilt');
    assert(extension.panelApps.get_first_child() === anchor, 'Refresh should keep the menu anchor');
    await capture('panel-menu');
    await click(panelMenuRow('Settings'));
    assert(clicked === 7 && !extension.panelMenu, 'Panel menu action should run and close the menu');
    assert(extension.panelApps.get_first_child() === anchor, 'Closing the menu should preserve the anchor');
    extension.panelApps.get_first_child().grab_key_focus();
    for (const state of [Clutter.KeyState.PRESSED, Clutter.KeyState.RELEASED])
        keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Menu, state);
    await wait(400);
    assert(panelMenuRow('Settings')?.active, 'Menu key should open and focus the panel menu');
    for (const state of [Clutter.KeyState.PRESSED, Clutter.KeyState.RELEASED])
        keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Escape, state);
    await wait(400);
    assert(!extension.panelMenu, 'Escape should close the panel menu');

    // Exercise hostile layouts without creating hundreds of actors.
    const target = [...tray.items.values()].find(item => item.props.Id.unpack() === 'Music');
    const submenu = id => [id, {label: str('Nested'), 'children-display': str('submenu')}];
    let requests = 0;
    let active = 0;
    let peak = 0;
    const wide = {
        async menu(_target, _path, id) {
            requests++;
            peak = Math.max(peak, ++active);
            await wait(1);
            active--;
            if (!id)
                return Array.from({length: 100}, (_, i) => submenu(i + 1));
            return [submenu(0), [200, {label: str('Leaf')}]];
        },
    };
    const actions = (fake, cancel = new Gio.Cancellable()) =>
        extension.trayActions(fake, target, '/Menu', cancel);
    const result = await actions(wide);
    assert(requests === 65 && peak <= 4 && result.filter(a => a.label === 'Leaf').length === 64,
        'Submenu load exceeded its budget or lost valid items');
    const huge = await actions({menu: async () => Array.from({length: 600}, (_, i) => [i, {label: str('Leaf')}])});
    assert(huge.length === 512, 'Menu entry limit failed');
    const stop = new Gio.Cancellable();
    stop.cancel();
    await actions(wide, stop);
    assert(requests === 65, 'Cancelled request continued loading');
    const originalMenu = tray.menu;
    let finish;
    tray.menu = () => new Promise(resolve => {
        finish = resolve;
    });
    extension.openPanelMenu(entries(tray).find(e => e.target === target), extension.panelApps.get_first_child());
    const request = extension.menuRequest;
    extension.panelMenu.menu.close({animate: false});
    await until(() => !extension.panelMenu, 'Delayed menu did not close');
    assert(request.cancellable.is_cancelled(), 'Closing must cancel menu requests');
    finish([[7, {label: str('Stale action')}]]);
    tray.menu = originalMenu;

    const originalContext = tray.context;
    const originalProps = target.props;
    const musicEntry = entries(tray).find(entry => entry.target === target);
    let failContext;
    tray.context = () => new Promise((_resolve, reject) => {
        failContext = reject;
    });
    target.props = {...originalProps, Menu: str('/NO_DBUSMENU')};
    extension.openPanelMenu(musicEntry, anchor);
    const native = extension.menuRequest;
    target.props = originalProps;
    tray.context = originalContext;
    extension.openPanelMenu(musicEntry, anchor);
    failContext(new Error('delayed failure'));
    await until(() => panelMenuRow('Settings'), 'A stale fallback replaced the current menu');
    assert(native.cancellable.is_cancelled(), 'Superseded native request was not cancelled');
    extension.panelMenu.menu.close({animate: false});
    await until(() => !extension.panelMenu, 'Replacement menu did not close');

    // A long menu must scroll inside its rounded background.
    extraItems = 30;
    await click(extension.panelApps.get_first_child(), Clutter.BUTTON_SECONDARY);
    const scroll = extension.panelMenu.menu.box.get_parent();
    const background = scroll.get_parent();
    const adjustment = scroll.vadjustment;
    await hover(panelMenuRow('Item 2'));
    await capture('long-menu', 560);
    assert(adjustment.upper > adjustment.page_size, 'Long menu should scroll');
    assert(background.has_style_class_name?.('popup-menu-content') &&
        !extension.panelMenu.menu.box.has_style_class_name('popup-menu-content'),
    'Rounded background must surround the scroll view');
    const bar = scroll.get_children().find(c => c instanceof St.ScrollBar && c.adjustment === adjustment);
    assert(bar?.visible && bar.width > 0, 'Missing vertical scrollbar');
    const [barX, barY] = bar.get_transformed_position();
    const [frameX, frameY] = background.get_transformed_position();
    assert(barX >= frameX && barY >= frameY && barX + bar.width <= frameX + background.width &&
        barY + bar.height <= frameY + background.height, 'Scrollbar must stay inside the menu');
    const item = panelMenuRow('Item 2');
    assert(item.get_transformed_position()[0] + item.width <= barX, 'Rows must not cover the scrollbar');
    // Scrolling must not hand focus to a row under the resting pointer.
    panelMenuRow('Item 12').grab_key_focus();
    await press(Clutter.KEY_Down);
    const focused = panelMenuRow('Item 13');
    assert(focused.active && focused.get_transformed_position()[1] + focused.height <=
        scroll.get_transformed_position()[1] + scroll.height + 1, 'Keyboard focus should scroll into view');
    adjustment.value = adjustment.upper;
    await wait(150);
    await capture('long-menu-end', 560);
    extension.panelMenu.menu.close();
    await wait(400);
    extraItems = 0;
    await drag(point(155, 51), point(362, 51), 'drag-between');
    assert(labels() === 'Background Apps,1Password,Music,Settings', 'Drop should land below the last row');
    assert(panelOrder() === 'Steam', 'Moving one app back should preserve the other');
    await drag(point(290, 51), point(172, 51));
    assert(panelOrder() === 'Steam,1Password', 'New outside app should follow existing app');
    await prefsShot('reset-before');
    // Reset sits below the shared hint. The Undo toast follows the bottom edge.
    const reset = point(462, 270);
    const undo = point(frame.height - 47, 400);
    await click(reset);
    await prefsShot('reset');
    assert(!panelOrder() && labels() === 'Background Apps,1Password,Music,Steam,Settings',
        'Reset should move every app back in alphabetical order');
    await click(undo);
    assert(panelOrder() === 'Steam,1Password', 'Undo should restore the layout');
    // A later move must withdraw the offer to undo, which would discard it.
    await click(reset);
    await drag(point(400, 51), point(155, 51));
    await wait(400);
    await click(undo);
    assert(panelOrder() === 'Steam', 'Undo should not outlive a later move');
    await prefsShot('reset-moved');
    await drag(point(290, 51), point(172, 51));
    prefs.delete(global.get_current_time());
    await wait(300);
    for (const object of objects)
        object.unexport();
    extension.disable();
    assert(!Main.panel.statusArea[uuid], 'Button leaked after disable');
    extension.enable();
    await wait(300);
    assert(extension.tray.exported, 'Watcher missing after re-enable');
    assert(savedOrder() === 'steam,1password' && panelOrder() === '1Password',
        'Panel order should survive re-enable and omit closed apps');
    extension.tray._monitor(null);
    Gio.bus_unown_name(owner);
    await wait(250);
    assert(!panelOrder(), 'Closed app should leave the panel');
    const restarted = startOnePassword();
    await wait(250);
    assert(panelOrder() === '1Password', 'Restarted app should return to the panel');
    extension.settings.reset('outside');
    extension.settings.reset('inside');
    Gio.bus_unown_name(restarted);

    // An app with background permission stays listed while its window is open
    // and until the portal has had time to report it.
    const store = 'org.freedesktop.impl.portal.PermissionStore';
    const permit = value => bus.call(store, '/org/freedesktop/impl/portal/PermissionStore',
        store, 'SetPermission', new GLib.Variant('(sbssas)',
            ['background', true, 'background', 'org.example.Backup', [value]]), null, 0, 3000, null);
    const appWindow = () => global.display.list_all_windows().find(w => w.get_title() === 'Backup');
    const openApps = extension.tray.openApps;
    openApps.grace = 1000;
    const backup = Shell.AppSystem.get_default().lookup_app('org.example.Backup.desktop');
    await permit('no');
    backup.activate();
    await until(appWindow, 'Backup window missing');
    await wait(300);
    assert(appWindow() && !row('Backup'), 'App without background permission should be hidden');
    await permit('yes');
    await until(() => row('Backup')?.sensitive, 'Permission update missing');
    assert(row('Backup')?.sensitive, 'Permitted app should be listed with its window open');
    // Apps without an indicator offer GNOME's standard app menu.
    extension.settings.set_strv('outside', ['org.example.Backup.desktop']);
    await wait(100);
    await click(extension.panelApps.get_first_child(), Clutter.BUTTON_SECONDARY);
    const appMenu = extension.panelMenu?.menu;
    assert(appMenu?.isOpen && appMenu.box.get_children().some(item =>
        item.visible && item.label?.text === 'Quit'), 'Missing standard app menu');
    await capture('app-menu');
    extension.settings.reset('outside');
    await wait(400);
    assert(!extension.panelMenu && !panelOrder() && row('Backup'),
        'Moving an app inside should close its panel menu');
    appWindow().delete(global.get_current_time());
    await wait(500);
    assert(!appWindow() && row('Backup'), 'Row should remain until the portal catches up');
    extension.tray.portalApps = ['org.example.Backup'];
    await wait(900);
    assert(!openApps.has('org.example.Backup') && row('Backup'), 'Portal should keep the row');
    extension.tray._monitor(null);
    await until(() => !row('Backup'), 'Row should disappear when the app stops');

    // Bundled artwork must not change the IDs used for saved placement.
    const artwork = {
        'io.github.kolunmi.Bazaar': 'bazaar',
        'org.gnome.Calendar': 'calendar',
        'org.gnome.NautilusPreviewer': 'sushi',
        'org.gnome.World.PikaBackup': 'pika-backup',
        'org.gnome.clocks': 'clocks',
    };
    extension.tray.portalApps = Object.keys(artwork);
    extension.tray.changed();
    const illustrated = entries(extension.tray);
    for (const [id, icon] of Object.entries(artwork)) {
        const entry = illustrated.find(e => e.id.replace(/\.desktop$/, '') === id);
        assert(entry?.custom === icon, `Missing custom icon for ${id}`);
        assert(extension.dir.get_child(`icons/${icon}-symbolic.svg`).query_exists(null),
            `Missing icon file for ${id}`);
    }
    extension.settings.set_strv('outside', illustrated.slice(0, 3).map(e => e.id));
    await click(extension.button);
    await capture('artwork');
    extension.settings.reset('outside');
    await wait(100);
    await capture('artwork-menu');
    const proxy = await new Promise((resolve, reject) => {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, 'org.gnome.Shell', APP_PATH, APP_INTERFACE, null, (_source, result) => {
                try {
                    resolve(Gio.DBusProxy.new_for_bus_finish(result));
                } catch (error) {
                    reject(error);
                }
            });
    });
    const available = () => proxy.get_cached_property('Available')?.unpack();
    assert(available(), 'Missing preferences availability');
    for (let i = 0; i < 3; i++) {
        const previous = extension.tray;
        extension.disable();
        assert(!Main.panel.statusArea[uuid] && !previous.exported && !previous.items.size &&
            previous.cancel.is_cancelled() && !extension.pending.size, 'Incomplete teardown');
        await until(() => available() === false, 'Disable did not reach preferences');
        extension.enable();
        await until(() => available() && extension.tray.exported && row('No background apps'),
            'Re-enable did not restore the empty tray');
        assert(!proxy.get_cached_property('Apps').n_children(), 'Stale preferences snapshot');
    }

    // At logout, Shell destroys the panel without disabling extensions while
    // apps are still disappearing from the bus.
    const {tray: last} = extension;
    let updates = 0;
    const list = extension.list;
    extension.list = () => updates++;
    last.changed();
    extension.button.destroy();
    last.changed();
    await wait(100);
    assert(!updates && !extension.pending.size, 'Update ran after the panel was destroyed');
    extension.list = list;
    extension.disable();
    console.log('APPTRAY DONE');
}

GLib.timeout_add_once(0, 2200, () => run().catch(logError));
