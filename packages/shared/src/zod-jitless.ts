import { config } from "zod";

// Object schemas decide at construction whether to probe `new Function`, and a
// strict CSP reports the caught probe on every page load. Imported first by the
// modules that build schemas, so it runs before any of them; Workers never
// allow eval, so nothing is lost there.
config({ jitless: true });
