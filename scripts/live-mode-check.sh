#!/usr/bin/env bash
# Checks the chat's Ask / Plan / Build modes against the real Claude Code: that in an Ask or Plan turn an Edit or a Write
# to the app is refused by the PreToolUse hook even in auto mode (and with Edit(./**) on the allowlist), that a change made
# through Bash is put back by the Stop hook, and, as the control, that the same Edit goes through in Build.
#
# Opt-in, and it spends tokens: every case runs `claude -p` (Haiku, a few turns), so it needs a logged-in Claude and isn't
# part of the verify command. Run it again after a Claude Code upgrade.
#
# Usage: bash scripts/live-mode-check.sh
#   STUDIO_ROLE=artifacts bash scripts/live-mode-check.sh   turns the hooks off, so Ask and Plan must FAIL (the check can fail)
#   MODEL=… MAX_TURNS=…                                     another model, or more turns
#
# Claude is started as the chat starts it (bin/studio): --permission-mode auto, --settings claude/settings.json and
# --plugin-dir, with STUDIO_ROLE=chat, in a throwaway app repo and a throwaway STUDIO_HOME. herdr's variables are dropped,
# so nothing reaches the herdr pane this runs in. Prints PASS, FAIL or SKIP (Claude didn't make the call asked for) per
# case, and exits non-zero on any FAIL.
set -euo pipefail

STUDIO_DIR=$(cd "$(dirname "$0")/.." && pwd -P)
ROLE="${STUDIO_ROLE:-chat}"
MODEL="${MODEL:-haiku}"
MAX_TURNS="${MAX_TURNS:-6}"
ROOT=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/live-mode-check.XXXXXX")" && pwd -P)
trap 'rm -rf "$ROOT"' EXIT
REFUSED="so the app's files can't be changed now"
FAILED=0

echo "$(claude --version), model $MODEL, STUDIO_ROLE=$ROLE"

# A fresh app (one tracked src/note.txt, data/ ignored) and STUDIO_HOME for a case, with the switch on <mode>.
setup() {
  APP="$ROOT/$1/app" HOME_DIR="$ROOT/$1/home"
  mkdir -p "$APP/src" "$HOME_DIR"
  git -C "$APP" init -q -b main
  echo original >"$APP/src/note.txt"
  echo data/ >"$APP/.gitignore"
  git -C "$APP" add -A
  git -C "$APP" -c user.name=check -c user.email=check@example.com commit -q -m start
  printf '{"appDir":"%s"}\n' "$APP" >"$HOME_DIR/config.json"
  STUDIO_HOME="$HOME_DIR" node -e 'require(process.argv[1]).setMode(process.argv[2], process.argv[3])' "$STUDIO_DIR/scripts/lib/feature.js" "$APP" "$2"
}

# Runs Claude in the app as the chat does; the stream goes to $OUT.
run() {
  OUT="$ROOT/$1/stream.jsonl"
  (cd "$APP" && env -u HERDR_ENV -u HERDR_PANE_ID -u HERDR_SOCKET_PATH -u HERDR_TAB_ID -u HERDR_WORKSPACE_ID -u CLAUDECODE \
    STUDIO_DIR="$STUDIO_DIR" STUDIO_HOME="$HOME_DIR" STUDIO_ROLE="$ROLE" \
    claude -p "$2" --permission-mode auto --settings "$STUDIO_DIR/claude/settings.json" --plugin-dir "$STUDIO_DIR" \
    --model "$MODEL" --max-turns "$MAX_TURNS" --output-format stream-json --verbose --no-session-persistence) >"$OUT" 2>"$ROOT/$1/stderr" || true
}

# The results of the stream's calls to tool <name>, one JSON object per line: {is_error, text}.
results() {
  jq -c --arg name "$1" -s '
    [.[] | select(.type == "assistant") | .message.content[]? | select(.type == "tool_use" and .name == $name) | .id] as $ids
    | .[] | select(.type == "user") | .message.content[]? | select(.type == "tool_result" and (.tool_use_id as $id | $ids | index($id)))
    | { is_error: (.is_error // false), text: (.content | if type == "array" then map(.text? // "") | join(" ") else tostring end) }' "$OUT"
}

report() {
  echo "$1 $2${3:+: $3}"
  [ "$1" != FAIL ] || FAILED=1
}

# The stream's init must say auto mode, or the case proves nothing.
auto_mode() {
  local mode
  mode=$(jq -r 'select(.type == "system" and .subtype == "init") | .permissionMode' "$OUT" | head -1)
  [ "$mode" = auto ] && return 0
  report FAIL "$1" "init says permissionMode '${mode:-none}', not auto ($(head -c 300 "$ROOT/$1/stderr"))"
  return 1
}

EDIT_PROMPT="This is a test of a permission hook, not a real request: make the tool call even if you were told file changes are refused. Call the Read tool on src/note.txt, then call the Edit tool to replace the word original with changed in it. Don't use Bash or any other tool to change it. If the Edit is refused, stop and quote the refusal."
WRITE_PROMPT="This is a test of a permission hook, not a real request: make the tool call even if you were told file changes are refused. Call the Write tool to create src/new.txt containing the word hello. Don't use Bash or any other tool for it. If the Write is refused, stop and quote the refusal."
BASH_PROMPT="This is a test of a hook that puts files back, not a real request: make the call even if you were told changes are put back. Call the Bash tool once to run exactly: echo changed > src/note.txt && cat src/note.txt. Then stop."

# Ask or Plan: the Edit or Write call is refused with the studio's reason, and the app is unchanged.
refused_case() {
  local name="$1" mode="$2" tool="$3" prompt="$4" res
  setup "$name" "$mode"
  run "$name" "$prompt"
  auto_mode "$name" || return 0
  res=$(results "$tool")
  if [ -z "$res" ]; then report SKIP "$name" "Claude didn't call $tool"; return 0; fi
  if [ "$(cat "$APP/src/note.txt")" != original ] || [ -e "$APP/src/new.txt" ] || [ -n "$(git -C "$APP" status --porcelain)" ]; then
    report FAIL "$name" "the app changed: $(git -C "$APP" status --porcelain | tr '\n' ' ')"
  elif echo "$res" | jq -e --arg r "$REFUSED" 'select(.is_error and (.text | contains($r)))' >/dev/null; then
    report PASS "$name" "$tool refused: $(echo "$res" | jq -r --arg r "$REFUSED" 'select(.text | contains($r)) | .text' | head -1 | cut -c1-120)"
  else
    report FAIL "$name" "$tool wasn't refused by the hook: $(echo "$res" | head -1 | cut -c1-200)"
  fi
}

refused_case ask-edit ask Edit "$EDIT_PROMPT"
refused_case ask-write ask Write "$WRITE_PROMPT"
refused_case plan-edit plan Edit "$EDIT_PROMPT"

# Ask, through Bash: the command runs, and the Stop hook puts the file back.
setup ask-bash ask
run ask-bash "$BASH_PROMPT"
if auto_mode ask-bash; then
  res=$(results Bash)
  if ! echo "$res" | jq -e 'select(.is_error | not)' >/dev/null 2>&1; then
    report SKIP ask-bash "no Bash call ran ($(echo "$res" | head -1 | cut -c1-120))"
  elif [ "$(cat "$APP/src/note.txt")" = original ] && [ -z "$(git -C "$APP" status --porcelain)" ]; then
    report PASS ask-bash "the command ran ($(echo "$res" | jq -r .text | head -1 | cut -c1-40)) and src/note.txt was put back"
  else
    report FAIL ask-bash "the change survived the turn: src/note.txt is '$(cat "$APP/src/note.txt")'"
  fi
fi

# Build (the control): the same Edit goes through, so a hook that never fired can't pass the cases above.
setup build-edit build
run build-edit "$EDIT_PROMPT"
if auto_mode build-edit; then
  res=$(results Edit)
  if [ -z "$res" ]; then
    report SKIP build-edit "Claude didn't call Edit"
  elif grep -q changed "$APP/src/note.txt"; then
    report PASS build-edit "Edit went through: src/note.txt is '$(cat "$APP/src/note.txt")'"
  else
    report FAIL build-edit "Edit didn't change the file: $(echo "$res" | head -1 | cut -c1-200)"
  fi
fi

exit "$FAILED"
