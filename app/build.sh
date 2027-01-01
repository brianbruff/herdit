#!/bin/bash
# Builds build/herdit.app
set -euo pipefail
cd "$(dirname "$0")/.."
app=build/herdit.app
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
swiftc -O -parse-as-library -target "$(uname -m)-apple-macos14.0" app/Herdit.swift -o "$app/Contents/MacOS/herdit"
cp app/Info.plist "$app/Contents/"
cp -R app/herdit.icns server.mjs git.mjs public "$app/Contents/Resources/"
codesign --force --sign - "$app"
echo "Built $app"
