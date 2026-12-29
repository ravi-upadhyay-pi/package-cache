#!/usr/bin/env bash
# Replaces the files of the rolling release by the binaries in a directory, and moves its tag to the current commit.
# Usage: publish.sh <directory with package-cache-<platform>.gz>
# Needs GH_TOKEN, and GITHUB_REPOSITORY and GITHUB_SHA as set in GitHub Actions.
set -euo pipefail

TAG=package-cache-latest
FILES=(package-cache-linux-x64.gz package-cache-linux-arm64.gz package-cache-darwin-arm64.gz)

cd "${1:?directory with the binaries required}"
sha256sum "${FILES[@]}" > SHA256SUMS.txt
if gh release view "$TAG" --repo "$GITHUB_REPOSITORY" > /dev/null; then
  gh release upload "$TAG" --repo "$GITHUB_REPOSITORY" --clobber "${FILES[@]}" SHA256SUMS.txt
  gh api --silent --method PATCH "repos/$GITHUB_REPOSITORY/git/refs/tags/$TAG" -f sha="$GITHUB_SHA" -F force=true
  gh release edit "$TAG" --repo "$GITHUB_REPOSITORY" --notes "Built from $GITHUB_SHA."
else
  gh release create "$TAG" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --title "package-cache (latest)" \
    --notes "Built from $GITHUB_SHA." "${FILES[@]}" SHA256SUMS.txt
fi
