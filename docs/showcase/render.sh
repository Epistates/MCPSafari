#!/bin/bash
# Run on macOS with Bun, FFmpeg and WebP installed.
set -euo pipefail
cd "$(dirname "$0")"
out=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
music=../../.strategy/marketing/remotion-video/public/music.mp3
score="$out/score.m4a"
if [[ -f "$music" ]]; then
  # Match the original Remotion mix at 30 fps, with 30 and 60 frame fades.
  score="$work/score.m4a"
  ffmpeg -loglevel error -i "$music" -vn \
    -af 'atrim=duration=35.2,volume=0.35,afade=t=in:d=1,afade=t=out:st=33.2:d=2' \
    -c:a aac -b:a 256k -ar 48000 "$score"
fi

add_soundtrack() {
  ffmpeg -loglevel error -i "$1" -i "$score" -map 0:v -map 1:a \
    -c copy -movflags +faststart "$work/trailer.mp4"
  if [[ "$score" != "$out/score.m4a" ]]; then
    mv "$score" "$out/score.m4a"
  fi
  mv "$work/trailer.mp4" "$out/"
}

if [[ ${1:-} == --audio-only ]]; then
  add_soundtrack "$out/trailer.mp4"
  exit 0
fi

mkdir "$work/render"
cp ../../MCPSafari/MCPSafari/Resources/Icon.png "$work/render/"
cd "$work/render"
curl -fsSLo gsap.min.js https://cdn.jsdelivr.net/npm/gsap@3.13.0/dist/gsap.min.js

render_scene() {
  cp "$out/$1" index.html
  bunx hyperframes@0.10.46 render --strict-all --fps "$2" --crf "$3" -o "$4"
}

render_scene trailer.html 30 19 picture.mp4
add_soundtrack picture.mp4
ffmpeg -loglevel error -i picture.mp4 -vf fps=25/2,scale=832:468 frame%04d.png
img2webp -loop 0 -lossy -q 76 -d 80 frame*.png -o preview.webp
mv preview.webp "$out/"

if [[ ${1:-} != --trailer-only ]]; then
  # Keep generated media outside the next HyperFrames input folder.
  mkdir explainers
  cp Icon.png gsap.min.js explainers/
  cd explainers
  render_scene index.html 24 16 demo.mp4
  render_scene features.html 24 16 features.mp4
  mv demo.mp4 features.mp4 "$out/"
fi
