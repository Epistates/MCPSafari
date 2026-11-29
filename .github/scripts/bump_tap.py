#!/usr/bin/env python3
"""Point the Homebrew tap's cask and formula at a published release.

The checksums come from the release's own SHA256SUMS, which the workflow has
already checked against the downloaded files and their attestations. Each edit
must match exactly once, so a tap file in an unexpected shape fails loudly
instead of being half updated.
"""
import argparse
import re
from pathlib import Path

CASK = "Casks/mcp-safari.rb"
FORMULA = "Formula/mcp-safari-server.rb"
FILES = {
    "arm": "MCPSafari-Extension-arm64.tar.gz",
    "intel": "MCPSafari-Extension-x86_64.tar.gz",
    "universal": "MCPSafari-Server-universal-apple-darwin",
}


def read_checksums(text: str) -> dict[str, str]:
    digests: dict[str, str] = {}
    for line in text.splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  (\S+)", line)
        if not match:
            raise ValueError(f"Malformed SHA256SUMS line: {line!r}")
        digest, name = match.groups()
        if name in digests:
            raise ValueError(f"{name} is listed twice in SHA256SUMS")
        digests[name] = digest
    missing = [name for name in FILES.values() if name not in digests]
    if missing:
        raise ValueError(f"SHA256SUMS has no entry for {', '.join(missing)}")
    return {key: digests[name] for key, name in FILES.items()}


def _replace_once(pattern: str, replacement: str, text: str, what: str) -> str:
    result, count = re.subn(pattern, replacement, text, flags=re.MULTILINE)
    if count != 1:
        raise ValueError(f"Expected one {what}, found {count}")
    return result


def bump_cask(text: str, version: str, arm: str, intel: str) -> str:
    text = _replace_once(r'^(  version )"[^"]+"$', rf'\g<1>"{version}"', text, "cask version line")
    return _replace_once(
        r'^(  sha256 arm: +)"[0-9a-f]{64}"(,\n +intel: )"[0-9a-f]{64}"$',
        rf'\g<1>"{arm}"\g<2>"{intel}"',
        text,
        "cask sha256 arm:/intel: pair",
    )


def bump_formula(text: str, version: str, universal: str) -> str:
    text = _replace_once(
        r'^(  url "https://github\.com/Epistates/MCPSafari/releases/download/)v[^/]+(/MCPSafari-Server-universal-apple-darwin")$',
        rf"\g<1>v{version}\g<2>",
        text,
        "formula url for the universal server",
    )
    return _replace_once(r'^(  sha256 )"[0-9a-f]{64}"$', rf'\g<1>"{universal}"', text, "formula sha256 line")


def bump_tap(tap: Path, tag: str, sums: str) -> bool:
    """Rewrite the cask and formula for `tag`. Returns whether anything changed."""
    if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
        raise ValueError(f"{tag!r} is not a release tag like v1.2.3")
    version = tag.removeprefix("v")
    digests = read_checksums(sums)
    edits = {
        tap / CASK: lambda text: bump_cask(text, version, digests["arm"], digests["intel"]),
        tap / FORMULA: lambda text: bump_formula(text, version, digests["universal"]),
    }
    # Both files are checked before either is written.
    updated = {path: edit(path.read_text()) for path, edit in edits.items()}
    changed = False
    for path, text in updated.items():
        if path.read_text() != text:
            path.write_text(text)
            changed = True
    return changed


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tap", type=Path, help="checkout of Epistates/homebrew-tap")
    parser.add_argument("tag", help="release tag, such as v0.4.3")
    parser.add_argument("sums", type=Path, help="the release's SHA256SUMS")
    args = parser.parse_args()
    try:
        changed = bump_tap(args.tap, args.tag, args.sums.read_text())
    except (ValueError, OSError) as error:
        parser.exit(1, f"Tap update failed: {error}\n")
    print(f"Tap {'updated to' if changed else 'already at'} {args.tag}")


if __name__ == "__main__":
    main()
