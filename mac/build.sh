#!/bin/zsh
set -eu
cd "${0:A:h}"
name="网易云音乐·评论排行.app"
app="$HOME/Applications/$name"
mode=${1:---install}
if [[ "$mode" != --install && "$mode" != --package ]]; then
  echo "Usage: ./build.sh [--install|--package]" >&2
  exit 2
fi
build="$(mktemp -d)"
trap 'rm -r "$build"' EXIT
contents="$build/Rank.app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources"
target=()
if [[ "$mode" == --package ]]; then
  target=(-target "$(uname -m)-apple-macosx27.2")
fi
swiftc "${target[@]}" -swift-version 5 -O -parse-as-library Launcher.swift Maintenance.swift -o "$contents/MacOS/NCMCommentRank"
cp rank.js "$contents/Resources/"
cat > "$contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.sean.NCMCommentRank</string>
<key>CFBundleName</key><string>网易云音乐·评论排行</string>
<key>CFBundleExecutable</key><string>NCMCommentRank</string>
<key>CFBundleVersion</key><string>6</string>
<key>CFBundleShortVersionString</key><string>1.3.2</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
minimum="$(otool -l "$contents/MacOS/NCMCommentRank" | awk '$1=="minos" {print $2;exit}')"
[[ -n "$minimum" ]]
plutil -insert LSMinimumSystemVersion -string "$minimum" "$contents/Info.plist"
icon=/Applications/NeteaseMusic.app/Contents/Resources/163Music.icns
if [[ "$mode" == --install && -f "$icon" ]]; then
  cp "$icon" "$contents/Resources/"
  plutil -insert CFBundleIconFile -string 163Music "$contents/Info.plist"
fi
codesign --force --sign - "$build/Rank.app"
codesign --verify --strict "$build/Rank.app"
if [[ "$mode" == --package ]]; then
  mv "$build/Rank.app" "$build/$name"
  mkdir -p ../dist
  output="../dist/song-by-comments-mac-$(uname -m).zip"
  ditto -c -k --norsrc --keepParent "$build/$name" "$build/release.zip"
  mv "$build/release.zip" "$output"
  shasum -a 256 "$output"
  exit 0
fi
mkdir -p "$HOME/Applications"
if [[ -e "$app" ]]; then
  [[ "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Contents/Info.plist")" == local.sean.NCMCommentRank ]] || exit 1
  mv "$app" "$build/old.app"
fi
if ! mv "$build/Rank.app" "$app"; then
  if [[ -d "$build/old.app" ]]; then mv "$build/old.app" "$app"; fi
  exit 1
fi
echo "$app"
