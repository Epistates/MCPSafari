import tempfile
import unittest
from pathlib import Path

from bump_tap import bump_cask, bump_formula, bump_tap, read_checksums

OLD_ARM = "a" * 64
OLD_INTEL = "b" * 64
OLD_UNIVERSAL = "c" * 64
NEW_ARM = "1" * 64
NEW_INTEL = "2" * 64
NEW_UNIVERSAL = "3" * 64

CASK = f'''cask "mcp-safari" do
  arch arm: "arm64", intel: "x86_64"

  version "0.4.2"
  sha256 arm:   "{OLD_ARM}",
         intel: "{OLD_INTEL}"

  url "https://github.com/Epistates/MCPSafari/releases/download/v#{{version}}/MCPSafari-Extension-#{{arch}}.tar.gz"
end
'''

FORMULA = f'''class McpSafariServer < Formula
  homepage "https://github.com/Epistates/MCPSafari"
  url "https://github.com/Epistates/MCPSafari/releases/download/v0.4.2/MCPSafari-Server-universal-apple-darwin"
  sha256 "{OLD_UNIVERSAL}"
  license "MIT"
end
'''

SUMS = (
    f"{'9' * 64}  MCPSafari-Server-arm64-apple-darwin\n"
    f"{'8' * 64}  MCPSafari-Server-x86_64-apple-darwin\n"
    f"{NEW_UNIVERSAL}  MCPSafari-Server-universal-apple-darwin\n"
    f"{NEW_ARM}  MCPSafari-Extension-arm64.tar.gz\n"
    f"{NEW_INTEL}  MCPSafari-Extension-x86_64.tar.gz\n"
)


class ChecksumTests(unittest.TestCase):
    def test_reads_the_three_files_the_tap_installs(self):
        self.assertEqual(
            read_checksums(SUMS),
            {"arm": NEW_ARM, "intel": NEW_INTEL, "universal": NEW_UNIVERSAL},
        )

    def test_a_missing_file_fails(self):
        without_intel = "".join(l + "\n" for l in SUMS.splitlines() if "x86_64.tar.gz" not in l)
        with self.assertRaisesRegex(ValueError, "MCPSafari-Extension-x86_64.tar.gz"):
            read_checksums(without_intel)

    def test_a_malformed_or_repeated_line_fails(self):
        with self.assertRaises(ValueError):
            read_checksums(SUMS.replace(NEW_ARM, "not-a-digest"))
        with self.assertRaises(ValueError):
            read_checksums(SUMS + f"{NEW_ARM}  MCPSafari-Extension-arm64.tar.gz\n")


class CaskTests(unittest.TestCase):
    def test_sets_the_version_and_both_architectures(self):
        bumped = bump_cask(CASK, "0.4.3", NEW_ARM, NEW_INTEL)
        self.assertIn('version "0.4.3"', bumped)
        self.assertIn(f'arm:   "{NEW_ARM}"', bumped)
        self.assertIn(f'intel: "{NEW_INTEL}"', bumped)
        self.assertNotIn(OLD_ARM, bumped)
        self.assertNotIn(OLD_INTEL, bumped)
        # Everything else is left as it was.
        self.assertEqual(bumped.replace("0.4.3", "0.4.2").replace(NEW_ARM, OLD_ARM).replace(NEW_INTEL, OLD_INTEL), CASK)

    def test_a_cask_in_another_shape_fails_rather_than_half_updates(self):
        single = CASK.replace(f'sha256 arm:   "{OLD_ARM}",\n         intel: "{OLD_INTEL}"', f'sha256 "{OLD_ARM}"')
        with self.assertRaisesRegex(ValueError, "sha256"):
            bump_cask(single, "0.4.3", NEW_ARM, NEW_INTEL)
        with self.assertRaisesRegex(ValueError, "version"):
            bump_cask(CASK.replace('  version "0.4.2"\n', ""), "0.4.3", NEW_ARM, NEW_INTEL)


class FormulaTests(unittest.TestCase):
    def test_points_at_the_new_release_and_its_checksum(self):
        bumped = bump_formula(FORMULA, "0.4.3", NEW_UNIVERSAL)
        self.assertIn("/releases/download/v0.4.3/MCPSafari-Server-universal-apple-darwin", bumped)
        self.assertIn(f'sha256 "{NEW_UNIVERSAL}"', bumped)
        self.assertNotIn("v0.4.2", bumped)

    def test_a_formula_without_the_universal_download_fails(self):
        per_arch = FORMULA.replace("universal", "arm64")
        with self.assertRaisesRegex(ValueError, "url"):
            bump_formula(per_arch, "0.4.3", NEW_UNIVERSAL)


class TapTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.tap = Path(self.temp.name)
        (self.tap / "Casks").mkdir()
        (self.tap / "Formula").mkdir()
        (self.tap / "Casks/mcp-safari.rb").write_text(CASK)
        (self.tap / "Formula/mcp-safari-server.rb").write_text(FORMULA)

    def test_rewrites_both_files_and_reports_a_change(self):
        self.assertTrue(bump_tap(self.tap, "v0.4.3", SUMS))
        self.assertIn('version "0.4.3"', (self.tap / "Casks/mcp-safari.rb").read_text())
        self.assertIn("/download/v0.4.3/", (self.tap / "Formula/mcp-safari-server.rb").read_text())

    def test_running_it_again_changes_nothing(self):
        bump_tap(self.tap, "v0.4.3", SUMS)
        self.assertFalse(bump_tap(self.tap, "v0.4.3", SUMS))

    def test_the_version_must_be_a_release_tag(self):
        with self.assertRaises(ValueError):
            bump_tap(self.tap, "0.4.3", SUMS)
        with self.assertRaises(ValueError):
            bump_tap(self.tap, "v0.4.3-rc1", SUMS)


if __name__ == "__main__":
    unittest.main()
