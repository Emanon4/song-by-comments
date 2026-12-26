#!/bin/zsh
set -eu
cd "${0:A:h}/.."
testdir="$(mktemp -d)"
trap 'rm -r "$testdir"' EXIT
swiftc -DTESTING -swift-version 5 -parse-as-library Launcher.swift Maintenance.swift tests/MaintenanceTests.swift -o "$testdir/tests"
# Reproduce a non-UTF-8 launch environment when inspecting the Chinese app name.
LC_ALL=C "$testdir/tests" "../dist/song-by-comments-mac-$(uname -m).zip" "$HOME/Applications/网易云音乐·评论排行.app" "$@"
node --test tests/rank.test.mjs
