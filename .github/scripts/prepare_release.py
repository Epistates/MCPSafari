#!/usr/bin/env python3
"""Fail-closed release metadata and artifact preparation; no network access."""
import argparse
import hashlib
import json
import plistlib
import re
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BUNDLES = {
    f"MCPSafari-Extension-{arch}.tar.gz": f"MCPSafari-Server-{arch}-apple-darwin"
    for arch in ("arm64", "x86_64")
}
ARTIFACTS = (*BUNDLES.values(), "MCPSafari-Server-universal-apple-darwin", *BUNDLES)
# macOS 15 lacks this library, and the server cannot launch there without a copy
# on its runpath. Newer systems have their own, so running the server in CI passes
# whether or not it was packaged.
RUNTIME = "libswiftCompatibilitySpan.dylib"
# The release body is the changelog entry verbatim, so a stray section name or a
# second "Changed" ships to the release page as-is. Keep a Changelog's set.
CHANGELOG_SECTIONS = ("Added", "Changed", "Deprecated", "Removed", "Fixed", "Security")


def release_notes(tag: str, root: Path = ROOT) -> str:
    if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
        raise ValueError("Release tags must be vMAJOR.MINOR.PATCH")
    version = tag[1:]
    manifest = json.loads((root / "MCPSafari/MCPSafari Extension/Resources/manifest.json").read_text())
    swift = (root / "MCPServer/Sources/mcp-safari/Diagnostics.swift").read_text()
    project = (root / "MCPSafari/MCPSafari.xcodeproj/project.pbxproj").read_text()
    versions = [manifest["version"]]
    cli_versions = re.findall(r'static let version = "([^"]+)"', swift)
    app_versions = re.findall(r"MARKETING_VERSION = ([^;]+);", project)
    if not cli_versions or not app_versions:
        raise ValueError("Could not locate CLI or app versions")
    versions += cli_versions + app_versions
    if any(value != version for value in versions):
        raise ValueError(f"Tag {tag} does not match all product versions: {sorted(set(versions))}")
    # The build number is not tied to the tag, but a bump that lands in one
    # target's settings and not the others would ship the app and its embedded
    # extension (or the test bundle) with different CFBundleVersions.
    builds = re.findall(r"CURRENT_PROJECT_VERSION = ([^;]+);", project)
    if not builds:
        raise ValueError("Could not locate the app build number")
    if len(set(builds)) != 1:
        raise ValueError(f"CURRENT_PROJECT_VERSION differs between targets: {sorted(set(builds))}")
    changelog = (root / "CHANGELOG.md").read_text()
    entries = list(re.finditer(r"^## \[([^]]+)\][^\n]*$", changelog, re.MULTILINE))
    matching = [i for i, entry in enumerate(entries) if entry[1] == version]
    if len(matching) != 1:
        raise ValueError(f"Expected one CHANGELOG.md entry for {version}")
    index = matching[0]
    end = entries[index + 1].start() if index + 1 < len(entries) else len(changelog)
    notes = changelog[entries[index].end():end].strip()
    if not notes:
        raise ValueError("Release changelog entry is empty")
    sections = re.findall(r"^### +(.*?) *$", notes, re.MULTILINE)
    unknown = sorted({name for name in sections if name not in CHANGELOG_SECTIONS})
    if unknown:
        raise ValueError(
            f"Unknown CHANGELOG.md sections for {version}: {unknown}. "
            f"Use one of: {', '.join(CHANGELOG_SECTIONS)}"
        )
    repeated = sorted({name for name in sections if sections.count(name) > 1})
    if repeated:
        raise ValueError(f"Repeated CHANGELOG.md sections for {version}: {repeated}")
    return f"# MCPSafari {tag}\n\n{notes}\n\n## Installation\n\n" + (
        "Install the app and server together. Homebrew may take time to pick up this release. Open the app once and enable the extension in Safari.\n\n"
        "```sh\nbrew install --cask mcpsafari\nopen -a MCPSafari\n```\n\n"
        "To upgrade, run `brew upgrade --cask mcpsafari` and restart your MCP clients. "
        "The cask links a standalone `mcp-safari` from the same archive. "
        "For manual installations, use the bundled server at "
        "`/Applications/MCPSafari.app/Contents/Helpers/mcp-safari` directly.\n\n"
        f"See [setup instructions](https://github.com/Epistates/MCPSafari/blob/{tag}/docs/setup.md) "
        "for manual installation and client configuration.\n"
    )


def verify_bundle(archive: Path, binary: Path, root: Path = ROOT) -> None:
    """Inspect the packaged app without executing a cross-architecture binary."""
    contents = "MCPSafari.app/Contents"
    servers = {f"{contents}/Helpers/mcp-safari": "Embedded", "mcp-safari": "Standalone"}
    runtimes = {f"{contents}/Frameworks/{RUNTIME}", RUNTIME}
    extension = f"{contents}/PlugIns/MCPSafari Extension.appex/Contents"
    plists = {f"{base}/Info.plist" for base in (contents, extension)}
    source = (root / "MCPServer/Sources/mcp-safari/Diagnostics.swift").read_text()
    versions = re.findall(r'static let version = "([^"]+)"', source)
    if len(versions) != 1:
        raise ValueError("Expected one server version")
    seen = set()
    runtime = None
    with tarfile.open(archive, "r:gz") as app:
        for member in app:
            if member.name not in servers and member.name not in plists and member.name not in runtimes:
                continue
            if member.name in seen or not member.isfile():
                raise ValueError(f"Duplicate or non-regular bundle entry: {member.name}")
            seen.add(member.name)
            with app.extractfile(member) as payload:
                if member.name in servers:
                    if member.mode & 0o7777 != 0o755:
                        raise ValueError(f"Unexpected CLI permissions for {member.name}")
                    if member.size == 0 or member.size != binary.stat().st_size or payload.read() != binary.read_bytes():
                        raise ValueError(f"{servers[member.name]} CLI differs from the release binary")
                elif member.name in runtimes:
                    data = payload.read()
                    if not data or runtime not in (None, data):
                        raise ValueError(f"Empty or mismatched Swift runtime library: {member.name}")
                    runtime = data
                elif plistlib.loads(payload.read())["CFBundleShortVersionString"] != versions[0]:
                    raise ValueError(f"Version mismatch in {member.name}")
    if seen != plists | set(servers) | runtimes:
        raise ValueError("Missing CLI, Swift runtime library or bundle metadata")


def checksum_files(directory: Path) -> dict[str, bytes]:
    """Derive every checksum file from the five fixed artifact names."""
    checksums = {}
    for name in ARTIFACTS:
        path = directory / name
        if path.is_symlink() or not path.is_file() or path.stat().st_size == 0:
            raise ValueError(f"Missing or empty release artifact: {name}")
        digest = hashlib.sha256()
        with path.open("rb") as payload:
            while block := payload.read(1024 * 1024):
                digest.update(block)
        checksums[f"{name}.sha256"] = f"{digest.hexdigest()}  {name}\n".encode("ascii")
    checksums["SHA256SUMS"] = b"".join(checksums.values())
    return checksums


def prepare_artifacts(directory: Path) -> None:
    for name, payload in checksum_files(directory).items():
        (directory / name).write_bytes(payload)


def verify_published(directory: Path) -> None:
    """Verify the downloaded set before a workflow uses any manifest names."""
    checksums = checksum_files(directory)
    expected = set(ARTIFACTS) | set(checksums)
    actual = {entry.name for entry in directory.iterdir()}
    if actual != expected:
        raise ValueError(f"Published release file set differs: missing {sorted(expected - actual)}, "
                         f"unexpected {sorted(actual - expected)}")
    for name, payload in checksums.items():
        path = directory / name
        if path.is_symlink() or not path.is_file() or path.stat().st_size != len(payload) or path.read_bytes() != payload:
            raise ValueError(f"Published checksum mismatch: {name}")


def verify_bundles(directory: Path, root: Path = ROOT) -> None:
    """Read archive contents only after the workflow verifies provenance."""
    for archive, binary in BUNDLES.items():
        verify_bundle(directory / archive, directory / binary, root)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    notes = commands.add_parser("notes")
    notes.add_argument("tag")
    notes.add_argument("output", type=Path)
    for command in ("artifacts", "verify-published", "verify-bundles"):
        commands.add_parser(command).add_argument("directory", type=Path)
    bundle = commands.add_parser("bundle")
    bundle.add_argument("archive", type=Path)
    bundle.add_argument("binary", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "notes":
            args.output.write_text(release_notes(args.tag))
        elif args.command == "bundle":
            verify_bundle(args.archive, args.binary)
        elif args.command == "artifacts":
            prepare_artifacts(args.directory)
        elif args.command == "verify-published":
            verify_published(args.directory)
        elif args.command == "verify-bundles":
            verify_bundles(args.directory)
    except (ValueError, OSError, KeyError, tarfile.TarError, plistlib.InvalidFileException) as error:
        parser.exit(1, f"Release preparation failed: {error}\n")


if __name__ == "__main__":
    main()
