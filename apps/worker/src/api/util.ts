import type { DB } from "@cfmail/db";
import { domain, mailbox } from "@cfmail/db/schema";
import { zValidator } from "@hono/zod-validator";
import { eq, type SQL } from "drizzle-orm";
import type { Context, ErrorHandler, MiddlewareHandler, ValidationTargets } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { core, ZodType } from "zod";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { AppError, type AppErrorCode, httpStatus } from "../errors.ts";
import type { OpsCtx } from "../mail/thread-ops.ts";

export function opsCtx(c: Context<AppBindings>): OpsCtx {
  let waitUntil: OpsCtx["waitUntil"];
  try {
    const exec = c.executionCtx;
    waitUntil = (work) => exec.waitUntil(work);
  } catch {
    // No execution context (tests): best-effort work is awaited instead.
  }
  return { env: c.env, db: dbFromCtx(c), waitUntil };
}

// Deleting a user or domain would cascade through every mailbox row on it in one
// statement, past markMailboxPurge (R2 blobs orphaned, D1 limits). Refuse while
// any references it — delete-pending ones too, until the cron has dropped them.
export async function refuseWhileMailboxes(db: DB, where: SQL | undefined): Promise<void> {
  const rows = await db
    .select({ localPart: mailbox.localPart, domain: domain.name, purge: mailbox.pendingPurge })
    .from(mailbox)
    .innerJoin(domain, eq(domain.id, mailbox.domainId))
    .where(where)
    .limit(11);
  if (!rows.length) return;
  const list = rows
    .slice(0, 10)
    .map((r) => `${r.localPart}@${r.domain}${r.purge === "delete" ? " (still being deleted)" : ""}`)
    .join(", ");
  throw new HTTPException(409, {
    message: `Transfer or delete these mailboxes first: ${list}${rows.length > 10 ? ", …" : ""}.`,
  });
}

// The one error envelope every API failure answers with. `error` is a human
// sentence a client can show as is; `code` is the machine-readable kind (an
// AppErrorCode, or "unauthorized"/… for a bare HTTP status); `issues` lists
// the offending fields of a request that failed validation.
export interface ApiIssue {
  path: string;
  message: string;
}
export type ApiErrorCode =
  | AppErrorCode
  | "unauthorized"
  | "method_not_allowed"
  | "payload_too_large"
  | "unsupported_media_type";
export interface ApiErrorBody {
  error: string;
  code: ApiErrorCode;
  issues?: ApiIssue[];
}

class InvalidInput extends Error {
  constructor(
    message: string,
    readonly issues: ApiIssue[],
  ) {
    super(message);
  }
}

// zod's own wording ("Too small: expected string to have >=1 characters"), as
// opposed to a message a schema chose; only the former gets rephrased.
const ZOD_DEFAULT =
  /^(Invalid (input|option|string|number|key|element)\b|Too (small|big)\b|Unrecognized key)/;

const TYPE_NOUN: Record<string, string> = {
  string: "text",
  number: "a number",
  int: "a whole number",
  boolean: "true or false",
  array: "a list",
  object: "an object",
  record: "an object",
};

// Fields whose name doesn't read as words once split on case.
const FIELD_NAMES: Record<string, string> = { keyP8: "Signing key (.p8)" };

function fieldLabel(path: PropertyKey[]): string {
  const joined = path.filter((s) => typeof s === "string").join(" ");
  if (FIELD_NAMES[joined]) return FIELD_NAMES[joined];
  const words = joined
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/\bid(s?)\b/g, "ID$1");
  return words ? words[0]!.toUpperCase() + words.slice(1) : "The request";
}

function predicate(i: core.$ZodIssue): string {
  switch (i.code) {
    case "invalid_type":
      return i.message.endsWith("received undefined")
        ? "is required"
        : `must be ${TYPE_NOUN[i.expected] ?? i.expected}`;
    case "too_small": {
      const n = Number(i.minimum);
      if (i.origin === "string") return n <= 1 ? "is required" : `must be at least ${n} characters`;
      if (i.origin === "array" || i.origin === "set") {
        return n <= 1 ? "needs at least one entry" : `needs at least ${n} entries`;
      }
      return `must be ${i.inclusive ? "at least" : "more than"} ${n}`;
    }
    case "too_big": {
      const n = Number(i.maximum);
      if (i.origin === "string") return `must be at most ${n} characters`;
      if (i.origin === "array" || i.origin === "set") return `can have at most ${n} entries`;
      return `must be ${i.inclusive ? "at most" : "less than"} ${n}`;
    }
    case "invalid_value":
      return "isn't one of the allowed values";
    case "unrecognized_keys":
      return `has an unknown field: ${i.keys.join(", ")}`;
    case "not_multiple_of":
      return `must be a multiple of ${i.divisor}`;
    case "invalid_format":
      return "isn't in the right format";
    default:
      return "isn't valid";
  }
}

// One sentence a person can read, from the first issue: "Name is required.",
// "To address: invalid email address." The structured detail stays in `issues`.
function describeIssue(i: core.$ZodIssue): string {
  const label = fieldLabel(i.path);
  if (ZOD_DEFAULT.test(i.message)) return `${label} ${predicate(i)}.`;
  const msg = i.message.replace(/\.$/, "");
  if (!i.path.some((s) => typeof s === "string")) return `${msg[0]!.toUpperCase()}${msg.slice(1)}.`;
  return `${label}: ${msg[0]!.toLowerCase()}${msg.slice(1)}.`;
}

// zValidator with the shared envelope: a failure throws to onApiError, which
// answers 400 {error, code: "bad_request", issues} instead of zod's raw result.
export const validate = <Target extends keyof ValidationTargets, T extends ZodType>(
  target: Target,
  schema: T,
) =>
  zValidator(target, schema, (result) => {
    if (!result.success) {
      const [first] = result.error.issues;
      throw new InvalidInput(
        first ? describeIssue(first) : "The request isn't valid.",
        result.error.issues.map((i) => ({
          path: i.path.map(String).join("."),
          message: i.message,
        })),
      );
    }
  });

function codeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 405:
      return "method_not_allowed";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 415:
      return "unsupported_media_type";
    case 422:
      return "unprocessable";
    case 429:
      return "rate_limited";
    case 502:
    case 503:
    case 504:
      return "upstream";
    default:
      return status >= 500 ? "internal" : "bad_request";
  }
}

// The API's onError (and the test harness's): every failure becomes
// ApiErrorBody. An HTTPException carrying its own response (the MCP 401
// challenge) is passed through untouched.
export const onApiError: ErrorHandler<AppBindings> = (err, c) => {
  if (err instanceof InvalidInput) {
    return c.json(
      { error: err.message, code: "bad_request", issues: err.issues } satisfies ApiErrorBody,
      400,
    );
  }
  if (err instanceof HTTPException) {
    if (err.res) return err.getResponse();
    const status = err.status as ContentfulStatusCode;
    return c.json(
      {
        error: err.message || "Something went wrong.",
        code: codeForStatus(status),
      } satisfies ApiErrorBody,
      status,
    );
  }
  if (err instanceof AppError) {
    return c.json(
      { error: err.message, code: err.code } satisfies ApiErrorBody,
      httpStatus(err.code),
    );
  }
  console.error("unhandled", err);
  return c.json(
    { error: "Something went wrong on our side.", code: "internal" } satisfies ApiErrorBody,
    500,
  );
};

// Type-only declaration of a route's expected query params so the RPC client
// (`hc` in apps/web) can pass a `query` object on routes that also take path
// params. Pure pass-through: the handler keeps reading/validating the query
// manually, exactly as before.
export function typedQuery<
  T extends Record<string, string | string[] | undefined>,
>(): MiddlewareHandler<AppBindings, string, { in: { query: T }; out: { query: T } }> {
  return (_c, next) => next();
}

type PatchField =
  // biome-ignore lint/suspicious/noExplicitAny: transforms run over heterogeneous body fields
  | ((value: any) => unknown)
  // biome-ignore lint/suspicious/noExplicitAny: same
  | { to?: string; map?: (value: any) => unknown }
  | true;

// Build a partial update set from a validated request body: for each spec key
// whose body value is defined, assign it — optionally renamed (`to`) and/or
// transformed (a fn, or `map`). Collapses the per-route conditional-assign
// dance; callers still guard the empty-patch case via Object.keys(patch).length.
export function buildPatch<Out extends Record<string, unknown> = Record<string, unknown>>(
  body: Record<string, unknown>,
  spec: Record<string, PatchField>,
): Partial<Out> {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(spec)) {
    const field = spec[key];
    if (!field || body[key] === undefined) continue;
    const value = body[key];
    if (field === true) patch[key] = value;
    else if (typeof field === "function") patch[key] = field(value);
    else patch[field.to ?? key] = field.map ? field.map(value) : value;
  }
  return patch as Partial<Out>;
}
