// fork: Windows toggles Caps on keydown. Only undo a hold used in the main composer.
export function installWindowsCapsLayer(restore: (toggledOn: boolean) => void) {
  let editor: Element | null = null;
  let toggledOn: boolean | undefined;
  let tap: string | undefined;
  const swallowed = new Set<string>();

  function reset() {
    editor = null;
    toggledOn = undefined;
    tap = undefined;
    swallowed.clear();
  }

  function onKey(event: KeyboardEvent) {
    if (
      !event.isTrusted ||
      (!editor && toggledOn === undefined && !swallowed.size && event.code !== "CapsLock")
    )
      return;
    const { code } = event;
    const down = event.type === "keydown";
    const target = event.target instanceof Element ? event.target : null;
    const unmodified =
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.isComposing &&
      event.keyCode !== 229;
    if (down && code === "CapsLock") {
      if (!event.repeat) {
        tap = undefined;
        editor =
          !swallowed.size && unmodified && !target?.closest("[data-side-chat-pane]")
            ? (target?.closest('form[data-caps-layer] [data-testid="composer-editor"]') ?? null)
            : null;
      }
      return;
    }

    let action: string | undefined;
    if (!down && code === "CapsLock") {
      if (toggledOn !== undefined) restore(toggledOn);
      toggledOn = undefined;
      action = tap;
    } else if (!down) {
      if (!swallowed.delete(code)) return;
      if (code === tap) action = tap;
    } else if (event.repeat) {
      // A letter can keep repeating after the user releases F or Caps first.
      if (!swallowed.has(code)) return;
    } else {
      tap = undefined;
      if (!editor?.closest("form[data-caps-layer]") || !editor.contains(target) || !unmodified) {
        editor = null;
        return;
      }
      if (swallowed.has("KeyF") && /^Key[ASONJK]$/.test(code)) {
        action = code;
      } else if (!swallowed.size && (code === "KeyF" || code === "KeyM")) {
        tap = code;
        toggledOn = event.getModifierState("CapsLock");
      } else {
        editor = null;
        return;
      }
      swallowed.add(code);
    }
    if (code !== "CapsLock") {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    if (action) tap = undefined;
    const destination = editor;
    if (code === "CapsLock") editor = null;
    if (action && unmodified && destination?.contains(target)) {
      destination.dispatchEvent(
        new CustomEvent("t3:composerShortcut", { bubbles: true, detail: action }),
      );
    }
  }

  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKey, true);
  window.addEventListener("blur", reset);
}
