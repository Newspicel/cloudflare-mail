import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations(
  path.resolve(import.meta.dirname, "../../packages/db/drizzle"),
);

// Client contract fixtures (test/contract.test.ts). workerd has no filesystem,
// so tests reach the directory through this binding, which runs in Node.
const FIXTURES_DIR = path.resolve(import.meta.dirname, "../ios/CFMailTests/Fixtures");

async function fixtures(req: Request): Promise<Response> {
  const name = new URL(req.url).pathname.slice(1);
  if (!/^[a-z0-9][a-z0-9.-]*\.json$/.test(name)) return new Response(null, { status: 400 });
  const file = path.join(FIXTURES_DIR, name);
  if (req.method === "PUT") {
    await mkdir(FIXTURES_DIR, { recursive: true });
    await writeFile(file, await req.text());
    return new Response(null, { status: 204 });
  }
  try {
    return new Response(await readFile(file, "utf8"));
  } catch {
    return new Response(null, { status: 404 });
  }
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      remoteBindings: false,
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          UPDATE_FIXTURES: process.env.UPDATE_FIXTURES === "1",
        },
        serviceBindings: { FIXTURES: fixtures },
      },
    }),
  ],
  test: {
    include: ["test/**/*.{test,spec}.ts"],
  },
});
