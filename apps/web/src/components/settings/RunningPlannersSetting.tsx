import { useGT } from "gt-react";
import { useMoveRunningPlannersToWorking } from "../../hooks/useMoveRunningPlannersToWorking";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function RunningPlannersSetting() {
  const gt = useGT();
  const setting = useSearchableSetting()("running-planners");
  const [enabled, setEnabled] = useMoveRunningPlannersToWorking();
  return (
    <SettingsRow
      {...setting}
      devicePreference
      description={gt`Unpinned planners return as soon as they finish or need you. Requires the Working section on this device.`}
      resetAction={
        enabled ? (
          <SettingResetButton
            ariaLabel={gt`Reset running planner placement to default`}
            onClick={() => setEnabled(false)}
          />
        ) : null
      }
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          aria-label={setting.title}
        />
      }
    />
  );
}
