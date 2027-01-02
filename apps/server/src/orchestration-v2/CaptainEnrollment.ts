import { ACTIVE_CAPTAIN_LIMIT, type CaptainPilot } from "@t3tools/contracts/threadTags";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadShell,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { localMailboxThread } from "./CaptainMailbox.ts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as ServerSettings from "../serverSettings.ts";

export function isPlannerCommand(
  message: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
) {
  return (
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    !message.guestMessageId &&
    !message.scheduledTaskId &&
    !message.senderThreadId &&
    !message.linkedSender &&
    /^[$/]planner(?:\s|$)/u.test(message.text)
  );
}

export function isNewLocalPlanner(thread: OrchestrationV2ThreadShell | OrchestrationV2AppThread) {
  return (
    thread.createdBy === "user" &&
    !thread.captainId &&
    !thread.historyOrigin &&
    !thread.handoff &&
    !thread.lineage.sideChatContextThreadId &&
    localMailboxThread(thread) &&
    (!("latestRunId" in thread) || (!thread.latestRunId && !thread.latestUserMessageAt)) &&
    (!("forkedFrom" in thread) || !thread.forkedFrom)
  );
}

// A launch and the first user message share the same compare-and-update guard.
export const enrollCaptain = Effect.fn("Captain.enroll")(function* (
  id: string,
  project: string,
  name: string,
  service: ServerSettings.ServerSettingsService["Service"],
  planner?: ServerSettings.PlannerCommit,
) {
  let current = (yield* service.getSettings).captainPilot;
  for (let attempt = 0; attempt <= ACTIVE_CAPTAIN_LIMIT; attempt++) {
    if (current.mode !== "active" || !current.mailbox || !current.automatic) break;
    const present = current.roster.find((r) => r.captain === id);
    if (present) {
      if (present.project === project) return { pilot: current, name: present.name };
      break;
    }
    if (current.roster.some((r) => r.predecessors?.some((prior) => prior.captain === id))) break;
    if (
      current.roster.some(
        (r) => r.name === name || r.predecessors?.some((prior) => prior.name === name),
      )
    )
      break;
    const before: CaptainPilot = current;
    current = (yield* service.updateSettings(
      {
        captainPilot: {
          ...before,
          roster: [...before.roster, { name, captain: id, project, automatic: true }],
        },
      },
      (s) => Equal.equals(s.captainPilot, before),
      planner,
    )).captainPilot;
    if (Equal.equals(before, current)) break;
  }
  return undefined;
});
