#!/bin/sh
# Run from the repository root with two local upstream tags or commit IDs.
set -eu
test "$#" = 2 || { echo "usage: sh fork/features/captains/upstream-check.sh old new" >&2; exit 2; }
old=$(git rev-parse --verify --end-of-options "$1^{commit}")
new=$(git rev-parse --verify --end-of-options "$2^{commit}")
printf '# Captain compatibility review\n\n%s to %s\n' "$old" "$new"
check(){
  name=$1; pattern=$2; shift 2
  printf '\n## %s\n\n' "$name"
  git diff --name-status "$old" "$new" -- "$@" | head -40
  for ref in "$old" "$new"; do
    printf '\n%.12s  Matching declarations and uses\n' "$ref"
    git grep -nE "$pattern" "$ref" -- "$@" | cut -c 42-201 | head -16
  done
}
check 'Who can act and who launched the work?' 'launchedFrom|liveCaller|actsAsCaller|captain|mailbox|ownedBy' apps/server/src/mcp packages/contracts/src/orchestratorMcp.ts packages/contracts/src/orchestrationV2.ts
check 'Can a wake steer a busy turn or bypass a hold?' 'hasUnreadSteer|sendMode|settlesWithoutTimer|isQuietRunForShell|auto-settle|json_remove.*tags' ':(glob)apps/server/src/**/ScheduledTaskService.ts' apps/server/src/orchestration-v2/Orchestrator.ts apps/server/src/orchestration-v2/ProjectionStore.ts apps/server/src/orchestration-v2/ThreadSettlementService.ts
check 'Which clients can hide a request?' 'needsUserAction|hiddenThreadKeys|pendingSubagentRequest|threadListLayout' ':(glob)packages/client-runtime/src/state/thread*.ts' ':(glob)apps/mobile*/src/**/useThreadList.ts' apps/web/src/components/Sidebar.tsx
printf '\n## New migrations\n\n'
git diff --name-only --diff-filter=A "$old" "$new" -- ':(glob)**/Migrations/*.ts' ':(glob)**/migrations/*.ts'
