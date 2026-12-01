// Every migration applied to an empty database must yield exactly what
// packages/db/src/schema.ts declares: a hand-edited migration (allowed for what
// `generate` can't express) can't quietly drift from the schema and snapshot.
// The FTS virtual tables and their shadow tables are migration-only.
import * as schema from "@cfmail/db/schema";
import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { beforeAll, expect, it } from "vitest";
import { applyMigrationsOnce, e } from "./support/app.ts";

beforeAll(applyMigrationsOnce);

interface Column {
  type: string;
  notNull: boolean;
  pk: boolean;
  hasDefault: boolean;
}
type Shape = Record<string, { columns: Record<string, Column>; indexes: Record<string, string> }>;

async function all<T>(query: string): Promise<T[]> {
  return (await e.DB.prepare(query).all<T>()).results;
}

function declared(): Shape {
  const out: Shape = {};
  for (const table of Object.values(schema).filter((v) => is(v, SQLiteTable))) {
    const cfg = getTableConfig(table);
    const columns: Record<string, Column> = {};
    const indexes: Record<string, string> = {};
    const pkCols = new Set(cfg.primaryKeys.flatMap((pk) => pk.columns.map((c) => c.name)));
    for (const c of cfg.columns) {
      columns[c.name] = {
        type: c.getSQLType().toLowerCase(),
        notNull: c.notNull || c.primary || pkCols.has(c.name),
        pk: c.primary || pkCols.has(c.name),
        hasDefault: c.default !== undefined,
      };
      if (c.isUnique) indexes[c.uniqueName ?? `${cfg.name}_${c.name}_unique`] = `unique(${c.name})`;
    }
    for (const idx of cfg.indexes) {
      const cols = idx.config.columns.map((c) => ("name" in c ? c.name : "<expr>"));
      indexes[idx.config.name] = `${idx.config.unique ? "unique" : "index"}(${cols.join(",")})`;
    }
    for (const u of cfg.uniqueConstraints) {
      indexes[u.getName() ?? "<unnamed>"] = `unique(${u.columns.map((c) => c.name).join(",")})`;
    }
    out[cfg.name] = { columns, indexes };
  }
  return out;
}

async function live(): Promise<Shape> {
  const master = await all<{ name: string; sql: string }>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table'",
  );
  const virtual = master.filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql)).map((t) => t.name);
  const tables = master
    .map((t) => t.name)
    .filter(
      (n) =>
        !/^(sqlite_|_cf_|d1_migrations$)/.test(n) &&
        !virtual.some((v) => n === v || n.startsWith(`${v}_`)),
    );
  const shapes = await Promise.all(
    tables.map(async (name) => {
      const [cols, idxs] = await Promise.all([
        all<{ name: string; type: string; notnull: number; pk: number; dflt_value: unknown }>(
          `PRAGMA table_info("${name}")`,
        ),
        all<{ name: string; unique: number; origin: string }>(`PRAGMA index_list("${name}")`),
      ]);
      const columns: Record<string, Column> = {};
      for (const c of cols) {
        columns[c.name] = {
          type: c.type.toLowerCase(),
          notNull: c.notnull === 1 || c.pk > 0,
          pk: c.pk > 0,
          hasDefault: c.dflt_value !== null,
        };
      }
      const named = await Promise.all(
        idxs
          .filter((idx) => idx.origin !== "pk")
          .map(async (idx) => {
            const info = await all<{ name: string | null }>(`PRAGMA index_info("${idx.name}")`);
            const on = info.map((i) => i.name ?? "<expr>").join(",");
            return [idx.name, `${idx.unique ? "unique" : "index"}(${on})`] as const;
          }),
      );
      return [name, { columns, indexes: Object.fromEntries(named) }] as const;
    }),
  );
  return Object.fromEntries(shapes);
}

it("leaves the database exactly as schema.ts declares it", async () => {
  expect(await live()).toEqual(declared());
});
