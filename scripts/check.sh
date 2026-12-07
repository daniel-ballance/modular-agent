#!/usr/bin/env bash
# Run the local checks. See CONTRIBUTING.md for the tools and how to start a long run.
#
#   scripts/check.sh [--quick] [--serial] [rust|typescript|docs ...]
#   --quick    Builds, lint, SDK suites and cross-language checks; skips the full binding kits.
#   --serial   Run one step at a time in the original order.
#   docs       Run only the docs lane (links, maintainability, docs state, script tests).
#
# With no lane arguments, run both languages and the docs lane. Cross-language checks need both.
set -uo pipefail

if [ -n "${GIT_DIR:-}" ] || [ -n "${GIT_WORK_TREE:-}" ]; then
  echo "check.sh: refusing to run with GIT_DIR or GIT_WORK_TREE exported; test fixtures invoke git." >&2
  exit 2
fi
unset CARGO_INCREMENTAL

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo" || exit 1

quick=false
serial=false
docs_only=false
languages=()
for arg in "$@"; do
  case "$arg" in
    --quick) quick=true ;;
    --serial) serial=true ;;
    docs) docs_only=true ;;
    rust|typescript)
      [[ " ${languages[*]} " == *" $arg "* ]] || languages+=("$arg") ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print } /^set / { exit }' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done
if $docs_only && [ ${#languages[@]} -gt 0 ]; then
  echo "check.sh: combine language lanes without 'docs' (the docs lane already runs with every language)." >&2
  exit 2
fi
if ! $docs_only && [ ${#languages[@]} -eq 0 ]; then languages=(rust typescript); fi
want() { [[ " ${languages[*]} " == *" $1 "* ]]; }
both=false; if want rust && want typescript; then both=true; fi

. "$repo/scripts/check-slot.sh"
take_check_slots 1 || exit

terminate() { kill -TERM "$1" 2>/dev/null || true; }

kill_tree() { # pid: stop it and every process below it, deepest first
  local child
  for child in $(pgrep -P "$1"); do kill_tree "$child"; done
  terminate "$1"
}

stop_child=kill_tree
stop_run() { # exit status
  local child
  trap '' INT TERM
  for child in $(jobs -pr); do "$stop_child" "$child"; done
  wait
  exit "$1"
}

# Each check keeps its logs on disk and gives its steps disposable scratch.
base_tmp="${TMPDIR:-$HOME/.cache/ma-std-tmp}"
mkdir -p "$base_tmp" || exit 1
base_tmp="$(cd "$base_tmp" && pwd -P)" || exit 1
logs="$(mktemp -d "$base_tmp/check-XXXXXX")" || exit 1
run_tmp="$logs/tmp"
trap 'rm -rf -- "$run_tmp"' EXIT
trap 'stop_run 130' INT
trap 'stop_run 143' TERM
mkdir "$run_tmp" || exit 1
export TMPDIR="$run_tmp"
printf 'Step logs: %s\n' "$logs"
start_run=$SECONDS

. "$repo/scripts/point-refs.sh"
if ! point_refs >"$logs/refs-before"; then
  echo "check.sh: cannot list refs/modular-agent/ in $repo; run it from a Git checkout" >&2
  exit 1
fi
if ! worktree_roots >"$logs/worktrees-before"; then
  echo "check.sh: cannot list the worktrees of $repo with git worktree list" >&2
  exit 1
fi

step_limit=${MA_CHECK_STEP_LIMIT:-1800}

step() { # lane, name, command...
  local lane="$1" name="$2"; shift 2
  case "$lane" in
    setup|docs|shared) ;;
    *) want "$lane" || return 0 ;;
  esac
  [[ "$selection" == serial || "$selection" == "$lane" ]] || return 0
  local log="$logs/${name//[^A-Za-z0-9]/_}.log" start=$SECONDS pid guard status
  # Hang guard only: the longest step takes about 17 minutes on a normal run.
  # A step that hangs is stopped, so one stuck test cannot hold its lane.
  ( drop_check_slots; "$@" ) >"$log" 2>&1 &
  pid=$!
  ( drop_check_slots; sleep "$step_limit"
    printf '\nhang guard: stopped after %ss\n' "$step_limit" >>"$log"
    kill_tree "$pid" ) &
  guard=$!
  wait "$pid"; status=$?
  kill_tree "$guard"
  wait "$guard" 2>/dev/null || true
  if (( status == 0 )); then
    printf '[%s] %-58s ok    %4ss\n' "$lane" "$name" $((SECONDS - start))
  else
    printf '[%s] %-58s FAIL  %4ss  %s\n' "$lane" "$name" $((SECONDS - start)) "$log"
    printf '%s\t%s\n' "$name" "$log" >>"$logs/failed-$selection.tsv"
  fi
}

telemetry_kit() { # language, scope (empty for every placement)
  local language="$1" scope="$2"
  local -a adapter filters=()
  if [ -n "$scope" ]; then filters+=("$scope"); fi
  case "$language" in
    rust)
      if [ "$scope" != --peers ]; then
        (cd rust && mise exec -- cargo build -q -p sdk-scenarios --bin scenario-agent) || return
      fi
      adapter=("$repo/rust/target/debug/scenario-agent") ;;
    typescript) adapter=(node typescript/packages/fixtures/dist/src/scenario-agent.js) ;;
  esac
  node conformance/telemetry/run.mjs "$language" "${filters[@]}" -- "${adapter[@]}"
}

# Language suites may discover peer fixture builds. Leave those placements for
# the shared phase, where all builds are ready and nobody is rewriting them.
only_lane_fixtures() {
  rust_shared=() ts_options="${NODE_OPTIONS:-}"
  if ! $serial; then
    rust_shared=(--skip served_by_every_sdk --skip services_from_other_sdks)
    ts_options+=' --test-skip-pattern=/[(](process|service):rust[)]$/'
  fi
}

# The plan keeps the serial order. Each parallel worker follows only its own entries.
plan() {
  local selection="$1" language label group scope=--in-process telemetry_label=in-process
  local -a matrix_options=()
  if $serial; then
    matrix_options+=(--serial)
    if $both; then scope=; telemetry_label='every placement'; fi
  fi
  # The reference checks use the telemetry kit's receiver, so --quick needs it too.
  if ! $docs_only; then
    step setup "kits: npm ci (acp, tools, telemetry)" bash -c 'for kit in acp tools telemetry; do npm ci --silent --prefix "conformance/$kit" || exit; done'
  fi
  step setup "docs: npm ci (parsers)" npm ci --silent --prefix scripts
  if ! $docs_only; then
    step setup "ACP kit: runner tests" npm test --silent --prefix conformance/acp
  fi

  step rust "rust: fmt" bash -c "cd rust && mise exec -- cargo fmt --all -- --check"
  step rust "rust: build ma and fixture program" bash -c "cd rust && mise exec -- cargo build -q -p standard --bin ma && mise exec -- cargo build -q -p agent-base && mise exec -- cargo build -q -p sdk-scenarios --bin modular-agent-fixtures && mise exec -- cargo build -q -p sdk-scenarios --example named_callers"
  step typescript "typescript: npm ci and build" bash -c "cd typescript && npm ci --silent && rm -rf packages/*/dist && npm run -s build"

  step rust "rust: clippy" bash -c "cd rust && mise exec -- cargo clippy -q --workspace --all-targets -- -D warnings"
  step docs "docs: relative links resolve" node scripts/check-links.mjs
  step docs "docs: maintainability" node scripts/check-maintainability.mjs
  step docs "docs: maintainability tests" node --test scripts/check-maintainability.test.mjs
  step docs "docs: state" node scripts/check-docs-state.mjs
  step docs "docs: state tests" node --test scripts/check-docs-state.test.mjs
  step docs "docs: review candidate tests" node --test scripts/docs-review.test.mjs
  step docs "docs: check slot tests" node --test scripts/check-slot.test.mjs
  step docs "docs: point ref guard tests" node --test scripts/point-refs.test.mjs
  step docs "docs: meta-analysis tests" node --test scripts/ma-meta-analysis.test.mjs

  if $quick; then
    step rust "rust: SDK tests" bash -c "cd rust && mise exec -- cargo test -q -p modular-agent -p standard -- --test-threads=1"
    step typescript "typescript: tests" bash -c 'cd typescript && NODE_OPTIONS="$1" npm test' _ "$ts_options"
  else
    step rust "rust: workspace tests" bash -c 'cd rust && mise exec -- cargo test -q --workspace --no-fail-fast -- --test-threads=1 "$@"' _ "${rust_shared[@]}"
    step typescript "typescript: tests" bash -c 'cd typescript && NODE_OPTIONS="$1" npm test' _ "$ts_options"
    step typescript "typescript: tests with remote parts" bash -c 'cd typescript && NODE_OPTIONS="$1" MA_REMOTE=provider-pi-ai,runtime-transient,tools-files,env-local npm test' _ "$ts_options"
    step typescript "typescript: Claude sidecar tests" bash -c "cd typescript && npm test --workspace @modular-agent/claude"
    step typescript "AG-UI kit: TypeScript ma and SDK fixture" typescript/scripts/check-agui.sh
  fi

  if $both; then
    for language in rust typescript; do
      step "$language" "ACP kit: $language stdio rights" scripts/acp-kit.sh "$language" stdio-rights
    done
    step shared "scenarios: Rust runner, every placement" bash -c "cd rust && MODULAR_AGENT_SDK_REQUIRE=all mise exec -- cargo test -q -p sdk-scenarios --test shared -- --test-threads=1"
    step shared "scenarios: TypeScript runner, every placement" bash -c "cd typescript && MODULAR_AGENT_SDK_REQUIRE=all node --test packages/fixtures/dist/test/shared.test.js"
    step shared "reference checks: both ma builds" env MODULAR_AGENT_REF_REQUIRE=all node conformance/reference/run.mjs --all
    step shared "demo: project notes, including crash recovery" bash -c 'demos/project-notes/build.sh --sdk-built && demos/project-notes/run.py'
    step shared "demo: ops desk, three scripted agents" bash -c 'demos/ops-desk/build.sh --sdk-built && python3 demos/ops-desk/run.py'
  fi

  if ! $quick; then
    for label in Rust TypeScript; do
      step "${label,,}" "telemetry: $label runner, $telemetry_label" telemetry_kit "${label,,}" "$scope"
    done
    step rust "AG-UI kit: Rust ma and SDK fixture" conformance/agui/rust.sh
    step rust "rust: build history service example" bash -c "cd rust && mise exec -- cargo build -q -p modular-agent --example history_service"
    for language in rust typescript; do
      for group in core covered waiting; do
        step "$language" "ACP kit: $language $group" scripts/acp-kit.sh "$language" "$group"
      done
      step "$language" "kits over WebSocket: $language plugin and ma" scripts/websocket-kits.sh "$language"
      step "$language" "ADR 0030 kits: $language ACP and history" scripts/production-kits.sh "$language"
    done
    if $both; then
      if ! $serial; then
        for label in Rust TypeScript; do
          step shared "telemetry: $label runner, peer placements" telemetry_kit "${label,,}" --peers
        done
      fi
      step shared "ADR 0030: erasure across languages (2 pairings)" scripts/erasure-matrix.sh "${matrix_options[@]}"
    fi
  fi
  return 0
}

only_lane_fixtures
failures=()
if $serial; then
  plan serial
else
  plan setup
  plan docs
  pids=()
  # Each lane stops its own step before it exits, so it cannot start another
  # one while the parent is tearing down the run.
  stop_child=terminate
  for language in ${languages[@]+"${languages[@]}"}; do
    {
      stop_child=kill_tree
      trap 'stop_run 143' TERM
      drop_check_slots
      plan "$language"
    } &
    pids+=("$!")
  done
  for i in "${!pids[@]}"; do
    if ! wait "${pids[i]}"; then failures+=("${languages[i]} lane stopped"); fi
  done
  stop_child=kill_tree
  plan shared
fi
selection=serial step shared "tests: no environment refs in the enclosing repository" check_test_refs
if ! $both && ! $docs_only; then
  echo "(cross-language steps skipped: they need both languages)"
fi
shopt -s nullglob
for results in "$logs"/failed-*.tsv; do
  while IFS=$'\t' read -r name log; do failures+=("$name"); done <"$results"
done

printf '\nWall time: %ss\n' "$((SECONDS - start_run))"
if [ ${#failures[@]} -eq 0 ]; then
  echo "All checks passed. Logs: $logs"
else
  echo "${#failures[@]} failed: ${failures[*]}"
  echo "Logs: $logs"
  exit 1
fi
