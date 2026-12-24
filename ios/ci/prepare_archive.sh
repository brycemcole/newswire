#!/bin/bash
set -euo pipefail

# Preserve each target's capabilities for Xcode's automatic signing at export.
cd "$(dirname "$0")/.."
app="$1/Products/Applications/Newswire.app"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

prepare() {
  local bundle=$1 source=$2 plist="$work/entitlements.plist"
  cp "$source" "$plist"
  if [[ "$bundle" == "$app" ]]; then
    /usr/libexec/PlistBuddy -c 'Set :aps-environment production' "$plist"
    /usr/libexec/PlistBuddy -c 'Set :com.apple.developer.devicecheck.appattest-environment production' "$plist"
  fi
  codesign --force --sign - --entitlements "$plist" --generate-entitlement-der "$bundle"
  codesign --verify --strict "$bundle"
}

prepare "$app/PlugIns/NewswireWidgets.appex" Widget/NewswireWidgets.entitlements
prepare "$app" Newswire.entitlements
