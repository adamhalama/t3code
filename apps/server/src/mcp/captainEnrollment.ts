import * as Effect from "effect/Effect";
import { enrollCaptain } from "../orchestration-v2/CaptainEnrollment.ts";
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
  const enrolled = yield* enrollCaptain(id, project, name, service).pipe(
    Effect.mapError(unavailable),
  );
  if (enrolled) return enrolled;
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "Automatic captain enrollment changed or the roster is full. Check Captain management before retrying.",
  });
});
