# cloudflare-mail

A self-hostable, Gmail-style mail client that runs entirely on Cloudflare — one Worker serves the React app, the REST API, inbound mail (`email()`), IMAP over inbound TCP (`connect()`), and scheduled cleanup (`scheduled()`).

- **Four mailbox types**, all first-class with RBAC from day one:
  - `personal` — individual inbox
  - `group` — shared inbox with per-user READ / WRITE / MANAGE bit flags
  - `service` — send-only (no-reply style); inbound to these addresses is rejected
  - `temp` — disposable, TTL-based, random local-part, auto-collected by cron
- **Multi-domain** across primary + sub-domains
- **Gmail-style UI** — 3-pane layout, compose dock, SSE-driven live updates
- **Full-text search** over subjects, bodies, and recipients (D1 FTS5)
- **Organization** — labels, folders, reminders, and per-mailbox automation rules
- **Inbound pipeline** — threading, spam scoring (auth + heuristics + optional Spamhaus and Workers AI), gateway PGP decrypt, one-click unsubscribe, calendar (`.ics`) parsing, blocklist
- **IMAP4rev1 server** — read your mail in Apple Mail, Thunderbird or Outlook, with `IDLE` push, per-mailbox app passwords, and the same RBAC as the web app
- **MCP server** — point Claude or any MCP client at your mailbox to search, read, label and send, signed in as you over OAuth, with the same RBAC as the web app
- **Push notifications** (Web Push, and APNs for the iOS app with no mail content passing through Apple) and a tracking-pixel image proxy
- **Sender brand logos** — BIMI lookups, sanitized and cached, shown in the web app and on iOS
- **Native iOS app** — SwiftUI client on the same API and SSE stream (`apps/ios`)
- **Everything on Cloudflare** — no external database, no SMTP servers to run

> Status: actively developed. Auth, RBAC, inbound/outbound mail, threading, search, labels/folders/rules, spam, PGP, reminders, calendar, push, temp GC, SSE, and MCP are wired end-to-end, with a Vitest suite covering the worker pipelines. Contributions welcome.
>
> IMAP is built and tested but needs Cloudflare's **inbound TCP for Workers** (private beta at time of writing) plus a Spectrum application to reach it — see [IMAP access](#6-imap-access-optional).

## Stack

| Layer         | Choice                                                             |
| ------------- | ------------------------------------------------------------------ |
| Runtime       | Cloudflare Workers (single Worker: `fetch` + `email` + `scheduled` + `connect` + Durable Objects) |
| Storage       | D1 (SQLite, metadata), R2 (raw MIME + attachments), DO (SSE fan-out) |
| Inbound       | Cloudflare Email Routing → Worker `email()` handler                |
| IMAP          | Cloudflare Spectrum (TLS terminated) → Worker `connect()` handler  |
| MCP           | Streamable HTTP (JSON-RPC 2.0) on the Worker's `fetch()` handler   |
| Outbound      | Cloudflare Email Service (`env.EMAIL.send()`)                      |
| Auth          | [Better Auth](https://better-auth.com) on D1                       |
| MIME          | [postal-mime](https://github.com/postalsys/postal-mime) (parse), [mimetext](https://github.com/muratgozel/MIMEText) (build for archived copy) |
| API           | [Hono](https://hono.dev) + [Drizzle ORM](https://orm.drizzle.team) |
| Frontend      | React 19, Vite, Tailwind v4, shadcn/ui, TanStack Router + Query    |
| Tooling       | pnpm · Turborepo · Biome v2 · oxlint · tsc (TypeScript 7, native) |

## Architecture

One Worker owns every code path. There is no separate API service, no message queue worker, no static-asset host — just `apps/worker` with the bindings declared in `apps/worker/wrangler.jsonc`.

```mermaid
flowchart LR
  Browser["Browser SPA<br/>(apps/web)"]
  Inbound["Cloudflare<br/>Email Routing"]
  MailApp["Mail app<br/>(IMAP client)"]
  McpClient["AI client<br/>(MCP)"]
  Cron["Cloudflare<br/>Cron Trigger"]
  Sender["Outbound recipient<br/>(env.EMAIL.send)"]

  subgraph Worker["apps/worker (single Worker)"]
    direction TB
    Fetch["fetch()<br/>Hono API + SPA assets"]
    Email["email()<br/>inbound handler"]
    Connect["connect()<br/>IMAP4rev1 server"]
    Scheduled["scheduled()<br/>temp-mailbox GC"]
    Hub["UserHub<br/>(Durable Object, SSE fan-out)"]
  end

  D1[("D1<br/>metadata")]
  R2[("R2<br/>raw MIME + attachments")]
  Assets[("ASSETS<br/>Vite build")]

  Browser -- "/api/* (fetch + SSE)" --> Fetch
  McpClient -- "/api/mcp (JSON-RPC)" --> Fetch
  Browser -- "/ (static)" --> Assets
  Assets --> Fetch
  Inbound --> Email
  MailApp -- "TCP 993 via Spectrum" --> Connect
  Cron --> Scheduled
  Fetch --> D1
  Fetch --> R2
  Fetch --> Hub
  Email --> D1
  Email --> R2
  Email --> Hub
  Connect --> D1
  Connect --> R2
  Hub -- "IDLE wake-ups" --> Connect
  Scheduled --> D1
  Scheduled --> R2
  Fetch -- "compose / reply" --> Sender
  Hub -- "SSE events" --> Browser
```

Bindings the Worker depends on (see `wrangler.jsonc`):

| Binding     | Type            | Purpose                                                          |
| ----------- | --------------- | ---------------------------------------------------------------- |
| `DB`        | D1              | Mailboxes, threads, messages, RBAC, FTS5 search                  |
| `BLOBS`     | R2              | Raw inbound `.eml`, archived sent copies, attachments, drafts    |
| `EMAIL`     | Send Email      | Outbound `env.EMAIL.send()` via Cloudflare Email Sending         |
| `USER_HUB`  | Durable Object  | Per-user SSE fan-out (`message_*`, `mailbox_*` events)           |
| `ASSETS`    | Static Assets   | Vite-built SPA, SPA fallback, `/api/*` routed to Worker first    |
| Cron        | `*/1 * * * *`   | `scheduled()` deletes expired temp mailboxes + their R2 keys     |
| Email route | Email Routing   | `email()` parses inbound, stores in R2/D1, broadcasts via DO     |

## Structure

```
apps/
  ios/       # Native SwiftUI client (Xcode project, no dependencies)
  web/       # Vite + React 19 SPA (served as Static Assets from the Worker)
  worker/    # Cloudflare Worker — fetch + email + scheduled + UserHub DO
packages/
  db/        # Drizzle schema + D1 migrations
  shared/    # Zod schemas, permission bits, event types
```

Key files to orient from:

- `apps/worker/src/index.ts` — handler exports
- `apps/worker/src/mail/receive.ts`, `apps/worker/src/mail/send.ts` — mail pipelines
- `apps/worker/src/imap/` — IMAP wire protocol, session state machine, mail-model bridge
- `apps/worker/src/api/mcp.ts`, `apps/worker/src/mcp/` — MCP transport, tool surface, mail-model bridge
- `apps/worker/src/permissions.ts` — single RBAC checker
- `apps/worker/src/hub.ts` — SSE fan-out Durable Object
- `packages/db/src/schema.ts` — data model
- `apps/ios/README.md` — the iOS app (same API, same SSE stream, nothing extra to deploy)

## Quick start

The goal: fork, connect the repo to Cloudflare, open the URL, create the admin account in the browser. Deploys happen automatically on every push to `main` via Workers Builds — no `wrangler deploy`, no `wrangler secret put`, no editing env vars in `wrangler.jsonc`. Per-domain config (which mailbox kinds, who can create what) is configured in the in-app admin panel.

### 1. Prerequisites

- A Cloudflare account on the **Workers Paid** plan (Email Sending requires it)
- A domain on Cloudflare with **Email Routing** enabled (per email-domain DNS still needs the standard MX + SPF/DKIM/DMARC records — the admin UI shows you what to paste)
- Node 22+, pnpm 12+

### 2. Install

```bash
git clone https://github.com/Newspicel/cloudflare-mail.git
cd cloudflare-mail
pnpm install
```

### 3. Provision resources (one time)

```bash
# D1 database — copy the printed database_id into apps/worker/wrangler.jsonc
pnpm --filter @cfmail/worker exec wrangler d1 create cfmail

# R2 bucket (name is referenced from wrangler.jsonc)
pnpm --filter @cfmail/worker exec wrangler r2 bucket create cfmail-blobs
```

Commit the updated `wrangler.jsonc` (with the new `database_id`) and push.

### 4. Connect the repo to Workers Builds

Deploys are handled by Cloudflare Workers Builds — connect once and every push to `main` builds and ships automatically.

1. Cloudflare dashboard → **Workers & Pages** → your worker → **Settings → Build**.
2. **Connect** your fork of the repo.
3. Set:
   - **Build command:** `pnpm run build`
   - **Deploy command:** `pnpm run deploy`
   - **Root directory:** `/`
   - **Production branch:** `main`
4. Save. The next push to `main` (or a manual "Retry build") checks, builds, migrates and deploys.

That's the whole deploy. The `deploy` script first runs `pnpm check` (lint, typecheck, every test) and stops there on red, so a broken `main` never reaches production. It then records a D1 time-travel bookmark in the build log, applies pending migrations (`@cfmail/db migrate --remote`) and runs `wrangler deploy`, so schema changes ship with the code. `pnpm lint` refuses a migration that drops or rebuilds a table unless the file says why that is safe. No secrets to set: the auth secret is lazy-generated on first request and stored in D1 (`system_config`). The app URL is derived from the request `Host` header, so whatever custom domain you bind to the Worker in the Cloudflare dashboard becomes your app URL automatically.

> Prefer the CLI? You can still deploy by hand with `pnpm run deploy` from a checkout authenticated via `wrangler login`.

### 5. First-run setup (in the browser)

1. Bind a custom domain to the deployed Worker (Cloudflare dashboard → Workers → your worker → Custom Domains).
2. Open that URL. The first visit shows a **Create administrator** form — this becomes the system admin.
3. Sign in. From the admin panel:
   - **Domains** tab → add the email domains you'll use, and tick which mailbox kinds each allows (`personal`, `group`, `service`, `temp`). The DNS-health badges and DNS records you need are shown inline.
   - **Users** tab → invite teammates (email link) or create accounts directly. Per-user, per-domain mailbox-kind grants live here.
   - Set the **Transactional email** from-address (must be on a verified Email Sending domain) so password reset and invite emails can go out.
   - Optional, **Blocking** tab → paste a [Spamhaus DQS](https://portal.spamhaus.com/dqs/) query key to switch on reputation lookups: ZEN on the connecting host, DBL + ZRD on the sender, EHLO and link domains, AuthBL on IMAP logins, and — on plans that include the Hash Blocklist — HBL on links, addresses, crypto wallets and attachments. Listed senders are refused at SMTP with the listing named; content signals only raise the spam score. The key is verified against Spamhaus' test points before it is stored, which is also how the plan's datasets are detected. Without one these lookups are skipped — the free public zones refuse queries that arrive via a Worker's DoH resolver.
4. In Cloudflare: enable **Email Routing** per zone, route catch-all → this Worker, and verify the zone under **Email Sending**.

### 6. IMAP access (optional)

Mail apps talk to the same Worker over TCP. Cloudflare Spectrum terminates TLS and routes the raw socket to the `connect()` handler, so there is no separate IMAP server to run and no `STARTTLS` — connect on the implicit-TLS port.

1. In the Cloudflare dashboard, create a **Spectrum application**: TCP, port `993`, origin = this Worker. (Inbound TCP for Workers is in private beta — you may need to request access.)
2. In the app's admin panel → **Domains** tab → **IMAP access**, enter that Spectrum hostname and port. Until this is set, the app hides IMAP from users.
3. Each user creates their own credentials in **Settings → IMAP access**: pick a mailbox, name the device, and copy the generated app password (shown once).

Client settings are then: server = the Spectrum hostname, port `993`, SSL/TLS, username = the mailbox address, password = the app password. One password unlocks one mailbox; revoking it cuts that client off immediately, and losing access to a shared mailbox revokes it automatically.

Folders map onto the app's own model: `INBOX`, `Sent`, `Spam`, `Trash`, plus each of your custom folders. Moving mail, flagging it, and deleting it in a mail app shows up in the web UI live, and vice versa.

### 7. MCP access (optional)

The Worker also speaks [MCP](https://modelcontextprotocol.io) at `/api/mcp`, so an AI client can work your mail: search it, read threads, label and star, and send or reply. Same Worker, same RBAC — no extra deployment, and nothing to enable.

A client connects as **you**, over OAuth: point it at `https://<your-host>/api/mcp` (shown under **Settings → Connected apps**), and it discovers the server, sends you through the normal sign-in (2FA and passkeys included) and asks you to approve it. Clients identify themselves with a [Client ID Metadata Document](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#client-id-metadata-documents); anonymous dynamic registration is off. For Claude Code:

```bash
claude mcp add --transport http cfmail https://mail.example.com/api/mcp
# then run /mcp in Claude Code and pick cfmail to sign in
```

One connection reaches every mailbox you can, with your permissions on each: a read-only share stays read-only. Revoking the app under **Settings → Connected apps** cuts it off on its next call, and losing access to a shared mailbox takes it out of the client's reach at once.

Tools: `list_mailboxes` (start here), `list_threads` and `search_mail` (all mailboxes, or one by address), `read_thread`, `list_labels`, `send_mail` (from a named mailbox), `reply_to_thread`, `update_thread`, `star_message` and `set_thread_label`. Reading needs READ on the mailbox, everything else WRITE. Writes broadcast on the same SSE hub as everything else, so the web app and any open IMAP session see them immediately. Mail sent this way draws on the same hourly send budget as the web app.

### 8. iOS push (optional)

The iOS app gets new-mail alerts over APNs once the instance has a signing key:

1. In the Apple developer account, **Certificates, IDs & Profiles → Keys → +**, enable **Apple Push Notifications service (APNs)** and download the `.p8`.
2. In cfmail, **Admin → Push**: upload the `.p8` and enter its Key ID, your Team ID and the app's bundle ID. The key is stored in D1 (`system_config`) and no API returns it.

Apple only ever sees ids and a generic "New mail": the app's notification extension fetches the sender and subject from your instance. Without a key the app falls back to alerts it raises itself while running or on background refresh. See `apps/ios/README.md`.

### 9. Local dev

```bash
pnpm --filter @cfmail/db migrate:local
pnpm dev          # Vite (:5173) + Wrangler (:8787), Vite proxies /api
```

## Verification commands

```bash
pnpm typecheck    # tsc (TypeScript 7) across all packages
pnpm lint         # oxlint + biome check
pnpm test         # Vitest (worker pipelines + IMAP server)
pnpm build        # Vite + Wrangler dry-run
```

## Contributing

Issues and PRs welcome — see [`CONTRIBUTING.md`](./CONTRIBUTING.md) for branching, required checks, and how to run locally against a real Cloudflare account. TL;DR:

- Keep the toolchain (tsc / Biome / oxlint / pnpm / Turborepo) — don't swap pieces without discussion.
- Run `pnpm typecheck && pnpm lint && pnpm build && pnpm test` before opening a PR.
- If you use AI tooling, read `AGENTS.md` first — it captures the invariants that make the project safe to change.

## License

[MIT](./LICENSE)
