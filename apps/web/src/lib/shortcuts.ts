import { useEffect, useRef } from "react";

type Handler = (e: KeyboardEvent) => void;

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return false;
}

// Keys typed inside an open dialog or menu belong to it, not to the page behind.
const OVERLAY = "[role=dialog],[role=alertdialog],[role=menu],[role=listbox]";

export function useKeyboardShortcuts(handler: Handler): void {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || e.isComposing) return;
      if (isEditable(e.target)) return;
      if (e.target instanceof Element && e.target.closest(OVERLAY)) return;
      ref.current(e);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
