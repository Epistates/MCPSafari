#!/bin/sh
# Builds MCPSafari.app with Xcode, then takes the build back out of Launch
# Services, so the only copy of the Safari extension that macOS knows about is
# the one you install.
#
#   .github/scripts/build_app.sh <derived-data-path> [Debug|Release] [--with-cli] [xcodebuild arguments...]
#
# Xcode registers every macOS app it builds, and no build setting turns that off.
# With a build registered beside the installed app, Safari can run both copies
# of the extension: each numbers tabs its own way and both connect as the same
# profile, so tab handles change between calls. Cleanup runs even
# when the build fails. Safari may still notice it for the moment between the two, so
# don't build while an agent is driving Safari.
set -eu

if [ $# -lt 1 ]; then
    echo "usage: $0 <derived-data-path> [Debug|Release] [--with-cli] [xcodebuild arguments...]" >&2
    exit 64
fi
case "$1" in
    "") echo "A derived data path is required." >&2; exit 64 ;;
    /*) derived=$1 ;;
    *) derived="$PWD/$1" ;;
esac
shift
configuration=Release
case "${1:-}" in
    Debug|Release) configuration=$1; shift ;;
esac
with_cli=no
if [ "${1:-}" = --with-cli ]; then
    shift
    with_cli=yes
fi

app="$derived/Build/Products/$configuration/MCPSafari.app"
lsregister=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
finish() {
    status=$?
    trap - EXIT
    if [ -d "$app" ]; then
        if ! "$lsregister" -u "$app"; then
            echo "Could not confirm Launch Services cleanup for $app. Check for duplicate extensions before using Safari." >&2
            if [ "$status" -eq 0 ]; then status=1; fi
        fi
    elif [ "$status" -eq 0 ]; then
        echo "Xcode did not produce the expected app at $app." >&2
        status=1
    fi
    if [ "$status" -eq 0 ]; then
        echo "Built $app and unregistered it from Launch Services."
    fi
    exit "$status"
}

cd "$(dirname "$0")/../../MCPSafari"
if [ "$with_cli" = yes ]; then
    # Keep the candidate separate from any CLI currently serving MCP requests.
    # Use a fresh bundle so an incremental build cannot include a stale helper.
    if [ -e "$app" ] || [ -L "$app" ]; then
        echo "Choose a fresh derived data path for --with-cli. $app already exists." >&2
        exit 1
    fi
    case "$configuration" in
        Debug) mode=debug ;;
        Release) mode=release ;;
    esac
    swift build --package-path ../MCPServer --scratch-path "$derived/LocalCLI" \
        --force-resolved-versions -c "$mode" --product MCPSafari
    cli="$derived/LocalCLI/$mode/MCPSafari"
    set -- "$@" "ARCHS=$(uname -m)"
fi
trap finish EXIT
xcodebuild -project MCPSafari.xcodeproj -scheme MCPSafari -configuration "$configuration" \
    -derivedDataPath "$derived" "$@" build

if [ "$with_cli" = yes ]; then
    contents="$app/Contents"
    extension="$contents/PlugIns/MCPSafari Extension.appex/Contents"
    version=$(plutil -extract CFBundleShortVersionString raw "$contents/Info.plist")
    if [ -z "$version" ] || [ "$("$cli" --version)" != "mcp-safari $version" ] ||
        [ "$(plutil -extract CFBundleShortVersionString raw "$extension/Info.plist")" != "$version" ] ||
        [ "$(plutil -extract version raw "$extension/Resources/manifest.json")" != "$version" ]; then
        echo "App, extension, manifest and CLI versions must match." >&2
        exit 1
    fi

    # Reuse Xcode's selected development certificate and resolved entitlements.
    # Leave Developer ID signing and notarization to the release workflow.
    codesign --verify --deep --strict "$app"
    metadata=$(mktemp -d "$derived/LocalCLI/signing.XXXXXXXX")
    signature=$(codesign -dvv --extract-certificates="$metadata/cert" "$app" 2>&1) || {
        echo "$signature" >&2
        exit 1
    }
    if ! printf '%s\n' "$signature" | grep -q '^Authority=Apple Development:'; then
        echo "--with-cli requires an Apple Development signed app." >&2
        exit 1
    fi
    fingerprint=$(shasum -a 1 "$metadata/cert0")
    identity=${fingerprint%% *}
    codesign -d --entitlements - --xml "$app" > "$metadata/entitlements.plist"
    plutil -lint "$metadata/entitlements.plist"
    helper="$contents/Helpers/mcp-safari"
    test ! -L "$contents/Helpers" && test ! -e "$helper" && test ! -L "$helper" || exit 1
    mkdir -p "$contents/Helpers"
    install -m 755 "$cli" "$helper"
    ../.github/scripts/copy_swift_runtime.sh "$cli" "$contents/Helpers"
    for library in "$contents/Helpers"/*.dylib; do
        if [ -f "$library" ]; then
            codesign --force --options runtime --sign "$identity" "$library"
        fi
    done
    codesign --force --options runtime --sign "$identity" "$helper"
    codesign --force --options runtime --sign "$identity" --entitlements "$metadata/entitlements.plist" "$app"
    codesign --verify --deep --strict "$app"
    "$helper" --version
fi
