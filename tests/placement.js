// SPDX-License-Identifier: GPL-2.0-or-later
import {place, saveLayout, splitApps} from '../dist/placement.js';

function equal(actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const apps = ['a', 'b', 'c'].map(id => ({id}));
const [a, b, c] = apps;
equal(splitApps(apps, ['closed', 'b', 'b'], ['b', 'c']), {outside: [b], inside: [c, a]});
equal(splitApps(apps, [], []), {outside: [], inside: apps});
equal(place(['a', 'closed', 'b'], ['a', 'b'], 'a', 2), ['b', 'closed', 'a']);
equal(place(['a', 'closed', 'b'], ['a', 'b'], 'c', 1), ['a', 'closed', 'c', 'b']);
equal(place([], ['a', 'b'], 'b', 0), ['b', 'a']);
equal(place(['closed'], [], 'a', 0), ['closed', 'a']);
equal(place(['a', 'a', 'b', 'closed', 'closed'], ['a', 'b'], 'b', 0), ['b', 'a', 'closed']);

// Simulate a managed key and a backend that rejects the second write.
for (const failure of ['locked', 'rejected', 'none']) {
    const saved = {outside: [], inside: ['a']};
    let staged = {};
    const settings = {
        get_strv: key => saved[key],
        is_writable: key => key !== 'inside' || failure !== 'locked',
        set_strv(key, value) {
            if (key === 'inside' && failure === 'rejected')
                return false;
            staged[key] = value;
            return true;
        },
        get_has_unapplied: () => !!Object.keys(staged).length,
        revert() {
            staged = {};
        },
        apply() {
            Object.assign(saved, staged);
            staged = {};
        },
    };
    equal(saveLayout(settings, ['a'], []), failure === 'none');
    equal(saved, failure === 'none' ? {outside: ['a'], inside: []} : {outside: [], inside: ['a']});
    equal(staged, {});
}
print('Placement tests passed');
