// SPDX-License-Identifier: GPL-2.0-or-later
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

// Track the IDs of apps with open windows. The portal waits 5 to 10 seconds
// before it reports an app whose last window closed, so retain IDs meanwhile.
export class OpenApps {
    grace = 12000;
    private open: Set<string>;
    private closing = new Map<string, number>();
    private system = Shell.AppSystem.get_default();
    private signal: number;

    constructor(private changed: () => void) {
        this.open = this.scan();
        this.signal = this.system.connect('app-state-changed', () => this.update());
    }

    has(id: string) {
        return this.open.has(id) || this.closing.has(id);
    }

    private scan() {
        const ids = new Set<string>();
        for (const app of this.system.get_running()) {
            // Skip helpers without a launcher, such as file previewers.
            if (!app.get_app_info()?.should_show())
                continue;
            ids.add(app.get_id().replace(/\.desktop$/, ''));
            // A Flatpak can have launchers that differ from its app ID.
            for (const window of app.get_windows()) {
                const id = window.get_sandboxed_app_id();
                if (id)
                    ids.add(id);
            }
        }
        return ids;
    }

    private update() {
        const previous = this.open;
        this.open = this.scan();
        for (const id of this.open)
            this.forget(id);
        for (const id of previous) {
            if (this.open.has(id))
                continue;
            this.closing.set(id, GLib.timeout_add(GLib.PRIORITY_DEFAULT, this.grace, () => {
                this.closing.delete(id);
                this.changed();
                return GLib.SOURCE_REMOVE;
            }));
        }
        this.changed();
    }

    private forget(id: string) {
        const source = this.closing.get(id);
        if (source)
            GLib.source_remove(source);
        this.closing.delete(id);
    }

    destroy() {
        this.changed = () => {};
        this.system.disconnect(this.signal);
        for (const id of [...this.closing.keys()])
            this.forget(id);
    }
}
