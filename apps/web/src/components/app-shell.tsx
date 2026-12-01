import { useLocation } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { useMailtoLinks } from "@/lib/use-mailto-links.ts";
import { AppShortcuts } from "./app-shortcuts.tsx";
import { ComposeDock } from "./compose-dock.tsx";
import { Sidebar } from "./sidebar.tsx";
import { TopBar } from "./top-bar.tsx";

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  useMailtoLinks();

  // A page restored from bfcache skips every route guard and may show whoever
  // was signed in when it was frozen, so it starts over.
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // The mobile drawer belongs to the path it was opened on, so navigating closes it.
  const [navOpenAt, setNavOpenAt] = useState<string | null>(null);
  const navOpen = navOpenAt === pathname;

  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      <TopBar onMenuClick={() => setNavOpenAt(navOpen ? null : pathname)} />
      <div className="flex min-h-0 flex-1">
        <Sidebar mobileOpen={navOpen} onClose={() => setNavOpenAt(null)} />
        <main className="min-w-0 flex-1 overflow-hidden bg-background">{children}</main>
      </div>
      <ComposeDock />
      <AppShortcuts />
    </div>
  );
}
