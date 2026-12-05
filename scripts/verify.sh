#!/usr/bin/env bash
#
# Everything this repository can prove about itself, in one command.
#
#   pnpm verify
#
# What it runs: typecheck, the unit suite, the published-spec conformance check,
# and the e2e suites that need only node + tmux + an opencode v2 binary
# (smoke, entry, real TUI, and the exit epilogue). `scripts/e2e-real-agent.sh` is deliberately **not**
# here: it needs a real ACP agent installed, so it is a separate,
# occasional check rather than a gate.
#
# What it does NOT prove, however green it is: that a real *agent's* answers are
# sensible, that the TUI looks right on your terminal, or that any opencode
# version other than the one under test works. Those are the jobs of
# `scripts/check-opencode-version.sh` (many versions) and your own eyes.
#
# Environment:
#   OC=<path>              opencode binary for the real-TUI step
#   OPENCODE_SPEC=<path>   use this spec file instead of .cache/openapi.json
#   OPENCODE_SPEC_MAX_AGE=<s>
#                          how old the cached spec may be before it is re-fetched
#                          (default 86400; 0 always fetches, a large value pins it)
#   PYTHON=<cmd>           python3 by default (the spec check needs jsonschema)
#   VERIFY_SKIP_TUI=1      skip the real-TUI step (prints a loud warning)
#   VERIFY_JOBS=<N>        max parallel real-TUI jobs (default: max(1, cpus / 2),
#                          1 runs real-TUI modes sequentially)
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

# ★ This run owns its state directory.
#
# `verify-run.sh` (the private gate) already redirected it; this entry point did not, so
# `pnpm verify` / `verify:version` used the OWNER'S `~/.opencode-acp-client` — and the service step
# then attached the owner's leftover `service` instead of starting one (measured: `verify:version
# 2.4.4` reused an orphan service from 01:35, that service took the fake agent's bridge, and the
# real-TUI step's own `serve` was refused by the one-writer guard, so the gate failed at
# "the adapter never came up" with an empty bridge log). A gate must never depend on what the owner
# happens to have running, and must never leave its bridges in the owner's registry.
if [ -z "${OPENCODE_ACP_CLIENT_STATE:-}" ]; then
  VERIFY_OWN_STATE="$(mktemp -d)"
  export OPENCODE_ACP_CLIENT_STATE="$VERIFY_OWN_STATE"
  # ★ Three more state paths do not derive from `_STATE` and have their own switches, so without
  # these the gate still wrote the owner's files: `sessions.json` (the TUI's remembered ids),
  # `daemons/` (bridge records) and the per-agent XDG roots (tabs.json, db). Measured on
  # `verify:version 2.4.4`: a session row and a tab were written into `~/.opencode-acp-client`.
  export OPENCODE_ACP_CLIENT_SESSION_MAP="$VERIFY_OWN_STATE/sessions.json"
  export OPENCODE_ACP_CLIENT_DAEMONS="$VERIFY_OWN_STATE/daemons"
fi
SPEC="${OPENCODE_SPEC:-$REPO/.cache/openapi.json}"
PY="${PYTHON:-python3}"
SPEC_URL="https://opencode.ai/v2/openapi.json"
TEST_OUT=""
TUI_RUN_DIR=""
ACTIVE_PIDS=()
CLEANED_UP=0

step() { printf '\n▸ %s\n' "$1"; }
fail() { printf '\n✗ %s\n' "$1" >&2; exit 1; }

if [ -n "${VERIFY_JOBS:-}" ]; then
  case "$VERIFY_JOBS" in
    ''|*[!0-9]*|0) fail "VERIFY_JOBS must be a positive integer (got: '$VERIFY_JOBS')" ;;
  esac
fi

kill_tree() {
  local root="$1"
  local pids=""
  if [ -d /proc ]; then
    pids="$(node -e '
      const fs = require("node:fs");
      const root = process.argv[1];
      const ppid = new Map();
      for (const name of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        try {
          const stat = fs.readFileSync("/proc/" + name + "/stat", "utf8");
          const idx = stat.lastIndexOf(") ");
          if (idx === -1) continue;
          const fields = stat.slice(idx + 2).split(" ");
          ppid.set(name, fields[1]);
        } catch {}
      }
      const ours = new Set([root]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const [p, pp] of ppid) {
          if (!ours.has(p) && ours.has(pp)) { ours.add(p); changed = true; }
        }
      }
      ours.delete(root);
      if (ours.size) console.log([...ours].join(" "));
    ' "$root" 2>/dev/null || true)"
  else
    pids="$(ps -o pid= -o ppid= -ax 2>/dev/null | awk -v r="$root" '{ ppid[$1]=$2 } END {
      ours[r]=1; changed=1
      while (changed) { changed=0
        for (p in ppid) if (!(p in ours) && (ppid[p] in ours)) { ours[p]=1; changed=1 } }
      for (p in ours) if (p != r) print p }')"
  fi
  kill -TERM "$root" 2>/dev/null || true
  if [ -n "$pids" ]; then
    kill -TERM $pids 2>/dev/null || true
  fi
}

cleanup_verify() {
  [ "$CLEANED_UP" = "1" ] && return 0
  CLEANED_UP=1
  local pid
  if [ "${#ACTIVE_PIDS[@]}" -gt 0 ]; then
    for pid in "${ACTIVE_PIDS[@]}"; do
      kill_tree "$pid"
    done
    for pid in "${ACTIVE_PIDS[@]}"; do
      wait "$pid" 2>/dev/null || true
    done
    ACTIVE_PIDS=()
  fi
  [ -n "$TEST_OUT" ] && rm -f "$TEST_OUT"
  [ -n "$TUI_RUN_DIR" ] && rm -rf "$TUI_RUN_DIR"
  # ★ The gate owns its state directory (per-agent XDG roots, session map, daemons under it).
  [ -n "$VERIFY_OWN_STATE" ] && rm -rf "$VERIFY_OWN_STATE"
}
trap cleanup_verify EXIT
trap 'cleanup_verify; exit 130' INT
trap 'cleanup_verify; exit 143' TERM

step "typecheck"
pnpm typecheck || fail "typecheck"

step "unit tests (0 skipped)"
TEST_OUT="$(mktemp)"
pnpm test 2>&1 | tee "$TEST_OUT" || fail "unit tests"
ESC=$'\033'
TEST_CLEAN="$(sed -E "s/${ESC}\\[[0-9;]*m//g" "$TEST_OUT")"
if ! printf '%s\n' "$TEST_CLEAN" | grep -E '^[[:space:]]*Tests[[:space:]]+[0-9]+ passed' >/dev/null; then
  fail "unit tests: could not parse Vitest summary line"
fi
if printf '%s\n' "$TEST_CLEAN" | grep -E '^[[:space:]]*(Test Files|Tests)[[:space:]]+.*[1-9][0-9]*[[:space:]]+skipped' >/dev/null; then
  fail "unit tests: skipped tests are not allowed"
fi
rm -f "$TEST_OUT"
TEST_OUT=""

step "build (the e2e scripts drive dist/)"
pnpm build || fail "build"

step "docs links (an unmirrored bilingual pair is a broken link)"
"$PY" scripts/check-links.py || fail "docs links"

step "published-spec conformance"
# Refresh a stale cache, do not just fill a missing one. The published spec is the
# contract this bridge is checked against, and opencode adds to it with every release:
# a cached copy from before `Model.Type` existed rejected the `type: chat` this bridge
# began sending in v2.2, so the gate failed on a field the live spec declares. A cache
# is a network saving, not a frozen contract — `OPENCODE_SPEC` (`OPENCODE_SPEC_MAX_AGE`
# overrides the window, 0 forces a fetch) is still the way to pin one deliberately.
fetched=0
if [ ! -f "$SPEC" ]; then
  mkdir -p "$(dirname "$SPEC")"
  echo "  fetching $SPEC_URL"
  curl -fsSL -o "$SPEC" "$SPEC_URL" || fail "cannot fetch the spec (set OPENCODE_SPEC to a local copy)"
  fetched=1
elif [ "${OPENCODE_SPEC_MAX_AGE:-86400}" = "0" ] \
  || [ -n "$(find "$SPEC" -mtime +0 2>/dev/null)" ]; then
  echo "  refreshing $SPEC (older than ${OPENCODE_SPEC_MAX_AGE:-86400}s)"
  mkdir -p "$(dirname "$SPEC")"
  # ★ A 200 with an empty body happens (measured twice: a flaky edge returned nothing
  # and the check then died on `JSONDecodeError: char 0`, wasting a whole 15-minute gate).
  # `curl -f` only guards the HTTP status, so the body is checked before it replaces a
  # working cache: a stale contract beats an empty one.
  # ★ `-L` is not optional. upstream 301s `openapi.ai/v2/openapi.json` -> `/docs/openapi.json`
  # (measured 2026-12-01); without it curl writes the 0-byte redirect body, the JSON check fails,
  # and every run silently validated against a cache from Nov 21 while printing a warning nobody
  # reads. A redirect is not a failure — it is where the spec now lives.
  if curl -fsSL -o "$SPEC.tmp" "$SPEC_URL" \
    && python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$SPEC.tmp" 2>/dev/null; then
    mv "$SPEC.tmp" "$SPEC"
    fetched=1
  else
    rm -f "$SPEC.tmp"
    # Offline: a stale contract beats no contract, and saying so keeps it honest.
    echo "  ! could not refresh the spec (offline or an empty body); using the cached copy — it may predate this release"
  fi
fi
"$PY" -c 'import jsonschema' 2>/dev/null \
  || fail "the spec check needs python3 + jsonschema (pip install jsonschema), or set PYTHON"
"$PY" scripts/check-openapi.py --spec "$SPEC" || fail "spec conformance"

step "e2e: smoke (20 scenarios, fake agent, real HTTP)"
bash scripts/e2e-smoke.sh || fail "e2e-smoke"

step "e2e: entry (single command, exit code, no strays)"
bash scripts/e2e-entry.sh || fail "e2e-entry"

detect_cpus() {
  local cpus=""
  if command -v nproc >/dev/null 2>&1; then
    cpus="$(nproc 2>/dev/null || true)"
  elif command -v sysctl >/dev/null 2>&1; then
    cpus="$(sysctl -n hw.ncpu 2>/dev/null || true)"
  elif command -v getconf >/dev/null 2>&1; then
    cpus="$(getconf _NPROCESSORS_ONLN 2>/dev/null || true)"
  fi
  case "$cpus" in
    ''|*[!0-9]*) cpus=4 ;;
  esac
  [ "$cpus" -lt 1 ] && cpus=1
  printf '%s\n' "$cpus"
}

default_verify_jobs() {
  local cpus jobs
  cpus="$(detect_cpus)"
  jobs=$(( cpus / 2 ))
  [ "$jobs" -lt 1 ] && jobs=1
  printf '%s\n' "$jobs"
}

port_is_free() {
  node -e '
    const net = require("node:net");
    const port = Number(process.argv[1]);
    const srv = net.createServer();
    srv.once("error", () => process.exit(1));
    srv.listen(port, "127.0.0.1", () => srv.close(() => process.exit(0)));
  ' "$1" 2>/dev/null
}

pick_port_slot() {
  local idx="$1" base_offset="$2"
  local port=$(( 4820 + base_offset * 250 + idx * 10 ))
  local attempt=0
  while [ "$attempt" -lt 20 ]; do
    if port_is_free "$port"; then
      printf '%s\n' "$port"
      return 0
    fi
    port=$(( port + 10000 ))
    attempt=$(( attempt + 1 ))
  done
  fail "could not find a free port for real-TUI slot $idx"
}

is_pid_finished() {
  local pid="$1"
  if ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  if [ -r "/proc/$pid/stat" ]; then
    local rest
    rest="$(sed 's/.*) //' "/proc/$pid/stat" 2>/dev/null || true)"
    case "$rest" in
      Z*) return 0 ;;
    esac
    return 1
  fi
  ps -o stat= -p "$pid" 2>/dev/null | grep -q '^Z'
}

spawn_case() {
  # ★ Every real-TUI mode gets its OWN home and XDG roots inside the gate's temp run dir.
  #
  # #29 parallelised these modes, and without this they all write into the OWNER's state: the TUI
  # child's per-agent tabs/db live under `~/.opencode-acp-client`, the session map under the same
  # home, and the agent's own config under `~/.config`. Measured on this branch's gate as
  # deterministic collisions; on main the effect is state pollution plus cross-mode races (two
  # modes renaming tabs.json at once), which is exactly the class of flake that costs a whole run.
  # A per-slot HOME is enough and needs no source change: everything the client roots by default
  # follows it.
  local slot_home="$TUI_RUN_DIR/home-$port"
  mkdir -p "$slot_home"
  local slot_env=(HOME="$slot_home" XDG_CONFIG_HOME="$slot_home/.config" XDG_STATE_HOME="$slot_home/.local/state" XDG_DATA_HOME="$slot_home/.local/share" XDG_CACHE_HOME="$slot_home/.cache")

  local slug="$1" port="$2" art_dir="$3" log_file="$4"
  # ★ One state root PER SLOT. #29 parallelised these modes while every slot shared the gate's single
  # `OPENCODE_ACP_CLIENT_STATE`, and that root also holds the agent-endpoint registry
  # (`agents/<slug>.json`). Every real-TUI mode starts a bridge for the same agent command
  # (`node tests/fake-acp-agent.mjs`), so the second slot's `serve` was refused by the one-writer
  # guard — measured: 17 of 21 modes died at "the adapter never came up" with a 0-byte bridge log,
  # deterministically, in two independent runs. A per-slot state root keeps the isolation property
  # ("never touch the owner's state") and removes the collision.
  local slot_state="${VERIFY_OWN_STATE:-$(dirname "$art_dir")}/slot-${port:-0}"
  mkdir -p "$slot_state"
  local slot_env=(OPENCODE_ACP_CLIENT_STATE="$slot_state" OPENCODE_ACP_CLIENT_SESSION_MAP="$slot_state/sessions.json" OPENCODE_ACP_CLIENT_DAEMONS="$slot_state/daemons")
  case "$slug" in
    rendering)
      env "${slot_env[@]}" PORT="$port" ARTIFACTS_DIR="$art_dir" bash scripts/e2e-real-tui.sh >"$log_file" 2>&1 &
      ;;
    patrol)
      env "${slot_env[@]}" PORT="$port" ARTIFACTS_DIR="$art_dir" MODE=patrol \
        PROMPT_TEXT="patrol anchor line" REPLY_TEXT="PONG_FROM_AGENT" FAKE_ACP_REPLY="PONG_FROM_AGENT" \
        bash scripts/e2e-real-tui.sh >"$log_file" 2>&1 &
      ;;
    entry-shell)
      env "${slot_env[@]}" ARTIFACTS_DIR="$art_dir" ENTRY=1 MODE=shell \
        bash scripts/e2e-real-tui.sh >"$log_file" 2>&1 &
      ;;
    cancel)
      env "${slot_env[@]}" PORT="$port" ARTIFACTS_DIR="$art_dir" MODE=cancel \
        FAKE_ENV="FAKE_ACP_HANG=1 FAKE_ACP_HANG_TOOL=1 FAKE_ACP_MODELS=1" \
        bash scripts/e2e-real-tui.sh >"$log_file" 2>&1 &
      ;;
    epilogue)
      env "${slot_env[@]}" ARTIFACTS_DIR="$art_dir" OC="${OC:-}" \
        bash scripts/e2e-epilogue.sh >"$log_file" 2>&1 &
      ;;
    *)
      env "${slot_env[@]}" PORT="$port" ARTIFACTS_DIR="$art_dir" MODE="$slug" \
        bash scripts/e2e-real-tui.sh >"$log_file" 2>&1 &
      ;;
  esac
  LAUNCHED_PID="$!"
}

if [ "${VERIFY_SKIP_TUI:-0}" = "1" ]; then
  printf '\n! e2e: real TUI SKIPPED (VERIFY_SKIP_TUI=1)\n'
  printf '! that is the only step that renders the real client — this run proves less\n'
else
  command -v tmux >/dev/null || fail "tmux is required for the real-TUI step (or set VERIFY_SKIP_TUI=1 and accept the gap)"

  JOBS="${VERIFY_JOBS:-$(default_verify_jobs)}"
  ARTIFACTS_BASE="${ARTIFACTS_DIR:-$REPO/.artifacts}"
  TUI_RUN_DIR="$(mktemp -d)"
  PORT_BASE_OFFSET=$(( $$ % 20 ))

  CASE_SLUGS=()
  CASE_LABELS=()
  add_case() {
    CASE_SLUGS[${#CASE_SLUGS[@]}]="$1"
    CASE_LABELS[${#CASE_LABELS[@]}]="$2"
  }

  # Schedule heavier multi-restart modes first to minimize parallel tail latency.
  # Every mode below is isolated (temp WORK, disjoint PORT, private TMUX_SOCKET,
  # mode-scoped ARTIFACTS_DIR, and private XDG_* state).
  add_case "patrol"           "the full slash-command patrol"
  add_case "cd"               "the /cd working-directory switch"
  add_case "restore-tab"      "reopening a session from the tab list after a restart"
  add_case "delete"           "deleting one session leaves a sibling on the same pooled agent alive"
  add_case "variant"          "reasoning variant persists across Home, live Session, and restarted Session"
  add_case "mode-confirm"     "switch-time mode+model change prompts Confirm model change (Keep / Switch)"
  add_case "mid-turn-mode"        "Shift+Tab mid-turn switches mode live and skips subsequent permissions"
  add_case "mid-turn-mode-reject" "Shift+Tab mid-turn on a rejecting agent snaps footer back until turn end"
  add_case "rich-tools"       "native Write/Edit/Read/Shell cards across live and replay"
  add_case "epilogue"         "the exit Continue line names this product and the right session"
  add_case "permission"       "the permission dialog (asks, we answer, it closes)"
  add_case "plan"             "ACP plan updates & checklist tools render # Todos + Sidebar Todo (live + replay)"
  add_case "restore-turn"     "a tool call on a session restored after a restart"
  add_case "form"             "the form dialog (asks a question, we answer, it closes)"
  add_case "subagent"         "child SessionRecords, <Subagent> cards, SubagentsTab, interrupt, and Back-to-parent"
  add_case "local-tap"        "fork-only passive local transcript.jsonl tap (--bridge-local-tap)"
  add_case "cancel"           "cancellation (Escape twice -> session.interrupt)"
  add_case "queue"            "a follow-up sent during a turn is queued"
  add_case "shell-history"    "a !command row survives reopening the session"
  add_case "rendering"        "rendering (tmux; one assertion per layer, plus history)"
  add_case "unsupported-verb" "/compact fails in a way the client accepts"
  add_case "entry-shell"      "single-entry !command renders its output"
  add_case "tool-stages"      "a tool's command/query arrives after the pending frame"
  add_case "todo"             "v2.1's todo list is fed by a todowrite call"
  add_case "stale-prompt"     "a stale active prompt is cancelled and retried"
  add_case "shell"            "!command renders its output in the card"
  # ★ The daemon's two lifecycles, both measured end to end rather than argued from code:
  # `service restart` typed in ANOTHER shell while a TUI is attached (it must reconnect, the new
  # bridge must re-attach the agent on the same port and replay the session, and a prompt after the
  # restart must run), and `--standalone` (a private bridge inside the launcher that dies with the
  # TUI, leaves no service.json, and still writes the shared map so `-s` resumes later).
  # ★ Single quotes: the label contains backticks, and inside double quotes bash EXECUTES them —
  # measured on Linux: `service restart` ran during argument construction and the label printed as
  # "survives  and runs again" with a stray "service: command not found".
  add_case "service-restart"  'a TUI attached to the daemon survives `service restart` and runs again'
  add_case "standalone"       '--standalone is a private bridge that dies with the TUI, and its session resumes via the service'

  total="${#CASE_SLUGS[@]}"
  # ★ The service has its own step because nothing else in this file goes near it. Every real-TUI
# mode below drives a `serve` or a `--standalone` bridge — one server, one process — so the whole
# thirteen would have stayed green if the service (one process, one bridge PER AGENT) were broken.
step "e2e: service (one process, one bridge per agent, several clients)"
node scripts/e2e-service.mjs || fail "e2e-service"

# ★ The COMMAND SURFACE, not the service internals: `service start|stop|status|restart` idempotency,
# `pair`'s password/URL, the refusals (`pair --remote`, a dead registration, `service bogus`). It is a
# NODE script with no bash/tmux, so the Windows gate runs the same file.
step "e2e: commands (service/pair surface, refusals, dead registrations)"
node scripts/e2e-commands.mjs || fail "e2e-commands"

# ★ The web UI, in a headless browser. It needs an `opencode` binary that ships the web bundle AND a
# Chrome to drive; the script SKIPs (exit 0) and says why when either is missing, so a clean machine
# does not turn into a red gate — what it must not do is pass quietly, and it does not.
step "e2e: web UI (headless browser; SKIPs without opencode or Chrome)"
node scripts/e2e-web.mjs || fail "e2e-web"

step "e2e: real TUI ($total modes, VERIFY_JOBS=$JOBS)"

  next_idx=0
  ACTIVE_IDXS=()
  ACTIVE_STARTS=()
  FAILED_IDXS=()

  while [ "$next_idx" -lt "$total" ] || [ "${#ACTIVE_PIDS[@]}" -gt 0 ]; do
    while [ "$next_idx" -lt "$total" ] && [ "${#ACTIVE_PIDS[@]}" -lt "$JOBS" ]; do
      slug="${CASE_SLUGS[$next_idx]}"
      port="$(pick_port_slot "$next_idx" "$PORT_BASE_OFFSET")"
      art_dir="$ARTIFACTS_BASE/$slug"
      log_file="$TUI_RUN_DIR/$slug.log"
      if [ "$JOBS" -eq 1 ]; then
        printf '  … %s: %s\n' "$slug" "${CASE_LABELS[$next_idx]}"
      fi
      spawn_case "$slug" "$port" "$art_dir" "$log_file"
      ACTIVE_PIDS[${#ACTIVE_PIDS[@]}]="$LAUNCHED_PID"
      ACTIVE_IDXS[${#ACTIVE_IDXS[@]}]="$next_idx"
      ACTIVE_STARTS[${#ACTIVE_STARTS[@]}]="$(date +%s)"
      next_idx=$(( next_idx + 1 ))
    done

    new_pids=()
    new_idxs=()
    new_starts=()
    reaped=0
    k=0
    while [ "$k" -lt "${#ACTIVE_PIDS[@]}" ]; do
      pid="${ACTIVE_PIDS[$k]}"
      cidx="${ACTIVE_IDXS[$k]}"
      cstart="${ACTIVE_STARTS[$k]}"
      if is_pid_finished "$pid"; then
        wait "$pid"
        rc=$?
        elapsed=$(( $(date +%s) - cstart ))
        cslug="${CASE_SLUGS[$cidx]}"
        clabel="${CASE_LABELS[$cidx]}"
        if [ "$rc" -eq 0 ]; then
          printf '  ✓ %s (%ss) — %s\n' "$cslug" "$elapsed" "$clabel"
        else
          printf '  ✗ %s (%ss, exit %s) — %s\n' "$cslug" "$elapsed" "$rc" "$clabel" >&2
          FAILED_IDXS[${#FAILED_IDXS[@]}]="$cidx"
        fi
        reaped=1
      else
        new_pids[${#new_pids[@]}]="$pid"
        new_idxs[${#new_idxs[@]}]="$cidx"
        new_starts[${#new_starts[@]}]="$cstart"
      fi
      k=$(( k + 1 ))
    done

    ACTIVE_PIDS=()
    ACTIVE_IDXS=()
    ACTIVE_STARTS=()
    if [ "${#new_pids[@]}" -gt 0 ]; then
      ACTIVE_PIDS=("${new_pids[@]}")
      ACTIVE_IDXS=("${new_idxs[@]}")
      ACTIVE_STARTS=("${new_starts[@]}")
    fi

    if [ "$reaped" -eq 0 ] && [ "${#ACTIVE_PIDS[@]}" -gt 0 ]; then
      sleep 0.25
    fi
  done

  if [ "${#FAILED_IDXS[@]}" -gt 0 ]; then
    for fidx in "${FAILED_IDXS[@]}"; do
      fslug="${CASE_SLUGS[$fidx]}"
      flabel="${CASE_LABELS[$fidx]}"
      printf '\n=== FAILED: %s (%s) — panes in %s ===\n' "$fslug" "$flabel" "$ARTIFACTS_BASE/$fslug" >&2
      cat "$TUI_RUN_DIR/$fslug.log" >&2
    done
    fail "e2e-real-tui: ${#FAILED_IDXS[@]} of $total modes failed"
  fi

  rm -rf "$TUI_RUN_DIR"
  TUI_RUN_DIR=""
fi

printf '\n✓ verify passed\n'
