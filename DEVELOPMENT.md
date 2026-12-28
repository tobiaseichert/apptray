# Developing appTRAY

[User guide](README.md) · [Setup](#development-setup) · [Tests](#running-the-tests) · [How it works](#how-it-works) · [Icons](#adding-an-icon) · [Translations](#translations)

appTRAY runs on GNOME Shell 51. Edit the TypeScript in [src/](src/).
The build compiles it to JavaScript for GJS and recreates `dist/` each time.

## Development setup

Install Node.js with npm, GNOME Shell 51, GJS, `gnome-extensions` and
`glib-compile-schemas`. From the repository root, run

```sh
npm ci
npm run pack
```

You’ll find `apptray@apptray.shell-extension.zip` in the repository root.
Follow the [installation steps](README.md#install) to try it on your desktop,
or [run the tests](#running-the-tests) in a private Shell session.

### Everyday commands

| Command | What it does |
| --- | --- |
| `npm run build` | Recreates the unpacked extension in `dist/`. |
| `npm run pack` | Builds the ZIP with the schema XML and compiled translations. |
| `npm run deploy` | Builds and replaces your installed copy. Log out and back in to load changed JavaScript. |
| `npm run typecheck` | Checks types without building. |
| `npm run lint` | Checks source and tests. Append `-- --fix` to apply automatic fixes. |
| `npm test` | Builds and runs the placement and integration tests. |
| `npm run check` | Runs type checking, linting and both test suites. |

The [lint script](scripts/lint.sh) installs its own dependencies on first use.
ESLint uses the TypeScript 6 compiler API. The build uses TypeScript 7.

## Running the tests

**Working on layout?** Run the [placement tests](tests/placement.js) without
starting Shell. They cover reordering, closed apps and failed settings writes.

```sh
npm run build
gjs -m tests/placement.js
```

**Working on Shell or preferences?** Run `npm run check`. The
[integration suite](tests/integration.js) needs GTK 4, Libadwaita,
`dbus-run-session`, `dbus-update-activation-environment`, `gsettings`, the
desktop portal’s PermissionStore and a headless Shell with virtual monitor
support.

The [runner](tests/run-headless.sh) uses temporary XDG directories, a private
session bus and a 1280 × 800 virtual monitor. It drives the panel and
preferences with virtual input and simulates D-Bus services to test delayed
or malformed replies. It also checks repeated disable and enable cycles.

- **Light mode** — Run `APPTRAY_COLOR_SCHEME=prefer-light npm test`. The default is dark.
- **Failures** — Open the directory printed after `Diagnostics in`. Check `log` and the screenshots.

## How it works

### How does an app reach the panel?

1. [tray.ts](src/tray.ts) combines background apps from the desktop portal
   with active StatusNotifierItem/AppIndicator entries. It uses an existing
   KDE StatusNotifierWatcher or provides one. Legacy XEmbed icons alone
   don’t appear.
2. [apps.ts](src/apps.ts) matches desktop IDs, names and aliases to merge
   duplicates. For example, appTRAY watches `com.onepassword.OnePassword`
   on the session bus and merges numbered 1Password indicators into one row.
3. [placement.ts](src/placement.ts) applies the saved order.
   [extension.ts](src/extension.ts) updates the panel and tray menu, reusing
   unchanged buttons and rows.

The portal’s background monitor omits apps with open windows. To keep
them visible, appTRAY matches background permissions against running apps
tracked by [windows.ts](src/windows.ts). After the last window closes, `OpenApps.grace`
keeps the ID for several seconds while the portal updates.

### What happens when you click?

- **Click.** appTRAY calls `Shell.App.activate()` if it finds a launcher.
  Otherwise it asks the indicator to activate the app. With neither, the
  entry is dimmed. A helper can have a launcher without a standalone window.
- **Right-click a panel icon.** appTRAY opens the indicator’s D-Bus menu.
  If there’s no menu path, it asks the indicator to show its own menu.
  If that fails or there’s no indicator, it uses GNOME’s app menu when
  a launcher is available.

To limit work inside Shell, appTRAY validates replies and loads up to four
menu sections at once. Each menu can span four submenu levels, 64 distinct
submenus and 512 entries. Closing it cancels outstanding loads.

### How do preferences stay in sync?

Shell publishes two read-only properties on the D-Bus interface
`org.gnome.Shell.Extensions.AppTray`. The [preferences window](src/prefs.ts)
reads `Apps` for each app’s ID, name and serialized icon.
`Available` distinguishes an empty tray from a disabled extension.

To inspect both properties, enable appTRAY and run

```sh
gdbus introspect --session --dest org.gnome.Shell \
  --object-path /org/gnome/Shell/Extensions/AppTray --only-properties
```

The preferences window saves the layout in [GSettings](schemas/org.gnome.shell.extensions.apptray.gschema.xml).
Shell watches two lists of app IDs. Both start empty.

- **`outside`** orders panel icons from left to right.
- **`inside`** orders tray entries from top to bottom. Remaining apps follow
  alphabetically.

Keep IDs stable when changing app matching. Closed apps retain their saved
positions. `saveLayout()` applies both lists together and reverts pending
changes if a write fails.

## Adding an icon

1. Put a symbolic SVG in [icons/](icons/), such as `calendar-symbolic.svg`.
2. In [apps.ts](src/apps.ts), add the desktop ID without `.desktop` to
   `artwork`. For Calendar, the entry is `['org.gnome.Calendar', 'calendar']`.
   Use `known` only when several identities should share one entry.
3. Run `npm run pack` to include the new artwork in the ZIP.

Other apps use their own icons in grayscale with a generic fallback.
For indicator pixmaps, appTRAY checks the first 64 sizes, accepts images
up to 1024 × 1024 pixels and converts the selected image from ARGB to RGBA.

## Translations

Wrap user-facing strings in `_()` in `src/extension.ts` or `src/prefs.ts`.
Apps supply their own names and menu labels. Run `npm run pot` with GNU
gettext’s TypeScript support to refresh [the template](po/apptray.pot).

Choose the command for your task and replace `de` with your language code.

| Task | Command |
| --- | --- |
| Start a translation | `msginit -i po/apptray.pot -l de -o po/de.po` |
| Update an existing translation | `msgmerge --update po/de.po po/apptray.pot` |

The [build script](scripts/build.sh) uses `msgfmt` to check and compile each
`po/*.po` file. The ZIP includes the compiled catalogs under `locale/`.
Shell and preferences share the `apptray@apptray` gettext domain.
