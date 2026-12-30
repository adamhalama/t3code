// fork: only the focused app window can request a fixed Caps Lock down/up pair.
import type { BrowserWindow } from "electron";
import { RESTORE_CAPS_LOCK_CHANNEL } from "../ipc/channels.ts";

const library = "t3-user32-caps";
const VK_CAPITAL = 0x14;
let user32: Promise<typeof import("ffi-rs")> | undefined;

async function restore(window: BrowserWindow, toggledOn: boolean) {
  user32 ??= import("ffi-rs").then((ffi) => {
    ffi.open({ library, path: "user32.dll" });
    return ffi;
  });
  const { load, DataType } = await user32;
  if (window.isDestroyed() || !window.isFocused() || !window.webContents.isFocused()) return;
  const state = (funcName: string) =>
    load({
      library,
      funcName,
      retType: DataType.I16,
      paramsType: [DataType.I32],
      paramsValue: [VK_CAPITAL],
    });
  // Skip a stale request if the user pressed Caps again or the toggle already changed.
  if (state("GetAsyncKeyState") & 0x8000 || Boolean(state("GetKeyState") & 1) !== toggledOn) return;

  // Win64 INPUT is 40 bytes. Its union starts at offset 8 (KEYBDINPUT.wVk).
  const size = 40;
  const inputs = Buffer.alloc(2 * size);
  for (const offset of [0, size]) {
    inputs.writeUInt32LE(1, offset); // INPUT_KEYBOARD
    inputs.writeUInt16LE(VK_CAPITAL, offset + 8);
  }
  inputs.writeUInt32LE(2, size + 12); // KEYEVENTF_KEYUP
  const sent = load({
    library,
    funcName: "SendInput",
    retType: DataType.U32,
    paramsType: [DataType.U32, DataType.U8Array, DataType.I32],
    paramsValue: [2, inputs, size],
  });
  if (sent !== 2) throw new Error("Windows failed to restore Caps Lock");
}

export function installCapsLockRestore(window: BrowserWindow, onError: (cause: unknown) => void) {
  const contents = window.webContents;
  contents.ipc.on(RESTORE_CAPS_LOCK_CHANNEL, (event, toggledOn: unknown) => {
    if (event.senderFrame !== contents.mainFrame || typeof toggledOn !== "boolean") return;
    void restore(window, toggledOn).catch(onError);
  });
}
