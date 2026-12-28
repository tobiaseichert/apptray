// SPDX-License-Identifier: GPL-2.0-or-later
// A minimal app for the headless test to open and close.
import Gtk from 'gi://Gtk?version=4.0';

const app = new Gtk.Application({application_id: 'org.example.Backup'});
app.connect('activate', () => new Gtk.ApplicationWindow({
    application: app, title: 'Backup', default_width: 300, default_height: 200,
}).present());
app.run([]);
