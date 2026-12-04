#!/usr/bin/env bash
set -euo pipefail

archive=rclone-v1.76.0-linux-amd64.zip
curl --fail --silent --show-error --location --retry 4 \
  --output "$RUNNER_TEMP/$archive" "https://github.com/rclone/rclone/releases/download/v1.76.0/$archive"
printf '%s  %s\n' b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7 \
  "$RUNNER_TEMP/$archive" | sha256sum --check --strict
unzip -q "$RUNNER_TEMP/$archive" -d "$RUNNER_TEMP"
printf '%s\n' "$RUNNER_TEMP/rclone-v1.76.0-linux-amd64" >> "$GITHUB_PATH"

