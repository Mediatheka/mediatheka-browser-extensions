#!/usr/bin/env bash
# Renders the toolbar and add-on icons from the one logo source, so every size stays identical to it.
# Needs ImageMagick 7 (magick) with SVG support. Run from any directory: scripts/icons.sh
set -euo pipefail

images="$(cd "$(dirname "$0")/../extension/images" && pwd)"
for size in 16 32 48 96 128; do
	magick -background none -density 1152 "$images/archivar.svg" -resize "${size}x${size}" -strip "PNG32:$images/archivar-${size}.png"
done
