#!/bin/bash
# Archive only. Regular builds and the release workflow embed the CLI separately.
set -euo pipefail
[[ "$ACTION" == install ]] || exit 0

package="$SRCROOT/../MCPServer"
scratch="$PROJECT_TEMP_DIR/ArchiveCLI"
helper="$TARGET_BUILD_DIR/$CONTENTS_FOLDER_PATH/Helpers/mcp-safari"
args=(build --package-path "$package" --scratch-path "$scratch" --force-resolved-versions -c release --product MCPSafari -Xlinker -rpath -Xlinker @loader_path/../Frameworks)
for arch in $ARCHS; do
    args+=(--arch "$arch")
done

# Keep the app target's build settings out of SwiftPM's nested build.
swiftpm() {
    env -i HOME="$HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="${TMPDIR:-/tmp}" \
        DEVELOPER_DIR="$DEVELOPER_DIR" /usr/bin/xcrun swift "${args[@]}" "$@"
}
swiftpm
cli="$(swiftpm --show-bin-path)/MCPSafari"
# Xcode's lipo accepts one architecture per verification on some toolchains.
for arch in $ARCHS; do
    if ! xcrun lipo "$cli" -verify_arch "$arch"; then
        echo "error: Could not verify the $arch slice of $cli." >&2
        exit 1
    fi
done
if [[ "$("$cli" --version)" != "mcp-safari $MARKETING_VERSION" ]]; then
    echo "error: Archived CLI and app versions must match." >&2
    exit 1
fi

mkdir -p "$(dirname "$helper")"
install -m 755 "$cli" "$helper"
frameworks="$TARGET_BUILD_DIR/$CONTENTS_FOLDER_PATH/Frameworks"
"$SRCROOT/../.github/scripts/copy_swift_runtime.sh" "$cli" "$frameworks"
if [[ "$CODE_SIGNING_ALLOWED" != NO ]]; then
    codesign --force --options runtime --sign "${EXPANDED_CODE_SIGN_IDENTITY:?Missing archive signing identity}" "$frameworks/libswiftCompatibilitySpan.dylib"
    codesign --force --options runtime --sign "${EXPANDED_CODE_SIGN_IDENTITY:?Missing archive signing identity}" "$helper"
    codesign --verify --strict "$helper"
fi
