// Builds supabase/setup.sql: every migration, in order, as ONE file that can be
// pasted into Supabase → SQL Editor on a fresh project (no CLI needed).
//   node scripts/build-setup-sql.mjs          write it
//   node scripts/build-setup-sql.mjs --check  fail if it's out of date (CI)
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const dir = "supabase/migrations";
const out = "supabase/setup.sql";
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

const header = `-- Turntide database setup: GENERATED from supabase/migrations by
-- scripts/build-setup-sql.mjs. Don't edit by hand.
--
-- Run ONCE on a fresh Supabase project: Dashboard → SQL Editor → paste → Run.
-- (Or, with the Supabase CLI: supabase link && supabase db push.)
--
-- Afterwards, in the Supabase dashboard:
--   1. Authentication → Sign In / Providers → Spotify: enable (Client ID + Secret)
--   2. Authentication → Sign In / Providers → Email: turn OFF
--   3. Authentication → Hooks → Before User Created → Postgres function
--      → public.hook_before_user_created
-- Then open /setup on your deployment to check everything.
`;

const body = files.map((f) => `\n-- ===== ${f} =====\n${readFileSync(join(dir, f), "utf8").trim()}\n`).join("");
const sql = header + body;

if (process.argv.includes("--check")) {
  if (!existsSync(out) || readFileSync(out, "utf8") !== sql) {
    console.error(`${out} is out of date. Run: node scripts/build-setup-sql.mjs`);
    process.exit(1);
  }
  console.log(`${out} is up to date (${files.length} migrations).`);
} else {
  writeFileSync(out, sql);
  console.log(`Wrote ${out} from ${files.length} migrations.`);
}
