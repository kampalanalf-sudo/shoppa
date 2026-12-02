// A real Postgres to test migrations against.
//
// PGlite is Postgres 16 compiled to WASM, so the SQL below runs on the same
// engine family as Supabase rather than a mock. What it is NOT is a Supabase
// project: `auth.users`, `auth.uid()` and the anon/authenticated/service_role
// roles all come from Supabase's platform layer, not from these migrations, so
// they have to be shimmed here. The shims are deliberately thin — enough to
// satisfy the migrations, not enough to pretend this is a full auth system.
//
//   node supabase/test/harness.mjs            # apply every migration
//   node supabase/test/harness.mjs --verbose  # and print each result
//
// A migration that fails here is not necessarily broken on Supabase (an
// extension may be missing), but a migration that SUCCEEDS here and fails there
// is rare. This catches syntax errors, wrong column names, bad function bodies
// and broken function signatures — which is the class of bug that took out the
// original 0029 draft.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(HERE, "..", "migrations");

/** Supabase's platform layer, reduced to what these migrations actually touch. */
const SHIM = `
  -- the roles the RLS policies and grants refer to
  do $$ begin create role anon noinherit; exception when duplicate_object then null; end $$;
  do $$ begin create role authenticated noinherit; exception when duplicate_object then null; end $$;
  do $$ begin create role service_role noinherit; exception when duplicate_object then null; end $$;
  do $$ begin create role authenticator noinherit; exception when duplicate_object then null; end $$;

  -- uuid-ossp is not shipped in this build; gen_random_uuid() is the same thing
  -- and is in core Postgres 13+, so the migrations can keep calling the old name.
  create or replace function uuid_generate_v4() returns uuid
  language sql volatile as $$ select gen_random_uuid() $$;

  -- pgcrypto's gen_random_bytes is not in this build either. The real one reads
  -- the OS CSPRNG; this one reads md5 of a row counter, which is fine for a test
  -- database and would not be fine for a seed. Nothing here is a secret: the
  -- assertions are about gates, balances and row counts.
  create or replace function gen_random_bytes(n integer) returns bytea
  language plpgsql volatile as $$
    declare v_out bytea := ''::bytea;
    begin
      while length(v_out) < n loop
        v_out := v_out || convert_to(md5(gen_random_uuid()::text), 'UTF8');
      end loop;
      return substring(v_out from 1 for n);
    end $$;

  -- and digest(), which 0020 uses to hash the server seed. Same reasoning: the
  -- algorithm is sha256 here, so hashes are consistent within the test run.
  -- (PGlite's sha256 is reached through its own digest-free path below.)
  create or replace function digest(data text, algo text) returns bytea
  language sql immutable as $$ select sha256(coalesce(data, '')::bytea) $$;

  -- pg_cron schedules jobs on a real server. Here the calls are recorded and
  -- no-op, because what is being tested is the SQL around them, not the timer.
  create schema if not exists cron;
  create table if not exists cron.job (
    jobid bigserial primary key, jobname text unique, schedule text,
    command text, nodename text default 'test', active boolean default true
  );
  create or replace function cron.schedule(p_schedule text, p_command text)
  returns bigint language plpgsql as $$
    declare v_id bigint;
    begin
      insert into cron.job (schedule, command) values (p_schedule, p_command)
      returning jobid into v_id;
      return v_id;
    end $$;
  create or replace function cron.schedule(p_name text, p_schedule text, p_command text)
  returns bigint language plpgsql as $$
    declare v_id bigint;
    begin
      insert into cron.job (jobname, schedule, command) values (p_name, p_schedule, p_command)
      on conflict (jobname) do update set schedule = excluded.schedule,
                                          command = excluded.command
      returning jobid into v_id;
      return v_id;
    end $$;
  create or replace function cron.unschedule(p_name text) returns boolean
  language sql as $$ delete from cron.job where jobname = p_name; select true $$;
  create or replace function cron.unschedule(p_id bigint) returns boolean
  language sql as $$ delete from cron.job where jobid = p_id; select true $$;

  -- realtime: migrations add tables to this publication.
  do $$ begin create publication supabase_realtime; exception when duplicate_object then null; end $$;

  create schema if not exists auth;

  create table if not exists auth.users (
    id            uuid primary key default gen_random_uuid(),
    email         text,
    raw_user_meta_data jsonb default '{}'::jsonb,
    created_at    timestamptz not null default now()
  );

  -- auth.uid() normally reads the JWT claim. Here it reads a session variable so a
  -- test can say "act as this player" without forging a token.
  create or replace function auth.uid() returns uuid
  language sql stable as $$
    select nullif(current_setting('test.uid', true), '')::uuid
  $$;

  create or replace function auth.role() returns text
  language sql stable as $$
    select coalesce(nullif(current_setting('test.role', true), ''), 'authenticated')
  $$;

  create or replace function auth.jwt() returns jsonb
  language sql stable as $$ select '{}'::jsonb $$;
`;

const EXTENSIONS = ["pgcrypto", "uuid-ossp", "pg_trgm", "citext", "unaccent"];

/**
 * Supabase ships pg_cron, pg_net and uuid-ossp; this build does not and cannot
 * install them. Rather than edit the real migrations to suit the test, the
 * `create extension` lines are commented out on the way in and the shims above
 * stand in for what they provide.
 */
function sanitize(sql) {
  return sql
    .split("\n")
    .map((line) =>
      /^\s*create\s+extension/i.test(line) ? `-- [harness] ${line}` : line
    )
    .join("\n");
}

/** Run `sql`, returning {ok, error}. Never throws. */
async function trySql(db, sql, label) {
  try {
    await db.exec(sql);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.message ?? e).split("\n")[0], label };
  }
}

export async function makeDb({ verbose = false } = {}) {
  const db = new PGlite();

  for (const ext of EXTENSIONS) {
    const r = await trySql(db, `create extension if not exists "${ext}"`);
    if (!r.ok && verbose) console.log(`  extension ${ext}: ${r.error}`);
  }
  const shim = await trySql(db, SHIM);
  if (!shim.ok) throw new Error(`shim failed: ${shim.error}`);
  return db;
}

/** Apply every migration in filename order. Returns a list of failures. */
export async function migrate(db, { verbose = false } = {}) {
  const files = (await readdir(MIGRATIONS))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const failures = [];
  const passes = [];
  for (const f of files) {
    const sql = sanitize(await readFile(path.join(MIGRATIONS, f), "utf8"));
    // Supabase lets a migration contain `create policy` without a guard; PGlite
    // is the same Postgres, so no rewriting is needed here.
    const r = await trySql(db, sql, f);
    if (r.ok) {
      passes.push(f);
      if (verbose) console.log(`  ok   ${f}`);
    } else {
      failures.push({ file: f, error: r.error });
      if (verbose) console.log(`  FAIL ${f}: ${r.error}`);
    }
  }
  return { failures, passes };
}

/**
 * Act as a given user for the next statements.
 *
 * `null` means SIGNED OUT — and it must genuinely clear the identity. PGlite's
 * `set_config(..., false)` sets the value for the test session, and passing an
 * empty string does NOT clear it: the previous setting survives. A test that
 * called `as(db, null)` to check "a signed-out caller cannot do this" was
 * therefore still signed in as the last user, and every such check silently
 * asserted the opposite of what it claimed.
 *
 * Resetting to '' and then to NULL is the pair that actually clears it.
 */
export async function as(db, userId) {
  if (userId === null || userId === undefined || userId === "") {
    await db.exec(`select set_config('test.uid', '', false)`);
    await db.exec(`select set_config('test.uid', null, false)`);
    return;
  }
  await db.exec(`select set_config('test.uid', '${userId}', false)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const verbose = process.argv.includes("--verbose");
  const db = await makeDb({ verbose });
  const { failures, passes } = await migrate(db, { verbose });
  console.log(`\n${passes.length} migrations applied, ${failures.length} failed`);
  for (const f of failures) console.log(`  FAIL ${f.file}: ${f.error}`);
  process.exit(failures.length ? 1 : 0);
}
