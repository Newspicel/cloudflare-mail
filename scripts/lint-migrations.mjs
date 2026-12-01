// Migrations run against a database full of mail while the previous Worker is
// still serving, so a statement that drops or rebuilds a table is refused unless
// the file says why it is safe: add a line `-- lint-allow: <reason>`.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = new URL("../packages/db/drizzle/", import.meta.url).pathname;
// Everything up to here is already applied in production.
const GRANDFATHERED = 45;
const RISKY = [
  [/\bDROP\s+TABLE\b/i, "DROP TABLE"],
  [/\bDROP\s+COLUMN\b/i, "DROP COLUMN"],
  [/\bRENAME\s+(TO|COLUMN)\b/i, "RENAME"],
  [/__new_/, "table rebuild (__new_)"],
  [/\bDELETE\s+FROM\b(?![^;]*\bWHERE\b)/i, "DELETE without WHERE"],
];

const problems = [];
for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).toSorted()) {
  if (Number(file.slice(0, 4)) <= GRANDFATHERED) continue;
  const sql = readFileSync(join(dir, file), "utf8");
  if (/^--\s*lint-allow:\s*\S/m.test(sql)) continue;
  const code = sql.replace(/^\s*--.*$/gm, "");
  for (const [re, what] of RISKY) if (re.test(code)) problems.push(`${file}: ${what}`);
}

if (problems.length > 0) {
  console.error(`Destructive migration statements:\n  ${problems.join("\n  ")}`);
  console.error("Make the migration additive, or add `-- lint-allow: <reason>` to the file.");
  process.exit(1);
}
