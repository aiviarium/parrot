#!/bin/sh
# Tells the Rookery terminal that runs a coding agent what the agent is doing, from one of the agent's own hook
# events: status.sh <claude|codex> <Event>, with the event's JSON on standard input. It never fails, reads no file
# and writes nothing but an empty JSON object to its standard output, so a hook never changes what the CLI does.
# The mapping of events to states follows Orca's agent hooks (see THIRD_PARTY_NOTICES.md).
printf '{}\n'
payload=$(cat)
[ -n "${ROOKERY_STATUS_SOCKET-}" ] && [ -n "${ROOKERY_SESSION-}" ] || exit 0

cli=${1-}
event=${2-}
case $cli in
claude) app=claude-code ;;
codex) app=codex ;;
*) exit 0 ;;
esac

ask=
case $payload in
*'"tool_name":"AskUserQuestion"'* | *'"tool_name": "AskUserQuestion"'*) ask=1 ;;
esac
# A child agent's tool events say nothing about the lead's state.
child=
case $payload in
*'"agent_id"'*) child=1 ;;
esac

report=
case $cli:$event in
claude:SessionStart | codex:SessionStart | codex:Interrupt) report=state=idle ;;
claude:UserPromptSubmit | claude:ElicitationResult | codex:UserPromptSubmit | codex:PreToolUse | codex:PostToolUse)
  report=state=working
  ;;
claude:PreToolUse)
  if [ -n "$ask" ]; then
    report=state=blocked:kind=question
  elif [ -z "$child" ]; then
    report=state=working
  fi
  ;;
claude:PostToolUse | claude:PostToolUseFailure)
  [ -n "$child" ] || report=state=working
  ;;
claude:PermissionRequest)
  if [ -n "$ask" ]; then
    report=state=blocked:kind=question
  else
    report=state=blocked:kind=permission
  fi
  ;;
codex:PermissionRequest) report=state=blocked:kind=permission ;;
claude:Elicitation) report=state=blocked:kind=question ;;
claude:Stop | codex:Stop) report=state=done ;;
claude:StopFailure) report=state=error ;;
claude:SessionEnd) report=state=clear ;;
esac
[ -n "$report" ] || exit 0

if [ "$report" = state=clear ]; then
  body=$report
else
  body=$report:app=$app
fi
curl -sS --unix-socket "$ROOKERY_STATUS_SOCKET" --connect-timeout 0.5 --max-time 1.5 --data-binary "$body" \
  "http://localhost/v1/terminals/$ROOKERY_SESSION/status" >/dev/null 2>&1 || :
exit 0
