#!/usr/bin/env bash
# Build the standard configuration and put it where a shell finds it:
#   ~/.local/bin/ma
#   ~/.local/share/modular-agent/sidecars/claude   (the Claude Provider)
# Nothing else is touched. Run from anywhere.
set -euo pipefail

rust="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo="$(dirname "$rust")"
if [ -f "$repo/.git" ] && [ "${MA_ALLOW_WORKTREE_INSTALL:-0}" != "1" ]; then
  echo "install.sh: refusing to install from a linked git worktree ($repo)." >&2
  echo "Run from the permanent main checkout so the Claude sidecar symlink survives worktree cleanup (set MA_ALLOW_WORKTREE_INSTALL=1 to override)." >&2
  exit 2
fi
bin="${HOME}/.local/bin"
share="${HOME}/.local/share/modular-agent/sidecars"
mkdir -p "$bin" "$share"

echo "Building ma (release)..."
(cd "$rust" && mise exec -- cargo build --release --locked -p standard)
install -m 0755 "$rust/target/release/ma" "$bin/ma"
echo "Installed $bin/ma"

if command -v node >/dev/null 2>&1; then
  echo "Building the Claude sidecar..."
  (cd "$repo/typescript" && npm ci --ignore-scripts --no-audit --no-fund && npm run build --workspace @modular-agent/claude)
  # Link the package so Node can resolve its workspace dependencies.
  ln -sfn "$repo/typescript/packages/claude" "$share/claude"
  echo "Linked $share/claude -> $repo/typescript/packages/claude"
else
  echo "node was not found: skipping the Claude sidecar. ChatGPT and Grok still work."
fi

case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Note: $bin is not on your PATH." ;;
esac
echo "Next: ma login chatgpt | grok | claude, then ma auth"
