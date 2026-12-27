import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type { CaptainPilot } from "@t3tools/contracts/threadTags";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type * as ServerSettings from "../serverSettings.ts";
import { launchCommandId, unavailable } from "./threadAccess.ts";

// Only use a local, authenticated launcher. Never infer ownership from a name or group.
// Serialize with Labs edits through the settings service's compare-and-update guard.
export const enrollLauncher = Effect.fn("mcp.enrollLauncher")(function* (
  id: string,
  project: string,
  environment: string,
  service: ServerSettings.ServerSettingsService["Service"],
) {
  const name = "auto-" + (yield* launchCommandId(environment, id)).slice(-16);
  let current = (yield* service.getSettings.pipe(Effect.mapError(unavailable))).captainPilot;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (current.mode !== "active" || !current.mailbox || !current.automatic) break;
    const present = current.roster.find((r) => r.captain === id);
    if (present) {
      if (present.project === project) return { pilot: current, name: present.name };
      break;
    }
    if (current.roster.some((r) => r.predecessors?.some((prior) => prior.captain === id))) break;
    if (current.roster.length >= 100 || current.roster.some((r) => r.name === name)) break;
    const before: CaptainPilot = current;
    current = (yield* service
      .updateSettings(
        {
          captainPilot: {
            ...before,
            roster: [...before.roster, { name, captain: id, project, automatic: true }],
          },
        },
        (s) => Equal.equals(s.captainPilot, before),
      )
      .pipe(Effect.mapError(unavailable))).captainPilot;
  }
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "Automatic captain enrollment changed or the roster is full. Check Captain management before retrying.",
  });
});
