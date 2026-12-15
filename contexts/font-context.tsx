"use client";

import { useIsClient } from "@/hooks/use-is-client";
import * as React from "react";

export type FontOption = "inter" | "manrope" | "system";

const FONT_STORAGE_KEY = "app-font";
const FONT_CHANGE_EVENT = "app-font-change";
const FONT_OPTIONS: readonly FontOption[] = ["inter", "manrope", "system"];
const DEFAULT_FONT: FontOption = "inter";

export interface FontContextValue {
  font: FontOption;
  setFont: (font: FontOption) => void;
}

export const FontContext = React.createContext<FontContextValue | null>(null);

function isFontOption(value: unknown): value is FontOption {
  return FONT_OPTIONS.includes(value as FontOption);
}

// Used when localStorage is unavailable (privacy mode, blocked storage), so the
// choice still applies for the rest of the visit.
let memoryFont: FontOption = DEFAULT_FONT;

function readFont(): FontOption {
  try {
    const stored = localStorage.getItem(FONT_STORAGE_KEY);
    return isFontOption(stored) ? stored : memoryFont;
  } catch {
    return memoryFont;
  }
}

function subscribe(onChange: () => void) {
  window.addEventListener(FONT_CHANGE_EVENT, onChange);
  // Keeps other tabs in step when the font changes in one of them.
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(FONT_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function FontProvider({ children }: { children: React.ReactNode }) {
  // The server and the hydration render use the default font; the stored
  // choice is read on the client afterwards, as before.
  const font = React.useSyncExternalStore(
    subscribe,
    readFont,
    () => DEFAULT_FONT,
  );
  const isClient = useIsClient();

  React.useEffect(() => {
    if (!isClient) return;
    const root = document.documentElement;
    root.classList.remove("font-inter", "font-manrope", "font-system");
    root.classList.add(`font-${font}`);
  }, [font, isClient]);

  const setFont = React.useCallback((newFont: FontOption) => {
    memoryFont = newFont;
    try {
      localStorage.setItem(FONT_STORAGE_KEY, newFont);
    } catch {
      // Not persisted; memoryFont keeps it for this visit.
    }
    window.dispatchEvent(new Event(FONT_CHANGE_EVENT));
  }, []);

  const value = React.useMemo(() => ({ font, setFont }), [font, setFont]);

  return <FontContext.Provider value={value}>{children}</FontContext.Provider>;
}

export function useFont() {
  const context = React.useContext(FontContext);
  if (!context) {
    throw new Error("useFont must be used within a FontProvider");
  }
  return context;
}
