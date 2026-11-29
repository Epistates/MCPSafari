import hashlib
import tempfile
import unittest
from pathlib import Path

from prepare_release import ARTIFACTS, prepare_artifacts, release_notes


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
        # Only the server formula is trusted by name, never the whole tap.
        self.assertIn("brew trust --formula epistates/tap/mcp-safari-server\n", notes)
        self.assertNotIn("brew trust epistates/tap\n", notes)
        self.assertIn("brew upgrade epistates/tap/mcp-safari-server\nbrew upgrade --cask epistates/tap/mcp-safari\n", notes)
        self.assertNotIn("Old notes", notes)
        self.assertNotIn("Not shipped", notes)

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


if __name__ == "__main__":
    unittest.main()
