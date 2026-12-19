# Contributing to MCPSafari

[Build and test](docs/development.md#build-and-test) · [Architecture](docs/development.md#architecture) · [Tool contracts](docs/tools.md) · [Security reporting](SECURITY.md#reporting-a-vulnerability)

For changes larger than a bug fix, open an issue first. Describe the browser task, the expected result and the behavior you saw. Use a small public or synthetic page where possible. Remove account data, private URLs, tokens and identifying screenshots. Report suspected vulnerabilities [privately](SECURITY.md#reporting-a-vulnerability).

## Find the right test

| If you change… | Exercise… |
| --- | --- |
| Tool arguments, discovery or launch policy | [Swift tests](MCPServer/Tests) and the [MCP client harness](.github/scripts/test_mcp_results.mjs). Include a restricted configuration. |
| Page behavior or extension state | [JavaScript tests](Tests) and the [TypeScript check](docs/development.md#build-and-test). |
| The bridge | A loopback test using real sockets. [Isolate the token root](docs/development.md#tests-that-start-the-server) when starting a test server. |
| Permissions or Safari profiles | Real Safari with the matching app and CLI. Record the versions and the grant state. |
| App packaging and releases | [Packaging tests](.github/scripts) and the [local build wrapper](docs/development.md#build-a-local-app-with-the-cli). |

Add a regression test for each behavior change and confirm it fails against the previous implementation. Follow the [development guide](docs/development.md#build-and-test) for local commands and compare with the [CI workflow](.github/workflows/ci.yml).

## Check the documentation

Use the implementation and executable tests to verify claims. Check examples against `tools/list` under the documented launch policy. For new options, distinguish source builds from published releases. Link to the relevant [guide](docs/README.md) from the tool reference.

## Open a pull request

- Describe what went wrong, why it happened and how the change fixes it.
- List tests and browser checks you ran, including macOS and Safari versions where relevant. Identify anything still unverified.
- Keep unrelated cleanup separate.
- Add a user-facing [changelog](CHANGELOG.md) entry under `[Unreleased]`. Use Added, Changed, Deprecated, Removed, Fixed or Security as appropriate. Before tagging, move the entries into a versioned section. The release workflow uses the section matching the tag.
