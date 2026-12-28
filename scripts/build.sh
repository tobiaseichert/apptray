#!/usr/bin/env bash
set -euo pipefail
rm -rf dist
tsc
cp -r metadata.json stylesheet.css icons LICENSE dist/
cp -r schemas dist/
glib-compile-schemas --strict dist/schemas

mkdir -p dist/locale
for catalog in po/*.po; do
    [[ -f "$catalog" ]] || continue
    language=$(basename "$catalog" .po)
    destination="dist/locale/$language/LC_MESSAGES"
    mkdir -p "$destination"
    msgfmt --check "$catalog" -o "$destination/apptray@apptray.mo"
done
