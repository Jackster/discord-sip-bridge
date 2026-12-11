#!/bin/sh
# discord-sip-bridge starter — works for BOTH deployment paths:
#   * deployment ZIP (dist/ prebuilt, production install)
#   * GitHub clone (TypeScript sources; builds dist/ on first boot)
# Also tolerates panel unarchive nesting the app in a subfolder.
cd "$(dirname "$0")" 2>/dev/null || true

if [ ! -f dist/index.js ]; then
  for d in discord-sip-bridge discord-sip-bridge-deploy; do
    if [ -f "$d/dist/index.js" ]; then
      echo "[start] Found application in subfolder $d/ — starting from there."
      echo "[start] (Tip: move the files to the server root to silence this.)"
      cd "$d"
      break
    fi
  done
fi

# Rebuild when dist/ is missing OR stale (sources newer than the build output —
# e.g. after a Git Pull updated src/ while an old dist/ was still on disk;
# live-verified failure mode: pull succeeds, stale code keeps running).
needs_build=0
if [ ! -f dist/index.js ]; then
  needs_build=1
elif [ -d src ]; then
  if [ -n "$(find src -name '*.ts' -newer dist/index.js -print -quit 2>/dev/null)" ]; then
    needs_build=1
  fi
fi

if [ "$needs_build" = "1" ]; then
  echo "[start] Building from TypeScript sources (dist/ missing or stale)..."
  # Always use the project-pinned TypeScript (devDependency). The host image's
  # global tsc may be a newer major that rejects this tsconfig (live-verified:
  # TS6+ removed moduleResolution "node") — never fall back to it.
  if [ ! -x node_modules/.bin/tsc ]; then
    echo "[start] Local TypeScript compiler missing — installing all dependencies (including dev)..."
    npm install --no-audit --no-fund || exit 1
  fi
  ./node_modules/.bin/tsc -p tsconfig.json || exit 1
fi

if [ ! -f dist/index.js ]; then
  echo "[start] ERROR: dist/index.js still not found. Directory contents:"
  ls -la
  echo "[start] Fix: ensure start.sh, package.json and dist/ (or src/ + tsconfig.json for clones) are in the SAME folder, then start again."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "[start] node_modules missing — installing production dependencies..."
  npm install --omit=dev --no-audit --no-fund || exit 1
fi

exec node dist/index.js
