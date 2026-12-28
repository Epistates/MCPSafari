import hashlib
import io
import plistlib
import tarfile
import tempfile
import unittest
from pathlib import Path

from prepare_release import ARTIFACTS, RUNTIME, prepare_artifacts, release_notes, verify_bundle, verify_bundles, verify_published


class ReleasePreparationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        fixtures = {
            "MCPSafari/MCPSafari Extension/Resources/manifest.json": '{"version":"0.3.2"}',
            "MCPServer/Sources/mcp-safari/Diagnostics.swift": 'static let version = "0.3.2"',
            "MCPSafari/MCPSafari.xcodeproj/project.pbxproj": (
                "CURRENT_PROJECT_VERSION = 31;\nMARKETING_VERSION = 0.3.2;\n"
                "CURRENT_PROJECT_VERSION = 31;\nMARKETING_VERSION = 0.3.2;"
            ),
        }
        for name, contents in fixtures.items():
            destination = self.root / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_text(contents)
        (self.root / "CHANGELOG.md").write_text(
            "## [Unreleased]\nNot shipped\n\n## [0.3.2] - 2026-09-14\n"
            "### Fixed\nA useful explanation.\n\n## [0.3.1]\nOld notes\n"
        )

    def test_notes_use_only_the_matching_entry(self):
        notes = release_notes("v0.3.2", self.root)
        self.assertIn("A useful explanation.", notes)
        self.assertNotIn("brew trust", notes)
        self.assertNotIn("epistates/tap", notes)
        self.assertNotIn("mcp-safari-server", notes)
        self.assertIn("brew install --cask mcpsafari\nopen -a MCPSafari", notes)
        self.assertIn("brew upgrade --cask mcpsafari", notes)
        self.assertNotIn("Old notes", notes)
        self.assertNotIn("Not shipped", notes)
        self.assertIn("/Applications/MCPSafari.app/Contents/Helpers/mcp-safari", notes)

    def create_archive(self, archive, *, mode=0o755, copies=1, version="0.3.2", helper=b"cli", link=False, external=None, external_count=1, external_mode=0o755, external_link=False, runtimes=(b"span", b"span")):
        contents = "MCPSafari.app/Contents"
        with tarfile.open(archive, "w:gz") as app:
            for base in (contents, contents + "/PlugIns/MCPSafari Extension.appex/Contents"):
                info = tarfile.TarInfo(base + "/Info.plist")
                payload = plistlib.dumps({"CFBundleShortVersionString": version})
                info.size = len(payload)
                app.addfile(info, io.BytesIO(payload))
            for _ in range(copies):
                info = tarfile.TarInfo(contents + "/Helpers/mcp-safari")
                info.mode = mode
                if link:
                    info.type = tarfile.SYMTYPE
                    info.linkname = "somewhere"
                    app.addfile(info)
                else:
                    info.size = len(helper)
                    app.addfile(info, io.BytesIO(helper))

            for _ in range(external_count):
                info = tarfile.TarInfo("mcp-safari")
                info.mode = external_mode
                if external_link:
                    info.type = tarfile.LNKTYPE
                    info.linkname = contents + "/Helpers/mcp-safari"
                    app.addfile(info)
                else:
                    payload = helper if external is None else external
                    info.size = len(payload)
                    app.addfile(info, io.BytesIO(payload))

            for name, payload in zip((contents + "/Frameworks/" + RUNTIME, RUNTIME), runtimes):
                if payload is not None:
                    info = tarfile.TarInfo(name)
                    info.size = len(payload)
                    app.addfile(info, io.BytesIO(payload))

    def test_both_servers_ship_with_the_swift_runtime_macos_15_lacks(self):
        for runtimes in ((None, b"span"), (b"span", None), (b"", b""), (b"span", b"other")):
            with self.subTest(runtimes=runtimes), self.assertRaisesRegex(ValueError, "Swift runtime"):
                self.check_archive(runtimes=runtimes)

    def test_cask_requires_an_independent_matching_executable(self):
        for options in (dict(external=b"old"), dict(external_count=0), dict(external_count=2),
                        dict(external_mode=0o644), dict(external_link=True)):
            with self.subTest(options=options), self.assertRaises(ValueError):
                self.check_archive(**options)

    def check_archive(self, **options):
        binary = self.root / "server"
        binary.write_bytes(b"cli")
        archive = self.root / "app.tar.gz"
        self.create_archive(archive, **options)
        verify_bundle(archive, binary, self.root)

    def test_embedded_server_matches_the_standalone_asset_and_both_bundles(self):
        self.check_archive()
        for options in (dict(copies=0), dict(copies=2), dict(version="0.3.1"), dict(mode=0o644),
                        dict(mode=0o4755), dict(helper=b"old"), dict(link=True)):
            with self.subTest(options=options), self.assertRaises(ValueError):
                self.check_archive(**options)

    def test_tag_and_product_versions_must_match(self):
        for tag in ("v0.4.0", "v0.3.2-rc1", "v0.3.2\n", "$(command)"):
            with self.subTest(tag=tag), self.assertRaises(ValueError):
                release_notes(tag, self.root)

    def test_missing_empty_or_duplicate_notes_fail(self):
        for changelog in ("## [Unreleased]\nChanges", "## [0.3.2]\n", "## [0.3.2]\nA\n## [0.3.2]\nB"):
            (self.root / "CHANGELOG.md").write_text(changelog)
            with self.subTest(changelog=changelog), self.assertRaises(ValueError):
                release_notes("v0.3.2", self.root)

    def test_unknown_or_repeated_sections_fail(self):
        entry = "## [Unreleased]\n\n## [0.3.2] - 2026-09-14\n{}\n\n## [0.3.1]\nOld notes\n"
        for sections, expected in (
            ("### Bug Fixes\nA.", "Unknown"),
            ("### Fixed\nA.\n\n### Fixed\nB.", "Repeated"),
            ("### Changed\nA.\n\n### Added\nB.\n\n### Changed\nC.", "Repeated"),
        ):
            (self.root / "CHANGELOG.md").write_text(entry.format(sections))
            with self.subTest(sections=sections), self.assertRaisesRegex(ValueError, expected):
                release_notes("v0.3.2", self.root)

    def test_every_keep_a_changelog_section_is_accepted(self):
        entry = "## [Unreleased]\n\n## [0.3.2] - 2026-09-14\n{}\n\n## [0.3.1]\nOld notes\n"
        body = "\n\n".join(f"### {name}\nA." for name in
                           ("Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"))
        (self.root / "CHANGELOG.md").write_text(entry.format(body))
        self.assertIn("### Security", release_notes("v0.3.2", self.root))

    def test_an_individual_component_version_mismatch_fails(self):
        path = self.root / "MCPSafari/MCPSafari Extension/Resources/manifest.json"
        path.write_text('{"version":"0.3.1"}')
        with self.assertRaises(ValueError):
            release_notes("v0.3.2", self.root)

    def test_build_number_must_be_identical_across_targets(self):
        path = self.root / "MCPSafari/MCPSafari.xcodeproj/project.pbxproj"
        path.write_text(
            "CURRENT_PROJECT_VERSION = 31;\nMARKETING_VERSION = 0.3.2;\n"
            "CURRENT_PROJECT_VERSION = 32;\nMARKETING_VERSION = 0.3.2;"
        )
        with self.assertRaisesRegex(ValueError, "CURRENT_PROJECT_VERSION differs"):
            release_notes("v0.3.2", self.root)

    def test_a_project_with_no_build_number_fails(self):
        path = self.root / "MCPSafari/MCPSafari.xcodeproj/project.pbxproj"
        path.write_text("MARKETING_VERSION = 0.3.2;")
        with self.assertRaisesRegex(ValueError, "build number"):
            release_notes("v0.3.2", self.root)

    def test_checksums_are_complete_relative_and_repeatable(self):
        for name in ARTIFACTS:
            (self.root / name).write_bytes(b"artifact")
        prepare_artifacts(self.root)
        sums = (self.root / "SHA256SUMS").read_text()
        digest = hashlib.sha256(b"artifact").hexdigest()
        self.assertEqual(sums, "".join(f"{digest}  {name}\n" for name in ARTIFACTS))
        prepare_artifacts(self.root)
        self.assertEqual(sums, (self.root / "SHA256SUMS").read_text())
        for name in ARTIFACTS:
            self.assertEqual((self.root / f"{name}.sha256").read_text(), f"{digest}  {name}\n")

    def test_missing_or_empty_artifact_prevents_checksums(self):
        for name in ARTIFACTS[:-1]:
            (self.root / name).write_bytes(b"artifact")
        for empty in (False, True):
            if empty:
                (self.root / ARTIFACTS[-1]).touch()
            with self.subTest(empty=empty), self.assertRaises(ValueError):
                prepare_artifacts(self.root)
            self.assertFalse((self.root / "SHA256SUMS").exists())

    def published(self):
        directory = self.root / "published"
        directory.mkdir()
        for arch in ("arm64", "x86_64"):
            binary = arch.encode("ascii")
            (directory / f"MCPSafari-Server-{arch}-apple-darwin").write_bytes(binary)
            self.create_archive(directory / f"MCPSafari-Extension-{arch}.tar.gz", helper=binary)
        (directory / "MCPSafari-Server-universal-apple-darwin").write_bytes(b"universal")
        prepare_artifacts(directory)
        return directory

    def test_published_verification_is_read_only(self):
        directory = self.published()

        def snapshot():
            return {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in directory.iterdir()}

        before = snapshot()
        self.assertEqual(len(before), 11)
        verify_published(directory)
        verify_bundles(directory, self.root)
        self.assertEqual(snapshot(), before)

    def test_published_manifest_rejects_five_lines_with_wrong_names_or_order(self):
        directory = self.published()
        manifest = directory / "SHA256SUMS"
        lines = manifest.read_bytes().splitlines(keepends=True)
        for bad in (lines[1:] + [lines[1]], lines[::-1],
                    [lines[0].replace(b"  ", b"  ../")] + lines[1:],
                    [lines[0].replace(b"  ", b" *")] + lines[1:]):
            with self.subTest(first=bad[0]):
                manifest.write_bytes(b"".join(bad))
                with self.assertRaisesRegex(ValueError, "SHA256SUMS"):
                    verify_published(directory)
                self.assertEqual(manifest.read_bytes(), b"".join(bad))

    def test_published_download_rejects_extra_missing_and_substituted_assets(self):
        directory = self.published()
        extra = directory / ".unexpected"
        extra.write_bytes(b"extra")
        with self.assertRaisesRegex(ValueError, "unexpected"):
            verify_published(directory)
        extra.unlink()
        for name in [*ARTIFACTS, *(name + ".sha256" for name in ARTIFACTS), "SHA256SUMS"]:
            with self.subTest(name=name):
                path = directory / name
                saved = path.rename(self.root / name)
                with self.assertRaises(ValueError):
                    verify_published(directory)
                path.symlink_to(saved)
                with self.assertRaises(ValueError):
                    verify_published(directory)
                path.unlink()
                path.write_bytes(b"x" * saved.stat().st_size)
                with self.assertRaises(ValueError):
                    verify_published(directory)
                saved.replace(path)

    def test_published_bundles_are_checked_even_with_fresh_checksums(self):
        directory = self.published()
        for arch in ("arm64", "x86_64"):
            with self.subTest(arch=arch):
                archive = directory / f"MCPSafari-Extension-{arch}.tar.gz"
                other = "arm64" if arch == "x86_64" else "x86_64"
                self.create_archive(archive, helper=other.encode("ascii"))
                prepare_artifacts(directory)
                verify_published(directory)
                with self.assertRaisesRegex(ValueError, "Embedded CLI differs"):
                    verify_bundles(directory, self.root)
                self.create_archive(archive, helper=arch.encode("ascii"))


if __name__ == "__main__":
    unittest.main()
