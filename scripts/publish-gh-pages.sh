#!/usr/bin/env bash
# Build the site and push dist/ to the gh-pages branch by hand. Use this when
# GitHub Actions cannot run. GitHub Pages serves gh-pages, so it deploys the
# result on its own.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

remote=$(git remote get-url origin)

if [ ! -d node_modules ]; then
  npm ci
fi

npm run build

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

cp -R dist/. "$stage/"
touch "$stage/.nojekyll"

cd "$stage"
git init -q -b gh-pages
git add -A
git -c user.name="${GIT_AUTHOR_NAME:-github-pages}" \
    -c user.email="${GIT_AUTHOR_EMAIL:-github-pages@users.noreply.github.com}" \
    commit -q -m "Publish the site"
git push --force "$remote" gh-pages

echo "Pushed the site to gh-pages. GitHub Pages rebuilds it in about a minute."
