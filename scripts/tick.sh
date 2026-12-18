#!/bin/bash
# Scheduler wrapper for cron / launchd: loads Node via nvm, keeps a Mac awake while
# work runs, and appends output to data/_logs/tick.log. Overlapping runs exit at once
# (the tick takes a lock), so calling this every 15 minutes is safe.
set -u
cd "$(dirname "$0")/.." || exit 1
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
for f in "$NVM_DIR/nvm.sh" /opt/homebrew/opt/nvm/nvm.sh /usr/local/opt/nvm/nvm.sh; do
  if [ -s "$f" ]; then . "$f" >/dev/null 2>&1; nvm use >/dev/null 2>&1; break; fi
done
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
mkdir -p data/_logs
WAKE=""
command -v caffeinate >/dev/null 2>&1 && WAKE="caffeinate -i"
{ echo "=== tick $(date -u +%Y-%m-%dT%H:%M:%SZ)"; $WAKE node --disable-warning=ExperimentalWarning src/cli.ts tick "$@"; } >> data/_logs/tick.log 2>&1
