#!/bin/bash
# Build a local macOS app. No install, publishing, keychain identity or notarization.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -s) == Darwin ]] || { echo 'This bundle requires macOS.' >&2; exit 1; }

(cd .. && npm run build:cli)
cargo build --locked --release --workspace
host=$(rustc -vV | awk '/^host:/ {print $2}')
mkdir -p target/macos
stage=$(mktemp -d "$PWD/target/macos/build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
cargo metadata --format-version=1 --locked --filter-platform "$host" > "$stage/metadata.json"
target=$(node -p "require(process.argv[1]).target_directory" "$stage/metadata.json")
version=$(node -p "require(process.argv[1]).packages.find(p=>p.name==='lionscope-desktop').version" "$stage/metadata.json")

app="$stage/Lionscope.app"
bin="$app/Contents/MacOS"
resources="$app/Contents/Resources"
mkdir -p "$bin" "$resources/lionscope"
cp "$target/release/lionscope-desktop" "$bin/Lionscope"
cp "$target/release/lionscope-native" "$bin/lionscope-native"
cp "$target/release/lionscope-mcp" "$bin/lionscope-mcp"
cp -R ../cli/{dist,dashboard,package.json,LICENSE,NOTICE} "$resources/lionscope/"
cp desktop/assets/LUCIDE-LICENSE "$resources/"
cp ../docs/native.md "$resources/"
node macos/notices.mjs "$stage/metadata.json" > "$resources/ThirdPartyNotices.txt"

iconset="$stage/Lionscope.iconset"
mkdir "$iconset"
sips -s format png macos/Lionscope.svg --out "$stage/master.png" >/dev/null
for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$stage/master.png" --out "$iconset/icon_${size}x${size}.png" >/dev/null
    sips -z "$((size * 2))" "$((size * 2))" "$stage/master.png" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$resources/Lionscope.icns"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>io.github.risyadul.Lionscope</string>
  <key>CFBundleName</key><string>Lionscope</string>
  <key>CFBundleDisplayName</key><string>Lionscope</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>CFBundleExecutable</key><string>Lionscope</string>
  <key>CFBundleIconFile</key><string>Lionscope.icns</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
codesign --force --sign - "$bin/lionscope-native"
codesign --force --sign - "$bin/lionscope-mcp"
codesign --force --sign - "$app"
codesign --verify --strict --deep "$app"
dest="$PWD/target/macos/Lionscope.app"
if [[ -e "$dest" ]]; then
    mv "$dest" "$stage/previous.app"
fi
mv "$app" "$dest"
printf 'Built %s\n' "$dest"
