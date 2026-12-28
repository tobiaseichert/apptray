# appTRAY

**One place for your background apps.**

By default, appTRAY tucks your background apps into a single menu next to
Quick Settings. For quicker access, give any app its own icon on GNOME’s
top bar.

<img src="docs/tray.png" width="269" alt="1Password and Steam on the panel, with Pika Backup in the open appTRAY menu">

[Install appTRAY](#install) · Requires **GNOME Shell 51**

## Pick up where you left off

Click the tray button next to Quick Settings to see your background apps.
Select an app to bring it to the foreground.

For apps you use often, open **Settings** at the bottom of the tray menu
and drag them to **Panel**. Each gets its own icon on the top bar.

- **Click** the icon to bring the app to the foreground.
- **Right-click** for quick actions from the app’s tray menu or GNOME’s
  standard app menu.
- **Using the keyboard?** Focus the icon and press **Shift + F10** or the
  **Menu** key to open the same menu.

## Install

1. Locate `apptray@apptray.shell-extension.zip`. If you have the source
   files, [build the ZIP](DEVELOPMENT.md#development-setup) first.
2. Open a terminal in the folder containing the ZIP and run

   ```sh
   gnome-extensions install --force apptray@apptray.shell-extension.zip
   ```

3. Log out and back in, then turn on **appTRAY** in the **Extensions** app.

<details>
<summary>Enable from the terminal, update or uninstall</summary>

To enable appTRAY after logging back in, run `gnome-extensions enable apptray@apptray`.

To update, repeat the installation steps with the newer ZIP.

To uninstall, run `gnome-extensions uninstall apptray@apptray`.

</details>

## Make it yours

Open **Settings** from the tray menu or the **Extensions** app. With appTRAY
enabled, you’ll see your running apps in two lists.

<img src="docs/settings.png" width="590" alt="appTRAY settings with 1Password and Steam under Panel, and Pika Backup under Tray Menu">

Drag apps to reorder them or move them between **Panel** and **Tray Menu**.
You can also use the **⋮** menu or press **Alt + ↑** or **Alt + ↓**.

appTRAY remembers each app’s place. **Reset Layout** puts everything back
in the tray in alphabetical order. **Undo** restores your layout.

<details>
<summary>Missing an app or seeing an unexpected icon?</summary>

- **Missing an app?** If it was running when you enabled appTRAY, try
  quitting it and opening it again.
- **Seeing double?** Check whether another tray extension is also showing
  the app.
- **Still see an app after quitting it?** Its icon can take several seconds
  to disappear.
- **App dimmed?** It’s running, but you can’t open it from the tray.

</details>

## Development

Want to build appTRAY, add an icon or contribute a translation?
Start with the [development guide](DEVELOPMENT.md).

## License

appTRAY is licensed under the GNU General Public License, version 2 or any
later version. See [LICENSE](LICENSE).
