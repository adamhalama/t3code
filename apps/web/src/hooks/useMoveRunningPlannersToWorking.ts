import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

// Like shelf expansion, this preference belongs to the viewer across connected environments.
export function useMoveRunningPlannersToWorking() {
  return useLocalStorage("t3code:sidebar:move-running-planners", false, Schema.Boolean);
}

export function useMoveRunningPersonalToWorking() {
  return useLocalStorage("t3code:sidebar:move-running-personal", false, Schema.Boolean);
}
