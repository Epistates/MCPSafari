#!/bin/bash
# SwiftPM links Span for macOS 15 but leaves its back-deployment library in
# Xcode. Ask the selected toolchain to locate it, including for universal CLIs.
set -euo pipefail
binary=${1:?Expected CLI path}
destination=${2:?Expected runtime directory}
library=libswiftCompatibilitySpan.dylib

# Newer systems can launch even if the packaged CLI cannot find either copy.
paths=$(otool -l "$binary" | awk '/cmd LC_RPATH/ { getline; getline; print $2 }')
for path in @loader_path @loader_path/../Frameworks; do
    if ! grep -Fxq "$path" <<< "$paths"; then
        echo "error: $binary lacks the $path runpath" >&2
        exit 1
    fi
done

# Stage separately so we never overwrite or sign unrelated app frameworks.
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
xcrun swift-stdlib-tool --copy --platform macosx --scan-executable "$binary" --destination "$stage"
# The archive layout, signing steps and release verifier must agree on the set.
libraries=("$stage"/*.dylib)
if [[ ! -s "$stage/$library" || ${#libraries[@]} -ne 1 ]]; then
    echo "error: expected only $library for $binary, found: ${libraries[*]}" >&2
    exit 1
fi
mkdir -p "$destination"
install -m 755 "$stage/$library" "$destination/$library"
