// Behavioural tests for 0034_free_spins.sql.
//
//   node supabase/test/free_spins.test.mjs
//
// The complaint this answers:
//
//   "Man have gotten 10 free spins but they aren't working."
//   "Have refreshed and they disappeared."
//
// So every test below is a question about the player, not about the schema:
// are the spins still there after a refresh, can they be played, do they pay,
// and can they be lost.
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
const mine = migrationFailures.filter((f) => f.file.startsWith("0034"));
if (mine.length) {
  console.error("0034 itself failed to apply:");
  for (const f of mine) console.error(`  ${f.file}: ${f.error}`);
  process.exit(1);
}
console.log(`migrations applied (${migrationFailures.length} pre-existing failures ignored)`);

// ---------------------------------------------------------------- fixtures --
async function player({ username, dob = "1990-05-01", balance = 50000 }) {
  const { rows } = await db.query(`insert into auth.users (email) values ($1) returning id`, [
    `${username}@test.local`,
  ]);
  const id = rows[0].id;
  await db.query(
    `update profiles set username = $2, date_of_birth = $3, age_confirmed = true where id = $1`,
    [id, username, dob]
  );
  await db.query(`update wallets set balance_px = $2 where user_id = $1`, [id, balance]);
  return id;
}

const balanceOf = async (uid) => {
  await as(db, uid);
  const { rows } = await db.query(`select balance_px from wallets where user_id = $1`, [uid]);
  return Number(rows[0].balance_px);
};

const counter = async (uid, game = "chape") => {
  await as(db, uid);
  const { rows } = await db.query(`select my_free_spins($1) as s`, [game]);
  return rows[0].s;
};

/** Open a round row the way a paid spin does, so a free spin has one to settle. */
async function roundRow(uid, game, wager) {
  const { rows } = await db.query(
    `insert into rounds (user_id, game, wager_px, payout_px, multiplier, nonce, client_seed, server_seed_hash, detail, status, params)
     values ($1, $2, $3, 0, 0, 1, 'server', 'hash', '', 'open', '{}'::jsonb) returning id`,
    [uid, game, wager]
  );
  return rows[0].id;
}

// ------------------------------------------------------ the prize is a row --
console.log("\nawarded free spins survive a refresh");
const alice = await player({ username: "freespin_alice" });
{
  await as(db, alice);
  await db.query(`insert into rounds (user_id, game, wager_px, payout_px, multiplier, status)
                  values ($1, 'chape', 1000, 0, 0, 'settled')`, [alice]);
  const { rows: r } = await db.query(`select id from rounds where user_id = $1`, [alice]);
  const trigger = r[0].id;

  // the edge function awards 10 on a 1,000 stake
  await db.query(`select award_free_spins($1, 'chape', 10, 1000, $2)`, [alice, trigger]);

  check("ten spins are awarded", (await counter(alice)).remaining === 10);

  // THE REFRESH. A new connection sees no memory of the old one — this is a
  // fresh read of the database, which is exactly what a reload does.
  await as(db, alice);
  const afterReload = await counter(alice);
  check("and they are still there after a reload", afterReload.remaining === 10, JSON.stringify(afterReload));
  check("with the batch size remembered", afterReload.awarded === 10);

  // a different game does not see them
  check("another game sees none", (await counter(alice, "boda")).remaining === 0);
}

console.log("\nthey cannot be spent by somebody else");
const bob = await player({ username: "freespin_bob" });
{
  await as(db, bob);
  check("bob sees no free spins", (await counter(bob)).remaining === 0);
  let msg = "";
  try {
    await db.query(`select start_free_spin('chape')`);
  } catch (e) {
    msg = e.message;
  }
  check("and starting one is refused", /no free spins left/.test(msg), msg || "(it started!)");
}

// ---------------------------------------------------------- playing them ---
console.log("\nplaying a spin consumes exactly one");
{
  await as(db, alice);
  const before = (await counter(alice)).remaining;
  const { rows } = await db.query(`select start_free_spin('chape') as s`);
  const started = rows[0].s;
  const after = (await counter(alice)).remaining;

  check("the counter drops by exactly one", after === before - 1, `${before} -> ${after}`);
  check("and the start reports what is left", started.remaining_after === after);
  check("it carries the base bet that won them", Number(started.base_bet_px) === 1000);
  check("it carries a nonce, so the spin is provably fair", Number(started.nonce) > 0);
}

console.log("\na failure does not eat the spin");
{
  await as(db, alice);
  const before = (await counter(alice)).remaining;
  // An unplayable game: the consume happens in the same statement as the check,
  // so a refusal leaves the counter alone.
  let msg = "";
  try {
    await db.query(`select start_free_spin('not-a-game')`);
  } catch (e) {
    msg = e.message;
  }
  check("a refusal is reported", /no free spins left/.test(msg), msg);
  check("and nothing was consumed", (await counter(alice)).remaining === before);
}

console.log("\nthey pay, into the real wallet");
{
  await as(db, alice);
  const before = await balanceOf(alice);
  const { rows: s } = await db.query(`select start_free_spin('chape') as s`);
  const started = s[0].s;
  const round = await roundRow(alice, "chape", 0);

  await as(db, alice);
  const { rows: w } = await db.query(`select settle_free_spin($1, $2, 3.0, 0.5, 'Free spin') as r`, [
    started.batch,
    round,
  ]);
  const res = w[0].r;
  const after = await balanceOf(alice);

  check("a 3x free spin pays 3,000 on a 1,000 base stake", Number(res.payout) === 3000, JSON.stringify(res));
  check("the wallet actually received it", after === before + 3000, `${before} -> ${after}`);
  const { rows: rr } = await db.query(`select payout_px, status from rounds where id = $1`, [round]);
  check("the round is settled with the payout on it", rr[0].status === "settled" && Number(rr[0].payout_px) === 3000);
}

console.log("\na losing free spin pays nothing and is not an error");
{
  await as(db, alice);
  const before = await balanceOf(alice);
  const { rows: s } = await db.query(`select start_free_spin('chape') as s`);
  const round = await roundRow(alice, "chape", 0);
  await as(db, alice);
  const { rows: w } = await db.query(`select settle_free_spin($1, $2, 0, 0.9, 'No win') as r`, [
    s[0].s.batch,
    round,
  ]);
  check("payout is zero", Number(w[0].r.payout) === 0);
  check("balance unchanged", (await balanceOf(alice)) === before);
}

// ---------------------------------------------------------------- the cap ---
console.log("\nthe max-win cap applies to free spins too");
{
  const carol = await player({ username: "freespin_carol" });
  await as(db, carol);
  // 10,000 base stake -> a 500,000 cap at 50x
  await db.query(`select award_free_spins($1, 'bonni', 1, 10000, null)`, [carol]);
  const { rows: s } = await db.query(`select start_free_spin('bonni') as s`);
  const round = await roundRow(carol, "bonni", 0);
  await as(db, carol);
  // a 900x spin would pay 9,000,000 uncapped
  const { rows: w } = await db.query(`select settle_free_spin($1, $2, 900, 0.1, 'mega') as r`, [
    s[0].s.batch,
    round,
  ]);
  check("a 900x spin on a 10,000 stake is capped at 50x", Number(w[0].r.payout) === 500000, JSON.stringify(w[0].r));
  check("and the cap is flagged, not silent", w[0].r.capped === true);

  // ten free spins must not be ten times the ceiling
  const totalCap = Number(w[0].r.payout);
  check("one spin cannot exceed the cap", totalCap <= 500000);
}

console.log("\nfree spins do not escape the float-session rate");
{
  const dave = await player({ username: "freespin_dave", balance: 100000 });
  await as(db, dave);
  // open a float so the session rate applies
  await db.query(`
    insert into floats (user_id, principal, owed, repaid, status, issued_at, due_at)
    values ($1, 5000, 5000, 0, 'active', now(), now() + interval '24 hours')`, [dave]);
  await db.query(`select award_free_spins($1, 'chape', 1, 1000, null)`, [dave]);
  const { rows: s } = await db.query(`select start_free_spin('chape') as s`);
  const round = await roundRow(dave, "chape", 0);
  await as(db, dave);
  const { rows: w } = await db.query(`select settle_free_spin($1, $2, 2.0, 0.5, 'win') as r`, [
    s[0].s.batch,
    round,
  ]);
  const payout = Number(w[0].r.payout);
  check("a 2x free spin pays less than 2,000 while a float is out", payout < 2000, `paid ${payout}`);
  check("and the applied rate is reported", Number(w[0].r.rate) < 1, JSON.stringify(w[0].r));
}

// ------------------------------------------------------------- expiry ------
console.log("\nexpired spins do not appear and cannot be started");
{
  const eve = await player({ username: "freespin_eve" });
  await as(db, eve);
  await db.query(`select award_free_spins($1, 'chape', 5, 1000, null)`, [eve]);
  await db.query(`update free_spin_rounds set expires_at = now() - interval '1 hour' where user_id = $1`, [eve]);
  check("an expired batch is not counted", (await counter(eve)).remaining === 0);
  let msg = "";
  try {
    await db.query(`select start_free_spin('chape')`);
  } catch (e) {
    msg = e.message;
  }
  check("and cannot be started", /no free spins left/.test(msg), msg);
}

// ------------------------------------------------------------- guards ------
console.log("\nnothing can mint free spins from a browser");
{
  const { rows } = await db.query(
    `select has_function_privilege('authenticated', 'public.award_free_spins(uuid,text,integer,bigint,bigint)', 'execute') as auth_can,
            has_function_privilege('anon', 'public.award_free_spins(uuid,text,integer,bigint,bigint)', 'execute') as anon_can,
            has_function_privilege('service_role', 'public.award_free_spins(uuid,text,integer,bigint,bigint)', 'execute') as svc_can`
  );
  check("authenticated cannot award", rows[0].auth_can === false);
  check("anon cannot award", rows[0].anon_can === false);
  check("service_role can", rows[0].svc_can === true);

  const { rows: p } = await db.query(
    `select has_table_privilege('authenticated', 'public.free_spin_rounds', 'insert') as can_insert,
            has_table_privilege('authenticated', 'public.free_spin_rounds', 'update') as can_update,
            has_table_privilege('authenticated', 'public.free_spin_rounds', 'select') as can_read`
  );
  check("a player cannot insert their own free spins", p[0].can_insert === false);
  check("nor update their counter", p[0].can_update === false);
  check("but can read their own", p[0].can_read === true);
}

console.log("\nan absurd award is refused");
{
  const frank = await player({ username: "freespin_frank" });
  await as(db, frank);
  let msg = "";
  try {
    await db.query(`select award_free_spins($1, 'chape', 100000, 1000, null)`, [frank]);
  } catch (e) {
    msg = e.message;
  }
  check("100,000 spins is refused", /refusing to award/.test(msg), msg || "(it awarded!)");
}

console.log("\na batch settles when the last spin is played");
{
  const grace = await player({ username: "freespin_grace" });
  await as(db, grace);
  await db.query(`select award_free_spins($1, 'chape', 2, 1000, null)`, [grace]);
  for (let i = 0; i < 2; i++) {
    await as(db, grace);
    const { rows: s } = await db.query(`select start_free_spin('chape') as s`);
    const round = await roundRow(grace, "chape", 0);
    await as(db, grace);
    await db.query(`select settle_free_spin($1, $2, 1, 0.5, 'w')`, [s[0].s.batch, round]);
  }
  const { rows } = await db.query(
    `select remaining, settled_at is not null as settled from free_spin_rounds where user_id = $1`,
    [grace]
  );
  check("the counter reaches zero", rows[0].remaining === 0);
  check("and the batch is closed", rows[0].settled === true);
  check("so the machine shows no free spins", (await counter(grace)).remaining === 0);
}

console.log(failures.length ? `\n${failures.length} failed` : `\n${pass}/${pass} passed`);
process.exit(failures.length ? 1 : 0);
