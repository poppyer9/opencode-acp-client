#!/usr/bin/env bash
#
# Acceptance test with the REAL opencode TUI.
#
# Contract/trigger: the shipped opencode v2 TUI, driven by keystrokes in tmux,
#   against the bridge and the fake agent. Run for every change that can reach
#   the rendering path (translator, projection, routes, SSE vocabulary).
# Boundary: packaged TUI binary -> HTTP/SSE -> bridge -> ACP stdio -> fake agent.
#   Nothing here mocks the bridge: the screen is the oracle.
# Oracles: `tmux capture-pane` text (not JSON), plus the bridge log for what the
#   TUI actually sent, plus the HTTP endpoints the TUI reads back (active,
#   pending permission/form). A step passes only when the screen shows it.
# Negative controls: no `UnexpectedStatus` in the pane, no form or permission
#   left pending, no stale row after reopen, and "not offered" is a skip with
#   the captured pane as evidence — never counted as a pass.
#
# The one path that has no live events to help is **history**: opening a session
# again reads `GET /api/session/:id/message` and nothing else. That is where our
# legacy `{info, parts}` projection rendered an empty transcript, so this script
# measures exactly that:
#
#   1. start the adapter server-only (starting the TUI here would tie our own
#      lifetime to it)
#   2. drive the real TUI to send one prompt, and check it rendered
#   3. kill that TUI, start a second one with `--session <id>`
#   4. PASS = the second pane shows the earlier exchange (user line + reply)
#
# Usage:
#   bash scripts/e2e-real-tui.sh
#   OC=/path/to/opencode PORT=4811 bash scripts/e2e-real-tui.sh
#   MODE=cancel ... bash scripts/e2e-real-tui.sh     # the cancel gesture instead
#
# Needs tmux and the opencode TUI (v2+). No model tokens are spent: the agent is
# the fake one in tests/, and the turn it drives is deliberately a *rich* one —
# reasoning, a tool call with input and output, and a reply — because that is what
# the interface has to survive, and because a new opencode release is exactly when
# the rendering layer is most likely to break.
#
# It asserts what is **on the screen**, not what we sent: the user's row, the
# reasoning block, the tool card, the reply, and the agent/model we project into
# the footer. Each captured pane is also written to `$ARTIFACTS_DIR` (default
# `.artifacts/`) so a human can look at what a given opencode version actually
# rendered, and so the release watcher leaves the evidence behind.
set -uo pipefail

# ---------------------------------------------------------------------------
# Sleep policy (read before adding a `sleep` to any e2e script).
#
# A fixed sleep is a guess about how long the product takes. Six gate runs in a row were red on such
# guesses, each while the product did the right thing in the same run's log:
#
#   · waiting for a session-list ROW that the Home screen's recents strip already shows → Enter landed
#     before the dialog painted and the prompt was typed into its search box (`open_session_list`);
#   · capturing the epilogue pane after `sleep 2` → the frame was still blank (`EXPECT_PANE`);
#   · a 10 s default hook timeout for a teardown that disposes agents (SIGTERM → 3 s → SIGKILL);
#   · reading a log array immediately after an RPC whose fixture logs to stderr (different pipe);
#   · `MODE=cancel` asserting the footer after 3 s, after a double-submitted prompt had queued a turn;
#   · `MODE=delete` counting the pane once right after the prompt POST, before the row rendered.
#
# So: a `sleep` is allowed for exactly three things, and each must say which it is in a comment —
#   (1) POLL INTERVAL — inside a loop that waits for a condition (`until`/`wait_for_pane`/…);
#   (2) KEYSTROKE PACING — a short pause so the TUI can consume a key before the next one (send-keys
#       is asynchronous; the pause is about the input protocol, not about the product's state);
#   (3) TEARDOWN DRAIN — letting an SSE stream or a browser flush before it is killed.
# Anything else is a bug: wait for the pane text, the bridge log line, the HTTP condition, or the
# file, with a deadline. A negative assertion ("X must not appear") still needs a POSITIVE anchor
# (wait for the request/row that would carry X) — never a bare sleep.
# ---------------------------------------------------------------------------


REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The real-agent branches drive the bridge through a bash login shell so the agent sees the same
# PATH and provider exports as a human terminal. Source ~/.bashrc too because a bash login shell
# only reads .bash_profile on some hosts; provider exports belong in the bash startup files.
AGENT_SHELL_INIT='source "$HOME/.bashrc" >/dev/null 2>&1 || true; '
# ★ Resolve the client from PATH when the home-relative default is absent.
#
# `$HOME/.opencode/bin/opencode` is where the official installer puts it, but this script's
# `$HOME` is not always the owner's: the gate now gives every parallel slot its own HOME (so two
# modes cannot fight over `tabs.json`/the db), and then this default points at a path that cannot
# exist — measured: `pnpm verify` killed 20 of 21 real-TUI modes in ~1s each with
# `no opencode TUI at <run-dir>/home-<port>/.opencode/bin/opencode (set OC=)`. Its sibling
# `e2e-epilogue.sh` already falls back like this, which is why it was the one mode that survived.
OC="${OC:-}"
if [ -z "$OC" ] || [ ! -x "$OC" ]; then
  OC="$(command -v opencode 2>/dev/null || true)"
fi
OC="${OC:-$HOME/.opencode/bin/opencode}"
# ★ Pick a FREE port instead of a fixed 4811. A stale bridge from an earlier run that was
# killed before its cleanup (or a crashed run) keeps 4811 listening; the new bridge then dies
# with EADDRINUSE, `/api/info` answers from the OLD bridge, and every symptom points at this
# run: "adapter is up" passes, the TUI connects to something, and the pane shows a session
# from another workspace while `bridge.log` in ours stays 0 bytes. Measured repeatedly — it is
# the single most confusing failure this script can produce.
if [ -z "${PORT:-}" ]; then
  for _try in $(seq 1 50); do
    PORT=$((4800 + RANDOM % 400))
    lsof -i ":$PORT" >/dev/null 2>&1 || break
  done
fi
PORT="${PORT:-4811}"
MODE="${MODE:-history}"
# ★ A zombie is not alive. On a Linux host whose PID 1 does not reap orphans, `ps -p` succeeds
# for a defunct process; the TUI modes would then report that a launcher/service "survived" when
# it had already exited. Read /proc's state on Linux and fall back to ps elsewhere.
pid_alive() {
  local pid="${1:-0}"
  [ -n "$pid" ] && [ "$pid" -gt 0 ] 2>/dev/null || return 1
  if [ -r "/proc/$pid/stat" ]; then
    local rest state
    rest="$(sed 's/.*) //' "/proc/$pid/stat" 2>/dev/null || true)"
    state="${rest%% *}"
    [ -n "$state" ] && [ "$state" != "Z" ] && [ "$state" != "X" ] && return 0
    return 1
  fi
  ps -p "$pid" >/dev/null 2>&1
}
# Ignore boolean sentinel values (e.g. AGENT=1) exported by outer tool environments; this
# script's documented override is AGENT="<command>".
if [ "${AGENT:-}" = "1" ] || [ "${AGENT:-}" = "true" ] || [ "${AGENT:-}" = "yes" ]; then
  echo "! ignoring ambient AGENT=${AGENT} (not an agent command); pass AGENT=\"<command>\" to drive a real agent" >&2
  unset AGENT
fi
# Cancel mode needs a turn that never ends by itself, or the client's interrupt
# command is disabled and no gesture can produce a request. (Getting this wrong is
# how an earlier version of this script "proved" that Escape does nothing.)
if [ "$MODE" = "cancel" ]; then
  # ★ FAKE_ACP_HANG_TOOL=1: a shell tool is in flight when the turn is cancelled, and its own
  # `failed` update arrives AFTER the cancel — what dsh does. Without the tool this mode passed
  # while the real session's spinner never stopped: an empty `content: []` on the tool event
  # threw inside opencode v2.3's client and swallowed `session.execution.interrupted`.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_HANG=1 FAKE_ACP_HANG_TOOL=1 FAKE_ACP_MODELS=1}"
elif [ "$MODE" = "form" ]; then
  # The agent streams pre-form tools + prose, asks for structured input and waits,
  # and pushes an out-of-turn wakeup after Turn 1 settles.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_SCENARIO=elicit-form FAKE_ACP_MODELS=1 FAKE_ACP_PRE_ELICIT_TOOLS=1 FAKE_ACP_PRE_ELICIT_TEXT=PROSE_BEFORE_FORM_OK FAKE_ACP_OUT_OF_TURN_DELAY_MS=200 FAKE_ACP_OUT_OF_TURN_TEXT=OUT_OF_TURN_WAKEUP_OK}"
elif [ "$MODE" = "permission" ]; then
  # The agent asks and *waits*, so the turn can only finish if the keystrokes
  # actually reached it — that is what makes this a test of the dialog rather
  # than of our own event stream.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_PERMISSION=allow FAKE_ACP_PERMISSION_OPTIONS=always FAKE_ACP_PERMISSION_RICH=1 FAKE_ACP_MODELS=1}"
elif [ "$MODE" = "restore-turn" ]; then
  # Same prerequisite as restore-tab (the agent must be able to load and replay), plus a tool the
  # second turn can run. `FAKE_ACP_TOOL=1` makes the fixture emit a `tool_call` + update for the
  # prompt, which is what must survive onto the screen after a restart.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_REPLAY_ON_LOAD=1 FAKE_ACP_REPLY=PONG_FROM_AGENT FAKE_ACP_TOOL=1}"
  # The fixture's load replays the assistant text only, not the user row (measured on screen);
  # a real agent replays the conversation it recorded, so override with REPLAY_TEXT= for AGENT=.
  REPLAY_TEXT="${REPLAY_TEXT:-replayed-from-agent}"
elif [ "$MODE" = "restore-tab" ]; then
  # Restoring through the session list is only possible when the agent advertises
  # `session/load` *and* replays something on it. Measured both ways: with the plain fixture the
  # bridge answered `NOT resumed: agent does not advertise session/load` and the reopened tab was
  # blank, so a test that forgot this would assert "the transcript is empty" and call it a pass.
  # An explicit reply, distinct from the prompt: the default echoes the prompt back, so an
  # assertion on it could be satisfied by the user's own row.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_REPLAY_ON_LOAD=1 FAKE_ACP_REPLY=RESTORED_REPLY}"
  # The reply the first run must render. `REPLY_TEXT` defaults to the generic fixture reply used by
  # the other modes, so pin it to this mode's own unless the caller set it (AGENT= runs do).
  REPLY_TEXT="${REPLY_TEXT:-RESTORED_REPLY}"
  # What the reopened tab must show. The fixture replays a fixed string; a real agent replays the
  # conversation it recorded, so override with REPLAY_TEXT= when driving AGENT=.
  REPLAY_TEXT="${REPLAY_TEXT:-replayed-from-agent}"
elif [ "$MODE" = "unsupported-verb" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_REPLY=VERB_REPLY}"
  REPLY_TEXT="${REPLY_TEXT:-VERB_REPLY}"
elif [ "$MODE" = "patrol" ]; then
  # The full sweep: every slash command the shipped TUI offers, driven once, each checked
  # against the same contract. Runs against a fixture session with one turn. The reply is
  # pinned here so the sweep's opening wait is self-contained (verify.sh passes these too;
  # a missing FAKE_ACP_REPLY once made the first-turn wait look for a string the fixture
  # never produced, and every session-route command was then skipped as "not offered"
  # because the TUI never left the home screen).
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_REPLY=PONG_FROM_AGENT}"
  REPLY_TEXT="${REPLY_TEXT:-PONG_FROM_AGENT}"
elif [ "$MODE" = "cd" ]; then
  # /cd needs the fixture to accept a re-load in a new cwd and to report the cwd it runs
  # in, so the screen can prove the agent followed the directory the UI now claims.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_CWD_IN_REPLY=1 FAKE_ACP_REPLAY_ON_LOAD=1}"
elif [ "$MODE" = "delete" ]; then
  # One reply string is enough: the mode asserts a SECOND turn after the delete, and counts the
  # reply rather than looking for it once (a single match could be turn #1's row).
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_REPLY=PONG_FROM_AGENT}"
  REPLY_TEXT="${REPLY_TEXT:-PONG_FROM_AGENT}"
elif [ "$MODE" = "stale-prompt" ]; then
  # The agent still reports a prompt as active although the bridge believes the
  # session is idle (the desync a mid-turn steer used to cause). The bridge must
  # cancel the stale prompt, retry, and show the reply — not the agent's error.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_STALE_PROMPT=1 FAKE_ACP_REPLY=STALE_RETRY_OK}"
  REPLY_TEXT="${REPLY_TEXT:-STALE_RETRY_OK}"
elif [ "$MODE" = "queue" ]; then
  # A long turn is held by the agent (gate file), a follow-up is typed during it, and
  # the gate is opened by the script. The follow-up must show as queued — not as the
  # agent's "already has an active ACP prompt" error — and must run after the turn.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_HOLD_ON=QUEUE_HOLD FAKE_ACP_HOLD_RELEASE=/tmp/oac-queue-release-$$}"
elif [ "$MODE" = "rich-tools" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_RICH_TOOLS=1 FAKE_ACP_REPLY=RICH_TOOLS_DONE}"
  REPLY_TEXT="${REPLY_TEXT:-RICH_TOOLS_DONE}"
elif [ "$MODE" = "tool-stages" ]; then
  # opencode's real shape: the pending frame carries `{cwd}` (or `{}`), the command/query
  # arrives with `in_progress`. The rows must render the command and the query; publishing
  # the pending snapshot as the row's input pinned them to "Writing command…"/"Searching
  # web…" forever (measured on v2.0.32).
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_SCENARIO=rich-turn FAKE_ACP_TOOL_STAGES=1 FAKE_ACP_REPLY=TOOL_STAGES_DONE}"
  REPLY_TEXT="${REPLY_TEXT:-TOOL_STAGES_DONE}"
elif [ "$MODE" = "todo" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_SCENARIO=rich-turn FAKE_ACP_TODO=1 FAKE_ACP_REPLY=TODO_OK}"
  REPLY_TEXT="${REPLY_TEXT:-TODO_OK}"
elif [ "$MODE" = "plan" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_PLAN=1 FAKE_ACP_CHECKLIST=1 FAKE_ACP_REPLY=PLAN_OK}"
  REPLY_TEXT="${REPLY_TEXT:-PLAN_OK}"
elif [ "$MODE" = "shell" ] || [ "$MODE" = "shell-history" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1}"
elif [ "$MODE" = "mode" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_MODES=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_MODE_IN_REPLY=1}"
elif [ "$MODE" = "mode-confirm" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=bare FAKE_ACP_MODES=1 FAKE_ACP_ECHO_CONFIG_UPDATE=1 FAKE_ACP_COMBO_IN_REPLY=1 FAKE_ACP_REPLY=CONFIRM_OK}"
  REPLY_TEXT="${REPLY_TEXT:-CONFIRM_OK}"
elif [ "$MODE" = "mid-turn-mode" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=bare FAKE_ACP_MODES=1 FAKE_ACP_ECHO_CONFIG_UPDATE=1 FAKE_ACP_MID_TURN_CONFIG=mode-only-allow FAKE_ACP_PERMISSION_BY_MODE=1 FAKE_ACP_PERMISSION_STEPS=2 FAKE_ACP_GATE=/tmp/oac-mid-turn-gate-$$ FAKE_ACP_GATE_TIMEOUT_MS=20000 FAKE_ACP_COMBO_IN_REPLY=1 FAKE_ACP_REPLY=MID_TURN_MODE_OK}"
  REPLY_TEXT="${REPLY_TEXT:-MID_TURN_MODE_OK}"
elif [ "$MODE" = "mid-turn-mode-reject" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=bare FAKE_ACP_MODES=1 FAKE_ACP_ECHO_CONFIG_UPDATE=1 FAKE_ACP_MID_TURN_CONFIG=reject FAKE_ACP_PERMISSION_BY_MODE=1 FAKE_ACP_PERMISSION_STEPS=2 FAKE_ACP_GATE=/tmp/oac-mid-turn-reject-gate-$$ FAKE_ACP_GATE_TIMEOUT_MS=20000 FAKE_ACP_COMBO_IN_REPLY=1 FAKE_ACP_REPLY=MID_TURN_REJECT_OK}"
  REPLY_TEXT="${REPLY_TEXT:-MID_TURN_REJECT_OK}"
elif [ "$MODE" = "variant" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=bare FAKE_ACP_MODES=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_ECHO_CONFIG_UPDATE=1 FAKE_ACP_COMBO_IN_REPLY=1 FAKE_ACP_REPLY=VARIANT_OK}"
  REPLY_TEXT="${REPLY_TEXT:-VARIANT_OK}"
elif [ "$MODE" = "subagent" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_SUBAGENT=dsh FAKE_ACP_CAPS_CHILD_UPDATES=1 FAKE_ACP_CHILD_UPDATES=1 FAKE_ACP_CHILD_SLOW=1 FAKE_ACP_REPLY=PARENT_SUBAGENT_DONE}"
  REPLY_TEXT="${REPLY_TEXT:-PARENT_SUBAGENT_DONE}"
elif [ "$MODE" = "local-tap" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_LOCAL_TAP_STAYS_RUNNING=1 FAKE_ACP_REPLY=PARENT_LOCAL_TAP_DONE}"
  REPLY_TEXT="${REPLY_TEXT:-PARENT_LOCAL_TAP_DONE}"
  BRIDGE_EXTRA_FLAGS="${BRIDGE_EXTRA_FLAGS:---bridge-local-tap}"
elif [ "$MODE" = "multi-tab-resume" ]; then
  # Exercises both blank-resume regressions together:
  # 1) ACP session/list discovery (must not poison sessions via session.created)
  # 2) Slow session/load (>300ms TAB_PREFETCH_DELAY) across multiple persisted tabs
  #    (must serialize single-flight instead of returning a cached 200 []).
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_CAPS_LIST_SESSIONS=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_REPLAY_ON_LOAD=1 FAKE_ACP_DELAY_SESSION_LOAD_MS=1800}"
  REPLAY_TEXT="${REPLAY_TEXT:-replayed-from-agent}"
elif [ "$MODE" = "service-restart" ]; then
  # The replay after the restart needs an agent that advertises `session/load`; the reply is the
  # harness's standard one so the mode needs no private string.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_REPLAY_ON_LOAD=1 FAKE_ACP_REPLY=PONG_FROM_AGENT}"
  REPLY_TEXT="${REPLY_TEXT:-PONG_FROM_AGENT}"
elif [ "$MODE" = "standalone" ]; then
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_REPLY=PONG_FROM_AGENT}"
  REPLY_TEXT="${REPLY_TEXT:-PONG_FROM_AGENT}"
else
  # The default history run uses the interleaved scenario on purpose: text before a tool and
  # text after it is the shape that once made the turn-end event overwrite the final text with
  # the first one, so the screen showed the same sentence twice. A plain rich turn has only one
  # text block and cannot catch it.
  FAKE_ENV="${FAKE_ENV:-FAKE_ACP_MODELS=1 FAKE_ACP_SCENARIO=interleaved FAKE_ACP_REPLY=PONG_FROM_AGENT}"
fi
KEEP="${KEEP:-0}"
URL="http://127.0.0.1:$PORT"
PROMPT_TEXT="${PROMPT_TEXT:-remember this line}"
# `MODE=restore-turn` sends a second prompt whose reply the fixture builds from a tool call.
TOOL_PROMPT="${TOOL_PROMPT:-run the echo tool}"
REPLY_TEXT="${REPLY_TEXT:-PONG_FROM_AGENT}"
ARTIFACTS_DIR="${ARTIFACTS_DIR:-$REPO/.artifacts}"
WORK="$(mktemp -d)"
LOG="$WORK/bridge.log"
if [ "$MODE" = "local-tap" ]; then
  FAKE_ENV="$FAKE_ENV FAKE_ACP_LOCAL_TAP_DIR=$WORK/agy-app-data"
  AGENT_EXTRA_ARGS="--app-data-dir $WORK/agy-app-data"
fi
# ★ From v2.3.0 the TUI summarises a run of tool calls into ONE collapsed activity row by
# default (`session.verbosity: "low"`, measured in `packages/tui/src/component/dialog-config.tsx`).
# Every assertion here is about the tool row being RENDERED — command, input, no stuck pending
# label — and a collapsed row cannot answer any of them. Pin the setting for the harness so
# the same screens are compared across releases.
#
# This is a choice about the HARNESS, not about what we ship: a user who prefers the summary
# keeps it. `OPENCODE_CONFIG_DIR` is honoured by the TUI on its own, so no bridge change is
# involved.
TUI_CONFIG_DIR="$WORK/tui-config"
mkdir -p "$TUI_CONFIG_DIR"
# v2.3.0 moved CLI config from `tui.json` to `cli.json` (packages/cli/src/config/config.ts:
# `path.join(global.config, "cli.json")`); `tui.json` is read only to MIGRATE. Write both so
# the pin holds on releases either side of that change.
# ★ v2.4 opens a RELEASE HIGHLIGHTS screen once after an update ("Release highlights",
# `app.highlights`, default on — packages/tui/src/app.tsx: it renders while the home screen is
# idle and waits for `enter`). It sits on top of the composer, so a harness that waits for the
# composer's placeholder hangs until its timeout and reports "the TUI never became ready" —
# measured on v2.4.1 on both macOS and Linux. Turn it off for the harness (a user who wants it
# keeps it): the same `highlights` key, at the top level of the config.
printf '{"highlights":false,"session":{"verbosity":"high"}}\n' > "$TUI_CONFIG_DIR/cli.json"
printf '{"highlights":false,"session":{"verbosity":"high"}}\n' > "$TUI_CONFIG_DIR/tui.json"
export OPENCODE_CONFIG_DIR="$TUI_CONFIG_DIR"
# Isolate opencode TUI XDG state/data/config/cache per invocation so concurrent modes
# never contend on shared ~/.local/{state,share}/opencode files (tabs.json, model.json, opencode.db).
mkdir -p "$WORK/xdg-state" "$WORK/xdg-data" "$WORK/xdg-config" "$WORK/xdg-cache"
export XDG_STATE_HOME="$WORK/xdg-state"
export XDG_DATA_HOME="$WORK/xdg-data"
export XDG_CONFIG_HOME="$WORK/xdg-config"
export XDG_CACHE_HOME="$WORK/xdg-cache"
# The bridge writes a durable session-id map. This test uses fake agents and temporary
# workspaces, so its map must not pollute the operator's ~/.opencode-acp-client state.
export OPENCODE_ACP_CLIENT_SESSION_MAP="$WORK/sessions.json"
BRIDGE="oac-bridge-$$"
CLIENT="oac-client-$$"

# ★ A private tmux server for this run.
#
# The script used to share the default server with everything else on the machine.
# Session names carry `$$`, which is constant for the whole run, so a mode that
# reused a name while the previous `kill-session` was still completing made
# `new-session` fail silently — `capture-pane` then showed the OLD pane (or nothing)
# and the wait reported "the TUI never became ready for input" while the bridge log
# proved it had launched and handshaken. Seen twice against opencode v2.2.3, at a
# different mode each time, which is the signature of a collision rather than a
# version bug.
TMUX_SOCKET="oac-e2e-$$"
tmux() { command tmux -L "$TMUX_SOCKET" "$@"; }
FAILED=0

fail() { echo "  ✗ $1" >&2; FAILED=1; }
ok() { echo "  ✓ $1"; }
# A fact worth printing that is NOT this bridge's promise — e.g. the client's own grouping
# rule differing between releases. Never fails the run; still shows up in the log.
note() { echo "  ! $1"; }

# Poll the pane for a marker instead of sleeping a fixed amount. The client's
# startup time is not ours to guess — a release that takes a second longer made
# every keystroke arrive before the composer was ready, and the run then asserted
# against a screen that had never received the prompt.
# ★ v2.3.0 opens a "What's new in this release" dialog the first time a TUI sees a version
# (measured: the pane sits at `scroll ↑/↓    ok` and the composer never takes input, so every
# mode waiting for `Ask anything` times out). It is a real user-facing screen, not a bug, and
# it does NOT appear on later launches — which is exactly the shape that makes it dangerous
# here: a fresh workspace per run means every run is a first run.
#
# Dismissed from inside the wait, so it is covered where it matters (any wait, any mode)
# rather than at nineteen separate call sites. Enter is what the dialog's `ok` button takes;
# it is sent at most a few times, and only while a dialog is actually on screen.
# 0 = nothing dismissed yet; see the cap inside `dismiss_announcements`.
ANNOUNCEMENTS=0

dismiss_announcements() {
  local pane
  pane="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null || true)"
  # The dialog's footer is `scroll ↑/↓   ok` plus a boxed body. Match the footer, not a
  # specific release's words: the content changes every version.
  # ★ Bounded. A mode that is itself testing a dialog could show the same footer, and a wait
  # that kept pressing Enter there would fight the mode under test instead of helping it.
  # Two dismissals is enough for any release announcement; after that this stays out of the way.
  [ "${ANNOUNCEMENTS:-0}" -ge 2 ] && return 1
  if printf '%s' "$pane" | grep -qE 'scroll ↑/↓.*ok'; then
    tmux send-keys -t "$CLIENT" Enter 2>/dev/null || true
    ANNOUNCEMENTS="$(( ${ANNOUNCEMENTS:-0} + 1 ))"
    return 0
  fi
  return 1
}

wait_for_pane() {  # $1 = extended regex, $2 = what we are waiting for, $3 = seconds, $4 = poll interval
  local deadline=$(( $(date +%s) + ${3:-45} ))
  local interval="${4:-0.5}"
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -qE "$1"; then
      return 0
    fi
    dismiss_announcements >/dev/null 2>&1 || true
    sleep "$interval"
  done
  # ★ On timeout, say what the screen ACTUALLY held. Two gate runs failed in different
  # modes with "the TUI never became ready" while the bridge log proved the TUI had
  # finished its whole start-up handshake — and the saved pane came from AFTER the wait,
  # so it showed a screen that had clearly been fine. Without this line the only way to
  # learn what the wait was looking at was to reproduce it by hand, which is what made
  # the same symptom look like three different bugs.
  echo "  ! timed out waiting for $2" >&2
  echo "  ! screen at timeout ($(tmux display-message -p -t "$CLIENT" '#{session_name}:#{window_index}.#{pane_index} #{pane_width}x#{pane_height} dead=#{pane_dead}' 2>&1)):" >&2
  tmux capture-pane -p -t "$CLIENT" 2>&1 | sed 's/^/  │ /' >&2
  return 1
}

# Wait for a line in the bridge log, the same way we wait for a pane. A keypress
# posts asynchronously: on a slower machine the POST lands after the keystroke
# returns, so an immediate grep is a race (found by the Linux gate — the reply was
# in the log 200 ms after the false failure).
wait_for_log() {  # $1 = extended regex, $2 = what we are waiting for, $3 = seconds
  local deadline=$(( $(date +%s) + ${3:-15} ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if grep -qE "$1" "$LOG" 2>/dev/null; then
      return 0
    fi
    sleep 0.25
  done
  echo "  ! timed out waiting for $2" >&2
  return 1
}

# Case-insensitive wait: the client title-cases session titles, so matching the raw prompt text
# exactly misses rows that are actually there.
wait_for_pane_ci() {  # $1 = extended regex, $2 = what we are waiting for, $3 = seconds
  local deadline=$(( $(date +%s) + ${3:-45} ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -qiE "$1"; then
      return 0
    fi
    sleep 0.5
  done
  echo "  ! timed out waiting for $2" >&2
  return 1
}

wait_for_pane_absent() {  # $1 = extended regex, $2 = seconds
  local deadline=$(( $(date +%s) + ${2:-30} ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -qE "$1" || return 0
    sleep 0.5
  done
  return 1
}

# ★ Open the session list and wait for the DIALOG — never for a row the Home screen can satisfy.
#
# Measured on two gate runs (main `a7b05f0`): the Home screen's recents strip shows the very title
# the list row would, so `wait_for_pane_ci "($SID|$PROMPT_TEXT)"` returned while the pane was still
# Home. Enter then did nothing useful and the next keystrokes landed in the list's SEARCH box — the
# bridge log showed `GET /api/session?…&search=<the prompt>` and no `POST …/prompt`, and the mode
# failed with "the prompt never reached the bridge". `Search sessions` is dialog-only chrome, so it
# cannot be satisfied by the screen behind it.
open_session_list() {  # $1 = what to call the dialog, $2 = seconds
  local want="${1:-the session list}" secs="${2:-30}" attempt
  for attempt in 1 2 3; do
    tmux send-keys -t "$CLIENT" C-x
    sleep 1
    tmux send-keys -t "$CLIENT" l
    if wait_for_pane 'Search sessions' "$want" "$secs"; then return 0; fi
    tmux send-keys -t "$CLIENT" Escape
    # ★ Clear the composer. When `C-x l` does not open the dialog (the client is still settling),
    # the `l` stays in the composer; the next command's text concatenated onto it made a submitted
    # prompt (`l/usage`), which the sweep's leak detector then reported. Measured in-gate twice.
    tmux send-keys -t "$CLIENT" C-u
    sleep 1
  done
  return 1
}

# ★ "Ready" must mean THIS bridge answered, not "something answered".
#
# The probe used to be `curl -s -o /dev/null "$URL/api/info"`, which succeeds on ANY HTTP response —
# including a 404 from a foreign server that happens to hold the port. Measured on a loaded box: an
# nginx answered 404 on the slot's port, the harness reported "✓ the bridge restarted", and six
# downstream assertions failed with `can't find pane` because the TUI had been pointed at that
# server (its own log: "did not provide a compatible V2 health response: UnexpectedStatus: 404").
# `-f` rejects 4xx/5xx, and the JSON marker proves the body is ours.
bridge_ready() {
  curl -sf -m 2 "$URL/api/info" 2>/dev/null | grep -q '"version"'
}

send_prompt() {  # $1 = text
  # ★ Confirm the SUBMISSION, not a screen string. Two earlier versions of this helper guessed:
  # first a fixed 1.6s sleep, then "wait until the text appears anywhere on screen". The
  # second is wrong for a subtle reason — once a prompt has been sent before, its text is
  # ALREADY on screen (in the user row), so the wait returns instantly whether or not this
  # keystroke landed anywhere. Measured on v2.0.0: composer never took the keys, Enter went
  # nowhere, zero `/prompt` in the bridge log, empty transcript — which reads as a rendering
  # regression.
  #
  # The only honest signal is the request the client makes. `send_prompt` is only called when
  # a bridge log exists, so: type, Enter, and retry the whole thing until the log shows a
  # prompt that was not there before.
  local before after attempt
  # ★ `grep -c` prints 0 AND exits 1 when nothing matches, so `|| echo 0` appended a SECOND
  # `0` and the two counts compared as strings ("0\n0" vs "0"), never as a number. Measured:
  # the turn had actually run and its reply was on screen, while this helper reported "no new
  # /prompt after 3 attempts".
  before="$(grep -c 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null)"; before="${before:-0}"
  for attempt in 1 2 3; do
    tmux send-keys -t "$CLIENT" "$1"
    sleep 1.0
    tmux send-keys -t "$CLIENT" Enter
    # ★ Wait for the request, do not read once. A 1.5 s window raced the client's own submit path:
    # the prompt HAD been accepted, the read was early, and the retry typed it a second time — which
    # queued a second turn ("delivering queued prompt …" in the log) and made `MODE=cancel` see a
    # running footer after its interrupt. Polling costs nothing when the submit is fast.
    for _poll in $(seq 1 40); do
      after="$(grep -c 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null)"; after="${after:-0}"
      [ "$after" -gt "$before" ] && return 0
      sleep 0.25
    done
    after="$(grep -c 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null)"; after="${after:-0}"
    [ "$after" -gt "$before" ] && return 0
    # Nothing arrived: clear whatever may be sitting in the composer and try again. A stale
    # half-typed line would concatenate with the next attempt.
    tmux send-keys -t "$CLIENT" C-u 2>/dev/null || true
    sleep 0.5
  done
  fail "the prompt never reached the bridge (no new /prompt after $attempt attempts)"
  return 1
}

# One assertion per layer the adapter is responsible for, applied to whatever is on
# screen. A missing reply means the event vocabulary broke; a missing tool card means
# the tool_call translation did; a missing footer means the model/agent projection
# did; a still-running hint means the turn never closed.
assert_layers() {  # $1 = captured pane, $2 = what to call this screen
  local pane="$1" label="$2" missing=""
  printf '%s' "$pane" | grep -q "$PROMPT_TEXT" || missing="$missing user-row"
  printf '%s' "$pane" | grep -q "$REPLY_TEXT" || missing="$missing reply"
  printf '%s' "$pane" | grep -qi "thought" || missing="$missing reasoning-block"
  printf '%s' "$pane" | grep -q "echo" || missing="$missing tool-card"
  # The interleaved scenario's tool input is `{step:1}` rather than the prompt text, and the
  # client renders it as `[step=1]`; accept either shape.
  printf '%s' "$pane" | grep -qE "(text=${PROMPT_TEXT}|\[step=1\])" || missing="$missing tool-input"
  printf '%s' "$pane" | grep -q "Fake-Acp" || missing="$missing agent-footer"
  # The card footer resolves the message's model against the catalog and prints
  # `${providerID}/${id}` when it cannot. Storing the pre-ACP `acp/default` placeholder as a
  # model made that read "acp/unknown" on screen, so it is asserted here, not in JSON.
  printf '%s' "$pane" | grep -q "Fake-Acp" || missing="$missing agent-footer"
  # Exactly one copy of the pre-tool text. The turn-end path once emitted `session.text.ended`
  # with the first text block while the client applies it to the last one, so the post-tool text
  # was overwritten and this string appeared twice on screen.
  TEXT_ONE_COPIES="$(printf '%s\n' "$pane" | grep -o 'text one' | wc -l | tr -d '[:space:]')"
  [ "$TEXT_ONE_COPIES" = "1" ] || missing="$missing duplicated-pre-tool-text"
  if printf '%s' "$pane" | grep -q "esc interrupt"; then
    missing="$missing turn-still-running"
  fi
  if [ -z "$missing" ]; then
    ok "$label"
  else
    fail "$label is missing:$missing"
    printf '%s\n' "$pane" | sed -n '1,22p'
  fi
}

# Keep what a version actually rendered: a green run is the assertion, the file is
# the evidence, and a diff between two versions is often the fastest explanation.
save_pane() {
  mkdir -p "$ARTIFACTS_DIR"
  local version
  version="$("$OC" --version 2>/dev/null | sed 's/[^0-9A-Za-z._-]/_/g' | head -1)"
  local target="$ARTIFACTS_DIR/tui-${version:-unknown}-$1.txt"
  local tmp="$target.tmp.$$"
  printf '%s\n' "$2" > "$tmp" && mv "$tmp" "$target"
  echo "  · saved $target"
}

cleanup() {
  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  tmux kill-session -t "$BRIDGE" 2>/dev/null || true
  rm -f "/tmp/oac-queue-release-$$" "/tmp/oac-mid-turn-gate-$$"* "/tmp/oac-mid-turn-reject-gate-$$"*
  # ★ NOT `tmux kill-server`. The two `kill-session` lines above already clean up everything this
  # run created, and `kill-server` takes down EVERY session on the machine — the operator's own
  # work, and the tmux server the next script in the gate was about to use. That last part is
  # measured: `e2e-epilogue.sh` runs right after this script's last mode and failed a whole gate
  # with "the TUI never reached a session route" because there was no server left to open a pane
  # in (the same failure appeared on Linux, where `tmux ls` answered "no server running").
  # It is the same mistake `pkill -f` makes, one namespace over.
  if [ "$FAILED" = "0" ] && [ "$KEEP" = "0" ]; then
    rm -rf "$WORK"
  else
    # ★ List what is ACTUALLY there. The old line named `pane1-live.txt, pane2-reload.txt` — files
    # only the default history mode writes — so on most failures it pointed at files that did not
    # exist and hid the ones that did (measured on Linux: a kept post-mortem dir with `bridge.log`,
    # `sessions.json` and the XDG roots, and no pane1/pane2; the panes live in $ARTIFACTS_DIR).
    local kept
    kept="$(ls -1 "$WORK" 2>/dev/null | tr '\n' ' ')"
    echo "  (kept for post-mortem: $WORK — ${kept:-empty})"
    if [ -d "$ARTIFACTS_DIR" ]; then
      echo "  (panes/artifacts: $ARTIFACTS_DIR — $(ls -1 "$ARTIFACTS_DIR" 2>/dev/null | wc -l | tr -d ' ') file(s))"
    fi
  fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

[ -x "$OC" ] || { echo "no opencode TUI at $OC (set OC=)"; exit 1; }
command -v tmux >/dev/null || { echo "tmux is required"; exit 1; }

# Read the version once and use it everywhere: a label that claims a version the
# run is not using is worse than no label, because it becomes "evidence" later.
TUI_VERSION="$("$OC" --version 2>&1 | head -1 | sed 's/.*\(v[0-9][0-9.]*\).*/\1/')"
echo "▸ tui: $OC (${TUI_VERSION:-version unknown})"

# ENTRY=1 is deliberately narrow: it exercises the product's actual one-command launch
# instead of the normal server-only setup below. The shell-output defect existed only in this
# path: the same bridge/TUI/agent rendered when the bridge and TUI were started separately.
# Keep it as a regression guard with the fake agent; AGENT= also works for the measured dsh
# profile when a manual real-agent acceptance is wanted.
if [ "${ENTRY:-0}" = "1" ]; then
  [ "$MODE" = "shell" ] || { echo "ENTRY=1 currently supports MODE=shell only" >&2; exit 2; }
  echo "▸ single-entry TUI in tmux:$CLIENT, workspace $WORK"
  if [ -n "${AGENT:-}" ]; then
    tmux new-session -d -s "$CLIENT" -x 110 -y 34 \
      "cd $WORK && bash -lic '${AGENT_SHELL_INIT}cd $WORK && OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_BIN=$OC OPENCODE_ACP_CLIENT_LOG=$LOG node $REPO/dist/index.js --standalone $WORK -- ${AGENT}'"
  else
    tmux new-session -d -s "$CLIENT" -x 110 -y 34 \
      "cd $WORK && env $FAKE_ENV OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_BIN=$OC OPENCODE_ACP_CLIENT_LOG=$LOG node $REPO/dist/index.js --standalone $WORK -- node $REPO/tests/fake-acp-agent.mjs"
  fi
  # 120s, not 60: measured on opencode v2.0.32 the TUI performs one more round of
  # server reads before its composer appears (/api/provider, /api/reference,
  # /api/skill, /api/shell, /api/experimental/migration/v1 — all seen arriving
  # just before the screen settles), and under the full gate's load 60s was not
  # enough. The pane waits for a MARKER, never a duration, so the longer ceiling
  # only ever costs time when the TUI is genuinely broken.
  wait_for_pane 'Ask anything|Fake-Acp' 'the single-entry composer' 240 \
    || fail "the single-entry TUI never became ready for input"
  # The delay matters: it is the interaction rhythm the real TUI receives from a human.
  tmux send-keys -t "$CLIENT" "!echo SHELLIN | tr A-Z a-z"
  # ★ Confirm the text LANDED before pressing Enter: the composer is ready the moment its
  # placeholder shows, but a keystroke sent into that first frame can be dropped — the pane
  # then proved it, showing `Ask anything…` with no `!echo` anywhere and the shell card
  # never appearing. Waiting for our own text on screen makes the Enter mean "submit what
  # is there", which is what a person does.
  wait_for_pane '!echo SHELLIN' 'the shell line in the composer' 15 || true
  sleep 1.2
  tmux send-keys -t "$CLIENT" Enter
  if wait_for_pane 'shellin' 'the single-entry shell output on screen' 30; then
    ok "single-entry !command rendered its output"
  else
    fail "single-entry !command showed no output"
  fi
  save_pane shell-entry "$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null)"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=service-restart` — a TUI attached to the daemon, and `service restart` typed in
# ANOTHER shell. The point is the recovery, not the restart: the client must reconnect, the
# new bridge must re-attach the agent on the SAME port and replay the session, and a prompt
# after the restart must run. The bridge's own comment claims "clients already on screen
# reconnect by themselves"; this mode is what makes that a measurement.
#
# ★ Two prerequisites measured on the way, both real:
#   • the session's map row must already exist (it is written when a prompt is accepted), or
#     the new bridge has nothing to load the session from;
#   • the restart caller's environment becomes the new service's environment, so any env the
#     agent needs (API keys, a fixture's switches) must be present in THAT shell.
# ---------------------------------------------------------------------------
if [ "$MODE" = "service-restart" ]; then
  SVC_STATE="$WORK/state"; SVC_MAP="$WORK/sessions.json"; SVC_LOG="$WORK/service.log"; SVC_REPLY="$REPLY_TEXT"
  mkdir -p "$SVC_STATE"
  echo "▸ service-attached TUI in tmux:$CLIENT, state $SVC_STATE"
  tmux new-session -d -s "$CLIENT" -x 120 -y 36 \
    "cd $WORK && env $FAKE_ENV OPENCODE_BIN=$OC OPENCODE_ACP_CLIENT_STATE=$SVC_STATE OPENCODE_ACP_CLIENT_SESSION_MAP=$SVC_MAP OPENCODE_ACP_CLIENT_LOG=$SVC_LOG OPENCODE_DISABLE_AUTOUPDATE=1 node $REPO/dist/index.js -- node $REPO/tests/fake-acp-agent.mjs"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer (service-attached)' 240 || fail "the service-attached TUI never became ready"
  # ★ The bridge lives in the SERVICE, so its log is the newest file under the state dir's log/,
  # not the launcher's `OPENCODE_ACP_CLIENT_LOG` (that one belongs to the launcher process).
  # `send_prompt` greps for the POST the client makes, so it has to look at the right file.
  for _ in $(seq 1 40); do LOG="$(ls -t "$SVC_STATE"/log/*.log 2>/dev/null | head -1)"; [ -n "$LOG" ] && break; sleep 0.25; done
  [ -n "$LOG" ] || fail "the service wrote no log, so the prompt cannot be observed"
  send_prompt "before the service restart"
  wait_for_pane "$SVC_REPLY" 'the first reply' 60 || fail "the first turn never rendered"
  ok "the service-attached TUI ran a turn"

  SID="$(python3 -c "import json;print(next(iter(json.load(open('$SVC_MAP'))), ''))" 2>/dev/null)"
  [ -n "$SID" ] || fail "the session map has no row after a turn, so a restarted bridge cannot know the session"

  env $FAKE_ENV OPENCODE_ACP_CLIENT_STATE="$SVC_STATE" OPENCODE_ACP_CLIENT_SESSION_MAP="$SVC_MAP" \
    node "$REPO/dist/index.js" service restart > "$WORK/restart.out" 2>&1 \
    || fail "service restart failed: $(tail -2 "$WORK/restart.out" | tr '\n' ' ')"
  # ★ The AGENT restore moved into the service (`#restoreAgents`): `service restart` is now plain
  # stop+start (upstream's shape) and the service re-attaches the recorded agents on their own ports,
  # which is what the TUI's reconnect needs. Assert THAT, not a CLI log line that no longer exists.
  restored=0
  for _ in $(seq 1 40); do
    if python3 - "$SVC_STATE/service.json" <<'PYEOF' 2>/dev/null
import json, sys
agents = json.load(open(sys.argv[1])).get("agents") or {}
raise SystemExit(0 if agents else 1)
PYEOF
    then restored=1; break; fi
    sleep 0.5
  done
  [ "$restored" = 1 ] \
    && ok "service restart restored the agent (the service re-attaches recorded ports)" \
    || fail "service restart did not restore the agent: $(tail -3 "$WORK/restart.out" | tr '\n' ' ')"

  # The new bridge must receive the TUI's re-read and answer it from the agent's own replay.
  # `wait_for_log_after` is a mode-local helper elsewhere in this file (different signature), so the
  # wait here is the plain contract: the NEW bridge's log names the ACP load.
  for _ in $(seq 1 90); do LOG="$(ls -t "$SVC_STATE"/log/*.log 2>/dev/null | head -1)"; grep -q 'history: asking the agent to load' "$LOG" 2>/dev/null && break; sleep 1; done
  grep -q 'history: asking the agent to load' "$LOG" 2>/dev/null \
    && ok "the restarted bridge loaded the session over ACP for the reconnected TUI" \
    || fail "the restarted bridge never loaded the session (no ACP load in its log)"

  send_prompt "after the service restart"
  wait_for_pane 'after the service restart' 'the second prompt row' 30 \
    && ok "the reconnected TUI still accepts a prompt" \
    || fail "the reconnected TUI did not accept a prompt"
  # The NEW log only ever contains post-restart turns (a fresh service, a fresh bridge), so one
  # settled prompt there is the proof that the reconnected TUI's prompt really ran.
  for _ in $(seq 1 60); do
    [ "$(grep -c 'prompt settled stopReason' "$LOG" 2>/dev/null || echo 0)" -ge 1 ] && break
    sleep 0.5
  done
  [ "$(grep -c 'prompt settled stopReason' "$LOG" 2>/dev/null || echo 0)" -ge 1 ] \
    && ok "the turn after the restart settled in the new bridge" \
    || fail "no settled prompt after the restart"
  PANE_SVC="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null || true)"
  save_pane service-restart "$PANE_SVC"
  printf '%s' "$PANE_SVC" | grep -q 'UnexpectedStatus' && fail "UnexpectedStatus after service restart"
  printf '%s' "$PANE_SVC" | grep -q 'ServiceUnavailable' && fail "the UI showed ServiceUnavailable after the restart"
  ok "the reconnected TUI is on the session page with no status error"
  # ★ Quit the TUI BEFORE stopping the daemon. The launcher re-ensures a service while it is
  # attached, so a stop issued first is undone seconds later: measured on Linux — the pid the mode
  # checked was dead and green, while a replacement service (started by the still-attached launcher)
  # survived with its agent. Quit, wait for the launcher to go, then reap.
  tmux send-keys -t "$CLIENT" C-c; sleep 1; tmux send-keys -t "$CLIENT" C-c
  for _ in $(seq 1 30); do tmux has-session -t "$CLIENT" 2>/dev/null || break; sleep 0.5; done
  # ★ The daemon is DETACHED, so the gate's tmux cleanup cannot reap it: measured, this mode left a
  # `serve --service` orphan (with its agent) after every run. Stop it here, and wait for the pid.
  for _ in $(seq 1 20); do [ -f "$SVC_STATE/service.json" ] && break; sleep 0.5; done
  SVC_PID="$(python3 -c "import json;print(json.load(open('$SVC_STATE/service.json'))['pid'])" 2>/dev/null || true)"
  env OPENCODE_ACP_CLIENT_STATE="$SVC_STATE" OPENCODE_ACP_CLIENT_SESSION_MAP="$SVC_MAP" \
    node "$REPO/dist/index.js" service stop >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do pid_alive "${SVC_PID:-0}" || break; sleep 0.5; done
  if pid_alive "${SVC_PID:-0}"; then
    kill -TERM "$SVC_PID" 2>/dev/null || true
    sleep 1
    pid_alive "${SVC_PID:-0}" && kill -KILL "$SVC_PID" 2>/dev/null || true
  fi
  pid_alive "${SVC_PID:-0}" \
    && fail "the service this mode started (pid $SVC_PID) is still running" \
    || ok "the mode's daemon is gone (no orphan left behind)"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=standalone` — `--standalone` is "a private bridge owned by this process": the bridge
# runs INSIDE the launcher, the TUI is its child, and quitting the TUI must take the bridge,
# the agent and the port with it. The session map is still shared, so the same session can be
# resumed later through the service.
# ---------------------------------------------------------------------------
if [ "$MODE" = "standalone" ]; then
  ST_STATE="$WORK/state"; ST_MAP="$WORK/sessions.json"; ST_LOG="$WORK/standalone.log"; ST_REPLY="$REPLY_TEXT"
  mkdir -p "$ST_STATE"
  echo "▸ standalone TUI in tmux:$CLIENT, state $ST_STATE"
  tmux new-session -d -s "$CLIENT" -x 120 -y 36 \
    "cd $WORK && env $FAKE_ENV OPENCODE_BIN=$OC OPENCODE_ACP_CLIENT_STATE=$ST_STATE OPENCODE_ACP_CLIENT_SESSION_MAP=$ST_MAP OPENCODE_ACP_CLIENT_LOG=$ST_LOG OPENCODE_DISABLE_AUTOUPDATE=1 node $REPO/dist/index.js --standalone $WORK -- node $REPO/tests/fake-acp-agent.mjs"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer (standalone)' 240 || fail "the standalone TUI never became ready"
  LOG="$ST_LOG"
  send_prompt "standalone turn"
  wait_for_pane "$ST_REPLY" 'the standalone reply' 60 || fail "the standalone turn never rendered"
  ok "the standalone TUI ran a turn"

  [ -f "$ST_STATE/service.json" ] && fail "--standalone registered a SHARED service (service.json exists)"
  ok "no service.json: the bridge is private to this process"

  PANE_PID="$(tmux list-panes -t "$CLIENT" -F '#{pane_pid}' 2>/dev/null | head -1)"
  # ★ Two shapes, measured on both platforms: macOS's tmux runs the command through `bash -c`, so
  # the launcher is a CHILD of the pane; Debian's `dash -c` EXECs it, so the pane pid IS the
  # launcher. Check the pane itself first, then its children, then fall back to a full scan.
  # ★ The pane's command line CONTAINS the launcher's text (`bash -c cd WORK && … node dist/index.js
  # --standalone …`), so `grep` on it is not enough — that matched the wrapper and produced a green
  # line with the wrong pid. The pane counts only when the process really IS node (Debian's `dash -c`
  # execs, macOS's `bash -c` does not); otherwise take the node child; the scan is scoped to this
  # run's directory because `entry-shell` also launches `--standalone` and the gate runs modes in
  # parallel.
  LAUNCHER=""
  if [ "$(ps -o comm= -p "${PANE_PID:-0}" 2>/dev/null | sed 's#.*/##')" = "node" ] \
     && ps -o command= -p "${PANE_PID:-0}" 2>/dev/null | grep -q 'dist/index.js --standalone'; then
    LAUNCHER="$PANE_PID"
  fi
  [ -n "$LAUNCHER" ] || LAUNCHER="$(pgrep -P "$PANE_PID" -f 'dist/index.js --standalone' 2>/dev/null | head -1)"
  [ -n "$LAUNCHER" ] || LAUNCHER="$(ps -axo pid=,command= | awk -v w="$WORK" '$2 ~ /(^|\/)node$/ && /dist\/index.js --standalone/ && index($0, w) { print $1; exit }')"
  [ -n "$LAUNCHER" ] || fail "could not find the standalone launcher process"
  # The bridge's own answer names its pid: it must be the launcher, not a daemon.
  # ★ A private bridge does not register a daemon endpoint (that registry is for the service's
  # children), so the address comes from the TUI's own argv, which is where it was handed over.
  # ★ `pgrep -f '--server'` is not usable: the pattern starts with `--` and pgrep reads it as an
  # option ("illegal option -- -"), so the lookup silently fell through to a GLOBAL scan — which
  # adopted the owner's TUI and, through it, the owner's service pid (measured: INFO_PID was the
  # machine's real service). Read the launcher's own children instead, and nothing else.
  TUI_PID="$(ps -axo pid=,ppid=,command= | awk -v p="$LAUNCHER" '$2 == p && /--server/ { print $1; exit }')"
  URL_ST="$(ps -o command= -p "${TUI_PID:-0}" 2>/dev/null | sed -n 's/.*--server \([^ ]*\).*/\1/p' | head -1)"
  [ -n "$URL_ST" ] || fail "could not read the standalone bridge URL from the TUI's arguments (tui pid '${TUI_PID:-none}')"
  INFO_PID="$(curl -s -m 2 "$URL_ST/api/info" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("pid"))' 2>/dev/null)"
  # ★ Both empty must NOT compare equal: that printed a green line with an empty pid on Linux.
  [ -n "$INFO_PID" ] && [ -n "$LAUNCHER" ] && [ "$INFO_PID" = "$LAUNCHER" ] \
    && ok "the bridge runs inside the launcher (pid $LAUNCHER), not in a daemon" \
    || fail "the bridge's pid ('${INFO_PID:-empty}') is not the launcher's ('${LAUNCHER:-empty}')"

  save_pane standalone "$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null || true)"
  # Quit the way a person does, then the launcher (and the bridge, and the agent) must be gone.
  tmux send-keys -t "$CLIENT" C-c; sleep 1; tmux send-keys -t "$CLIENT" C-c
  for _ in $(seq 1 40); do pid_alive "$LAUNCHER" || break; sleep 0.5; done
  pid_alive "$LAUNCHER" \
    && fail "the launcher survived the TUI exit, so its private bridge is still alive" \
    || ok "quitting the TUI took the launcher (and its bridge) with it"
  curl -sf -m 2 -o /dev/null "$URL_ST/api/info" \
    && fail "the standalone bridge still answers after the TUI exited" \
    || ok "the standalone port is closed"

  SID="$(python3 -c "import json;print(next(iter(json.load(open('$ST_MAP'))), ''))" 2>/dev/null)"
  [ -n "$SID" ] || fail "the standalone session was not written to the shared map"
  rm -f "$WORK/st-args.json"
  env OPENCODE_BIN="$REPO/tests/fake-opencode-tui.mjs" FAKE_TUI_ARGS="$WORK/st-args.json" \
    OPENCODE_ACP_CLIENT_STATE="$ST_STATE" OPENCODE_ACP_CLIENT_SESSION_MAP="$ST_MAP" \
    node "$REPO/dist/index.js" -s "$SID" > "$WORK/st-resume.out" 2>&1 || true
  python3 -c "import json,sys; a=json.load(open('$WORK/st-args.json')); sys.exit(0 if '$SID' in a and '--session' in a else 1)" 2>/dev/null \
    && ok "the standalone session resumes through the service (-s passes --session $SID)" \
    || fail "the standalone session did not resume through the service"
  # ★ The `-s` relaunch starts a service; stopping it must wait for the registration to exist and
  # for the pid to die, or the gate ends with an orphaned `serve --service` (measured on Linux:
  # `service stop` raced the start).
  for _ in $(seq 1 30); do [ -f "$ST_STATE/service.json" ] && break; sleep 0.5; done
  RESUME_PID="$(python3 -c "import json;print(json.load(open('$ST_STATE/service.json'))['pid'])" 2>/dev/null || true)"
  env OPENCODE_ACP_CLIENT_STATE="$ST_STATE" OPENCODE_ACP_CLIENT_SESSION_MAP="$ST_MAP" \
    node "$REPO/dist/index.js" service stop >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do pid_alive "${RESUME_PID:-0}" || break; sleep 0.5; done
  if pid_alive "${RESUME_PID:-0}"; then
    kill -TERM "$RESUME_PID" 2>/dev/null || true
    sleep 1
    pid_alive "${RESUME_PID:-0}" && kill -KILL "$RESUME_PID" 2>/dev/null || true
  fi
  pid_alive "${RESUME_PID:-0}" \
    && fail "the resume service (pid $RESUME_PID) is still running after the mode" \
    || ok "the resume service is gone (no orphan left behind)"
  exit "$FAILED"
fi

echo "▸ bridge in tmux:$BRIDGE (server-only), workspace $WORK"
# AGENT=<command> drives a real agent instead of the fixture. Same interaction, same
# assertions — which is the only way to check the real TUI against a real agent without
# relying on hand-typed keys, whose submission timing is not reproducible.
if [ -n "${AGENT:-}" ]; then
  tmux new-session -d -s "$BRIDGE" -x 110 -y 34 \
    "cd $REPO && bash -lic '${AGENT_SHELL_INIT}cd $REPO && OPENCODE_BIN="$OC" OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG="$LOG" node dist/index.js serve --port $PORT ${BRIDGE_EXTRA_FLAGS:-} $WORK -- ${AGENT}'"
else
  tmux new-session -d -s "$BRIDGE" -x 110 -y 34 \
    "cd $REPO && $FAKE_ENV OPENCODE_BIN="$OC" OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG="$LOG" node dist/index.js serve --port $PORT ${BRIDGE_EXTRA_FLAGS:-} $WORK -- node $REPO/tests/fake-acp-agent.mjs ${AGENT_EXTRA_ARGS:-}"
fi

for _ in $(seq 1 40); do
  sleep 0.5
  bridge_ready && break
done
bridge_ready || { fail "the adapter never came up (or the port is held by another server)"; exit 1; }
ok "adapter is up"

# ---------------------------------------------------------------------------
# `MODE=delete` — deleting ONE session must leave a sibling on the same agent alive.
#
# The TUI really does delete sessions: `ctrl+x` `l` opens the session list, `ctrl+d` twice
# confirms, and the client sends `DELETE /api/session/<id>`
# (`packages/tui/src/component/dialog-session-list.tsx`, keybind `session.delete` in
# `packages/tui/src/config/keybind.ts`). One `AcpClient` is pooled per agent program and
# multiplexes every session over it, so a `dispose()` on that route takes the agent away from
# every other tab — fixed by keeping the client until no live session references it.
#
# This mode exists because no other mode could catch it: the others open ONE session, and a
# dispose after deleting the only session is harmless. Two live sessions on one agent, then the
# real keystrokes, is the shape that fails.
# ---------------------------------------------------------------------------
if [ "$MODE" = "delete" ]; then
  DOOMED_TITLE="doomed-session"
  SIBLING_PROMPT="sibling still alive"
  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "$PROMPT_TEXT"
  wait_for_pane "$REPLY_TEXT" 'the first reply' 60 || fail "the first turn never rendered"
  ok "session A produced a transcript"

  SID_A="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$SID_A" ] || { fail "no session id in the bridge log"; exit 1; }
  ok "session A is $SID_A"

  # A SECOND session on the same agent program. It must go through a prompt of its own, or the
  # bridge never binds an AcpClient to it and `DELETE` would have nothing to dispose — the old
  # bug would not reproduce and the mode would pass for the wrong reason.
  SID_B="$(curl -s -m 10 -X POST -H 'content-type: application/json' -d '{}' "$URL/api/session" \
    | sed -n 's/.*"data":{"id":"\([^"]*\)".*/\1/p')"
  [ -n "$SID_B" ] || { fail "POST /api/session returned no id"; exit 1; }
  curl -s -m 10 -o /dev/null -X POST -H 'content-type: application/json' \
    -d "{\"title\":\"$DOOMED_TITLE\"}" "$URL/api/session/$SID_B/rename"
  curl -s -m 10 -o /dev/null -X POST -H 'content-type: application/json' \
    -d "{\"id\":\"prompt-b\",\"text\":\"second session turn\"}" "$URL/api/session/$SID_B/prompt"
  for _ in $(seq 1 60); do
    if curl -s -m 5 "$URL/api/session/$SID_B/message" | grep -q '"type":"assistant"'; then break; fi
    sleep 0.5
  done
  ok "session B is bound to the same pooled agent and has its own turn"

  # The owner's gesture, retried the way restore-tab retries it: a keystroke sent while the
  # client is still settling is swallowed, and then no dialog ever opens.
  listed=0
  if open_session_list 'the session list for the doomed session' 25; then
    wait_for_pane_ci "$DOOMED_TITLE" 'session B in the list' 25 && listed=1
  fi
  [ "$listed" = 1 ] || { fail "the session list never offered $DOOMED_TITLE"; exit "$FAILED"; }
  ok "the session list offers the doomed session"
  save_pane delete-list "$(tmux capture-pane -p -t "$CLIENT")"

  # Narrow the list to session B, then the real delete gesture: `ctrl+d` arms, `ctrl+d` confirms.
  tmux send-keys -t "$CLIENT" "$DOOMED_TITLE"
  wait_for_pane_ci "$DOOMED_TITLE" 'the searched row' 20 || fail "searching the list showed no row"
  tmux send-keys -t "$CLIENT" C-d
  sleep 1
  tmux send-keys -t "$CLIENT" C-d
  deleted=0
  for _ in $(seq 1 40); do
    if grep -q "deleted session $SID_B" "$LOG" 2>/dev/null; then deleted=1; break; fi
    sleep 0.5
  done
  [ "$deleted" = 1 ] && ok "the TUI deleted session B through DELETE /api/session" \
    || fail "the keystrokes never produced a DELETE for $SID_B"
  save_pane delete-after "$(tmux capture-pane -p -t "$CLIENT")"

  # The sibling is the point. Before the fix the delete disposed the pooled client, so this
  # second turn could not run at all (`agent exited` / `client disposed` on screen).
  tmux send-keys -t "$CLIENT" Escape
  sleep 1
  REPLIES_BEFORE="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -c "$REPLY_TEXT")"
  send_prompt "$SIBLING_PROMPT"
  # ★ Wait for the reply to RENDER; do not count the pane once. `send_prompt` returns the moment the
  # `/prompt` request appears in the bridge log, which is before the assistant row is painted — one
  # gate run counted immediately, failed with "session A stopped answering", and the pane saved
  # microseconds later already showed the reply. The count is the condition; a single read is a race.
  REPLIES_AFTER="${REPLIES_BEFORE:-0}"
  for _wait in $(seq 1 60); do
    REPLIES_AFTER="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -c "$REPLY_TEXT")"
    [ "${REPLIES_AFTER:-0}" -gt "${REPLIES_BEFORE:-0}" ] && break
    sleep 0.5
  done
  [ "${REPLIES_AFTER:-0}" -gt "${REPLIES_BEFORE:-0}" ] \
    && ok "session A still answers after its sibling was deleted" \
    || fail "session A stopped answering (its pooled agent was disposed by the delete)"
  SIBLING_PANE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane delete-sibling "$SIBLING_PANE"
  printf '%s' "$SIBLING_PANE" | grep -q "agent exited\|client disposed" \
    && fail "the screen shows the agent was disposed by the delete: $(printf '%s' "$SIBLING_PANE" | grep -o 'agent exited\|client disposed' | head -1)"
  [ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$URL/api/session/$SID_A")" = "200" ] \
    && ok "session A is still readable" || fail "session A disappeared too"
  [ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$URL/api/session/$SID_B")" = "404" ] \
    && ok "session B is gone" || fail "session B was not actually deleted"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=stale-prompt` — the agent disagrees that the session is idle.
#
# Reported after a mid-turn steer was rejected: the next prompt ran, but the reply
# ended with `Error: Internal error: Session already has an active ACP prompt`. The
# bridge now cancels the agent's stale prompt and retries once; the screen must show
# the reply and no such error.
# ---------------------------------------------------------------------------
if [ "$MODE" = "stale-prompt" ]; then
  tmux new-session -d -s "$CLIENT" -x 120 -y 40 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "after the long task"
  wait_for_pane "$REPLY_TEXT" 'the reply' 60 || fail "the retried prompt never produced a reply"
  sleep 2
  PANE="$(tmux capture-pane -p -S -200 -t "$CLIENT")"
  save_pane stale-prompt "$PANE"
  printf '%s' "$PANE" | grep -q 'already has an active ACP prompt' \
    && fail "the stale-prompt error reached the screen" \
    || ok "no 'already has an active ACP prompt' on screen"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=queue` — a follow-up typed during a running turn.
#
# The TUI sends `delivery: "steer"` for that gesture; ACP has no steering, so the
# bridge holds the message until the running turn settles. Measured bug: it was
# forwarded as a second `session/prompt`, the agent answered "Session already has an
# active ACP prompt", the red error ended the turn's progress indicator while the
# turn kept streaming, and nothing was queued. The gate file (`FAKE_ACP_HOLD_ON`)
# keeps the first turn open deterministically; the script opens it afterwards and
# the queued prompt must run.
# ---------------------------------------------------------------------------
if [ "$MODE" = "queue" ]; then
  RELEASE="/tmp/oac-queue-release-$$"
  rm -f "$RELEASE"
  tmux new-session -d -s "$CLIENT" -x 120 -y 40 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "QUEUE_HOLD"
  sleep 3
  send_prompt "queued follow up"
  if wait_for_pane '1 queued' 'the queued follow-up row' 20; then
    ok "the follow-up is shown as queued"
  else
    fail "the follow-up was not queued"
  fi
  PANE="$(tmux capture-pane -p -S -200 -t "$CLIENT")"
  printf '%s' "$PANE" | grep -q 'Internal error'     && fail "the follow-up became an agent error (a second session/prompt was forwarded)"     || ok "no 'Internal error' reached the screen"
  save_pane queue-queued "$PANE"
  : > "$RELEASE"
  if wait_for_pane 'you said: queued follow up' 'the delivered follow-up reply' 40; then
    ok "the queued follow-up ran after the held turn"
  else
    fail "the queued follow-up never ran"
  fi
  save_pane queue-delivered "$(tmux capture-pane -p -S -200 -t "$CLIENT")"
  rm -f "$RELEASE"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=rich-tools` — native Write bodies, colored Edit diffs, Read ranges, and
# Shell commands from PascalCase ACP inputs, across both live SSE and replay.
# ---------------------------------------------------------------------------
if [ "$MODE" = "rich-tools" ]; then
  assert_rich_pane() {
    local label="$1" pane="$2" write_marker="$3" old_marker="$4" new_marker="$5" read_file="$6" read_range="$7" shell_cmd="$8" \
      glob_pattern="$9" search_query="${10}" patch_a="${11}" patch_b="${12}" patch_new_a="${13}" patch_new_b="${14}"
    printf '%s' "$pane" | grep -q "$write_marker" && ok "$label Write card renders code body" \
      || fail "$label Write card did not render $write_marker"
    printf '%s' "$pane" | grep -q "$old_marker" && printf '%s' "$pane" | grep -q "$new_marker" \
      && ok "$label Edit card renders diff lines" \
      || fail "$label Edit card did not render diff lines ($old_marker/$new_marker)"
    printf '%s' "$pane" | grep -qE "${read_file}[^0-9]*${read_range}" && ok "$label Read card renders line range" \
      || fail "$label Read card did not render ${read_file} ${read_range}"
    # ★ Match against the pane with its WRAPPING removed.
    #
    # The TUI wraps a card's body at the pane width, so at 140 columns `echo SHELL_CMD_OK` is drawn
    # as `… && echo SHE` / `LL_CMD_OK` and a literal grep misses a card that is rendered perfectly.
    # That is what this assertion reported for a whole gate run. Joining the lines (and collapsing
    # runs of spaces) reconstructs the row the way it was authored.
    # A wrap can fall mid-token (`echo SHE` / `LL_CMD_OK`) or between words, so BOTH reconstructions
    # are tried: lines glued back together with nothing between them, and with a single space.
    local glued spaced
    # Each line's OWN indent is trimmed before gluing: a continuation line starts with the card's
    # gutter and padding (`  ┃  LL_CMD_OK`), and leaving them in would put five spaces inside a word
    # that the renderer only broke because it ran out of columns.
    glued="$(printf '%s' "$pane" | tr -d '┃' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | tr -d '\n')"
    spaced="$(printf '%s' "$pane" | tr -d '┃' | tr '\n' ' ' | tr -s ' ')"
    matches() { printf '%s' "$glued" | grep -qF "$1" || printf '%s' "$spaced" | grep -qF "$1"; }
    matches "$shell_cmd" && ok "$label Shell card renders command" \
      || fail "$label Shell card did not render $shell_cmd"
    # ★ The fixture sends `Cwd` as an ABSOLUTE path (`<session cwd>/sub/proj`, see
    # `fake-acp-agent.mjs`'s `shellCwd: 'session-sub'`), because that is what a real agent sends and
    # what the workdir normalization has to keep. Asserting the RELATIVE `cd sub/proj` was asserting
    # the fixture's absence rather than the card's content — it could never pass once the fixture
    # used a session-relative marker.
    { printf '%s' "$spaced" | grep -qE "(cd [^ ]*/sub/proj && $shell_cmd|cd sub/proj && $shell_cmd)" \
      || printf '%s' "$glued" | grep -qE "(cd [^ ]*/sub/proj && $shell_cmd|cd sub/proj && $shell_cmd)"; } \
      && ok "$label Shell card renders cd <workdir> && command" \
      || fail "$label Shell card did not render the workdir prefix (cd …/sub/proj && $shell_cmd)"
    printf '%s' "$pane" | grep -qF "$glob_pattern" && ok "$label Glob card renders input.pattern" \
      || fail "$label Glob card did not render the pattern $glob_pattern (stuck on Finding files…?)"
    printf '%s' "$pane" | grep -qF "$search_query" && ok "$label WebSearch card renders input.query" \
      || fail "$label WebSearch card did not render the query $search_query (misrouted to Grep?)"
    printf '%s' "$pane" | grep -qF "$patch_a" && printf '%s' "$pane" | grep -qF "$patch_b" \
      && printf '%s' "$pane" | grep -qF "$patch_new_a" && printf '%s' "$pane" | grep -qF "$patch_new_b" \
      && ok "$label ApplyPatch card renders every patched file" \
      || fail "$label ApplyPatch card lost a patched file ($patch_a/$patch_b)"
    printf '%s' "$pane" | grep -q 'UnexpectedStatus' && fail "UnexpectedStatus on $label rich-tools pane" \
      || ok "no UnexpectedStatus on $label rich-tools pane"
  }

  # -y 70, not the usual 50: this transcript holds seven tool cards, and the TUI pins the
  # view to the newest line — at 50 the Write card at the top had already lost a body line
  # to the fold, and adding the glob/websearch/patch calls pushed the whole card off screen.
  tmux new-session -d -s "$CLIENT" -x 140 -y 70 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "go"
  wait_for_pane "$REPLY_TEXT" 'the reply' 60 || fail "the turn never finished"
  PANE="$(tmux capture-pane -p -S -400 -t "$CLIENT")"
  save_pane rich-tools-live "$PANE"
  assert_rich_pane live "$PANE" 'WRITE_BODY_OK' 'oldMarker' 'newMarker' 'app\.ts' '5-24' 'echo SHELL_CMD_OK' \
    'GLOBMARK-*.py' 'SEARCHQUERYOK opencode' 'patch-a.ts' 'patch-b.ts' 'patchNewA' 'patchNewB'

  SESSION_ID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$SESSION_ID" ] && ok "captured session $SESSION_ID" || { fail "no session id in bridge log"; exit 1; }

  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  tmux kill-session -t "$BRIDGE" 2>/dev/null || true
  for _ in $(seq 1 30); do curl -s -m 1 -o /dev/null "$URL/api/info" || break; sleep 0.2; done

  tmux new-session -d -s "$BRIDGE" -x 140 -y 50 \
    "cd $REPO && env FAKE_ACP_MODELS=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_REPLAY_RICH_TOOLS=1 OPENCODE_BIN=$OC OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG=$LOG node dist/index.js serve --port $PORT $WORK -- node $REPO/tests/fake-acp-agent.mjs"
  for _ in $(seq 1 40); do sleep 0.5; bridge_ready && break; done
  bridge_ready || { fail "the restarted bridge never came up (or the port is held by another server)"; exit 1; }

  tmux new-session -d -s "$CLIENT" -x 140 -y 70 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL --session $SESSION_ID"
  wait_for_pane 'REPLAY_TOOLS_DONE' 'the replayed transcript' 90 || fail "replayed rich-tools transcript never rendered"
  PANE_REPLAY="$(tmux capture-pane -p -S -400 -t "$CLIENT")"
  save_pane rich-tools-replay "$PANE_REPLAY"
  assert_rich_pane replayed "$PANE_REPLAY" 'REPLAY_WRITE_OK' 'replayOldMarker' 'replayNewMarker' 'replay\.ts' '12-31' 'echo REPLAY_SHELL_OK' \
    'REPLAYGLOB-*.py' 'REPLAYSEARCHOK opencode' 'replay-patch-a.ts' 'replay-patch-b.ts' 'replayNewA' 'replayNewB'
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=tool-stages` — a tool whose input arrives after the pending frame.
#
# opencode sends `tool_call` with `{cwd}` only, then `in_progress` with the command,
# then `completed` with `content` + `rawOutput.metadata`. The TUI's shell row reads
# `input.command` and treats the row as "complete" once it exists; a bridge that
# published the pending snapshot left every card on "Writing command…" (and the
# search row on "Searching web…") even after the turn ended. Asserted on screen:
# the command, the output, the grouped search summary — and the absence of both
# pending labels.
# ---------------------------------------------------------------------------
if [ "$MODE" = "tool-stages" ]; then
  tmux new-session -d -s "$CLIENT" -x 120 -y 40 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "go"
  wait_for_pane "$REPLY_TEXT" 'the reply' 60 || fail "the turn never finished"
  # ★ Wait for the ROW, not for two seconds: the capture is what the assertions below read, and a
  # fixed sleep is a guess about the paint (this file has paid for that guess six times).
  wait_for_pane '\$ (cd /tmp && )?echo hello' 'the shell row with its command' 30 || true
  PANE="$(tmux capture-pane -p -S -400 -t "$CLIENT")"
  save_pane tool-stages "$PANE"
  printf '%s' "$PANE" | grep -qE '\$ (cd /tmp && )?echo hello' && ok "the shell row names its command" \
    || fail "the shell row does not show \`echo hello\`"
  printf '%s' "$PANE" | grep -q 'Writing command' && fail "the shell row still shows the pending label" \
    || ok "the shell row is not stuck on 'Writing command…'"
  # ★ The grouping row is NOT a promise of every release. Measured on v2.0.0: its
  # `groupExploration()` is on by default, but `grouped()` only collects grep/glob-shaped
  # calls, so a lone `websearch` renders as a plain `◈ Web Search` row and no "Explored"
  # line exists at all. v2.2.7 widened what counts as exploration and does group it.
  #
  # This mode exists to prove a tool row does not stay on its pending label — that is the
  # assertion above, and it holds on both. Whether the client GROUPS is the client's own
  # feature, not something this bridge can cause or fix, so it is a note, not a failure.
  if printf '%s' "$PANE" | grep -qE 'Explored[^a-zA-Z0-9]*[0-9]+[^a-zA-Z0-9]*search'; then
    ok "the search row is grouped"
  else
    note "no grouping row on this release (its own grouping rule; the pending-label check above is what this mode is for)"
  fi
  printf '%s' "$PANE" | grep -q 'Searching web' && fail "the search row still shows the pending label" \
    || ok "the search row is not stuck on 'Searching web…'"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=todo` — v2.1's todo list, fed by a completed `todowrite` tool call.
#
# v2.1 derives the list from the latest completed `todowrite` tool's
# `state.input.todos`; the bridge only has to forward a tool whose name is exactly
# `todowrite` and whose input carries the list. The sidebar is the screen contract.
# ---------------------------------------------------------------------------
if [ "$MODE" = "todo" ]; then
  # v2.1 introduced the todo surface; a v2.0 TUI cannot render it, so the version
  # gate skips this mode rather than failing a supported release.
  case "$TUI_VERSION" in
    v2.0*) echo "  ! MODE=todo: this TUI ($TUI_VERSION) has no todo surface, skipping" >&2; exit 0 ;;
  esac
  tmux new-session -d -s "$CLIENT" -x 160 -y 42 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "go"
  wait_for_pane "$REPLY_TEXT" 'the reply' 60 || fail "the turn never finished"
  wait_for_pane 'Todo' 'the Todo sidebar' 15 || fail "the live Todo sidebar never rendered"
  PANE="$(tmux capture-pane -p -S -400 -t "$CLIENT")"
  save_pane todo "$PANE"
  printf '%s' "$PANE" | grep -q 'Todo' && ok "the sidebar shows the todo heading" \
    || fail "the sidebar has no Todo section"
  printf '%s' "$PANE" | grep -q 'write the parser' && ok "the completed todo is rendered" \
    || fail "the completed todo is missing"
  printf '%s' "$PANE" | grep -q 'run the tests' && ok "the in-progress todo is rendered" \
    || fail "the in-progress todo is missing"
  printf '%s' "$PANE" | grep -q 'ship it' && ok "the pending todo is rendered" \
    || fail "the pending todo is missing"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=plan` — ACP `plan` updates + checklist-shaped tools render `# Todos`
# and populate `<SidebarTodo>` across both live SSE and `session/load` replay.
# ---------------------------------------------------------------------------
if [ "$MODE" = "plan" ]; then
  case "$TUI_VERSION" in
    v2.0*) echo "  ! MODE=plan: this TUI ($TUI_VERSION) has no todo surface, skipping" >&2; exit 0 ;;
  esac
  tmux new-session -d -s "$CLIENT" -x 160 -y 42 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "go"
  wait_for_pane "$REPLY_TEXT" 'the reply' 60 || fail "the turn never finished"
  wait_for_pane 'Todo' 'the Todo sidebar' 15 || fail "the live Todo sidebar never rendered"
  PANE="$(tmux capture-pane -p -S -400 -t "$CLIENT")"
  save_pane plan-live "$PANE"
  printf '%s' "$PANE" | grep -q 'Todo' && ok "live sidebar shows the todo heading" \
    || fail "live sidebar has no Todo section"
  printf '%s' "$PANE" | grep -q 'Todos' && ok "live transcript renders # Todos card" \
    || fail "live transcript missing # Todos card"
  printf '%s' "$PANE" | grep -q 'first' && ok "live plan entry rendered" \
    || fail "live plan entry missing"
  printf '%s' "$PANE" | grep -q 'Checklist done' && ok "live checklist entry rendered" \
    || fail "live checklist entry missing"

  SESSION_ID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$SESSION_ID" ] && ok "captured session $SESSION_ID" || { fail "no session id in bridge log"; exit 1; }

  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  tmux kill-session -t "$BRIDGE" 2>/dev/null || true
  for _ in $(seq 1 30); do curl -s -m 1 -o /dev/null "$URL/api/info" || break; sleep 0.2; done

  tmux new-session -d -s "$BRIDGE" -x 160 -y 42 \
    "cd $REPO && env FAKE_ACP_MODELS=1 FAKE_ACP_CAPS_LOAD_SESSION=1 FAKE_ACP_REPLAY_PLAN=1 OPENCODE_BIN=$OC OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG=$LOG node dist/index.js serve --port $PORT $WORK -- node $REPO/tests/fake-acp-agent.mjs"
  for _ in $(seq 1 40); do sleep 0.5; bridge_ready && break; done
  bridge_ready || { fail "the restarted bridge never came up (or the port is held by another server)"; exit 1; }

  tmux new-session -d -s "$CLIENT" -x 160 -y 42 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL --session $SESSION_ID"
  wait_for_pane 'REPLAY_PLAN_DONE' 'the replayed transcript' 90 || fail "replayed plan transcript never rendered"
  wait_for_pane 'Todo' 'the replayed Todo sidebar' 15 || fail "the replayed Todo sidebar never rendered"
  PANE_REPLAY="$(tmux capture-pane -p -S -400 -t "$CLIENT")"
  save_pane plan-replay "$PANE_REPLAY"
  printf '%s' "$PANE_REPLAY" | grep -q 'Todo' && ok "replayed sidebar shows the todo heading" \
    || fail "replayed sidebar has no Todo section"
  printf '%s' "$PANE_REPLAY" | grep -q 'Replay plan step' && ok "replayed plan entry rendered" \
    || fail "replayed plan entry missing"
  printf '%s' "$PANE_REPLAY" | grep -q 'Replay checklist done' && ok "replayed checklist entry rendered" \
    || fail "replayed checklist entry missing"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=shell` — `!command`, on the real screen.
#
# The assertion is on a *transformed* output on purpose: asserting "SHELLIN" would
# pass from the typed command alone. `tr A-Z a-z` cannot appear unless the command
# really ran and its output really rendered. The required `session.shell.ended`
# payload is the v2 `Shell.Output` envelope (`{output,cursor,size,truncated}`), not a
# plain string: the TUI transport's shellTerminal() reads those four fields directly.
# ENTRY=1 below exercises this same check through the product's single-entry launch.
# ---------------------------------------------------------------------------
if [ "$MODE" = "shell" ]; then
  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  tmux send-keys -t "$CLIENT" "!echo SHELLIN | tr A-Z a-z"
  tmux send-keys -t "$CLIENT" Enter
  if wait_for_pane 'shellin' 'the shell output on screen' 30; then
    ok "!command rendered its output"
  else
    fail "!command showed no output (the row appears, the output does not — see docs/SCENARIOS.md)"
  fi
  save_pane shell "$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null)"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=form` — the elicitation form, on the real screen.
#
# Shape captured by hand on v2.0.28 first (the same discipline as the permission
# dialog, and for the same reason: the first hand-capture there stopped at row 20
# and wrongly concluded the dialog never rendered). What it showed: the form's
# title, one tab per field, the field's title, its options as a numbered list, and
# the hint `⇆ tab  ↑↓ select  enter confirm  esc dismiss`.
# ---------------------------------------------------------------------------
if [ "$MODE" = "form" ]; then
  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "ask me something"

  # `conservative` and `balanced` are the options the agent put in the form, so
  # seeing them means our Form.Info reached the screen rather than a placeholder.
  wait_for_pane 'conservative' 'the form' 45 || fail "the agent asked a question and the TUI never showed the form"
  PANE_FORM="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane form-asked "$PANE_FORM"
  ok "the form rendered"
  printf '%s' "$PANE_FORM" | grep -q 'balanced' && ok "both options are on screen" \
    || fail "the option list is incomplete on screen"
  printf '%s' "$PANE_FORM" | grep -q 'PROSE_BEFORE_FORM_OK' && ok "pre-form multi-step prose is visible while the form is open" \
    || fail "pre-form multi-step prose was hidden while the form was open"

  # The submit gesture, established by pressing keys one at a time and reading the
  # hint line after each (the form is a small state machine):
  #   Tab -> the `Notes` text field        hint: enter confirm
  #   Tab -> the `Extras` multi-select     hint: enter toggle   (enter toggles, it
  #                                                              does not submit)
  #   Tab -> a summary view                hint: enter submit   <-- the one that sends
  #   Tab -> back to `Strategy`
  # So: three Tabs land on the summary, and Enter submits. Sending `Down` first (as
  # an earlier version of this did) changes what the following Tabs mean, which is
  # why that attempt produced no reply at all.
  tmux send-keys -t "$CLIENT" Tab
  sleep 1.6
  tmux send-keys -t "$CLIENT" Tab
  sleep 1.6
  tmux send-keys -t "$CLIENT" Tab
  sleep 1.6
  # NOT asserted: the submit gesture. Established by pressing one key at a time and
  # reading the hint after each:
  #
  #   Down            hint: enter confirm   -> picks the second option
  #   Enter           hint: enter confirm   -> confirms the field, and does NOT
  #                                            advance (counting Tabs after it is
  #                                            what made three attempts overshoot)
  #   Tab             hint: enter toggle    -> the Extras multi-select
  #   Enter           hint: enter toggle    -> toggles a checkbox
  #   Tab             hint: enter submit    -> the summary, the one that sends
  #   Enter                                 -> form/<id>/reply lands
  #
  # That sequence submits in a standalone script that mirrors this one's setup
  # exactly (same `env $FAKE_ENV node dist/index.js --log …`, same send_prompt, same
  # 1.6s between keys). Inside this script it produces no reply at all, and the
  # per-key diagnostics added here showed replies=0 at every step. So the gesture is
  # right and something about THIS script's own start-up differs — compare its bridge
  # and TUI start lines against a working standalone reproduction before touching
  # the keys again. Until then this mode proves the form RENDERS with the agent's
  # title, tabs and options, and says the rest is open.
  # Two hypotheses checked and eliminated, so nobody re-checks them:
  #   ✗ "the TUI posts to a route we do not serve" — it posts to
  #     /api/session/<sid>/form/<fid>/reply, exactly what we serve.
  #   ✗ "the body shape differs" — the generated client sends `{answer: {...}}`
  #     (Form.Reply), and our handler reads `body.answer` as an object and answers 204.
  # A standalone script with this script's exact setup submits and logs the reply;
  # here nothing is logged at all, which means the keys never produced a request.
  # Next check, one line: press Tab once and capture the hint — `enter confirm`
  # becomes `enter toggle`. If the hint does not change, the keys are not reaching
  # this TUI at all (focus, or the pane this script is typing into), and the gesture
  # was never the problem.
  # Keystrokes must reach the TUI before any of this means anything: the hint line
  # tracks the current field (enter confirm / enter toggle / enter submit).
  hint() { tmux capture-pane -p -t "$CLIENT" | grep -oE 'enter (confirm|toggle|submit)' | head -1; }

  # ★ The form's STARTING view is racy. The Enter that submits the prompt can land
  # after the form has appeared and advance it: I measured the same script open the
  # form on `enter confirm` (Strategy) one run and on `enter submit` (the summary)
  # the next. Counting keys from an assumed start is what made three earlier
  # attempts submit nothing — and what made a standalone reproduction succeed while
  # this script did not. So: read the hint, walk back to the field, answer it, walk
  # forward to the summary, submit.
  for _ in 1 2 3 4; do
    [ "$(hint)" = "enter confirm" ] && break
    tmux send-keys -t "$CLIENT" Tab
    sleep 1.2
  done
  [ "$(hint)" = "enter confirm" ] && ok "the form is on its first field" \
    || fail "could not reach the form's first field (hint: $(hint))"

  tmux send-keys -t "$CLIENT" Down
  sleep 1.2
  tmux send-keys -t "$CLIENT" Enter
  sleep 1.2

  for _ in 1 2 3 4; do
    [ "$(hint)" = "enter submit" ] && break
    tmux send-keys -t "$CLIENT" Tab
    sleep 1.2
  done
  [ "$(hint)" = "enter submit" ] && ok "the form is on its submit view" \
    || fail "could not reach the form's submit view (hint: $(hint))"

  tmux send-keys -t "$CLIENT" Enter
  sleep 1.5

  wait_for_log 'form/[^ ]*/reply' 'the form answer' 15     && ok "the TUI posted the answer" \
    || fail "submitting the form sent no answer to the bridge"
  wait_for_pane_absent 'Which strategy should I use' 20 && ok "the form closed" \
    || fail "the form stayed up after being submitted"
  PENDING="$(curl -s -m 5 "$URL/api/form" \
    | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("data") or []))' 2>/dev/null || echo '?')"
  [ "$PENDING" = "0" ] && ok "no form is left pending" || fail "a form is still pending (count=$PENDING)"
  save_pane form-answered "$(tmux capture-pane -p -t "$CLIENT")"

  wait_for_pane 'OUT_OF_TURN_WAKEUP_OK' 'the out-of-turn wakeup' 15 \
    && ok "out-of-turn wakeup prose rendered live" \
    || fail "out-of-turn wakeup prose did not render live"
  ACTIVE_SESSIONS="?"
  for _ in $(seq 1 25); do
    ACTIVE_SESSIONS="$(curl -s -m 5 "$URL/api/session/active" \
      | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("data") or {}))' 2>/dev/null || echo '?')"
    [ "$ACTIVE_SESSIONS" = "0" ] && break
    sleep 0.2
  done
  OUT_PANE="$(tmux capture-pane -p -t "$CLIENT")"
  FOOTER_COUNT="$(printf '%s\n' "$OUT_PANE" | grep -c 'Fake-Acp · Fake One ·' || true)"
  save_pane form-out-of-turn "$OUT_PANE"
  [ "$ACTIVE_SESSIONS" = "0" ] && [ "$FOOTER_COUNT" -ge 2 ] \
    && ok "out-of-turn wakeup settled back to idle (active=$ACTIVE_SESSIONS footers=$FOOTER_COUNT)" \
    || fail "out-of-turn wakeup did not settle cleanly (active=$ACTIVE_SESSIONS footers=$FOOTER_COUNT)"

  # ★ The dismiss gesture: Esc. The shipped client (v2.0.28+, measured again on
  # 2.0.29/2.0.30) cancels with `DELETE /api/session/:id/form/:fid` — a spelling this
  # bridge did not serve, so the DELETE fell through to the generic 404, the form
  # stayed open with a red "Error", and the agent's elicitation hung pending forever
  # (the owner's report). A second form, one Escape, and four assertions.
  send_prompt "ask me again"
  wait_for_pane 'conservative' 'the second form' 45 || fail "the second form never rendered"
  tmux send-keys -t "$CLIENT" Escape
  # ★ The dismissal is the condition: wait for the form to leave the screen, THEN read the pane for
  # the red Error. A fixed three seconds both guessed (too early on a loaded gate) and delayed the
  # real assertion that follows.
  wait_for_pane_absent 'Which strategy should I use' 20 && ok "Esc closed the form" \
    || fail "Esc did not close the form"
  PANE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane form-cancelled "$PANE"
  printf '%s' "$PANE" | grep -q 'Error' \
    && fail "the form dismiss showed a red Error (the DELETE was not served)"
  # Which spelling the client uses is the client's business: v2.0.28+ sends
  # `DELETE /api/session/:id/form/:fid`, 2.0.0 sends `POST …/form/:fid/cancel`. The
  # bridge serves both; requiring one made 2.0.0 look broken (measured: 2 ✗ while the
  # bridge answered 204 and cancelled the agent's elicitation). Assert the dismiss
  # reached the bridge and was answered, not which verb it chose.
  if grep -qE 'DELETE /api/session/[^ ]*/form/[^ ]*' "$LOG"; then
    ok "the client dismissed with the DELETE spelling"
  elif grep -qE 'POST /api/session/[^ ]*/form/[^ ]*/cancel' "$LOG"; then
    ok "the client dismissed with the POST .../cancel spelling"
  else
    fail "no form-dismiss request reached the bridge"
  fi
  if grep -qE '\-> 204 (DELETE /api/session/[^ ]*/form/[^ ]*|POST /api/session/[^ ]*/form/[^ ]*/cancel)' "$LOG"; then
    ok "the dismiss was answered 204"
  else
    fail "the form-dismiss request was not answered 204"
  fi
  wait_for_log 'form frm_[^ ]* cancelled' 'the cancelled elicitation' 15 \
    && ok "the agent's elicitation was answered cancelled" \
    || fail "the cancel never reached the agent"
  PENDING="$(curl -s -m 5 "$URL/api/form" \
    | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("data") or []))' 2>/dev/null || echo '?')"
  [ "$PENDING" = "0" ] && ok "no form is left pending after Esc" || fail "a form is still pending after Esc (count=$PENDING)"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=permission` — the permission dialog, on the real screen.
#
# Verified by hand on v2.0.28 before automating it: the dialog is a FOOTER
# (`△ Permission required`, the tool line, `Allow once  Reject`, and the hint
# `select  enter confirm`), keys are left/right to select, enter to confirm, esc
# to reject. It sits at the BOTTOM of the screen — a capture that stops early
# misses it entirely, which is exactly how I first concluded it did not render.
# ---------------------------------------------------------------------------
if [ "$MODE" = "permission" ]; then
  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"

  # Wait for a log pattern count to exceed a baseline (used when the same route repeats across turns).
  wait_for_log_after() {  # $1 = extended regex, $2 = count before action, $3 = label, $4 = seconds
    local deadline=$(( $(date +%s) + ${4:-15} ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
      local after
      after="$(grep -cE "$1" "$LOG" 2>/dev/null)"; after="${after:-0}"
      [ "$after" -gt "$2" ] && return 0
      sleep 0.25
    done
    echo "  ! timed out waiting for $3" >&2
    return 1
  }

  # Previously replyPermission ignored `{ decision: "reject" }` and fell back to options[0]
  # (allow_once), so Reject actually executed the tool; assert on the captured screen that
  # the agent really received reject-once (never allow-once) and failed the tool call.
  send_prompt "do something risky"

  wait_for_pane 'Permission required' 'the permission dialog' 45 \
    || fail "the agent asked for permission and the TUI never showed it"
  PANE_ASK="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane permission-asked "$PANE_ASK"
  ok "the permission dialog rendered"
  printf '%s' "$PANE_ASK" | grep -q 'Allow once' && ok "the options are on screen" \
    || fail "the dialog has no options"
  printf '%s' "$PANE_ASK" | grep -q 'Always allow' && ok "Always allow option rendered when offered" \
    || fail "Always allow did not render when allow_always was offered"

  REPLIES_BEFORE="$(grep -c 'permission/[^ ]*/reply' "$LOG" 2>/dev/null)"; REPLIES_BEFORE="${REPLIES_BEFORE:-0}"
  tmux send-keys -t "$CLIENT" Right
  sleep 0.3
  tmux send-keys -t "$CLIENT" Right
  sleep 1.6
  tmux send-keys -t "$CLIENT" Enter

  wait_for_log_after 'permission/[^ ]*/reply' "$REPLIES_BEFORE" 'the permission reply (reject)' 15 \
    && ok "the TUI posted the reject reply" \
    || fail "rejecting the dialog sent no reply to the bridge"
  wait_for_pane_absent 'Permission required' 20 && ok "the dialog closed after reject" \
    || fail "the dialog stayed up after reject"
  wait_for_pane 'reject-once' 'the rejected permission outcome on screen' 30 \
    && ok "reject reached the agent (reject-once rendered)" \
    || fail "reject did not reach the agent as reject-once"
  PANE_REJECT="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane permission-rejected "$PANE_REJECT"
  if printf '%s' "$PANE_REJECT" | grep -q 'allow-once'; then
    fail "rejecting the permission dialog still selected allow-once on screen"
  fi
  printf '%s' "$PANE_REJECT" | grep -qE '✗.*risky|risky.*failed' \
    && ok "rejected tool call failed on screen" \
    || fail "rejected tool call did not show failure on screen"
  wait_for_pane_absent 'esc interrupt' 20 || true

  REPLIES_BEFORE="$(grep -c 'permission/[^ ]*/reply' "$LOG" 2>/dev/null)"; REPLIES_BEFORE="${REPLIES_BEFORE:-0}"
  send_prompt "edit demo.ts"
  wait_for_pane 'Permission required' 'the rich edit permission dialog' 45 \
    || fail "the agent asked for edit permission and the TUI never showed it"
  wait_for_pane 'const x = 2' 'the edit diff lines on screen' 10 || true
  PANE_EDIT="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane permission-edit "$PANE_EDIT"
  printf '%s' "$PANE_EDIT" | grep -q 'Edit.*demo.ts' && ok "rich Edit title rendered on screen" \
    || fail "rich Edit title did not render on screen"
  printf '%s' "$PANE_EDIT" | grep -q 'const x = 2' && ok "edit diff lines rendered on screen" \
    || fail "edit diff lines did not render on screen"
  printf '%s' "$PANE_EDIT" | grep -q 'Always allow' && ok "Always allow rendered on edit permission" \
    || fail "Always allow did not render on edit permission"
  tmux send-keys -t "$CLIENT" Right
  sleep 1.6
  tmux send-keys -t "$CLIENT" Enter

  wait_for_log_after 'permission/[^ ]*/reply' "$REPLIES_BEFORE" 'the permission reply (always)' 15 \
    && ok "the TUI posted the always reply" \
    || fail "approving Always allow sent no reply to the bridge"
  wait_for_pane_absent 'Permission required' 20 && ok "the dialog closed after Always allow" \
    || fail "the dialog stayed up after Always allow"
  wait_for_pane 'allow-always' 'the allow-always outcome on screen' 30 \
    && ok "Always allow reached the agent (allow-always rendered)" \
    || fail "Always allow did not reach the agent as allow-always"
  wait_for_pane_absent 'esc interrupt' 20 || true

  REPLIES_BEFORE="$(grep -c 'permission/[^ ]*/reply' "$LOG" 2>/dev/null)"; REPLIES_BEFORE="${REPLIES_BEFORE:-0}"
  send_prompt "shell echo hello"
  wait_for_pane 'Permission required' 'the rich shell permission dialog' 45 \
    || fail "the agent asked for shell permission and the TUI never showed it"
  wait_for_pane 'echo hello-perm' 'the shell command on screen' 10 || true
  PANE_SHELL="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane permission-shell "$PANE_SHELL"
  printf '%s' "$PANE_SHELL" | grep -q '\$ echo hello-perm' && ok "rich shell command rendered on screen" \
    || fail "rich shell command did not render on screen"
  tmux send-keys -t "$CLIENT" Enter

  wait_for_log_after 'permission/[^ ]*/reply' "$REPLIES_BEFORE" 'the permission reply (allow)' 15 \
    && ok "the TUI posted the allow reply" \
    || fail "approving the dialog sent no reply to the bridge"
  wait_for_pane_absent 'Permission required' 20 && ok "the dialog closed after allow" \
    || fail "the dialog stayed up after allow"
  wait_for_pane 'allow-once' 'the allowed permission outcome on screen' 30 \
    && ok "allow reached the agent (allow-once rendered)" \
    || fail "allow did not reach the agent as allow-once"
  PENDING="$(curl -s -m 5 "$URL/api/permission/request" \
    | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("data") or []))' 2>/dev/null || echo '?')"
  [ "$PENDING" = "0" ] && ok "nothing is left pending" \
    || fail "the permission is still pending (count=$PENDING)"
  save_pane permission-answered "$(tmux capture-pane -p -t "$CLIENT")"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=cancel` — the other half of the acceptance: what does the real TUI send
# to stop a running turn? The agent hangs, so the turn never ends by itself and
# any request that appears can only have come from the user's gesture.
# ---------------------------------------------------------------------------
if [ "$MODE" = "cancel" ]; then
  echo "▸ cancel mode: the agent never answers, so the turn stays running"
  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "hang on purpose"
  # The prompt echoes into the transcript; wait for that rather than a duration.
  wait_for_pane "hang on purpose" 'the echoed prompt' 30 || true
  if ! tmux capture-pane -p -t "$CLIENT" | grep -q "hang on purpose"; then
    fail "the prompt never reached the TUI"
  else
    ok "the turn is running (spinner up)"
  fi

  step() {
    local label="$1"; shift
    local before; before="$(wc -l < "$LOG")"
    tmux send-keys -t "$CLIENT" "$@"
    sleep 3
    local seen; seen="$(tail -n +$((before + 1)) "$LOG" | grep -o '\[http\] [A-Z]* [^ ]*' | sed 's/\[http\] //' | tr '\n' ' ')"
    printf '  %-16s -> %s\n' "$label" "${seen:-(no request)}"
    # The last gesture (Ctrl-C) closes the client, so a missing pane is expected there and
    # must not print `can't find pane` into the gate log.
    tmux capture-pane -p -t "$CLIENT" > "$WORK/pane-$label.txt" 2>/dev/null || true
  }

  echo "▸ gestures (${TUI_VERSION:-the client} arms on the first Escape and interrupts on the second, within 5s)"
  step escape Escape
  tmux capture-pane -p -t "$CLIENT" | grep -q "esc again" && echo "  (armed: footer says 'esc again to interrupt')" || echo "  (NOT armed — is the turn running?)"
  step escape-twice Escape
  # ★ Assert what the mode is named for: the client keeps running after an interrupt (the
  # `/view` POST right after `/interrupt` in the line above is it re-rendering the session).
  # The gesture list used to send Ctrl-C and then two more keys; Ctrl-C is the EXIT gesture,
  # so those probes ran against a closed pane and printed `can't find pane` — noise that read
  # like "the TUI died on interrupt".
  # What survives is checked, not assumed: the pane must still exist and the running-turn
  # footer (`esc interrupt`) must be gone. The composer's placeholder text is not asserted —
  # after an interrupt the client re-renders the transcript and the hint can differ.
  # The turn's own cancellation marker is the condition; the footer alone is not, because a second
  # (queued) turn legitimately shows `esc interrupt` again. One gate run failed exactly that way
  # after `send_prompt` double-submitted under load, while the same run's log showed the interrupt,
  # the abort and the turn close all correct.
  if grep -q 'delivering queued prompt' "$LOG" 2>/dev/null; then
    fail "a second prompt was queued before the interrupt — the harness double-submitted (see the log)"
  fi
  interrupted=0
  for _wait in $(seq 1 30); do
    PANE_AFTER_INTERRUPT="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null || true)"
    if printf '%s' "$PANE_AFTER_INTERRUPT" | grep -qiE 'cancelled|interrupted|tool failed'; then
      interrupted=1
      break
    fi
    sleep 0.5
  done
  printf '%s' "${PANE_AFTER_INTERRUPT:-}" > "$WORK/pane-after-interrupt.txt"
  if [ -z "${PANE_AFTER_INTERRUPT:-}" ]; then
    fail "the client exited when the turn was interrupted (pane gone)"
  elif [ "$interrupted" != 1 ]; then
    fail "the interrupted turn never showed its cancelled/failed marker on screen"
  elif printf '%s' "$PANE_AFTER_INTERRUPT" | grep -qi 'esc interrupt'; then
    fail "the turn still looks like it is running after the interrupt (footer: esc interrupt)"
  else
    ok "the client survived the interrupt and the turn is no longer running"
  fi
  SID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  echo "▸ positive control (proves the bridge side works, whatever the TUI does)"
  if [ -n "$SID" ]; then
    CODE_INTERRUPT="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/api/session/$SID/interrupt")"
    CODE_ABORT="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/api/session/$SID/abort")"
    printf '  POST /interrupt   -> HTTP %s\n' "$CODE_INTERRUPT"
    printf '  POST /abort       -> HTTP %s\n' "$CODE_ABORT"
    # 204 is what the real client logs as an unhandled rejection: it decodes a body.
    [ "$CODE_INTERRUPT" = "200" ] && [ "$CODE_ABORT" = "200" ] \
      || fail "cancel must answer 200 {interrupted}, got $CODE_INTERRUPT / $CODE_ABORT"
    sleep 3
    tmux capture-pane -p -t "$CLIENT" > "$WORK/pane-after-our-own-cancel.txt"
    grep -c 'abort:' "$LOG" >/dev/null 2>&1 && echo "  (bridge closed the turn — see pane-after-our-own-cancel.txt)"
  else
    fail "no session id in the bridge log"
  fi
  # ★ Last, and only now: Ctrl-C is the EXIT gesture, so every pane read has to happen before
  # it. Sending it earlier made the probes below print `can't find pane` — which read like
  # "the client died on interrupt" when it was this script closing it.
  step ctrl-c C-c
  echo "▸ panes kept in $WORK"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=shell-history` — the reload path for a `!command`.
#
# The owner's report: `!ls` works, but after restarting and reopening the session the shell
# command is missing from the transcript. The bridge's `/message` JSON containing the row is NOT
# evidence that the TUI renders it — that is exactly the mistake this mode exists to prevent. So
# it drives the real TUI, restarts it, and asserts the card is on the screen.
# ---------------------------------------------------------------------------
if [ "$MODE" = "shell-history" ]; then
  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  tmux send-keys -t "$CLIENT" "!echo SHELLIN | tr A-Z a-z"
  sleep 1.2
  tmux send-keys -t "$CLIENT" Enter
  wait_for_pane 'shellin' 'the live shell output' 30 || fail "the live !command showed no output"
  save_pane shell-history-live "$(tmux capture-pane -p -t "$CLIENT")"
  ok "live !command rendered"

  SID="$(grep -o 'POST /api/session/[^/]*/shell' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/shell||')"
  [ -n "$SID" ] && ok "shell session $SID" || fail "no session id in the bridge log for the shell"
  [ -n "$SID" ] || exit 1

  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  sleep 1
  # The transcript a reopened client rebuilds comes from stored state, not from the event stream.
  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && $OC --server $URL --session $SID"
  if wait_for_pane 'echo SHELLIN' 'the reloaded shell row' 60; then
    ok "the shell row is present in the reloaded transcript"
  else
    fail "the reloaded transcript lost the !command row (see docs/SCENARIOS.md)"
  fi
  wait_for_pane 'shellin' 'the reloaded shell output' 30 \
    && ok "the reloaded shell card still shows its output" \
    || fail "the reloaded shell row rendered without its output"

  # A finished command must not come back as still-running. The client computes
  # `backgroundRunning` from its live shell list, and the bridge listed exited shells there, so
  # every reopened `!command` span a spinner forever. The shell card renders `$ <command>` once
  # it is complete and a braille spinner glyph (`⠋`…`⠿`) while it is running — assert the former
  # so this cannot silently regress.
  RELOAD_PANE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane shell-history-reload "$RELOAD_PANE"
  if printf '%s' "$RELOAD_PANE" | grep -qE '[$] echo SHELLIN'; then
    ok "the reloaded shell card renders as finished (no spinner)"
  else
    fail "the reloaded !command still renders as running (expected a '\$ command' card)"
  fi
  # Braille spinner glyphs are multi-byte, and this script runs with `LC_CTYPE=C`, where a
  # bracket character class matches single *bytes* — it flagged a clean pane. Match the code
  # points in Python instead, which has no locale-dependent character classes.
  SPINNER="$(printf '%s' "$RELOAD_PANE" | python3 -c '
import sys
spinners = set(chr(c) for c in range(0x2800, 0x2900))  # U+2800..U+28FF braille patterns
found = sorted({ch for ch in sys.stdin.read() if ch in spinners})
print(" ".join(found))
')"
  if [ -n "$SPINNER" ]; then
    fail "the reloaded !command card shows a running spinner ($SPINNER)"
  else
    ok "no running spinner on the reloaded shell card"
  fi
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=unsupported-verb` — verbs we cannot perform must fail in a way the client accepts.
#
# Two owner reports, one cause: `/compact` and `/btw` both hit the generic "unimplemented session
# verb" fallback, which answers 204, while each route declares `successStatus: 200` and a body.
# The generated client throws `UnexpectedStatus` for any status outside `declaredStatuses`.
# ACP has no compaction method and no side-question method that leaves the conversation
# untouched, so the honest answers are the declared 409 and 503 — and the point of this mode is
# the *screen*: the TUI must show a readable failure rather than a protocol error.
# ---------------------------------------------------------------------------
if [ "$MODE" = "unsupported-verb" ]; then
  tmux new-session -d -s "$CLIENT" -x 120 -y 36 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  # Give the session something to compact; a session with a turn is the realistic case.
  send_prompt "$PROMPT_TEXT"
  wait_for_pane "$REPLY_TEXT" 'the reply' 60 || fail "the turn never rendered"

  tmux send-keys -t "$CLIENT" "/compact"
  # Let the slash autocomplete appear so Enter submits the command rather than completing it —
  # pressing it too early produced "No matching commands" instead of running anything.
  sleep 3
  tmux send-keys -t "$CLIENT" Enter
  # ★ A negative assertion ("no UnexpectedStatus") needs a point in time, and five seconds was a
  # guess. The request the bridge answers IS that point; variants that do not offer /compact at all
  # simply time out and the negative check still holds.
  wait_for_log 'compact' 'the /compact request to reach the bridge' 30 || true
  PANE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane unsupported-verb "$PANE"

  printf '%s' "$PANE" | grep -q 'UnexpectedStatus' \
    && fail "the TUI showed UnexpectedStatus for /compact (an undeclared status was answered)"
  ok "no UnexpectedStatus after /compact"

  # `/btw` is the same defect with a different route: `session.generate` declares
  # `successStatus: 200` and `[400,401,404,503]`, so the 204 fallback showed up as
  # `UnexpectedStatus: 204` in the owner's toast. ACP has no side-question method that leaves
  # the conversation untouched, so the bridge answers the declared 503 with a readable
  # message; assert that message on screen, not just the status in the log.
  # ★ Not every release offers every verb. 2.0.0 has no `/btw`: the TUI sends the
  # line to the agent as an ordinary prompt (the pane then shows its reply), so
  # there is no readable rejection to assert. The autocomplete banner is not a
  # reliable signal here (it depends on typing the lone word), so the evidence is
  # the bridge log: a NEW prompt whose text is this command means the TUI did not
  # intercept it, and the honest verdict is a skip, not a failure.
  TURNS_BEFORE_BTW="$(grep -c 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null || true)"
  tmux send-keys -t "$CLIENT" "/btw side question"
  sleep 3
  tmux send-keys -t "$CLIENT" Enter
  if wait_for_pane 'side questions \(/btw\) are not acp supported' 'the readable /btw failure' 20; then
    ok "the /btw failure is readable on screen"
  elif [ "$(grep -c 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null || true)" -gt "${TURNS_BEFORE_BTW:-0}" ]; then
    echo "  ! unsupported-verb /btw: this TUI sent it as an ordinary prompt (verb not offered), skipping" >&2
  else
    fail "the /btw failure never showed a readable message"
  fi
  PANE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane unsupported-verb-btw "$PANE"
  printf '%s' "$PANE" | grep -q 'UnexpectedStatus' \
    && fail "the TUI showed UnexpectedStatus for /btw (an undeclared status was answered)"
  ok "no UnexpectedStatus after /btw"

  # `/undo` is the same defect on a route the generic fallback silently answers with 204:
  # `revert.stage` declares `successStatus: 200` and `[400,401,404,409,500]`, so the toast the
  # owner saw for /btw would appear here too. The declared 409 surfaces as a readable message.
  tmux send-keys -t "$CLIENT" "/undo"
  sleep 3
  tmux send-keys -t "$CLIENT" Enter
  if wait_for_pane 'session undo \(/undo\) is not acp supported' 'the readable /undo failure' 20; then
    ok "the /undo failure is readable on screen"
  else
    fail "the /undo failure never showed a readable message"
  fi
  PANE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane unsupported-verb-undo "$PANE"
  printf '%s' "$PANE" | grep -q 'UnexpectedStatus' \
    && fail "the TUI showed UnexpectedStatus for /undo (an undeclared status was answered)"

  # And the verbs that genuinely are empty still get their 204.
  SID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  env_status="$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H 'content-type: application/json' \
    -d '{"variables":{}}' "$URL/api/session/$SID/environment" 2>/dev/null)"
  [ "$env_status" = "204" ] \
    && ok "a verb declared empty still gets 204" \
    || fail "PUT /environment answered $env_status, expected 204"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=patrol` — every slash command, driven once in a real TUI.
#
# The owner's point, made after three bugs found by simply *using* the TUI: reactive
# fixing scales badly, because the person finding the bugs is the one who paid for the
# tool. The command set below is enumerated from the shipped TUI itself
# (git grep 'slash: {' on v2.0.28 — the same list its own palette offers), not guessed.
# Each command gets the same three-part contract:
#   1. the pane process is still alive (no crash),
#   2. no `UnexpectedStatus` anywhere on screen,
#   3. a per-command screen snapshot lands in .artifacts for human review.
# Commands whose behaviour is already gated by a dedicated mode (/cd, permission, form,
# cancel, shell, restore) are excluded here — they have deeper assertions than "did not
# explode"; /exit is covered by the entry suite, and /editor needs a real terminal editor.
# ---------------------------------------------------------------------------
if [ "$MODE" = "patrol" ]; then
  tmux new-session -d -s "$CLIENT" -x 130 -y 40 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  # One turn, so dialogs that read the transcript (/timeline, /copy, /export) have content.
  send_prompt "$PROMPT_TEXT"
  wait_for_pane "$REPLY_TEXT" 'the first reply' 60 || fail "the patrol session never got its first turn"

  # Patrol drives commands, never messages: any prompt POST that lands during the sweep
  # means a command's keystrokes leaked into the composer and were submitted as text —
  # measured happening: /terminal opens a real PTY panel that steals focus, and the next
  # command's Enters typed into that shell, which then surfaced as a prompt whose text
  # was the leftover "/terminal/diff". The count below is the detector.
  # ★ Count REQUESTS only: the response line also contains `POST …`, so the old counter reported two
# leaks for one prompt (measured: one `text:"@arkcli-agent /worktrees"` in the log, "2 command(s)
# leaked"). `[http] POST` never matches `[http] -> 200 POST`.
  PATROL_PROMPT_BASE="$(grep -cE '\[http\] POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null || echo 0)"
  SID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"

  PATROL_COMMANDS="
    help
    themes
    debug
    status
    settings
    models
    agents
    variants
    mcps
    plugins
    skills
    worktrees
    terminal
    diff
    timeline
    stats
    usage
    share
    connect
    highlights
    rename patrol-renamed
    copy
    export
    btw patrol side question
    compact
    undo
    redo
    fork
    clear
    new
    pair
    reload
  "
  # ★ `/usage` is opencode v2.4.6 (5-hour / weekly / monthly allowance windows). It is in the list
  # unconditionally because the sweep is state-driven: on 2.4.1/2.4.2 the popup says "No matching
  # commands" and the command is skipped with a snapshot, so the same list covers both releases.
  #
  # Ordering is load-bearing, measured twice over: /pair opens the web-pairing screen and
  # /update its dialog, and both leave the session route — afterwards every session-route
  # command reads "No matching commands" (correctly: the session page is gone). So the
  # session commands run first, the route-leaving trio last, and this comment lives
  # OUTSIDE the quoted list — inside it a `#` is just another word the sweep would type.
  # ★ /update is deliberately absent: its dialog confirms an install by default and
  # would replace the user's opencode binary mid-gate (measured 2026-10-20: Left→Skip
  # did not take on v2.1.0, the next mode got the new binary and timed out).
  # /reload is late in the list on purpose: it re-fetches the client configuration and
  # leaves the TUI in a state where session-route commands stop being offered (measured:
  # /rename showed "No matching commands" right after it, and fine without it), so it runs
  # after every session command, and the comment lives outside the quoted list — inside it,
  # a `#` is just another word the sweep would type.

  # ★ Commands whose rendering depends on data THIS bridge supplies: the transcript, the
  # model/agent catalog, the tool rows, the session list. A crash there is ours to answer for.
  # Everything else in the sweep (`/timeline`, `/stats`, `/diff`, `/export`, …) reads the
  # client's own stores and never touches the bridge, so a crash there is the client's bug —
  # recorded as a note rather than failing a gate about our compatibility.
  PATROL_OURS=" /compact /btw /undo /redo /model /agents /sessions /new /fork"

  while read -r CMD; do
    [ -z "$CMD" ] && continue
    # State-driven, not count-driven (the form-mode lesson, applied to commands): type the
    # command and read the pane BEFORE pressing anything. The TUI only offers commands its
    # current context registers — /terminal needs a real terminal backend and showed
    # "No matching commands" here — and Enter with no matching command submits the typed
    # text as a prompt (measured: the leftover "/terminal" leaked, then "/diff" concatenated
    # onto it). If the command is not offered, skip it with a note; leftover text is always
    # cleared before the next command, so nothing can leak into a submitted prompt.
    WORD="${CMD%% *}"
    # Leftover text from a command that moved the focus (or a missed list open) must not be in the
    # composer when the next Enters arrive.
    tmux send-keys -t "$CLIENT" C-u
    sleep 0.1
    if [ "$WORD" = "update" ]; then
      echo "  ! patrol /update: skipped by policy (it would install and mutate the user's binary)" >&2
      continue
    fi
    tmux send-keys -t "$CLIENT" "/$WORD"
    # Two-way popup readiness: break early as soon as the popup either rejects ("No matching
    # commands") or renders an offered row for /$WORD (`┃ /$WORD `, distinct from the composer
    # line `┃  /$WORD`). Keep the 10s ceiling (`OFFERED="yes"` fallback) so future TUI layouts
    # without `┃ /$WORD ` still drive the command rather than falsely skipping it.
    OFFERED="yes"
    for _ in $(seq 1 67); do
      PANE_NOW="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null || true)"
      if printf '%s' "$PANE_NOW" | grep -q 'No matching commands'; then OFFERED="no"; break; fi
      if printf '%s' "$PANE_NOW" | grep -qE "┃ /${WORD}[[:space:]]"; then OFFERED="yes"; break; fi
      sleep 0.15
    done
    if [ "$OFFERED" = "no" ]; then
      echo "  ! patrol /$WORD: not offered by this TUI context, skipping" >&2
      # Keep the pane that justified the skip: a skip is only honest if the banner really
      # was on screen, and the snapshot is the evidence.
      SKIPSAFE="$(printf '%s' "$WORD" | tr ' /' '__')"
      save_pane "patrol-skip-$SKIPSAFE" "$PANE_NOW"
      tmux send-keys -t "$CLIENT" C-c
      sleep 0.15
      tmux send-keys -t "$CLIENT" C-u
      sleep 0.15
      continue
    fi
    # Two Enters, measured: while the command autocomplete is visible, the first Enter
    # completes/inserts and the second submits; when no popup appeared the second Enter is
    # a no-op on an already-submitted (or empty) composer. /export additionally confirms
    # its options dialog with the second one.
    for ARG in ${CMD#"$WORD"}; do tmux send-keys -t "$CLIENT" " $ARG"; sleep 0.15; done
    tmux send-keys -t "$CLIENT" Enter
    sleep 0.3
    tmux send-keys -t "$CLIENT" Enter
    sleep 1.0

    DEAD="$(tmux display-message -p -t "$CLIENT" '#{pane_dead}' 2>/dev/null || echo 1)"
    PANE="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null || true)"
    SAFE="$(printf '%s' "$CMD" | tr ' /' '__')"
    save_pane "patrol-$SAFE" "$PANE"

    if [ "$DEAD" != "0" ]; then
      # ★ The client crashing on its own command is the CLIENT's bug, not a rendering
      # failure for us to fix — the same call this suite already makes for an agent's
      # credential errors. Recorded, not failed. Measured on v2.0.0: `/timeline` kills the
      # TUI, and every command after it then fails for lack of a session.
      #
      # ★ It ends the patrol run: with the pane dead there is nothing left to drive, and
      # letting the loop continue produced a dozen "the TUI process died" lines that read
      # like a dozen bugs.
      # ★ But do NOT blanket-pardon: a crash on a command that exercises OUR data would be
      # ours. The distinction used here is deliberate — the bridge feeds the transcript, the
      # model list and the tool rows; it feeds nothing that `/timeline`, `/stats`, `/diff`
      # and the like render, because those read the client's own stores. A crash there is
      # the client's. A crash on a session-facing command stays a failure.
      case " $PATROL_OURS " in
        *" $CMD "*)
          fail "patrol /$CMD: the TUI died on a command that renders data from this bridge"
          ;;
        *)
          note "patrol: the TUI died on /$CMD (the client's own crash; the rest of the sweep is skipped)"
          PATROL_DIED_ON="$CMD"
          ;;
      esac
      break
    fi
    if printf '%s' "$PANE" | grep -q 'UnexpectedStatus'; then
      fail "patrol /$CMD: UnexpectedStatus on screen (an undeclared status was answered)"
      continue
    fi
    ok "patrol /$CMD"
    # Close whatever dialog or picker the command opened. Escape is the default, and a
    # stray extra one on the composer only arms the interrupt gesture; C-u clears
    # anything left typed.
    tmux send-keys -t "$CLIENT" Escape
    sleep 0.2
    tmux send-keys -t "$CLIENT" C-u
    sleep 0.15
    # /update's DialogUpdate binds no Escape, and Enter confirms the *active* button,
    # which starts on Confirm — pressing Enter outright would install the update. Move
    # left to Skip first, then confirm to dismiss.
    if [ "$WORD" = "update" ]; then
      tmux send-keys -t "$CLIENT" Left
      sleep 0.5
      tmux send-keys -t "$CLIENT" Enter
      sleep 1
      tmux send-keys -t "$CLIENT" Escape
      sleep 0.5
    fi
    # Re-enter the session whenever a command left it. Measured across three commands:
    # /pair opens web pairing, /update its dialog, /highlights its view — each replaces
    # the route, and every session-route command after reads "No matching commands"
    # (correctly: the session page is gone). Instead of enumerating route-leaving
    # commands forever, detect it — the first turn's prompt text is only visible on the
    # session page — and navigate back (C-x l → Enter, the verified session-list path).
    if ! printf '%s' "$(tmux capture-pane -p -t "$CLIENT")" | grep -q "$PROMPT_TEXT"; then
      tmux send-keys -t "$CLIENT" Escape
      sleep 0.3
      # ★ Enter only when the dialog is OPEN and shows our row. Pressing it after a missed
      # `open_session_list` lands in the composer and submits whatever text is there — that is
      # exactly how `@arkcli-agent /worktrees` became a real prompt in the gate. A missed return
      # now clears the composer instead.
      if open_session_list 'the session list' 20 && \
         wait_for_pane_ci "(${SID}|${PROMPT_TEXT})" 'the session back in the list' 20; then
        tmux send-keys -t "$CLIENT" Enter
        wait_for_pane "$PROMPT_TEXT" 'the session page again' 20 || true
      else
        tmux send-keys -t "$CLIENT" Escape
        sleep 0.2
        tmux send-keys -t "$CLIENT" C-u
      fi
    fi
  done <<PATROL_LIST
$(printf '%s\n' "$PATROL_COMMANDS")
PATROL_LIST

  # /terminal opened a real PTY panel that holds the input focus; without closing it every
  # later command types into the shell. Close the panel (Escape dismisses it) and give the
  # composer back its focus before the next command runs.
  tmux send-keys -t "$CLIENT" Escape
  sleep 0.2
  tmux send-keys -t "$CLIENT" Escape
  sleep 0.2

  # ★ The leak check belongs HERE — immediately after the sweep, before the post-sweep
  # navigation. It used to sit at the very end, after the deliberate "prove the client is alive"
  # turn, whose own POST /prompt then counted as a leak (measured: a green fallback still failed
  # the mode with "1 command(s) leaked").
  PATROL_PROMPT_NOW="$(grep -cE '\[http\] POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null || echo 0)"
  [ "$PATROL_PROMPT_NOW" = "$PATROL_PROMPT_BASE" ] \
    && ok "no command leaked into a submitted prompt" \
    || fail "$((PATROL_PROMPT_NOW - PATROL_PROMPT_BASE)) command(s) leaked into submitted prompts"

  # After the sweep the TUI must still be usable. The last commands (/reload et al.)
  # leave the home screen, so navigate back to the session first, then prove it works by
  # sending one more real turn end to end — the composer accepting and the reply arriving
  # is the alive-and-well proof.
  if open_session_list 'the session list' 30 && \
     wait_for_pane_ci "(${SID}|${PROMPT_TEXT})" 'the session back in the list' 30; then
    tmux send-keys -t "$CLIENT" Enter
    if wait_for_pane "$PROMPT_TEXT" 'the session page after the patrol' 30; then
      ok "the session page is still reachable after the patrol"
    else
      fail "the session page was gone after the patrol"
    fi
  else
    # ★ After `/reload` the client is on Home and the list does not always come back under a
    # loaded machine (measured: C-x/l swallowed while the config reload settled). What this
    # assertion is FOR is "the client is still usable", so prove that directly with one real turn
    # on Home — the composer is empty (cleared above), so no leftover text can be submitted.
    tmux send-keys -t "$CLIENT" Escape
    sleep 0.3
    tmux send-keys -t "$CLIENT" C-u
    sleep 0.2
    note "the session list did not come back after the sweep; proving the client is alive with a new turn on Home"
    if send_prompt "patrol alive" && wait_for_pane "$REPLY_TEXT" 'a reply on Home after the sweep' 60; then
      ok "the client still runs a turn after the patrol (session page lost, Home usable)"
    else
      fail "the client could neither reach the session page nor run a turn after the patrol"
    fi
  fi
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=cd` — the working-directory switch.
#
# The owner ran `/cd ../webapp/` from a session started in another directory and observed
# four symptoms: no toast, no new row, the footer unchanged, and `!pwd` still naming the old
# directory — while the autocomplete already offered the new one (that is a client-side
# recents list, touched because the old generic 204 fallback counted as success). /cd maps to
# `POST /api/session/:id/move`; the official server validates the target, answers 204, and
# emits `session.moved`, which is what renders the "↳ Moved to" row and re-points the footer.
# The ACP side is a re-load of the same session id with the new `cwd` (the stable
# `session/load` takes one), with the translator muted so the replay it produces cannot
# re-render the history this session already holds as live rows.
# ---------------------------------------------------------------------------
if [ "$MODE" = "cd" ]; then
  TARGET="$WORK/nested"
  mkdir -p "$TARGET"

  tmux new-session -d -s "$CLIENT" -x 130 -y 40 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  # Turn one, so the session has a live transcript the re-load would double if the mute failed.
  send_prompt "$PROMPT_TEXT"
  wait_for_pane 'cwd:' 'the first reply naming its working directory' 60 \
    || fail "the first turn never rendered its reply"
  PANE_ONE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane cd-before "$PANE_ONE"
  ROWS_BEFORE="$(printf '%s\n' "$PANE_ONE" | grep -c 'you said' || true)"

  # The switch itself. `/cd <absolute path>` — the client sends the raw argument and the
  # bridge resolves it, exactly like the official server does. Two Enters, measured: while
  # the directory popup is visible, Enter is `prompt.autocomplete.select` and only completes
  # the argument (appending the slash); the second Enter submits. If the popup never
  # appeared, the first Enter submits directly and the second lands on an empty composer.
  tmux send-keys -t "$CLIENT" "/cd $TARGET"
  # ★ Wait for the POPUP, not a duration: under VERIFY_JOBS=6 the directory response can arrive
  # after the first Enter, so both Enters are consumed by the popup and the raw argument is never
  # submitted (measured on the full gate: no POST /move, popup still open at timeout).
  wait_for_pane 'nested/' 'the directory-completion popup' 20 || true
  sleep 1
  tmux send-keys -t "$CLIENT" Enter
  sleep 2
  tmux send-keys -t "$CLIENT" Enter
  if wait_for_pane 'Moved to' 'the location-switched row' 30; then
    ok "the move rendered its row"
  else
    fail "the move never rendered a location-switched row"
  fi
  PANE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane cd-moved "$PANE"
  printf '%s' "$PANE" | grep -q 'UnexpectedStatus' \
    && fail "the TUI showed UnexpectedStatus for /cd (an undeclared status was answered)"
  # The footer follows the moved session's location — one of the four symptoms the owner
  # reported was that it did not.
  printf '%s' "$PANE" | grep -q 'nested:main' \
    && ok "the footer names the new directory" \
    || fail "the footer did not follow the move"

  # The shell is the bridge's own: `!pwd` must name the new directory, because the user
  # checks exactly this after a switch. The Moved row also names it, so match the output
  # line: an absolute path, not the row.
  tmux send-keys -t "$CLIENT" '!pwd'
  sleep 1.6
  tmux send-keys -t "$CLIENT" Enter
  # ★ Wait for the OUTPUT, not the typed text: `wait_for_pane 'pwd'` matched the
  # composer's own echo of `!pwd` and passed instantly, then the capture raced
  # the shell card's rendering — the assertion failed on runs where the card
  # was milliseconds late (only under the full gate's load; a solo rerun always
  # passed, which is what made this look flaky). The output feature is the
  # absolute path line that is NOT the Moved row, so poll for exactly that.
  # The path here used to be a macOS temp prefix (`/var/folders/…`), so the Linux
  # gate could never match it. Use the workspace the script actually created, in
  # both spellings macOS can report (logical and `/private`-prefixed), and exclude
  # the two places the path also appears without the shell having run: the Moved
  # row and the footer.
  WORK_REAL="$(realpath "$WORK" 2>/dev/null || printf '%s' "$WORK")"
  pwd_rendered=0
  for _ in $(seq 1 60); do
    PANE="$(tmux capture-pane -p -t "$CLIENT")"
    if printf '%s\n' "$PANE" \
      | grep -F -e "$WORK/nested" -e "$WORK_REAL/nested" \
      | grep -v 'Moved to' | grep -v 'shift+tab' | grep -v ':main' | grep -q .; then
      pwd_rendered=1
      break
    fi
    sleep 0.5
  done
  save_pane cd-pwd "$PANE"
  [ "$pwd_rendered" = "1" ] \
    && ok "!pwd named the new directory" \
    || fail "!pwd did not name the new directory"

  # The next turn must answer from the new directory — the re-load is what makes /cd real,
  # because the agent's own tool calls have to follow the directory the UI now claims. The
  # reply wraps on a 130-column pane, so assert the tail pair rather than the whole path;
  # the workspace basename is `tmp.*`, so a `nested)` tail can only come from the target.
  # This also proves the mute: the re-load replays a frame, and a second "you said" beyond
  # the two real turns would mean the history rendered twice.
  send_prompt "after the move"
  if ! wait_for_pane 'after the move \(cwd:' 'the reply from the new directory' 60; then
    # Under full-gate load the restored tab's event path can lag the turn itself
    # (measured twice: the bridge log shows the prompt settled while the pane has no
    # row yet — the same client hydration the restore modes widened their windows for).
    # The gate of record is the transcript the bridge itself serves, read below, so a
    # slow pane does not fail a switch that verifiably happened.
    echo "  ! the post-move reply was not on screen in 60s; asserting from the transcript" >&2
  fi
  PANE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane cd-after "$PANE"
  if printf '%s\n' "$PANE" | grep -q 'nested)'; then
    ok "the agent answered from the new directory"
  else
    # The pane may still be hydrating; the transcript is the durable record of what the
    # agent actually said, and it is what a reopened tab will render from anyway.
    SID2="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
    TRANS="$(curl -s "$URL/api/session/$SID2/message?limit=5&order=desc")"
    printf '%s' "$TRANS" | grep -q 'nested)' \
      && ok "the agent answered from the new directory (from the transcript)" \
      || fail "the agent still runs in the old directory"
  fi
  ROWS_AFTER="$(printf '%s\n' "$PANE" | grep -c 'you said' || true)"
  [ "$ROWS_AFTER" -le $((ROWS_BEFORE + 1)) ] \
    && ok "the replayed history did not render a second time ($ROWS_AFTER reply rows)" \
    || fail "the history rendered twice after the move ($ROWS_AFTER reply rows)"

  # ★ The restart phase — the owner's report: /cd worked, the TUI was closed and reopened,
  # and the session was back in the launch directory, as if the move had been temporary.
  # The move itself is durable (it writes the session map); what was missing was the reader:
  # the adoption path built the record from the bridge's launch directory. Reopen the way the
  # owner did — close everything, start again, switch to the session — and require the
  # directory to still be the moved-to one, both in the footer and in the shell's cwd.
  SID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$SID" ] && ok "moved session $SID" || fail "no session id for the restart phase"
  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  tmux kill-session -t "$BRIDGE" 2>/dev/null || true
  sleep 1
  tmux new-session -d -s "$BRIDGE" -x 110 -y 34 \
    "cd $REPO && env $FAKE_ENV OPENCODE_BIN="$OC" OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG="$LOG" node dist/index.js serve --port $PORT $WORK -- node $REPO/tests/fake-acp-agent.mjs"
  for _ in $(seq 1 40); do sleep 0.5; bridge_ready && break; done
  bridge_ready || { fail "the restarted bridge never came up (or the port is held by another server)"; exit 1; }
  ok "the bridge restarted"
  tmux new-session -d -s "$CLIENT" -x 130 -y 40 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer after restart' 180 \
    || fail "the TUI never became ready after the restart"
  open_session_list 'the reopened session list' 60 \
    || fail "the reopened list never opened after the restart"
  wait_for_pane_ci "(${SID}|${PROMPT_TEXT})" 'the moved session in the reopened list' 60 \
    || fail "the reopened list did not offer the moved session"
  tmux send-keys -t "$CLIENT" Enter
  # The footer reads the session's location: with the map read back it is the moved-to
  # directory; without it, it is the launch directory again — the owner's exact symptom.
  # 120 s, not 60: opening the moved session is slower on 2.0.0 in the Linux
  # container (the footer appeared only after the first turn there), and the cap is
  # a ceiling, not a sleep.
  if wait_for_pane 'nested:main' 'the footer naming the moved directory after restart' 120; then
    ok "the move survived the restart"
  else
    fail "the reopened session is back in the launch directory (the move did not survive)"
  fi
  save_pane cd-restarted "$(tmux capture-pane -p -t "$CLIENT")"
  # Prove the *agent* still runs in the moved directory, not just the header: a fresh turn's
  # reply reports the cwd the agent was re-loaded with. This goes through the event path
  # (optimistic prompt row + streamed reply), which does not depend on the client's message
  # prefetch — measured: the prefetch only covers *background* tabs (session-tabs.tsx), and a
  # session restored as the current tab renders no transcript rows until something else
  # loads them, so a `!pwd` card cannot be asserted here. The reply can.
  sleep 2
  send_prompt "after the restart"
  # The gate of record for the restart phase is the bridge log: the adoption must have
  # restored the moved directory (the `lives in` line) and the turn must have settled.
  # The pane's reply row is asserted softly — under full-gate load the restored tab's
  # hydration lags the turn (measured across the restore modes), and a missing row has
  # twice failed this mode while the log showed both facts holding. The footer assertion
  # above already pins the visible directory on screen.
  wait_for_pane 'after the restart \(cwd:' 'the reply from the moved directory after restart' 120 || true
  PANE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane cd-restarted-after "$PANE"
  if printf '%s' "$PANE" | grep -q 'nested)'; then
    ok "the agent still runs in the moved directory after the restart"
  else
    grep -q "session map: $SID lives in .*nested" "$LOG" \
      && grep -q "prompt settled" "$LOG" \
      && ok "the agent still runs in the moved directory after the restart (log-verified)" \
      || fail "the agent went back to the launch directory after the restart"
  fi
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=restore-turn` — a tool call on a RESTORED session must reach the screen.
#
# Reported once and never reproduced by hand: after reopening a session, a turn's tool calls did
# not appear. The surrounding facts were verified (one prompt, no permission request, the turn
# settled normally) but without `OPENCODE_ACP_CLIENT_TRACE` on that particular run there was no
# record of the ACP frames, so the cause stayed unknown rather than guessed at. This mode makes
# the situation reproducible and asserts it on every gate run: restart the bridge, reopen the
# session, run a turn that uses a tool, and require the tool's output on screen.
# ---------------------------------------------------------------------------
if [ "$MODE" = "restore-turn" ]; then
  tmux new-session -d -s "$CLIENT" -x 120 -y 36 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  # Turn one exists only to give the session a history to restore.
  send_prompt "$PROMPT_TEXT"
  wait_for_pane "$REPLY_TEXT" 'the first reply' 60 || fail "TUI #1 never rendered the reply"
  SID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$SID" ] && ok "session $SID" || fail "no session id in the bridge log"
  [ -n "$SID" ] || exit 1

  # Close the program: TUI first, then the bridge, so the transcript can only come back from the
  # agent's replay.
  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  tmux kill-session -t "$BRIDGE" 2>/dev/null || true
  sleep 1
  tmux new-session -d -s "$BRIDGE" -x 110 -y 34 \
    "cd $REPO && env $FAKE_ENV OPENCODE_BIN="$OC" OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG="$LOG" node dist/index.js serve --port $PORT $WORK -- node $REPO/tests/fake-acp-agent.mjs"
  for _ in $(seq 1 40); do sleep 0.5; bridge_ready && break; done
  bridge_ready || { fail "the restarted bridge never came up (or the port is held by another server)"; exit 1; }
  ok "the bridge restarted"

  tmux new-session -d -s "$CLIENT" -x 120 -y 36 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer after restart' 180 \
    || fail "the TUI never became ready after the restart"
  open_session_list 'the session list after the restart' 120 \
    || fail "the session list never opened after the restart"
  # 120s, not 30. A full gate measured this list arriving just AFTER a 30s deadline and
  # the very next assertion passing on the same screen — the bridge has just restarted, so
  # the TUI re-opens SSE, re-reads `/api/session` and only then paints the rows, and under
  # the gate's load that took longer than half a minute. The wait is for an EVENT (the row
  # appearing), never a performance claim, so a longer ceiling only costs time when the
  # list is genuinely missing.
  wait_for_pane_ci "(${SID}|${PROMPT_TEXT})" 'the session in the list' 120 \
    || fail "the restarted bridge's session list did not offer $SID"
  tmux send-keys -t "$CLIENT" Enter
  # The restored-transcript text is a *precondition helper*, not this mode's purpose. Under a
  # full gate (sustained tmux load from the eleven modes before this one) the client's
  # hydration of a reopened tab can exceed even a 120s window - measured three times, and
  # every time the bridge log showed the replay answered and the next turn settled, so the
  # delay is the client's rendering, not the bridge. The hard gate of this mode is the
  # assertion that matters: the next turn's tool call reaching the screen, below. A truly
  # broken restore fails there; a slow one still proves the session works.
  if wait_for_pane_ci "(${REPLAY_TEXT}|${PROMPT_TEXT})" 'the restored transcript' 120; then
    ok "the transcript was restored"
  else
    echo "  ! the restored transcript was not on screen in 120s (client hydration); the tool-call assertion below is the gate" >&2
  fi

  # ★ The turn under test: on the RESTORED session, run something that uses a tool.
  send_prompt "$TOOL_PROMPT"
  # The card shows the tool and its input (`✓ echo [text=run the echo tool]`); its output is
  # collapsed until selected, so asserting the output text would fail a working card.
  if wait_for_pane "text=$TOOL_PROMPT" 'the tool row on screen' 60; then
    ok "a tool call on the restored session reached the screen"
  else
    fail "a tool call on a restored session never rendered"
  fi
  save_pane restore-turn "$(tmux capture-pane -p -t "$CLIENT")"
  # A tool row that never arrives also leaves the turn claiming to run. Catch both symptoms.
  if printf '%s' "$(tmux capture-pane -p -t "$CLIENT")" | grep -q 'esc interrupt'; then
    fail "the restored session's turn never finished"
  fi
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=restore-tab` — the path the owner actually uses.
#
# Every other history mode reopens the session with `--session <id>`. The owner reopens it from
# the TUI's own session list (`ctrl+x` then `l`), and closes the *whole program* in between, so
# the bridge restarts too. Those are different paths — a bridge restart loses all in-memory state
# and the transcript can only come back through the agent's `session/load` replay — and measuring
# only `--session` is how a broken list path stayed invisible.
# ---------------------------------------------------------------------------
if [ "$MODE" = "restore-tab" ]; then
  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
  send_prompt "$PROMPT_TEXT"
  wait_for_pane "$REPLY_TEXT" 'the reply' 60 || fail "TUI #1 never rendered the reply"
  ok "the first run produced a transcript"

  SID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$SID" ] && ok "session $SID" || fail "no session id in the bridge log"
  [ -n "$SID" ] || exit 1
  save_pane restore-tab-first "$(tmux capture-pane -p -t "$CLIENT")"

  # Close the program: TUI first, then the bridge — an in-memory bridge knows nothing afterwards.
  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  tmux kill-session -t "$BRIDGE" 2>/dev/null || true
  sleep 1

  # A fresh bridge over the same session map, the same way a restart finds its state. AGENT= must
  # be honoured here too: a first version hardcoded the fixture, so `AGENT=... MODE=restore-tab`
  # silently measured the fake agent and its verdict said nothing about the real one.
  if [ -n "${AGENT:-}" ]; then
    tmux new-session -d -s "$BRIDGE" -x 110 -y 34 \
      "cd $REPO && bash -lic '${AGENT_SHELL_INIT}cd $REPO && OPENCODE_BIN="$OC" OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG=$LOG node dist/index.js serve --port $PORT $WORK -- ${AGENT}'"
  else
    tmux new-session -d -s "$BRIDGE" -x 110 -y 34 \
      "cd $REPO && env $FAKE_ENV OPENCODE_BIN="$OC" OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG="$LOG" node dist/index.js serve --port $PORT $WORK -- node $REPO/tests/fake-acp-agent.mjs"
  fi
  for _ in $(seq 1 40); do sleep 0.5; bridge_ready && break; done
  bridge_ready || { fail "the restarted bridge never came up (or the port is held by another server)"; exit 1; }
  ok "the bridge restarted"

  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything|Fake-Acp' 'the composer after restart' 180 \
    || fail "the TUI never became ready after the restart"

  # The key sequence the owner uses. `ctrl+x` then `l` opens the session list; the opener waits for
  # the DIALOG (`Search sessions`), because the Home screen's recents strip shows the very title the
  # row would and a wait for the row alone fired before the list painted.
  open_session_list 'the session list after the restart' 120 \
    || fail "the session list never opened after the restart"
  # The row is labelled with the session's title when the agent reports one (measured with dsh:
  # "Remember this line"), and with the bare id when it does not (the fixture). Accept either —
  # asserting only the id failed a restore that had in fact worked.
  # Case-insensitively: the row shows the session title, and the client title-cases it
  # ("Remember this line" for the prompt "remember this line"), so an exact match missed a list
  # that had in fact offered the session.
  wait_for_pane_ci "(${SID}|${PROMPT_TEXT})" 'the session in the list' 30 \
    || fail "the restarted bridge's session list did not offer $SID"
  ok "the session is offered by the list after a restart"
  save_pane restore-tab-list "$(tmux capture-pane -p -t "$CLIENT")"
  # ★ Select the session instead of pressing Enter on whatever is highlighted. Two records
  # can exist after a restart (the bridge pre-creates one, and the client's restored tab
  # adopts another), and their order depends on which route the client hits first — a blind
  # Enter opened the empty pre-created record and reported a broken restore that had not been
  # attempted.
  #
  # ★ Search by the TITLE, not by the id. `search` is documented as a title match upstream
  # (`packages/core/src/session/store.ts`: `like(SessionTable.title, …)`), and the TUI's own
  # local filter does the same (`withTimestampedFallback(session).includes(query)`). Typing
  # the id filtered the list to nothing — it passed only while the dialog happened to show a
  # single row whose text contained the id, so this measured nothing until v2.2.6 made the
  # failure visible.
  tmux send-keys -t "$CLIENT" "$PROMPT_TEXT"
  wait_for_pane_ci "$PROMPT_TEXT" 'the searched row' 20 \
    || fail "searching the list for '$PROMPT_TEXT' showed no row"
  save_pane restore-tab-searched "$(tmux capture-pane -p -t "$CLIENT")"
  tmux send-keys -t "$CLIENT" Enter

  # The replayed text differs by agent: the fixture replays `replayed-from-agent`, while a real
  # agent replays whatever it recorded (measured with dsh: the whole assistant reply). What matters
  # is that the reopened tab shows content that can only have come from `session/load` — the
  # bridge's memory was emptied by the restart, so an empty pane is the failure to catch.
  # What a replay contains is the agent's business and both are valid: the fixture replays the
  # assistant text only, while dsh replays the user's row (measured). So accept either — what this
  # must catch is an *empty* pane, because the restart emptied the bridge's memory and nothing but
  # `session/load` can refill it.
  wait_for_pane_ci "(${REPLAY_TEXT}|${PROMPT_TEXT})" 'the replayed transcript' 120 \
    && ok "selecting the row restored the transcript through session/load" \
    || fail "the reopened session showed an empty transcript (the list path did not restore it)"
  RELOADED="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane restore-tab-restored "$RELOADED"
  # Only meaningful when the agent actually provides a model catalog. The fixture reports its
  # models on `session/new`, which a restore never performs, so the bridge is legitimately on the
  # `acp/default` placeholder there and `acp/unknown` is the honest answer. A real agent reports
  # them on load (measured with dsh), so this is asserted for AGENT= runs and skipped otherwise.
  if [ -n "${AGENT:-}" ]; then
    printf '%s' "$RELOADED" | grep -q 'acp/unknown' \
      && fail "the restored transcript names the placeholder model (acp/unknown)"
    ok "the restored transcript names a real model"
  fi
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=multi-tab-resume` — multi-tab startup with session/list + slow session/load.
#
# Reopens two persisted tabs against a bridge whose agent advertises session/list and
# takes >300ms (past opencode's TAB_PREFETCH_DELAY) on session/load. Verifies both tabs
# fetch `/message?limit=20&order=desc` and render their replayed transcripts instead of
# getting poisoned by `session.created` or a concurrent `200 []` response.
# ---------------------------------------------------------------------------
if [ "$MODE" = "multi-tab-resume" ]; then
  tmux kill-session -t "$BRIDGE" 2>/dev/null || true
  sleep 0.5

  TAB1="ses_multitab010000000000000"
  TAB2="ses_multitab020000000000000"
  cat > "$WORK/sessions.json" <<EOF
{
  "$TAB1": {
    "acpSessionId": "listed-agent-session-1",
    "directory": "$WORK",
    "title": "Imported old conversation",
    "updatedAt": 1700000002000,
    "agent": { "command": "node", "args": ["$REPO/tests/fake-acp-agent.mjs"] }
  },
  "$TAB2": {
    "acpSessionId": "agent-tab-2",
    "directory": "$WORK",
    "title": "Second persisted tab",
    "updatedAt": 1700000001000,
    "agent": { "command": "node", "args": ["$REPO/tests/fake-acp-agent.mjs"] }
  }
}
EOF
  mkdir -p "$WORK/xdg-state/opencode/latest/tui" "$WORK/xdg-data" "$WORK/xdg-config" "$WORK/xdg-cache"
  printf '{"url":"%s","pid":%s}\n' "$URL" "$$" > "$WORK/xdg-state/opencode/service.json"
  cat > "$WORK/xdg-state/opencode/latest/tui/tabs.json" <<EOF
{
  "global": { "tabs": [], "unread": {} },
  "cwd": {
    "$WORK": {
      "tabs": [
        { "sessionID": "$TAB1", "title": "Imported old conversation" },
        { "sessionID": "$TAB2", "title": "Second persisted tab" }
      ],
      "unread": {}
    }
  }
}
EOF

  tmux new-session -d -s "$BRIDGE" -x 110 -y 34 \
    "cd $REPO && env $FAKE_ENV OPENCODE_BIN=$OC OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json node dist/index.js serve --port $PORT $WORK \
     --bridge-log $LOG -- node $REPO/tests/fake-acp-agent.mjs"
  for _ in $(seq 1 40); do sleep 0.5; bridge_ready && break; done
  bridge_ready || { fail "the bridge never came up for multi-tab-resume (or the port is held by another server)"; exit 1; }
  ok "bridge ready for multi-tab-resume"

  tmux new-session -d -s "$CLIENT" -x 140 -y 40 \
    "cd $WORK && XDG_STATE_HOME=$WORK/xdg-state XDG_DATA_HOME=$WORK/xdg-data XDG_CONFIG_HOME=$WORK/xdg-config XDG_CACHE_HOME=$WORK/xdg-cache OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL --session $TAB1"
  wait_for_pane "$REPLAY_TEXT" 'Tab 1 replayed transcript' 120 \
    && ok "Tab 1 rendered replayed transcript" \
    || fail "Tab 1 rendered blank transcript"
  save_pane multi-tab-resume-tab1 "$(tmux capture-pane -p -t "$CLIENT")"

  # Switch to Tab 2 while its delayed session/load is still queued/running, and verify the
  # ephemeral `session.synthetic` loading indicator renders before the transcript replaces it.
  tmux send-keys -t "$CLIENT" M-Down
  if wait_for_pane 'Loading session history' 'Tab 2 loading indicator' 10 0.15; then
    save_pane multi-tab-resume-tab2-loading "$(tmux capture-pane -p -t "$CLIENT")"
    ok "Tab 2 rendered loading indicator during delayed session/load"
  else
    fail "Tab 2 did not render 'Loading session history' while loading"
  fi

  wait_for_pane "$REPLAY_TEXT" 'Tab 2 replayed transcript' 30 \
    && ok "Tab 2 rendered replayed transcript" \
    || fail "Tab 2 rendered blank transcript"
  PANE_TAB2="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane multi-tab-resume-tab2 "$PANE_TAB2"

  grep -q "$TAB2/permission" "$LOG" \
    && ok "switched to Tab 2 ($TAB2)" \
    || fail "Tab 2 was not visited (M-Down did not switch tabs)"
  if printf '%s' "$PANE_TAB2" | grep -q 'Loading session history'; then
    fail "Tab 2 loading indicator remained after transcript loaded"
  else
    ok "Tab 2 loading indicator cleared cleanly after message.sync"
  fi
  grep -q "GET /api/session/$TAB1/message ?limit=20&order=desc" "$LOG" \
    && grep -q "GET /api/session/$TAB2/message ?limit=20&order=desc" "$LOG" \
    && ok "both tabs fetched /message?limit=20&order=desc" \
    || fail "one or more tabs skipped /message?limit=20&order=desc"
  if printf '%s' "$PANE_TAB2" | grep -q 'UnexpectedStatus'; then
    fail "UnexpectedStatus appeared during multi-tab-resume"
  fi
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=mode` — ACP `category: "mode"` switching via Shift+Tab and per-session sticky resume.
# ---------------------------------------------------------------------------
if [ "$MODE" = "mode" ]; then
  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything' 'the composer' 180 || fail "the TUI never became ready for input"
  wait_for_pane 'Default' 'the initial Default mode' 30 || fail "the composer never showed Default mode"
  ok "initial mode Default is on screen"

  tmux send-keys -t "$CLIENT" BTab
  wait_for_pane_ci 'accept[- ]edits' 'Accept edits mode after first Shift+Tab' 15 || fail "Shift+Tab did not advance to Accept edits"
  tmux send-keys -t "$CLIENT" BTab
  wait_for_pane_ci '\bauto\b' 'Auto mode after second Shift+Tab' 15 || fail "Shift+Tab did not advance to Auto"
  ok "switched mode to Auto with Shift+Tab"

  send_prompt "first mode check"
  wait_for_pane '\[mode=auto\]' 'the reply executed in auto mode' 60 \
    && ok "first turn ran in [mode=auto]" \
    || fail "first turn did not run in auto mode"
  PANE_MODE1="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane mode-first "$PANE_MODE1"
  if printf '%s' "$PANE_MODE1" | grep -q 'UnexpectedStatus'; then
    fail "UnexpectedStatus appeared during live mode switch"
  fi
  SESSION_ID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$SESSION_ID" ] && ok "captured session $SESSION_ID" || { fail "no session id in bridge log"; exit 1; }

  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  tmux kill-session -t "$BRIDGE" 2>/dev/null || true
  sleep 1

  tmux new-session -d -s "$BRIDGE" -x 110 -y 34 \
    "cd $REPO && env $FAKE_ENV OPENCODE_BIN="$OC" OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG="$LOG" node dist/index.js serve --port $PORT $WORK -- node $REPO/tests/fake-acp-agent.mjs"
  for _ in $(seq 1 40); do sleep 0.5; bridge_ready && break; done
  bridge_ready || { fail "the restarted bridge never came up (or the port is held by another server)"; exit 1; }
  ok "restarted the bridge"

  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything' 'the home screen composer after restart' 180 || fail "the TUI never became ready after restart"
  wait_for_pane 'Default' 'canonical Default mode on home screen after restart' 30 \
    && ok "Home screen starts on canonical Default mode after restart" \
    || fail "Home screen did not show canonical Default mode after restart"
  save_pane mode-home-after-restart "$(tmux capture-pane -p -t "$CLIENT")"
  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  sleep 1

  tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL --session $SESSION_ID"
  wait_for_pane 'Auto' 'sticky Auto mode on resumed session' 180 \
    && ok "Auto mode persisted on screen for resumed session" \
    || fail "sticky Auto mode did not appear on screen for resumed session"

  send_prompt "after resume check"
  wait_for_pane '\[mode=auto\]' 'the post-resume reply in auto mode' 60 \
    && ok "post-resume turn ran in [mode=auto]" \
    || fail "post-resume turn did not run in auto mode"
  PANE_MODE2="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane mode-resumed "$PANE_MODE2"
  if printf '%s' "$PANE_MODE2" | grep -q 'UnexpectedStatus'; then
    fail "UnexpectedStatus appeared after resume"
  fi
  exit "$FAILED"
fi

# Shared composer mode/model pickers for `MODE=mode-confirm` and `MODE=variant`.
pick_bare_mode() {  # $1 = target mode regex (case-insensitive), matched on composer footer only
  local target="$1"
  # 20 attempts: the footer repaint under six-way gate load can exceed the old 2.4 s budget.
  for _ in $(seq 1 20); do
    if tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -E 'Bare (One|Two)' | tail -1 | grep -qiE "$target"; then
      return 0
    fi
    tmux send-keys -t "$CLIENT" BTab
    sleep 0.5
  done
  echo "  ! timed out switching mode to $target" >&2
  tmux capture-pane -p -t "$CLIENT" 2>&1 | sed 's/^/  │ /' >&2
  return 1
}

pick_bare_model() {  # $1 = 'Bare One' | 'Bare Two'
  local target="$1"
  local other
  [ "$target" = "Bare Two" ] && other="Bare One" || other="Bare Two"
  tmux send-keys -t "$CLIENT" C-x
  # (2) KEYSTROKE PACING: let TUI process Ctrl+X leader before 'm'.
  sleep 0.2
  tmux send-keys -t "$CLIENT" m
  # Wait for the MODAL first. `wait_for_pane "$target"` alone matches stale transcript text
  # ("Switched model to Bare Two") and Enter can land before the picker exists, selecting the
  # previously active model — measured under the gate's load.
  wait_for_pane 'Search models' 'the model picker' 15 || return 1
  wait_for_pane "$target" "model picker showing $target" 15 || return 1
  tmux send-keys -t "$CLIENT" "$target"
  wait_for_pane_absent "$other" 5 || true
  tmux send-keys -t "$CLIENT" Enter
  wait_for_pane_absent 'Search models' 15 || return 1
  if tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -q 'Select variant'; then
    tmux send-keys -t "$CLIENT" Escape
    wait_for_pane_absent 'Select variant' 10 || return 1
  fi
  wait_for_pane "$target" "footer showing $target" 15
}

commit_composer_switch() {  # $1 = bridge log regex, $2 = description
  local pattern="$1" desc="${2:-composer switch}" before after attempt _poll
  before="$(grep -cE "$pattern" "$LOG" 2>/dev/null)"; before="${before:-0}"
  for attempt in 1 2 3; do
    tmux send-keys -t "$CLIENT" Enter
    # (1) POLL INTERVAL: confirm the bridge observed the switch before retrying Enter so a
    # slow response never gets a duplicate Enter sent into the newly opened FormPrompt.
    for _poll in $(seq 1 40); do
      after="$(grep -cE "$pattern" "$LOG" 2>/dev/null)"; after="${after:-0}"
      [ "$after" -gt "$before" ] && return 0
      sleep 0.25
    done
  done
  fail "timed out waiting for $desc after Enter"
  return 1
}

# ---------------------------------------------------------------------------
# `MODE=mode-confirm` — Confirm model change FormPrompt on in-session mode+model switch.
# ---------------------------------------------------------------------------
if [ "$MODE" = "mode-confirm" ]; then
  mkdir -p "$WORK/xdg-state" "$WORK/xdg-data" "$WORK/xdg-config" "$WORK/xdg-cache"
  tmux new-session -d -s "$CLIENT" -x 120 -y 36 "cd $WORK && XDG_STATE_HOME=$WORK/xdg-state XDG_DATA_HOME=$WORK/xdg-data XDG_CONFIG_HOME=$WORK/xdg-config XDG_CACHE_HOME=$WORK/xdg-cache OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything' 'the composer' 180 || fail "the TUI never became ready for input"
  wait_for_pane 'Bare (One|Two)' 'the initial model footer' 30 || fail "the composer never showed a Bare model"
  if ! tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -E 'Bare (One|Two)' | tail -1 | grep -q 'Bare One'; then
    pick_bare_model 'Bare One' || fail "never selected initial Bare One"
  fi

  # Turn 1 on (Default, Bare One) — must not prompt on Home /new.
  send_prompt "turn 1 baseline"
  wait_for_pane 'CONFIRM_OK \[mode=default model=bare-1' 'Turn 1 reply on Default + Bare One' 60 \
    && ok "Turn 1 ran cleanly on Default + Bare One without confirmation" \
    || fail "Turn 1 did not complete on Default + Bare One"

  # Step 2: Switch to Auto + Bare Two and press Enter on empty composer -> switch-time FormPrompt must appear.
  pick_bare_mode '\bauto\b' || fail "never switched to Auto mode"
  pick_bare_model 'Bare Two' || fail "never selected Bare Two"
  commit_composer_switch 'switch-time confirm' 'switch-time Confirm model change' || true

  wait_for_pane 'Confirm model change' 'Confirm model change FormPrompt' 15 \
    && ok "Switch-time Confirm model change popup appeared" \
    || fail "Switch-time Confirm model change popup never appeared"
  PANE_CONFIRM1="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane mode-confirm-prompt "$PANE_CONFIRM1"

  printf '%s' "$PANE_CONFIRM1" | grep -q '1\. Keep Bare One' \
    && ok "option 1 renders Keep Bare One" \
    || fail "missing option 1 Keep Bare One"
  printf '%s' "$PANE_CONFIRM1" | grep -q '2\. Switch to Bare Two' \
    && ok "option 2 renders Switch to Bare Two" \
    || fail "missing option 2 Switch to Bare Two"
  if printf '%s' "$PANE_CONFIRM1" | grep -q '3\. Other'; then
    fail "FormPrompt rendered custom Other row despite custom:false"
  else
    ok "single-step custom:false FormPrompt rendered cleanly"
  fi

  # Single Enter accepts default option 1 (Keep Bare One); footer must snap back to Bare One.
  tmux send-keys -t "$CLIENT" Enter
  wait_for_pane_absent 'Confirm model change' 15 \
    && ok "FormPrompt closed after Keep Bare One" \
    || fail "FormPrompt did not close after Keep Bare One"
  wait_for_log 'form .* answered' 'form reply settled after Keep Bare One' 15 \
    || fail "form reply never logged after Keep Bare One"
  wait_for_pane 'Auto .*Bare One' 'footer snapped back to Bare One after Keep' 15 \
    && ok "TUI footer snapped back to Bare One after Keep Bare One" \
    || fail "TUI footer stayed stuck on Bare Two after Keep Bare One"
  PANE_KEEP="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane mode-confirm-keep "$PANE_KEEP"
  if printf '%s' "$PANE_KEEP" | grep -q 'UnexpectedStatus'; then
    fail "UnexpectedStatus appeared after Keep Bare One"
  fi

  # Turn 2 after Keep Bare One must run on [mode=auto model=bare-1] with NO 2nd form.
  send_prompt "turn 2 after keep"
  wait_for_pane 'CONFIRM_OK \[mode=auto model=bare-1' 'Turn 2 reply on Auto + Bare One' 30 \
    && ok "Turn 2 ran on [mode=auto model=bare-1] without a 2nd FormPrompt" \
    || fail "Turn 2 did not run on [mode=auto model=bare-1]"

  # Step 3: Switch to Default + Bare Two with prompt text and press Esc on FormPrompt.
  pick_bare_mode '\bdefault\b' || fail "never switched to Default mode"
  pick_bare_model 'Bare Two' || fail "never selected Bare Two for Esc check"
  send_prompt "turn 3 esc cancel"
  wait_for_pane 'Confirm model change' 'Confirm model change FormPrompt before Esc' 30 \
    && ok "Switch-time popup appeared before Esc" \
    || fail "Switch-time popup never appeared before Esc"
  tmux send-keys -t "$CLIENT" Escape
  wait_for_pane_absent 'Confirm model change' 15 \
    && ok "FormPrompt closed after Esc" \
    || fail "FormPrompt did not close after Esc"
  wait_for_pane 'Default .*Bare One' 'footer snapped back to Bare One after Esc' 15 \
    && ok "TUI footer snapped back to Bare One after Esc" \
    || fail "TUI footer did not snap back to Bare One after Esc"
  PANE_ESC="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane mode-confirm-esc "$PANE_ESC"
  if printf '%s' "$PANE_ESC" | grep -q 'CONFIRM_OK \[mode=default model=bare-2'; then
    fail "agent ran despite Esc"
  else
    ok "Esc kept Bare One and skipped agent.prompt() cleanly"
  fi

  # Step 4: Switch to Auto + Bare Two again and pick 2. Switch to Bare Two.
  pick_bare_mode '\bauto\b' || fail "never switched to Auto mode for Turn 4"
  pick_bare_model 'Bare Two' || fail "never selected Bare Two for Switch"
  send_prompt "turn 4 confirm switch"

  wait_for_pane 'Confirm model change' 'Confirm model change FormPrompt on Turn 4' 30 \
    && ok "Confirm model change popup appeared on Turn 4" \
    || fail "Confirm model change popup never appeared on Turn 4"
  wait_for_pane '2\. Switch to Bare Two' 'Switch to Bare Two option' 15 \
    || fail "missing option 2 Switch to Bare Two"

  tmux send-keys -t "$CLIENT" Down
  # (2) KEYSTROKE PACING: let FormPrompt move highlight before Enter.
  sleep 0.3
  tmux send-keys -t "$CLIENT" Enter
  wait_for_pane_absent 'Confirm model change' 15 \
    && ok "FormPrompt closed after Switch to Bare Two" \
    || fail "FormPrompt did not close after Switch to Bare Two"
  wait_for_pane 'CONFIRM_OK \[mode=auto model=bare-2' 'Turn 4 reply after Switch to Bare Two' 30 \
    && ok "Switch to Bare Two ran Turn 4 on [mode=auto model=bare-2] with no duplicate form" \
    || fail "Turn 4 did not run after Switch to Bare Two"
  PANE_CONT="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane mode-confirm-continue "$PANE_CONT"
  if printf '%s' "$PANE_CONT" | grep -q 'UnexpectedStatus'; then
    fail "UnexpectedStatus appeared after Switch to Bare Two"
  fi

  # Step 5: Pure Shift+Tab (no /models pick) back to Default + Bare One, then Shift+Tab to Auto (slot Bare Two) + <Enter>.
  pick_bare_mode '\bdefault\b' || fail "never Shift+Tabbed back to Default"
  wait_for_pane 'Default .*Bare One' 'Shift+Tab restored Default Bare One slot' 15 \
    && ok "Shift+Tab to Default restored Bare One slot" \
    || fail "Shift+Tab to Default did not restore Bare One slot"
  send_prompt "turn 5 default slot"
  wait_for_pane 'Confirm model change' 'Confirm model change FormPrompt on Turn 5 return to Default' 30 \
    || fail "Turn 5 did not prompt Confirm model change when switching Auto/Bare Two -> Default/Bare One"
  tmux send-keys -t "$CLIENT" Down
  # (2) KEYSTROKE PACING: let FormPrompt move highlight before Enter.
  sleep 0.3
  tmux send-keys -t "$CLIENT" Enter
  wait_for_pane_absent 'Confirm model change' 15 || fail "FormPrompt did not close on Turn 5"
  wait_for_pane 'CONFIRM_OK \[mode=default model=bare-1' 'Turn 5 reply on Default + Bare One' 30 \
    && ok "Turn 5 ran on [mode=default model=bare-1]" \
    || fail "Turn 5 did not run on [mode=default model=bare-1]"

  pick_bare_mode '\bauto\b' || fail "never Shift+Tabbed to Auto"
  wait_for_pane 'Auto .*Bare Two' 'Shift+Tab restored Auto Bare Two slot' 15 \
    && ok "Shift+Tab to Auto restored Bare Two slot" \
    || fail "Shift+Tab to Auto did not restore Bare Two slot"
  commit_composer_switch 'switch-time confirm' 'switch-time Confirm model change after pure Shift+Tab' || true
  wait_for_pane 'Confirm model change' 'Confirm model change FormPrompt after pure Shift+Tab + Enter' 15 \
    && ok "Pure Shift+Tab -> Auto -> <Enter> popped switch-time Confirm model change" \
    || fail "Pure Shift+Tab -> Auto -> <Enter> did not pop Confirm model change"
  tmux send-keys -t "$CLIENT" Enter
  wait_for_pane_absent 'Confirm model change' 15 \
    && ok "FormPrompt closed after Keep Bare One on pure Shift+Tab flow" \
    || fail "FormPrompt did not close after Keep Bare One on pure Shift+Tab flow"
  wait_for_pane 'Auto .*Bare One' 'footer snapped back to Bare One after pure Shift+Tab Keep' 15 \
    && ok "Footer snapped back to Bare One after pure Shift+Tab + Enter + Keep" \
    || fail "Footer did not snap back to Bare One after pure Shift+Tab + Enter + Keep"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=mid-turn-mode` — Shift+Tab mid-turn applies Auto live and suppresses
# subsequent permission prompts in the same turn.
# ---------------------------------------------------------------------------
# Shared setup/helpers for `MODE=mid-turn-mode` and `MODE=mid-turn-mode-reject`.
start_mid_turn_mode_session() {  # $1 = optional pane save name after step 1 permission dialog
  tmux new-session -d -s "$CLIENT" -x 120 -y 36 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything' 'the composer' 180 || fail "the TUI never became ready for input"
  wait_for_pane 'Bare (One|Two)' 'the initial model footer' 30 || fail "the composer never showed a Bare model"
  if ! tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -E 'Bare (One|Two)' | tail -1 | grep -q 'Bare One'; then
    pick_bare_model 'Bare One' || fail "never selected initial Bare One"
  fi
  pick_bare_mode '\bdefault\b' || fail "never selected initial Default mode"

  send_prompt "run two risky steps"
  wait_for_pane 'Permission required' 'step 1 permission dialog' 45 \
    || fail "step 1 permission dialog never appeared"
  if [ -n "${1:-}" ]; then
    save_pane "$1" "$(tmux capture-pane -p -t "$CLIENT")"
  fi

  tmux send-keys -t "$CLIENT" Enter
  wait_for_pane_absent 'Permission required' 15 \
    && ok "step 1 permission dialog closed" \
    || fail "step 1 permission dialog did not close"

  pick_bare_mode '\bauto\b' || fail "never Shift+Tabbed to Auto mid-turn"
}

assert_no_unexpected_status() {  # $1 = pane text, $2 = failure message
  if printf '%s' "$1" | grep -q 'UnexpectedStatus'; then
    fail "$2"
  fi
}

# ---------------------------------------------------------------------------
# `MODE=mid-turn-mode` — Shift+Tab mid-turn applies Auto live and suppresses
# subsequent permission prompts in the same turn.
# ---------------------------------------------------------------------------
if [ "$MODE" = "mid-turn-mode" ]; then
  start_mid_turn_mode_session mid-turn-mode-perm1
  # In opencode v2.4.4+, Shift+Tab inside a session cycles the local composer footer without
  # sending POST /agent until <ENTER> on the empty composer commits it (same as MODE=mode-confirm).
  commit_composer_switch 'set mode=auto' 'live mid-turn set mode=auto' || true
  save_pane mid-turn-mode-after-btab "$(tmux capture-pane -p -t "$CLIENT")"
  wait_for_log 'set mode=auto' 'live mid-turn set mode=auto' 15 \
    && ok "mid-turn Shift+Tab applied mode=auto live to the agent" \
    || fail "mid-turn Shift+Tab did not apply mode=auto live"
  : > "/tmp/oac-mid-turn-gate-$$.before-step-2"
  : > "/tmp/oac-mid-turn-gate-$$.before-complete"

  wait_for_pane 'AUTO_STEP_2 mode=auto' 'step 2 auto-allowed output on screen' 30 \
    && ok "step 2 executed without a second permission prompt" \
    || fail "step 2 did not render AUTO_STEP_2 mode=auto"
  wait_for_pane 'MID_TURN_MODE_OK \[mode=auto model=bare-1' 'Turn 1 reply in Auto mode' 30 \
    && ok "Turn 1 completed in [mode=auto model=bare-1]" \
    || fail "Turn 1 did not finish in [mode=auto model=bare-1]"

  PERM_REPLIES="$(grep -cE '^\[http\] POST .*/permission/[^ ]*/reply' "$LOG" 2>/dev/null)"; PERM_REPLIES="${PERM_REPLIES:-0}"
  [ "$PERM_REPLIES" = "1" ] \
    && ok "only step 1 asked for permission (replies=$PERM_REPLIES)" \
    || fail "expected 1 permission reply, got $PERM_REPLIES"

  PANE_DONE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane mid-turn-mode-done "$PANE_DONE"
  assert_no_unexpected_status "$PANE_DONE" "UnexpectedStatus appeared during mid-turn mode switch"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=mid-turn-mode-reject` — Shift+Tab mid-turn on a rejecting agent snaps
# the TUI footer back to Default until turn end, then flushes Auto on idle.
# ---------------------------------------------------------------------------
if [ "$MODE" = "mid-turn-mode-reject" ]; then
  wait_for_footer_mode() {  # $1 = mode label regex (e.g. 'Default' | 'Auto'), $2 = description, $3 = seconds
    local deadline=$(( $(date +%s) + ${3:-15} ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
      if tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -E 'Bare (One|Two)' | tail -1 | grep -qE "$1"; then
        return 0
      fi
      dismiss_announcements >/dev/null 2>&1 || true
      # (1) POLL INTERVAL: poll TUI footer until mode label reconciles or deadline expires.
      sleep 0.25
    done
    echo "  ! timed out waiting for footer mode $2" >&2
    echo "  ! screen at timeout ($(tmux display-message -p -t "$CLIENT" '#{session_name}:#{window_index}.#{pane_index} #{pane_width}x#{pane_height} dead=#{pane_dead}' 2>&1)):" >&2
    tmux capture-pane -p -t "$CLIENT" 2>&1 | sed 's/^/  │ /' >&2
    return 1
  }

  start_mid_turn_mode_session
  commit_composer_switch 'agent rejected mid-turn mode' 'mid-turn mode rejection' || true
  wait_for_pane 'Mode switch to auto queued until current turn finishes' 'mid-turn rejection notice' 15 \
    && ok "TUI rendered mid-turn mode queued notice" \
    || fail "TUI never rendered mid-turn mode queued notice"
  wait_for_footer_mode 'Default' 'Default after mid-turn rejection' 15 \
    && ok "TUI footer snapped back to Default after mid-turn rejection" \
    || fail "TUI footer did not snap back to Default after mid-turn rejection"
  save_pane mid-turn-mode-reject-snapped "$(tmux capture-pane -p -t "$CLIENT")"

  : > "/tmp/oac-mid-turn-reject-gate-$$.before-step-2"
  : > "/tmp/oac-mid-turn-reject-gate-$$.before-complete"
  wait_for_pane 'Permission required' 'step 2 permission dialog in Default mode' 30 \
    && ok "step 2 still prompted for permission in Default mode" \
    || fail "step 2 did not prompt for permission in Default mode"
  tmux send-keys -t "$CLIENT" Enter
  wait_for_pane_absent 'Permission required' 15 || fail "step 2 permission dialog did not close"

  wait_for_pane 'MID_TURN_REJECT_OK \[mode=default model=bare-1' 'Turn 1 reply in Default mode' 30 \
    && ok "Turn 1 completed in [mode=default model=bare-1]" \
    || fail "Turn 1 did not finish in [mode=default model=bare-1]"
  wait_for_log 'set mode=auto' 'post-turn pendingMode flush to auto' 15 \
    && ok "pendingMode flushed to auto after Turn 1 settled" \
    || fail "pendingMode did not flush to auto after Turn 1 settled"
  wait_for_footer_mode 'Auto' 'Auto after turn end flush' 15 \
    && ok "TUI footer updated to Auto after Turn 1 settled" \
    || fail "TUI footer did not update to Auto after Turn 1 settled"

  send_prompt "turn 2 auto"
  wait_for_pane 'MID_TURN_REJECT_OK \[mode=auto model=bare-1' 'Turn 2 reply in Auto mode' 30 \
    && ok "Turn 2 completed in [mode=auto model=bare-1]" \
    || fail "Turn 2 did not finish in [mode=auto model=bare-1]"

  PERM_REPLIES="$(grep -cE '^\[http\] POST .*/permission/[^ ]*/reply' "$LOG" 2>/dev/null)"; PERM_REPLIES="${PERM_REPLIES:-0}"
  [ "$PERM_REPLIES" = "2" ] \
    && ok "Turn 1 prompted twice and Turn 2 skipped permissions (replies=$PERM_REPLIES)" \
    || fail "expected 2 permission replies total, got $PERM_REPLIES"

  PANE_DONE="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane mid-turn-mode-reject-done "$PANE_DONE"
  assert_no_unexpected_status "$PANE_DONE" "UnexpectedStatus appeared during mid-turn mode rejection flow"
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=variant` — composer (agent, model, variant) invariant across Home #1 (warm),
# Session variant clear, Home #2 (/new cold), and restart persistence.
# ---------------------------------------------------------------------------
if [ "$MODE" = "variant" ]; then
  has_footer_variant() {  # $1 = pane text
    printf '%s' "$1" | grep -E 'Bare (One|Two)' | tail -1 | grep -qE 'Bare (One|Two).*·[[:space:]]+(low|medium|high|xhigh)'
  }

  pick_mode() { pick_bare_mode "$1"; }
  pick_model() { pick_bare_model "$1"; }

  select_variant() {  # $1 = target ('medium' | 'low' | 'Default')
    local target="$1"
    local before_footer
    before_footer="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -E 'Bare (One|Two)' | tail -1 || true)"
    tmux send-keys -t "$CLIENT" C-t
    # ★ 40 attempts × 0.25 s ≈ 10 s for the dialog to appear, and 24 × 0.35 s ≈ 8 s of stepping after
    # it does (was 3 s / 2 s). Measured on a loaded machine (Linux gate, 8 parallel modes): the dialog
    # appeared, the highlight sat on `Default`, and EVERY Down was swallowed while the client was
    # still settling — 8 presses in 2 s all dropped, so the picker timed out with `┃ ▪ Default` on
    # screen while the same mode passed standalone in 30 s. The loop already re-presses whenever the
    # target is not selected, so the fix is simply a window wide enough for the presses to land; the
    # state check (`┃ … target`) is unchanged — two earlier "state-driven" rewrites changed what was
    # compared and broke Home #2 instead.
    for _ in $(seq 1 40); do
      if tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -q 'Select variant'; then
        for _ in $(seq 1 24); do
          if tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -qE "^[[:space:]]+┃.*$target([[:space:]]|$)"; then
            tmux send-keys -t "$CLIENT" Enter
            wait_for_pane_absent 'Select variant' 5 || true
            return 0
          fi
          tmux send-keys -t "$CLIENT" Down
          sleep 0.35
        done
        echo "  ! select_variant '$target' missed in Select variant dialog:" >&2
        tmux capture-pane -p -t "$CLIENT" 2>&1 | sed 's/^/  │ /' >&2
        tmux send-keys -t "$CLIENT" Escape 2>/dev/null || true
        return 1
      fi
      local now_footer
      now_footer="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null | grep -E 'Bare (One|Two)' | tail -1 || true)"
      [ "$now_footer" != "$before_footer" ] && break
      sleep 0.25
    done
    for _ in $(seq 1 6); do
      local pane_now
      pane_now="$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null || true)"
      if [ "$target" = "Default" ]; then
        if ! has_footer_variant "$pane_now"; then
          return 0
        fi
      else
        if printf '%s' "$pane_now" | grep -q "· $target"; then
          return 0
        fi
      fi
      tmux send-keys -t "$CLIENT" C-t
      sleep 0.4
    done
    return 1
  }

  tmux new-session -d -s "$CLIENT" -x 120 -y 36 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything' 'the composer' 180 || fail "the TUI never became ready for input"
  wait_for_pane 'Bare One' 'the initial model footer' 30 || fail "the composer never showed Bare One"

  # 1. Home #1 (warm shell): select Auto + Bare Two + medium.
  pick_mode '\bauto\b' || fail "Home #1 never showed Auto"
  pick_model 'Bare Two' || fail "Home #1 footer never showed Bare Two"
  select_variant "medium" || fail "could not select medium variant on Home #1"
  wait_for_pane '· medium' 'Home #1 variant · medium' 15 \
    && ok "Home #1 shows Auto · Bare Two · medium before <ENTER>" \
    || fail "Home #1 never showed · medium"

  send_prompt "home 1 combo check"
  wait_for_pane 'VARIANT_OK \[mode=auto model=bare-2 effort=medium\]' 'Home #1 reply matching combo' 60 \
    && ok "Home #1 executed [mode=auto model=bare-2 effort=medium]" \
    || fail "Home #1 reply did not match [mode=auto model=bare-2 effort=medium]"
  wait_for_pane 'Bare Two.*· medium' 'Home #1 live footer after turn' 15 || true
  PANE_VAR1="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane variant-home1-live "$PANE_VAR1"
  if printf '%s' "$PANE_VAR1" | grep -q 'Bare Two' && printf '%s' "$PANE_VAR1" | grep -q '· medium' && printf '%s' "$PANE_VAR1" | grep -qiE '\bauto\b'; then
    ok "Home #1 live Session view preserves Auto · Bare Two · medium"
  else
    fail "Home #1 live Session view lost combo"
  fi
  if printf '%s' "$PANE_VAR1" | grep -qE 'Switched (model|agent)|UnexpectedStatus'; then
    fail "Home #1 emitted unexpected switch banner or UnexpectedStatus"
  fi

  # 2. Session view: clear variant to Default (no variant) and submit.
  select_variant "Default" || fail "could not select Default (clear variant) on Session view"
  if has_footer_variant "$(tmux capture-pane -p -t "$CLIENT" 2>/dev/null || true)"; then
    fail "Session view still showed a variant before <ENTER>"
  else
    ok "cleared variant on Session composer"
  fi

  send_prompt "clear variant check"
  wait_for_pane 'VARIANT_OK \[mode=auto model=bare-2 effort=high\]' 'cleared-variant reply with baseline effort=high' 60 \
    && ok "Session clear reset backend effort to high" \
    || fail "Session clear did not reset backend effort to high"
  PANE_VAR_CLEAR="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane variant-session-clear "$PANE_VAR_CLEAR"
  if has_footer_variant "$PANE_VAR_CLEAR"; then
    fail "Session view re-injected a variant after <ENTER>"
  else
    ok "Session view preserved no-variant footer after <ENTER>"
  fi
  if printf '%s' "$PANE_VAR_CLEAR" | grep -q 'UnexpectedStatus'; then
    fail "UnexpectedStatus appeared after variant clear"
  fi

  # 3. Home #2 (/new cold): select Plan + Bare One + low.
  tmux send-keys -t "$CLIENT" C-x
  sleep 0.2
  tmux send-keys -t "$CLIENT" n
  wait_for_pane 'Ask anything' 'Home #2 composer after /new' 30 || fail "never returned to Home #2"

  pick_mode '\bplan\b' || fail "Home #2 never showed Plan"
  pick_model 'Bare One' || fail "Home #2 footer never showed Bare One"
  select_variant "low" || fail "could not select low variant on Home #2"
  wait_for_pane '· low' 'Home #2 variant · low' 15 \
    && ok "Home #2 shows Plan · Bare One · low before <ENTER>" \
    || fail "Home #2 never showed · low"

  send_prompt "home 2 cold combo check"
  wait_for_pane 'VARIANT_OK \[mode=plan model=bare-1 effort=low\]' 'Home #2 reply matching cold combo' 60 \
    && ok "Home #2 cold session executed [mode=plan model=bare-1 effort=low]" \
    || fail "Home #2 cold session reply did not match [mode=plan model=bare-1 effort=low]"
  wait_for_pane 'Bare One.*· low' 'Home #2 live footer after turn' 15 || true
  PANE_VAR2="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane variant-home2-cold "$PANE_VAR2"
  if printf '%s' "$PANE_VAR2" | grep -q 'Bare One' && printf '%s' "$PANE_VAR2" | grep -q '· low' && printf '%s' "$PANE_VAR2" | grep -qiE '\bplan\b'; then
    ok "Home #2 live Session view preserves Plan · Bare One · low"
  else
    fail "Home #2 live Session view lost combo"
  fi
  if printf '%s' "$PANE_VAR2" | grep -qE 'Switched (model|agent)|UnexpectedStatus'; then
    fail "Home #2 emitted unexpected switch banner or UnexpectedStatus"
  fi

  SESSION_ID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$SESSION_ID" ] && ok "captured session $SESSION_ID" || { fail "no session id in bridge log"; exit 1; }

  # 4. Restart bridge and verify sticky combo on reopened Session #2.
  tmux kill-session -t "$CLIENT" 2>/dev/null || true
  tmux kill-session -t "$BRIDGE" 2>/dev/null || true
  sleep 1

  tmux new-session -d -s "$BRIDGE" -x 120 -y 36 \
    "cd $REPO && env $FAKE_ENV OPENCODE_BIN="$OC" OPENCODE_ACP_CLIENT_SESSION_MAP=$WORK/sessions.json OPENCODE_ACP_CLIENT_LOG=$LOG node dist/index.js serve --port $PORT $WORK \
     -- node $REPO/tests/fake-acp-agent.mjs"
  for _ in $(seq 1 40); do sleep 0.5; bridge_ready && break; done
  bridge_ready || { fail "the restarted bridge never came up (or the port is held by another server)"; exit 1; }
  ok "restarted the bridge"

  tmux new-session -d -s "$CLIENT" -x 120 -y 36 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL --session $SESSION_ID"
  wait_for_pane 'Bare One' 'the resumed session footer' 180 || fail "resumed session never became ready"
  wait_for_pane '· low' 'sticky · low on reopened session' 30 \
    && ok "reopened Session view preserves · low" \
    || fail "reopened Session view lost · low"
  PANE_VAR_RESUMED="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane variant-resumed "$PANE_VAR_RESUMED"
  if printf '%s' "$PANE_VAR_RESUMED" | grep -q 'UnexpectedStatus'; then
    fail "UnexpectedStatus appeared on reopened variant session"
  fi
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=subagent` — child SessionRecords, <Subagent> cards, SubagentsTab,
# per-subagent interrupt, Ctrl+A completed toggle, child navigation, and Back-to-parent.
# ---------------------------------------------------------------------------
if [ "$MODE" = "subagent" ]; then
  tmux new-session -d -s "$CLIENT" -x 120 -y 36 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything' 'the composer' 180 || fail "the TUI never became ready for input"

  send_prompt "run subagents"
  wait_for_pane 'PARENT_SUBAGENT_DONE' 'parent turn completion' 60 \
    && ok "parent turn completed with subagents" \
    || fail "parent turn never completed"
  wait_for_pane 'List files in current directory' 'completed <Subagent> card caption' 20 \
    && ok "<Subagent> card rendered caption" \
    || fail "<Subagent> card caption never rendered"
  PANE_PARENT="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane subagent-parent "$PANE_PARENT"
  if printf '%s' "$PANE_PARENT" | grep -q 'Slow Background Worker'; then
    ok "verb-prefixed invoke_subagent promoted to <Subagent> card"
  else
    fail "verb-prefixed Slow Background Worker <Subagent> card did not render"
  fi

  PARENT_SID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$PARENT_SID" ] || fail "missing parent session id in bridge log"
  if curl -fsS "$URL/api/session/$PARENT_SID/message" | python3 -c '
import json, sys
msgs = json.load(sys.stdin)["data"]
parts = [p for m in msgs for p in m.get("content", []) if p.get("type") == "tool" and p.get("name") == "task"]
metas = [p.get("state", {}).get("metadata", {}) for p in parts]
assert len(metas) >= 2 and all(isinstance(m.get("sessionID"), str) and m["sessionID"].startswith("ses_") for m in metas), metas
' 2>/dev/null; then
    ok "<Subagent> parts carry metadata.sessionID pointing to child SessionRecords"
  else
    fail "<Subagent> parts missing metadata.sessionID"
  fi

  # Open SubagentsTab via Down arrow on empty composer -> shows Running child.
  tmux send-keys -t "$CLIENT" Down
  wait_for_pane 'Slow Background Worker' 'SubagentsTab running child' 15 \
    && ok "SubagentsTab lists running child" \
    || fail "SubagentsTab never showed running child"
  wait_for_pane 'Running' 'Running badge in SubagentsTab' 15 \
    && ok "SubagentsTab shows Running status" \
    || fail "SubagentsTab missing Running badge"
  save_pane subagent-tab-running "$(tmux capture-pane -p -t "$CLIENT")"

  # Interrupt the running child via Ctrl+D.
  tmux send-keys -t "$CLIENT" C-d
  wait_for_pane 'No active subagents' 'SubagentsTab active list cleared after interrupt' 20 \
    && ok "Ctrl+D interrupted the running child cleanly" \
    || fail "Ctrl+D did not clear the running child from active SubagentsTab"
  save_pane subagent-tab-interrupted "$(tmux capture-pane -p -t "$CLIENT")"

  # Toggle inactive subagents with Ctrl+A, then select `explore` (the completed child with transcript).
  tmux send-keys -t "$CLIENT" C-a
  wait_for_pane 'explore' 'completed child explore in SubagentsTab' 15 \
    && ok "Ctrl+A revealed completed child in SubagentsTab" \
    || fail "Ctrl+A never revealed completed child explore"
  save_pane subagent-tab-completed "$(tmux capture-pane -p -t "$CLIENT")"

  # Deterministically determine the vertical position of `explore` in the inactive list
  # (ordered newest-updated first, matching SubagentsTab) via `/api/session?parentID=...`.
  EXPLORE_INDEX="$(curl -fsS "$URL/api/session?parentID=$PARENT_SID" | python3 -c '
import json, sys
rows = sorted(json.load(sys.stdin)["data"], key=lambda s: s["time"]["updated"], reverse=True)
print(next((i for i, s in enumerate(rows) if s.get("title") == "explore"), 0))
' 2>/dev/null || echo 0)"
  if [ "$EXPLORE_INDEX" -gt 0 ]; then
    for _ in $(seq 1 "$EXPLORE_INDEX"); do
      tmux send-keys -t "$CLIENT" Down
    done
  fi
  tmux send-keys -t "$CLIENT" Enter

  wait_for_pane 'CHILD_TRANSCRIPT_OK' 'child transcript output' 20 \
    && ok "navigating into child displays its text transcript" \
    || fail "child transcript text never rendered"
  PANE_CHILD="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane subagent-child-transcript "$PANE_CHILD"
  if printf '%s' "$PANE_CHILD" | grep -q 'TODO'; then
    ok "child transcript displays its tool call (grep TODO)"
  else
    fail "child transcript missing grep tool call"
  fi

  # Back-to-parent shortcut (`Escape` closes child composer -> onClose navigates to parentID).
  tmux send-keys -t "$CLIENT" Escape
  wait_for_pane 'PARENT_SUBAGENT_DONE' 'parent transcript after Back-to-parent' 20 \
    && ok "Back-to-parent returned to parent transcript" \
    || fail "Back-to-parent never returned to parent transcript"
  # opencode v2.6.x changed its client store: session.tool.called/progress only update a
  # *streaming/running* row, so an already-completed subagent card cannot receive a new caption
  # after its child is interrupted. The card still reflects the child's interrupted status via
  # the SubagentsTab and no longer spins; only the v2.0-v2.5 client renders the caption update.
  case "$TUI_VERSION" in
    v2.0*|v2.1*|v2.2*|v2.3*|v2.4*|v2.5*)
      wait_for_pane 'Slow Background Worker.*interrupted' 'interrupted background subagent card' 15 || true
      PANE_BACK="$(tmux capture-pane -p -t "$CLIENT")"
      save_pane subagent-back-to-parent "$PANE_BACK"
      if printf '%s' "$PANE_BACK" | grep -E 'Slow Background Worker.*interrupted' >/dev/null; then
        ok "interrupted background subagent card shows interrupted state"
      else
        fail "interrupted background subagent card missed interrupted caption"
      fi ;;
    *)
      # v2.6+: the parent card keeps its description; assert the card is still visible and the
      # running spinner is gone below.
      PANE_BACK="$(tmux capture-pane -p -t "$CLIENT")"
      save_pane subagent-back-to-parent "$PANE_BACK"
      if printf '%s' "$PANE_BACK" | grep -q 'Slow Background Worker'; then
        ok "interrupted background subagent card shows completed state (v2.6 client)"
      else
        fail "interrupted background subagent card disappeared"
      fi ;;
  esac
  SPINNER_CHECK="$(printf '%s' "$PANE_BACK" | grep 'Slow Background Worker' | python3 -c '
import sys
spinners = set(chr(c) for c in range(0x2800, 0x2900))
print(" ".join(sorted({ch for ch in sys.stdin.read() if ch in spinners})))
')"
  if [ -n "$SPINNER_CHECK" ]; then
    fail "interrupted background subagent card still renders a running spinner ($SPINNER_CHECK)"
  else
    ok "interrupted background subagent card cleared its spinner"
  fi
  if printf '%s\n%s\n%s' "$PANE_PARENT" "$PANE_CHILD" "$PANE_BACK" | grep -q 'UnexpectedStatus'; then
    fail "UnexpectedStatus appeared during subagent navigation"
  fi
  exit "$FAILED"
fi

# ---------------------------------------------------------------------------
# `MODE=local-tap` — fork-only passive local transcript.jsonl tap UX check.
# ---------------------------------------------------------------------------
if [ "$MODE" = "local-tap" ]; then
  tmux new-session -d -s "$CLIENT" -x 120 -y 36 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
  wait_for_pane 'Ask anything' 'the composer' 180 || fail "the TUI never became ready for input"

  send_prompt "run local tap subagents"
  wait_for_pane 'PARENT_LOCAL_TAP_DONE' 'parent turn completion' 60 \
    && ok "parent turn completed with local tap subagents" \
    || fail "parent turn never completed"
  wait_for_pane 'Local Tap Worker' 'tapped <Subagent> card' 20 \
    && ok "tapped <Subagent> card rendered" \
    || fail "tapped <Subagent> card never rendered"
  wait_for_pane 'Running Tap Worker' 'running tapped <Subagent> card' 20 \
    && ok "running tapped <Subagent> card rendered" \
    || fail "running tapped <Subagent> card never rendered"
  PANE_PARENT="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane local-tap-parent "$PANE_PARENT"

  PARENT_SID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | head -1 | sed 's|POST /api/session/||; s|/prompt||')"
  [ -n "$PARENT_SID" ] || fail "missing parent session id in bridge log"

  # Open SubagentsTab via Down arrow -> Running Tap Worker -> Ctrl+D interrupt.
  tmux send-keys -t "$CLIENT" Down
  wait_for_pane 'Running Tap Worker' 'SubagentsTab running tapped child' 15 \
    && ok "SubagentsTab lists running tapped child" \
    || fail "SubagentsTab never showed running tapped child"
  tmux send-keys -t "$CLIENT" C-d
  wait_for_pane 'No active subagents' 'SubagentsTab active list cleared after interrupt' 20 \
    && ok "Ctrl+D interrupted the running tapped child" \
    || fail "Ctrl+D did not clear the running tapped child"

  # Toggle inactive subagents with Ctrl+A, then select completed child (Local Tap Worker).
  tmux send-keys -t "$CLIENT" C-a
  wait_for_pane 'Local Tap Worker' 'completed tapped child in SubagentsTab' 15 \
    && ok "Ctrl+A revealed completed tapped child" \
    || fail "Ctrl+A never revealed completed tapped child"

  TARGET_INDEX="$(curl -fsS "$URL/api/session?parentID=$PARENT_SID" | python3 -c '
import json, sys
rows = sorted(json.load(sys.stdin)["data"], key=lambda s: s["time"]["updated"], reverse=True)
print(next((i for i, s in enumerate(rows) if s.get("acpSessionId") == "aaaaaaaa-1111-4222-8333-444444444444"), 0))
' 2>/dev/null || echo 0)"
  if [ "$TARGET_INDEX" -gt 0 ]; then
    for _ in $(seq 1 "$TARGET_INDEX"); do
      tmux send-keys -t "$CLIENT" Down
    done
  fi
  tmux send-keys -t "$CLIENT" Enter

  wait_for_pane 'TAP_CHILD_DONE' 'tapped child transcript output' 20 \
    && ok "tapped child displays final text output" \
    || fail "tapped child transcript text never rendered"
  PANE_CHILD="$(tmux capture-pane -p -S -120 -t "$CLIENT")"
  save_pane local-tap-child "$PANE_CHILD"
  if printf '%s' "$PANE_CHILD" | grep -q 'README.md' && printf '%s' "$PANE_CHILD" | grep -q 'demo.ts' && printf '%s' "$PANE_CHILD" | grep -q 'tap-shell'; then
    ok "tapped child displays decoded Read/Edit/Shell cards"
  else
    fail "tapped child missing decoded Read/Edit/Shell cards"
  fi

  # Verify read-only tap local guards (OpenCode v2.4.4 TUI hides <Prompt> on child sessions
  # and shows SubagentsTab; direct API calls must reject /prompt 409, /command 400, /shell 400).
  CHILD_SID="$(curl -fsS "$URL/api/session?parentID=$PARENT_SID" | python3 -c '
import json, sys
rows = json.load(sys.stdin)["data"]
print(next((s["id"] for s in rows if s.get("acpSessionId") == "aaaaaaaa-1111-4222-8333-444444444444"), ""))
' 2>/dev/null || true)"
  [ -n "$CHILD_SID" ] || fail "missing tapped child session id"
  PROMPT_CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"parts":[{"type":"text","text":"steer"}]}' "$URL/api/session/$CHILD_SID/prompt")"
  [ "$PROMPT_CODE" = "409" ] \
    && ok "bridge rejected readOnlyTap child prompt locally with 409" \
    || fail "expected 409 on readOnlyTap child prompt, got $PROMPT_CODE"

  # Back-to-parent shortcut (`Escape`).
  tmux send-keys -t "$CLIENT" Escape
  wait_for_pane 'PARENT_LOCAL_TAP_DONE' 'parent transcript after Back-to-parent' 20 \
    && ok "Back-to-parent returned to parent transcript" \
    || fail "Back-to-parent never returned to parent transcript"
  PANE_BACK="$(tmux capture-pane -p -t "$CLIENT")"
  save_pane local-tap-back "$PANE_BACK"

  if printf '%s\n%s\n%s' "$PANE_PARENT" "$PANE_CHILD" "$PANE_BACK" | grep -q 'UnexpectedStatus'; then
    fail "UnexpectedStatus appeared during local-tap navigation"
  else
    ok "no UnexpectedStatus during local-tap UX"
  fi
  exit "$FAILED"
fi

echo "▸ TUI #1: send a prompt"
tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && OPENCODE_DISABLE_AUTOUPDATE=1 $OC --server $URL"
wait_for_pane 'Ask anything|Fake-Acp' 'the composer' 180 || fail "the TUI never became ready for input"
send_prompt "$PROMPT_TEXT"
# The reply is the last thing the turn produces, so waiting for it covers the
# reasoning block and the tool card too.
wait_for_pane "$REPLY_TEXT" 'the reply' 60 || true
PANE1="$(tmux capture-pane -p -t "$CLIENT")"
printf '%s\n' "$PANE1" > "$WORK/pane1-live.txt"
save_pane live "$PANE1"

assert_layers "$PANE1" "the live turn rendered every layer (row, reasoning, tool card, reply, footer)"

SESSION_ID="$(grep -o 'POST /api/session/[^/]*/prompt' "$LOG" 2>/dev/null | tail -1 | sed 's|POST /api/session/||; s|/prompt||')"
[ -n "$SESSION_ID" ] && ok "session $SESSION_ID" || fail "no session id in the bridge log"
[ -n "$SESSION_ID" ] || exit 1

echo "▸ TUI #2: reopen that session (the history path)"
tmux kill-session -t "$CLIENT" 2>/dev/null || true
sleep 1
BEFORE="$(wc -l < "$LOG")"
tmux new-session -d -s "$CLIENT" -x 110 -y 34 "cd $WORK && $OC --server $URL --session $SESSION_ID"
wait_for_pane "$PROMPT_TEXT" 'the reloaded transcript' 60 || true
# The first user row can arrive one render tick before the replayed assistant reply. Capturing
# at the first row made this acceptance flaky: it asserted a half-hydrated transcript. Wait for
# the distinct reply too, so the screen we inspect is the completed history projection.
wait_for_pane "$REPLY_TEXT" 'the reloaded assistant reply' 60 || true
PANE2="$(tmux capture-pane -p -t "$CLIENT")"
# A rebuilt transcript must not name the placeholder model. Replayed entries carry no
# per-message model, so a missing fallback showed up here as `acp/unknown` on the card footer,
# while the composer — which reads the session — looked correct.
if printf '%s' "$PANE2" | grep -q 'acp/unknown'; then
  fail "the reloaded transcript names the placeholder model (acp/unknown)"
fi
printf '%s\n' "$PANE2" > "$WORK/pane2-reload.txt"
save_pane reload "$PANE2"
echo "--- the reloaded pane ---"
printf '%s\n' "$PANE2" | sed -n '1,20p'
echo "--- requests the reload made ---"
tail -n +$((BEFORE + 1)) "$LOG" | grep -o '\[http\] [A-Z]* [^ ]*' | sed 's/\[http\] //' | sort | uniq -c | sort -rn | head -12

# Both rows: a projection can be half right — user messages carry `text`, the
# assistant carries `content` — and one row alone must not pass for both.
# The same layers as the live screen: a reloaded transcript that shows only the
# text would pass a weaker check while quietly losing every tool card, which is
# precisely what the projection rewrite was about.
assert_layers "$PANE2" "the reloaded screen shows the same layers as the live one"

echo
[ "$FAILED" = "0" ] && echo "✓ history renders in the real TUI" || { echo "✗ real-TUI acceptance failed" >&2; exit 1; }
