import { useGT } from "gt-react";
import {
  useMoveRunningPersonalToWorking,
  useMoveRunningPlannersToWorking,
} from "../../hooks/useMoveRunningPlannersToWorking";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function RunningPlannersSetting() {
  const gt = useGT();
  const search = useSearchableSetting();
  const setting = search("running-planners");
  const personal = search("running-personal");
  const [foldPersonal, setFoldPersonal] = useMoveRunningPersonalToWorking();
  const [enabled, setEnabled] = useMoveRunningPlannersToWorking();
  return (
    <>
      <SettingsRow
        {...personal}
        devicePreference
        description={gt`Keep conversations you start visible until you settle them. Turn this on to move them to Working only during a run.`}
        resetAction={
          foldPersonal ? (
            <SettingResetButton
              ariaLabel={gt`Reset personal thread placement to default`}
              onClick={() => setFoldPersonal(false)}
            />
          ) : null
        }
        control={
          <Switch
            checked={foldPersonal}
            onCheckedChange={(checked) => setFoldPersonal(Boolean(checked))}
            aria-label={personal.title}
          />
        }
      />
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
    </>
  );
}
