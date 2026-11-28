#!/bin/bash
# tgsend.sh "<text>"  - activate Telegram, click its message box, paste text, press Return.
set -e
OLD=$(pbpaste 2>/dev/null | head -c 4000 || true)
FRONT=""
for i in 1 2 3 4; do
  open -a Telegram; sleep 1.2
  FRONT=$(agent-desktop list-windows 2>/dev/null | jq -r '.data[] | select(.is_focused==true) | .app_name')
  [ "$FRONT" = "Telegram" ] && break
done
[ "$FRONT" = "Telegram" ] || { echo "Telegram not focused ($FRONT)"; exit 1; }
printf '%s' "$1" | pbcopy
agent-desktop --headed mouse-click --xy 920,762 >/dev/null 2>&1; sleep 0.3
agent-desktop --headed press cmd+v >/dev/null 2>&1; sleep 0.8
agent-desktop --headed press return >/dev/null 2>&1
printf '%s' "$OLD" | pbcopy
