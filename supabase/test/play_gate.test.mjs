// Behavioural tests for 0032_play_gate_in_db.sql.
//
//   node supabase/test/play_gate.test.mjs
//
// The question each one answers is the one that matters: can an under-25 or
// self-excluded player get a round open and money staked? Before 0032 the answer
// depended on whether the `play` edge function had been redeployed. After it, the
// answer is no regardless of what any edge function does.
//
// Runs against PGlite with every migration applied; see harness.mjs.

import { makeDb, migrate, as } from "./harness.mjs";

let pass = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`  FAIL ${name}${detail ? `\n         ${detail}` : ""}`);
  }
}

const db = await makeDb();
const { failures: migrationFailures } = await migrate(db);
const mine = migrationFailures.filter((f) => f.file.startsWith("0032"));
if (mine.length) {
  console.error("0032 itself failed to apply:");
  for (const f of mine) console.error(`  ${f.file}: ${f.error}`);
  process.exit(1);
}
console.log(`migrations applied (${migrationFailures.length} pre-existing failures ignored)`);

// ---------------------------------------------------------------- fixtures --
async function player({ username, dob = null, ageConfirmed = true, balance = 50000 }) {
  const { rows } = await db.query(`insert into auth.users (email) values ($1) returning id`, [
    `${username}@test.local`,
  ]);
  const id = rows[0].id;
  await db.query(
    `update profiles set username = $2, date_of_birth = $3, age_confirmed = $4 where id = $1`,
    [id, username, dob, ageConfirmed]
  );
  await db.query(`update wallets set balance_px = $2 where user_id = $1`, [id, balance]);
  return id;
}

const DOB_ADULT = "1990-05-01";
const DOB_20 = `${new Date().getFullYear() - 20}-05-01`;

/** Try to open an arcade round. Returns { ok, err }. */
async function startRound(uid, game = "dice") {
  await as(db, uid);
  try {
    await db.query(`select start_round($1, 1000, '{}'::jsonb)`, [game]);
    return { ok: true, err: "", code: "" };
  } catch (e) {
    // PGlite puts the SQLSTATE on the error object, not in the message, so both
    // are kept: the message is what a player reads, the code is what the client
    // branches on.
    return { ok: false, err: e.message, code: e.code ?? "" };
  }
}

/** Try to open a board round. Returns { ok, err }. */
async function startBoard(uid, game = "mines") {
  await as(db, uid);
  try {
    await db.query(`select start_board_round($1, 1000, 3, 1)`, [game]);
    return { ok: true, err: "", code: "" };
  } catch (e) {
    return { ok: false, err: e.message, code: e.code ?? "" };
  }
}

const balanceOf = async (uid) => {
  const { rows } = await db.query(`select balance_px from wallets where user_id = $1`, [uid]);
  return Number(rows[0].balance_px);
};

// --------------------------------------------------------------- the gate ---
console.log("\nan under-25 player cannot open an arcade round");
const young = await player({ username: "young_player", dob: DOB_20, balance: 50000 });
{
  const before = await balanceOf(young);
  const r = await startRound(young);
  check("start_round refuses", !r.ok, r.ok ? "(the round opened!)" : "");
  check("with an age error, not a generic one", /25 or older/.test(r.err), r.err);
  check("and the error code is 42501, so the client can tell 'never' from 'retry'", r.code === "42501", `code ${r.code}`);
  check("the stake was not taken", (await balanceOf(young)) === before, `balance ${await balanceOf(young)}`);
  const { rows } = await db.query(
    `select count(*)::int as n from rounds where user_id = $1 and status = 'open'`,
    [young]
  );
  check("and no round row was left open", rows[0].n === 0, `${rows[0].n} open`);
}

console.log("\nan under-25 player cannot open a board round either");
{
  const before = await balanceOf(young);
  const r = await startBoard(young);
  check("start_board_round refuses", !r.ok, r.ok ? "(the round opened!)" : "");
  check("with the same age error", /25 or older/.test(r.err), r.err);
  check("the stake was not taken", (await balanceOf(young)) === before);
}

console.log("\nan unverified player cannot play");
const unverified = await player({ username: "no_dob", dob: null, ageConfirmed: false });
{
  const r = await startRound(unverified);
  check("no date of birth and no confirmation is refused", !r.ok, r.ok ? "(the round opened!)" : "");
  check("with an age error", /25 or older/.test(r.err), r.err);
  check("refused, not merely warned", r.code === "42501", r.code);
}

console.log("\na self-excluded player cannot play, whatever their age");
const excluded = await player({ username: "self_excluded", dob: DOB_ADULT });
{
  await as(db, excluded);
  await db.query(`select self_exclude(7, 'test')`);
  const r = await startRound(excluded);
  check("start_round refuses", !r.ok, r.ok ? "(the round opened!)" : "");
  check("the message names exclusion, not age", /self-excluded/.test(r.err), r.err);
  check("with the same final code", r.code === "42501", r.code);
  check("so they are told the true reason", !/25 or older/.test(r.err));

  const b = await startBoard(excluded);
  check("the board path refuses too", !b.ok, b.ok ? "(the round opened!)" : "");
}

console.log("\na 25+ verified player still plays");
const adult = await player({ username: "adult_player", dob: DOB_ADULT, balance: 50000 });
{
  const before = await balanceOf(adult);
  const r = await startRound(adult);
  check("start_round opens the round", r.ok, r.err);
  check("and the stake was taken", (await balanceOf(adult)) === before - 1000, `balance ${await balanceOf(adult)}`);
  const { rows } = await db.query(
    `select count(*)::int as n from rounds where user_id = $1 and status = 'open'`,
    [adult]
  );
  check("with a round row open", rows[0].n === 1);
}

console.log("\na player whose only proof is the self-ticked box still plays");
// Every account on the live project predates the signup fix that stores the date,
// so this fallback is load-bearing and must not be tightened here by accident.
const boxOnly = await player({ username: "box_only", dob: null, ageConfirmed: true });
{
  const r = await startRound(boxOnly);
  check("age_confirmed alone is still accepted", r.ok, r.err);
}

console.log("\nthe lifted exclusion lets them back in");
{
  await as(db, excluded);
  await db.query(`update self_exclusions set lifted_at = now() where user_id = $1`, [excluded]);
  const r = await startRound(excluded);
  check("a lifted exclusion no longer blocks", r.ok, r.err);
}

console.log("\nthe gate is one function, not two copies");
{
  const { rows } = await db.query(
    `select count(*)::int as n from pg_proc where proname = 'assert_may_play'`
  );
  check("assert_may_play exists exactly once", rows[0].n === 1, `${rows[0].n} definitions`);

  const { rows: src } = await db.query(
    `select prosrc from pg_proc where proname in ('start_round','start_board_round')`
  );
  check("both round-opening functions call it", src.length === 2 && src.every((r) => /assert_may_play/.test(r.prosrc)));
}

console.log(
  failures.length
    ? `\n${failures.length} gate check(s) failed`
    : `\n${pass}/${pass} passed`
);
process.exit(failures.length ? 1 : 0);
