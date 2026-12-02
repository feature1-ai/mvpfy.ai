/**
 * Installed dependencies, kept between builds.
 *
 * Every build starts from a fresh checkout, so every build ran `npm ci` for
 * the root and for each part: minutes each time, for the same lock file. A
 * part's node_modules is now kept after it installs, keyed by its lock file,
 * its package.json, the Node version and the machine, and a later build
 * whose key matches gets it as hard links: seconds, and no extra disk until
 * one side changes a file.
 *
 * Kept beside the npm cache (the work volume, where the checkouts are too, so
 * the links can be made). Only the most recently used few are kept: the work
 * volume has run out of space before. A part with no lock file installs as
 * before, since what it gets is not fixed by anything to key it on.
 */

/** How many installed dependency sets are kept. */
export const KEPT_DEPENDENCIES = 3;

/**
 * The shell that gives the current folder its dependencies: reused when an
 * earlier build installed the same ones, otherwise `install`, kept for the
 * next build when it works. Exits as `install` does.
 */
export function reusingDependencies(install: string, keep = KEPT_DEPENDENCIES): string {
  return `lock=$(ls package-lock.json npm-shrinkwrap.json yarn.lock pnpm-lock.yaml 2>/dev/null | head -n 1)
base=\${MVPFY_DEPENDENCY_CACHE:-\${npm_config_cache:+$(dirname "\${npm_config_cache}")/deps}}
if [ -z "$lock" ] || [ -z "$base" ]; then
  ${install}
else
  key=$( (cat "$lock" package.json; node -v 2>/dev/null; uname -m) | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-24)
  kept="$base/$key"
  if [ -d "$kept/node_modules" ] && mkdir -p node_modules && { cp -al "$kept/node_modules/." node_modules/ 2>/dev/null || cp -a "$kept/node_modules/." node_modules/; }; then
    # npm rewrites this one in place; never through a link into what is kept.
    if [ -f node_modules/.package-lock.json ]; then cp node_modules/.package-lock.json node_modules/.mvpfy-pl && mv -f node_modules/.mvpfy-pl node_modules/.package-lock.json; fi
    touch "$kept"
    echo "Dependencies reused from an earlier build ($lock unchanged)"
  else
    rm -rf node_modules/* node_modules/.[!.]* 2>/dev/null
    ${install} || exit $?
    if [ -d node_modules ] && mkdir -p "$base"; then
      fresh="$base/.new-$$"
      rm -rf "$fresh" && mkdir "$fresh" && { cp -al node_modules "$fresh/" 2>/dev/null || cp -a node_modules "$fresh/"; } && { [ -d "$kept" ] || mv "$fresh" "$kept"; }
      rm -rf "$fresh"
      ls -1dt "$base"/*/ 2>/dev/null | tail -n +${keep + 1} | while read -r old; do rm -rf "$old"; done
    fi
    true
  fi
fi`;
}
