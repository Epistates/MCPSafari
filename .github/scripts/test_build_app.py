"""Exercise the build wrapper without creating or registering a real app."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class BuildAppTests(unittest.TestCase):
    def run_wrapper(self, build=0, cleanup=0, missing=False, bundled=False,
                    version="0.5.0", authority="Apple Development", sign=0, config="Debug",
                    toolchain_runtime=True):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "MCPSafari").mkdir()
            script = root / ".github/scripts/build_app.sh"
            script.parent.mkdir(parents=True)
            source = Path(__file__).with_name(script.name).read_text()
            script.write_text("\n".join(
                "lsregister=mock-register" if line.startswith("lsregister=") else line
                for line in source.splitlines()
            ) + "\n")
            runtime = script.with_name("copy_swift_runtime.sh")
            runtime.write_text(Path(__file__).with_name(runtime.name).read_text())
            runtime.chmod(0o755)
            library = root / "libswiftCompatibilitySpan.dylib"
            if toolchain_runtime:
                library.write_bytes(b"span")
            for name, commands in {
                "otool": """
                    for path in @loader_path @loader_path/../Frameworks; do
                        echo "cmd LC_RPATH"
                        echo "cmdsize 32"
                        echo "path $path (offset 12)"
                    done
                """,
                "xcrun": """
                    test "$1" = swift-stdlib-tool && test "$2" = --copy || exit 64
                    while [ "$1" != --destination ]; do shift; done
                    library="${0%/*}/libswiftCompatibilitySpan.dylib"
                    if [ -f "$library" ]; then cp "$library" "$2/"; fi
                """,
                "xcodebuild": """
                    while [ "$1" != -derivedDataPath ]; do shift; done
                    if [ "$MISSING" = 0 ]; then
                        /bin/mkdir -p "$2/Build/Products/$CONFIG/MCPSafari.app/Contents"
                    fi
                    exit "$BUILD"
                """,
                "mock-register": """
                    printf '%s\\n' "$@" > "$REPORT"
                    exit "$CLEANUP"
                """,
                "swift": """
                    while [ "$1" != --scratch-path ]; do shift; done
                    /bin/mkdir -p "$2/$MODE"
                    printf '%s\\n' '#!/bin/sh' 'echo "mcp-safari $VERSION"' > "$2/$MODE/MCPSafari"
                    chmod +x "$2/$MODE/MCPSafari"
                """,
                "plutil": """
                    echo 0.5.0
                """,
                "codesign": """
                    case "$1" in
                        -dvv)
                            echo "Authority=$AUTHORITY: Local test"
                            touch "${2#--extract-certificates=}0" ;;
                        -d) echo '<plist/>' ;;
                        --force)
                            for path do :; done
                            basename "$path" >> "$REPORT.sign"
                            exit "$SIGN" ;;
                        --verify) echo verify >> "$REPORT.sign" ;;
                        *) exit 64 ;;
                    esac
                """,
            }.items():
                tool = root / name
                tool.write_text("#!/bin/sh\nset -eu\n" + commands)
                tool.chmod(0o755)
            report = root / "calls"
            result = subprocess.run(
                ["/bin/sh", str(script), "my build", config] + (["--with-cli"] if bundled else []),
                cwd=root, capture_output=True, text=True, timeout=10,
                env=dict(os.environ, PATH=f"{root}:/bin:/usr/bin", BUILD=str(build),
                         CLEANUP=str(cleanup), MISSING=str(int(missing)), REPORT=str(report),
                         VERSION=version, AUTHORITY=authority, SIGN=str(sign),
                         CONFIG=config, MODE=config.lower()),
            )
            signing = root / "calls.sign"
            if bundled and not result.returncode:
                self.assertEqual(signing.read_text().splitlines(),
                                 ["verify", library.name, "mcp-safari", "MCPSafari.app", "verify"])
                helper = root / f"my build/Build/Products/{config}/MCPSafari.app/Contents/Helpers/mcp-safari"
                self.assertTrue(os.access(helper, os.X_OK))
                self.assertEqual((helper.parent.parent / "Frameworks" / library.name).read_bytes(), b"span")
            elif not bundled or version != "0.5.0":
                self.assertFalse(signing.exists())
            if missing:
                self.assertFalse(report.exists())
            else:
                self.assertEqual(report.read_text().splitlines(), [
                    "-u", str(root / f"my build/Build/Products/{config}/MCPSafari.app")
                ])
            return result

    def test_success_uses_callers_directory(self):
        result = self.run_wrapper()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("unregistered", result.stdout)

    def test_candidate_signs_helper_before_host_and_verifies(self):
        for config in ("Debug", "Release"):
            with self.subTest(config=config):
                result = self.run_wrapper(bundled=True, config=config)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("mcp-safari 0.5.0", result.stdout)

    def test_candidate_rejects_stale_server_before_signing(self):
        result = self.run_wrapper(bundled=True, version="0.4.2")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("versions must match", result.stderr)

    def test_candidate_refuses_distribution_identity(self):
        result = self.run_wrapper(bundled=True, authority="Developer ID Application")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Apple Development", result.stderr)

    def test_candidate_signing_failure_still_unregisters(self):
        result = self.run_wrapper(bundled=True, sign=7)
        self.assertEqual(result.returncode, 7, result.stderr)
        self.assertNotIn("unregistered", result.stdout)

    def test_candidate_fails_without_the_runtime_library_it_links(self):
        result = self.run_wrapper(bundled=True, toolchain_runtime=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("expected only libswiftCompatibilitySpan.dylib", result.stderr)

    def test_cleanup_failure_prevents_success_message(self):
        result = self.run_wrapper(cleanup=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Launch Services", result.stderr)
        self.assertNotIn("unregistered", result.stdout)

    def test_failed_build_still_runs_cleanup_and_keeps_exit_code(self):
        result = self.run_wrapper(build=65, cleanup=1)
        self.assertEqual(result.returncode, 65)
        self.assertIn("Launch Services", result.stderr)

    def test_missing_bundle_prevents_success_message(self):
        result = self.run_wrapper(missing=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("expected app", result.stderr)
        self.assertNotIn("unregistered", result.stdout)


if __name__ == "__main__":
    unittest.main()
