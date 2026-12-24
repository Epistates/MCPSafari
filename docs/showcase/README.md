# MCPSafari video guide

The [35-second launch trailer](trailer.mp4) introduces the native Swift server, Safari extension and default catalog. See how [five compact tools cover 18 tasks](../../README.md#comparing-safari-mcp-servers). Watch an agent update a release note, then see file uploads, viewport sizing, opt-in API mocks, full-page exports and multiple agents working in parallel. The [README preview](preview.webp) loops silently. The MP4 uses the original launch music with a one-second fade-in and a two-second fade-out. The [snapshot size comparison](../development.md#measure-context-size) shows the JSON for one changed row in a synthetic 2,000-node test.

The [38-second walkthrough](demo.mp4) follows a fictional shipping dashboard. The agent chooses a Work profile, finds a delayed shipment, edits the delivery note and checks the response. A separate QA example simulates a failed request and exports evidence. These animations illustrate workflows across configurations. The panels summarize results in plain language.

## Feature tour

The [90-second tour](features.mp4) pairs example prompts with the controls and tools behind each task.

| Start | Chapter | Guide |
| --- | --- | --- |
| 0:00 | Connect Codex or Claude to Safari | [Setup](../setup.md) |
| 0:06 | Restrict profiles, sites and tabs | [Profiles](../profiles.md) |
| 0:12 | Read a page in the background | [Passive reads](../deployment.md#background-only-reads) |
| 0:18 | Extract data and follow changes | [Inspection](../inspection.md) |
| 0:24 | Find one Save button | [Locators](../locators.md) |
| 0:30 | Fill a form and attach a file | [Uploads](../tools.md#file-upload-and-drop) |
| 0:36 | Choose synthetic or native input | [Native input](../native.md) |
| 0:42 | Trace a failed request | [Events](../events.md) |
| 0:48 | Simulate an outage | [QA](../qa.md) |
| 0:54 | Measure the viewport and capture a PDF | [Captures](../full-page.md) |
| 1:00 | Run multiple agents | [Tab ownership](../tools.md#several-agents-at-once) |
| 1:06 | Batch a sequence of actions | [Batches](../tools.md#bounded-action-batches) |
| 1:12 | Inspect a component on staging | [Development mode](../qa.md#development-mode) |
| 1:18 | Check a download before saving | [QA downloads](../qa.md#save-a-test-artifact) |
| 1:24 | Try the first prompt | [Quick start](../../README.md#quick-start) |

## Rebuild

Edit [the trailer](trailer.html), [the walkthrough](index.html) or [the feature tour](features.html). On macOS with Bun, Node.js, FFmpeg and WebP available, run `bash docs/showcase/render.sh` from the repository root. The script fetches GSAP and uses HyperFrames to render the three videos. FFmpeg adds the [soundtrack](score.m4a) to the trailer and extracts frames for the looping WebP preview. Pass `--trailer-only` to skip the two silent explainers.

When the original Remotion project is available locally, the script mixes the first 35.2 seconds of `.strategy/marketing/remotion-video/public/music.mp3` at 35% volume. Other checkouts use the included `score.m4a`. Run `bash docs/showcase/render.sh --audio-only` to refresh the soundtrack without rendering the video frames.
