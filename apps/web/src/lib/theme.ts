import { useSyncExternalStore } from "react";

export type Theme = "light" | "dark" | "system";

const STORAGE_KEY = "cfmail-theme";

function readStoredTheme(): Theme {
  if (typeof localStorage === "undefined") return "system";
  const v = localStorage.getItem(STORAGE_KEY);
  return v === "light" || v === "dark" ? v : "system";
}

function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function applyTheme(t: Theme): void {
  const isDark = t === "dark" || (t === "system" && systemPrefersDark());
  document.documentElement.classList.toggle("dark", isDark);
}

// One theme for the whole page: every useTheme() reads this, and the single OS
// listener only follows the system while the choice is "system".
let current: Theme = readStoredTheme();
const subscribers = new Set<() => void>();

export function initTheme(): void {
  applyTheme(current);
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (current === "system") applyTheme("system");
  });
}

function setTheme(t: Theme): void {
  if (t === "system") localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, t);
  current = t;
  applyTheme(t);
  for (const notify of subscribers) notify();
}

function subscribe(notify: () => void): () => void {
  subscribers.add(notify);
  return () => subscribers.delete(notify);
}

export function useTheme(): { theme: Theme; setTheme: (t: Theme) => void } {
  return { theme: useSyncExternalStore(subscribe, () => current), setTheme };
}
