#!/bin/bash
# Copies the Swift back-deployment libraries a binary needs into a directory.
#
#   .github/scripts/copy_swift_runtime.sh <binary> <directory>
#
# macOS 15 has no Span in its Swift runtime, so the compiler links code that uses
# it against @rpath/libswiftCompatibilitySpan.dylib. SwiftPM does not copy that
# library anywhere. The build machine finds it in Xcode and newer systems have
# their own, so a missing copy only shows up as a launch failure on macOS 15.
# SwiftPM's @loader_path rpath finds a copy placed beside the executable.
set -euo pipefail

if [ $# -ne 2 ]; then
    echo "usage: $0 <binary> <directory>" >&2
    exit 64
fi
binary=$1
destination=$2

# A universal binary lists its libraries once per architecture.
libraries=$(otool -L "$binary" | sed -n 's/^[[:space:]]*@rpath\/\([^ ]*\) .*/\1/p' | sort -u)
[ -n "$libraries" ] || exit 0

toolchain="$(dirname "$(xcrun --find swift)")/../lib"
mkdir -p "$destination"
while IFS= read -r library; do
    source=
    for candidate in "$toolchain"/swift-*/macosx/"$library"; do
        if [ -f "$candidate" ]; then source=$candidate; fi
    done
    if [ -z "$source" ]; then
        echo "error: $binary needs $library, which the Swift toolchain does not provide." >&2
        exit 1
    fi
    install -m 755 "$source" "$destination/$library"
done <<< "$libraries"
