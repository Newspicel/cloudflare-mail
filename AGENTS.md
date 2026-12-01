## Invariants (don't break without approval)

1. **One Worker.** `apps/worker` is the only runtime (`fetch`, `email`, `scheduled`, `connect`, `UserHub` DO). Don't add a separate service — a new protocol is a new handler, not a new script.
2. **RBAC everywhere.** Mailbox routes go through `permissions.ts`. Don't reimplement the owner shortcut.
3. **Realtime is SSE** via `UserHub` DO — the web app and IMAP `IDLE` both ride it. No WebSockets, no polling (IMAP's slow re-reconcile timer is a backstop for peers' changes the hub can't see, not a substitute).
4. **Zero-config / secrets out of the repo.** No env-specific values or secrets in `wrangler.jsonc`; lazy-store them in `system_config` instead. Base URL is derived from the request. Dev secrets live in `.dev.vars` (gitignored).
5. **No open sign-up by design.** First run bootstraps an admin; everyone else comes via admin endpoints or invite tokens. Admin password reset is intentionally not self-service.
6. **R2 key layouts are a contract.** Other code parses these paths — change a scheme and you must migrate existing objects.
7. **Gateway PGP is not end-to-end.** The Worker holds the mailbox keypair so it can decrypt for search/spam/threading. Never reject mail on PGP failure; never return private keys from the API.
8. **Mail never hard-fails on best-effort steps** — spam scoring, PGP, and push must not block delivery.
9. **`HTTPException` lives in `api/` only.** Everything below it throws `AppError` (`errors.ts`) with a transport-neutral code, so one failure can be a JSON 4xx and a tagged IMAP `NO`. Transports translate; nothing else does.
10. **Spamhaus: who sent it can refuse, what's in it only scores.** DQS (`mail/dnsbl.ts`) runs only when an admin has stored a query key. For mail that fails DMARC, a ZEN hit on the connecting host, a DBL/ZRD hit on the EHLO name, or one on the *registered* domain of the envelope/header From SMTP-rejects with the listing named so the sender can delist. A listed sender subdomain (an ESP bounce host) and any sender-side listing on `dmarc=pass` mail only score — a bounce loses mail for good, a Spam folder doesn't. Content — abused-legit DBL codes, link domains, HBL hashes — only scores, and no listing may reach `SPAM_AT` alone except an HBL malware-file hash, which is an exact match rather than a reputation guess. Lookups stay best-effort: a DNS failure or error code never blocks mail. Public DNSBL zones don't work here at all (a Worker resolves via DoH, i.e. a public resolver).
11. **A signature is not a character reference.** `dmarc=pass` retires the forgery signals, the connecting-IP check, and Spamhaus *refusal* (listings still score), nothing else: reputation and content checks run for authenticated mail too. Spam *phrasing* is the exception — it's too weak to outvote an aligned signature, so for authenticated mail it only decides whether the AI level takes a look.
12. **IMAP folders are derived, never stored.** `store.ts` computes membership from thread/message state on every load; `imap_folder`/`imap_uid` own only the UID space. A message that leaves a folder and returns gets a *new, higher* UID — never reuse one, and never let a mail pipeline write IMAP tables.
13. **A brand logo is decoration, not a credential.** BIMI (`mail/bimi.ts`) resolves a sender domain's logo and nothing more: the `a=` mark certificate is never verified, a result never feeds spam scoring or the auth banner, and a logo must never make a message *look* better authenticated than it is, so it is shown only beside mail whose DMARC result is `pass` (`MessageDto.dmarcPass`, `ThreadDto.bimiSenders`); anything else gets the contact photo or initials. Indicators go through the SSRF guard, are sanitized and size-capped, and are cached with a TTL — including misses, which are the common case.

14. **MCP is a transport, not a second API.** `api/mcp.ts` owns the JSON-RPC edge and is the only file in the feature allowed `HTTPException`; `mcp/` throws `AppError` like everything else below `api/`, and neither reaches into a route handler. A client connects as the *user*, through OAuth (Better Auth `mcp` + `cimd`: CIMD registration only, never open DCR) and a JWT audience-bound to `/api/mcp` — never with an app password, which stays IMAP's and one mailbox's. One connection reaches every mailbox the user can, and no further: every tool declares the permission bit it needs plus the mailbox(es) it targets, and the dispatcher resolves that target against perms re-resolved through `permissions.ts` on *that* request. A token caches authentication, never authorization — each call also re-reads the user (deleted/banned) and their consent for that client, so revoking it in Connected apps or a share stops the next call. Logic two transports both need (the FTS query builder) moves to a shared module rather than being restated in `mcp/`.

## Conventions (how the invariants are kept)

- **Thread and message state changes go through `mail/thread-ops.ts`.** HTTP, MCP and IMAP parse input and render output; none of them writes flags, recounts unread or broadcasts on its own. Every mutation reaches the whole `mailboxAudience`, not just whoever made it.
- **One error envelope: `{ error, code, issues? }`.** `error` is a sentence a person can read, clients branch on `code` and never on the text, and routes validate through `validate()` in `api/util.ts`.
- **Preferences are patched, not replaced.** Clients send the keys they changed to `PATCH /api/me/preferences`; nobody writes the whole blob, and it stays out of the session cookie.
- **`trashedAt` is set wherever `Flag.TRASH` is** — retention purges by it.
- **A contract change lands on both clients.** A DTO or schema change in `packages/shared` changes the web app and `apps/ios/CFMail/Core/Models` together, and stays readable by the iOS build already installed: add, don't repurpose.
- **iOS ships from CI.** A push to `main` that touches `apps/ios` goes to TestFlight (`.github/workflows/ios.yml`). A new entitlement needs its capability on the App ID before that export can sign it.

## Code quality

- **One file, one job you can say in a sentence.** A component or view that fetches, derives and renders gets split: the derivations become pure functions beside it. Past roughly 400 lines, look for the seam before adding to it.
- **Logic lives where a test can reach it** without a browser, a simulator or a network: pure functions on the web (`lib/`, `compose/compose-model.ts`), shared modules in the worker (`mail/thread-ops.ts`), plain value types and static functions on iOS. Components and views render.
- **A bug fix starts with a test that fails for the reported reason.** Without one it isn't fixed, it's changed.
- **Tests go through the real thing**: the composed app (`buildApi()`), real migrations, real modules through their public functions. Stub only the edges (`fetch`, `EventSource`, the clock). A test is never weakened to get green; one that asserted a rule that changed is rewritten to assert the new rule.
- **State that can't be wrong beats state kept in sync.** One value per concept, replaced whole (iOS `ThreadList`), not flags that have to agree with each other.
- **A rule exists once.** A second transport or client needing it means a shared function (`packages/shared`, `thread-ops`), and where iOS has to mirror one by hand the mirror names its source.
- **Wire types are inferred or pinned, never retyped.** The web app takes them from the Hono client; the iOS models are pinned by `apps/ios/CFMailTests/Fixtures`, which the worker suite regenerates and compares.
- **Who may do what is a table.** A new mutating route or MCP tool adds its row to `test/permission-matrix.test.ts`; a new action that several transports offer adds its case to `test/parity.test.ts`.
- **`pnpm check` is the bar** (lint with zero warnings, typecheck, every test). `pnpm deploy` runs it again and refuses to migrate or ship on red.

## Migrations (the one workflow you can't infer)

Edit `schema.ts`, then `pnpm --filter @cfmail/db generate` to emit the `drizzle/NNNN_*.sql` + snapshot + journal entry; apply with `pnpm --filter @cfmail/db migrate` (runs in deploy). Keep the snapshot/journal chain intact and contiguous or `generate` silently diffs an old snapshot. Hand-writing a migration is fine for what `generate` can't express (FTS triggers), but keep snapshot + journal consistent. Production data exists — never drop/recreate tables. Migrations run before the code that needs them (deploy is migrate, then deploy), so each one must be additive, valid for the worker version still serving, and never proportional to stored mail (no re-tokenizing, no rebuilds).

## Tooling

- Typecheck: `pnpm typecheck` (`tsc` from `typescript@7`, the native compiler — no `composite: true`).
- Lint: `pnpm lint` (oxlint + Biome — keep both green).
- Client contract: `apps/ios/CFMailTests/Fixtures/*.json` are real API responses (`apps/worker/test/contract.test.ts`); `pnpm test` fails when one drifts, `pnpm fixtures` rewrites them — commit a changed response together with its fixture and the Swift model.
- `apps/web/src/routeTree.gen.ts` is generated (`tsr generate`). Don't edit it.
- New deps must run on the Workers runtime (no Node-only APIs unless `nodejs_compat` covers them).

## Working style

- Terse updates, no speculative features, no comments restating code, no back-compat shims.
- Push directly to `main`.
- When a change touches an invariant above, ask before coding.
- New rule worth keeping? Add it here as a rule, never as a state snapshot.
- The iOS app has no dependencies and no generated project files; keep it that way.
- Always use Shadcn wherever possible for UI consistency. Don't invent new components or styles. (Also Search online for Components if missing before implementing new ones.)
- Ignore changes you didn't make. Because multiple parrallel agents can run. Only commit your changes.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
