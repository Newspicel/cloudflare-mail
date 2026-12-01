import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRight,
  Check,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Search,
  Settings,
  SlidersHorizontal,
  Sun,
  WifiOff,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { authClient } from "@/lib/auth-client.ts";
import { cn } from "@/lib/cn.ts";
import { useDateTimeFmt } from "@/lib/prefs.ts";
import { disablePush } from "@/lib/push.ts";
import { meQuery, type SearchResult, searchHitView, searchQuery } from "@/lib/queries.ts";
import { useStreamStatus } from "@/lib/sse.ts";
import { type Theme, useTheme } from "@/lib/theme.ts";
import { type DateTimeFmt, formatStamp } from "@/lib/time.ts";
import { Logo } from "./logo.tsx";
import { NotificationBell } from "./notification-bell.tsx";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Kbd } from "./ui/kbd.tsx";

const SEARCH_DEBOUNCE_MS = 200;
const MIN_SEARCH_CHARS = 2;

export function TopBar({ onMenuClick }: { onMenuClick?: () => void }) {
  const { data } = useQuery(meQuery);

  return (
    <header className="flex h-[calc(3rem+env(safe-area-inset-top))] shrink-0 items-center gap-3 border-b bg-card px-3 pt-[env(safe-area-inset-top)] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] sm:pl-[max(1rem,env(safe-area-inset-left))] sm:pr-[max(1rem,env(safe-area-inset-right))]">
      <div className="flex flex-1 items-center gap-3">
        <Button
          variant="ghost"
          size="icon"
          onClick={onMenuClick}
          className="shrink-0 md:hidden"
          aria-label="Toggle menu"
        >
          <Menu />
        </Button>
        <div className="flex items-center gap-2">
          <Logo className="h-7 w-7 rounded-md shadow-black/[0.06] shadow-sm" />
          <span className="hidden font-semibold text-[13px] tracking-tight sm:inline">cfmail</span>
        </div>
      </div>

      <SearchBox />

      <div className="flex flex-1 items-center justify-end gap-1">
        <StreamStatusIndicator />
        <NotificationBell />
        <AccountMenu email={data?.user?.email} name={data?.user?.name} image={data?.user?.image} />
      </div>
    </header>
  );
}

// Shown only while the live-update stream is down; EventSource keeps retrying
// on its own, this just makes the gap visible.
function StreamStatusIndicator() {
  const status = useStreamStatus();
  if (status === "connected") return null;
  return (
    <span
      title="Live updates disconnected — reconnecting…"
      className="grid size-8 shrink-0 place-items-center text-muted-foreground"
    >
      <WifiOff className="size-4 animate-pulse" aria-label="Reconnecting" />
    </span>
  );
}

const THEME_OPTIONS: { value: Theme; label: string; icon: typeof Monitor }[] = [
  { value: "system", label: "System", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
];

// Every sign-out goes through here: drop this user's cached mail, then replace
// the entry so the mailbox isn't one Back away.
// `keepPush` is for signing straight back in as the same person (a step-up),
// where dropping this device's push subscription would silently mute it.
export async function signOut(qc: QueryClient, opts?: { keepPush?: boolean }) {
  if (!opts?.keepPush) await disablePush().catch(() => {});
  await authClient.signOut();
  qc.clear();
  window.location.replace("/login");
}

function AccountMenu({
  email,
  name,
  image,
}: {
  email?: string | null;
  name?: string | null;
  image?: string | null;
}) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const { theme, setTheme } = useTheme();
  const initial = name?.[0]?.toUpperCase() ?? email?.[0]?.toUpperCase() ?? "?";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="shrink-0 rounded-full outline-none transition focus-visible:ring-2 focus-visible:ring-ring/45"
        aria-label="Account menu"
      >
        <Avatar className="size-8 bg-primary/12 text-[12px] font-semibold text-primary transition hover:bg-primary/20">
          {image && <AvatarImage src={image} alt={name ?? email ?? ""} />}
          <AvatarFallback>{initial}</AvatarFallback>
        </Avatar>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="min-w-[13rem]">
        {email && (
          <>
            <DropdownMenuLabel className="truncate normal-case">{email}</DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem onClick={() => nav({ to: "/app/settings" })}>
          <Settings /> Settings
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Theme</DropdownMenuLabel>
        {THEME_OPTIONS.map((opt) => (
          <DropdownMenuItem
            key={opt.value}
            closeOnClick={false}
            onClick={() => setTheme(opt.value)}
          >
            <opt.icon /> {opt.label}
            {theme === opt.value && <Check className="ml-auto !text-primary" />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => signOut(qc)}>
          <LogOut /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SearchBox() {
  const nav = useNavigate();
  const fmt = useDateTimeFmt();
  const [raw, setRaw] = useState("");
  const [debounced, setDebounced] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  useEffect(() => {
    const trimmed = raw.trim();
    if (trimmed.length < MIN_SEARCH_CHARS) return;
    const handle = setTimeout(() => setDebounced(trimmed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [raw]);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const term = raw.trim().length < MIN_SEARCH_CHARS ? "" : debounced;
  const { data, isLoading, isError, refetch } = useQuery(searchQuery({ q: term }));
  // Results trail the input by the debounce; never act on hits for an older query.
  const fresh = term === raw.trim();
  const pending = !fresh || (isLoading && !data);
  const hits = fresh ? (data?.results ?? []) : [];

  function go(result: SearchResult) {
    setOpen(false);
    setRaw("");
    inputRef.current?.blur();
    nav({
      to: "/app/m/$mailboxId/t/$threadId",
      params: { mailboxId: result.mailboxId, threadId: result.threadId },
      search: { view: searchHitView(result), msg: result.messageId },
    });
  }

  function goToSearch() {
    const q = raw.trim();
    setOpen(false);
    inputRef.current?.blur();
    nav({ to: "/app/search", search: q ? { q } : {} });
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      setOpen(false);
      inputRef.current?.blur();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(0, Math.min(i + 1, hits.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const hit = hits[activeIdx];
      if (hit) go(hit);
      else goToSearch();
    }
  }

  const showDropdown = open && raw.trim().length >= MIN_SEARCH_CHARS;

  return (
    <div ref={rootRef} className="relative w-full max-w-xl">
      <label className="flex items-center gap-2 rounded-full border bg-muted/60 px-3.5 py-1.5 text-[13px] text-muted-foreground transition focus-within:border-ring focus-within:bg-card focus-within:ring-2 focus-within:ring-ring/30">
        <Search className="h-3.5 w-3.5" />
        <input
          ref={inputRef}
          value={raw}
          onChange={(e) => {
            setRaw(e.target.value);
            setOpen(true);
            setActiveIdx(0);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search mail…"
          className="w-full bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
          aria-label="Search mail"
          aria-expanded={showDropdown}
          aria-controls={showDropdown ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={
            showDropdown && hits[activeIdx] ? `${listId}-${activeIdx}` : undefined
          }
          // eslint-disable-next-line react-doctor/no-redundant-roles -- plain text input is not a combobox by default; role is required to pair with aria-expanded/aria-controls for this custom search dropdown.
          role="combobox"
        />
        <button
          type="button"
          onClick={goToSearch}
          className="shrink-0 rounded-full p-1 text-muted-foreground transition hover:bg-accent hover:text-foreground"
          aria-label="Advanced search"
          title="Advanced search"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
        </button>
        <Kbd className="hidden min-w-0 shrink-0 gap-0.5 bg-card text-[10px] sm:inline-flex">/</Kbd>
      </label>

      {showDropdown && (
        <div className="absolute top-full right-0 left-0 z-40 mt-2 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-black/10 shadow-lg">
          {pending ? (
            <div role="status" className="p-3 text-[12px] text-muted-foreground">
              Searching…
            </div>
          ) : isError ? (
            <div role="status" className="flex items-center justify-between gap-2 p-3 text-[12px]">
              <span className="text-destructive">Search failed</span>
              <Button variant="outline" size="sm" onClick={() => refetch()}>
                Retry
              </Button>
            </div>
          ) : hits.length === 0 ? (
            <div role="status" className="p-3 text-[12px] text-muted-foreground">
              No matches
            </div>
          ) : null}
          <div
            id={listId}
            role="listbox"
            aria-label="Search results"
            className={cn("max-h-[60vh] overflow-y-auto", hits.length > 0 && "p-1")}
          >
            {hits.map((r, i) => (
              <div
                key={r.messageId}
                id={`${listId}-${i}`}
                role="option"
                tabIndex={-1}
                aria-selected={i === activeIdx}
              >
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => go(r)}
                  onMouseEnter={() => setActiveIdx(i)}
                  className={cn(
                    "flex w-full flex-col gap-0.5 rounded-md px-3 py-2 text-left text-[13px]",
                    i === activeIdx ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{r.fromName ?? r.fromAddr}</span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {formatWhen(r.receivedAt ?? r.sentAt, fmt)}
                    </span>
                  </div>
                  <div className="truncate text-[12px]">{r.subject || "(no subject)"}</div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[11px] text-muted-foreground">
                      {r.snippet || r.fromAddr}
                    </span>
                    <span className="shrink-0 rounded border bg-muted px-1 text-[10px] text-muted-foreground">
                      {r.mailboxAddress}
                    </span>
                  </div>
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={goToSearch}
            className="flex w-full items-center gap-2 border-t px-3 py-2 text-left text-[12px] text-muted-foreground transition hover:bg-muted/60 hover:text-foreground"
          >
            <Search className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              Search all mail for “<span className="font-medium text-foreground">{raw.trim()}</span>
              ”
            </span>
            <ArrowRight className="ml-auto h-3.5 w-3.5 shrink-0" />
          </button>
        </div>
      )}
    </div>
  );
}

function formatWhen(iso: string | null, fmt: DateTimeFmt): string {
  return iso ? formatStamp(iso, fmt) : "";
}
