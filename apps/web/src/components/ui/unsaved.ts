"use client";

import { useEffect } from "react";

const QUESTION = "Leave without saving? What you typed will be lost.";
let unsaved = 0;

/** Asks before leaving while a form has unsaved text. For navigation that is not a link. */
export const mayLeave = () => unsaved === 0 || window.confirm(QUESTION);

/** Next.js cannot block a navigation, so links are stopped before React sees the click. The browser's back button is not covered. */
export function useUnsavedWarning(active: boolean) {
  useEffect(() => {
    if (!active) return;
    unsaved += 1;
    const onUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    const onClick = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      const opensHere = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
      if (!link || !opensHere || link.getAttribute("target") === "_blank" || link.getAttribute("href")?.startsWith("#")) return;
      if (!mayLeave()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      unsaved -= 1;
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [active]);
}
