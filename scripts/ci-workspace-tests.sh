#!/usr/bin/env bash
# Keep summaries readable in Actions, including when multiple workspaces fail.
# Preserve the complete diagnostic output in the uploaded test log.
set -eu
result=0
npm run test:ci > workspace-tests.log 2>&1 || result=$?
grep -E '^(> |PASS |FAIL |Tests:|Test Suites:|[[:space:]]*Tests  |Jest:|npm error|  ● )' workspace-tests.log || true
if [ "$result" -ne 0 ]; then
  grep -A 15 -E '^  ● |^FAIL ' workspace-tests.log || true
  tail -n 30 workspace-tests.log
fi
exit "$result"
