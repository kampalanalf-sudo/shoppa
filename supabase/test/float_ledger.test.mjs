// Tests for 0030_float_ledger.sql — the admin ledger.
//
// The ledger's job is to answer "how much have we lent, what is still out, and
// who is late" with numbers that agree with the cashout gate. So these tests
// check the arithmetic against floats created through the real `request_float()`
// path, not against rows inserted by hand.
//
//   node supabase/test/float_ledger.test.mjs

import { makeDb, migrate, as } from "./harness.mjs";

let pass = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${detail ? `\n         ${detail}` : ""}`);
  }
}

const db = await makeDb();
const { failures: migFailures } = await migrate(db);
if (migFailures.some((f) => f.file.startsWith("0030"))) {
  console.error("0030 failed to apply:");
  for (const f of migFailures.filter((x) => x.file.startsWith("0030")))
    console.error(`  ${f.file}: ${f.error}`);
  process.exit(1);
}

async function player(username, { admin = false } = {}) {
  const { rows } = await db.query(
    `insert into auth.users (email) values ($1) returning id`,
    [`${username}@test.local`]
  );
  const id = rows[0].id;
  await db.query(
    `update profiles set username = $2, age_confirmed = true, is_admin = $3 where id = $1`,
    [id, username, admin]
  );
  await db.query(`update wallets set balance_px = 0 where user_id = $1`, [id]);
  return id;
}

/** The ledger is admin-only now, so reads run as an admin. */
let adminId = null
const ledger = async (status = null, search = null) => {
  await as(db, adminId)
  const { rows } = await db.query(
    `select admin_float_ledger($1, $2, 200) as l`,
    [status, search]
  )
  return rows[0].l
};

// ---------------------------------------------------------------- fixtures --
adminId = await player("ledgeradmin", { admin: true })
const alice = await player("alicefloat");
const bob = await player("bobfloat");
const carol = await player("carolfloat");

// alice borrows 2,000 (no deposits -> first rung) and leaves it open
await as(db, alice);
await db.query(`select request_float(2000)`);

// bob borrows and repays in full -> settled
await as(db, bob);
await db.query(`select request_float(2000)`);
await db.query(`select repay_float(2000)`);

// carol borrows and is left overdue
await as(db, carol);
await db.query(`select request_float(2000)`);

console.log("\nshape");
{
  const l = await ledger();
  check("returns a rows array", Array.isArray(l.rows), typeof l.rows);
  check("three floats are in the ledger", l.rows.length === 3, String(l.rows.length));

  const row = l.rows.find((r) => r.username === "alicefloat");
  check("a row carries the player name", !!row, "alice row missing");
  check("a row carries issued_at", !!row.issued_at, JSON.stringify(row?.issued_at));
  check("a row carries due_at", !!row.due_at, JSON.stringify(row?.due_at));
  check("a row carries the principal", Number(row.principal) === 2000, String(row?.principal));
  check("a row carries outstanding", Number(row.outstanding) === 2000, String(row?.outstanding));
  check("a row carries age_hours", typeof row.age_hours === "number", String(row?.age_hours));
  check(
    "a row carries the three-instalment plan",
    Array.isArray(row.installments) && row.installments.length === 3,
    JSON.stringify(row?.installments?.length)
  );
  check(
    "installments sum to the principal",
    row.installments.reduce((s, i) => s + Number(i.amount), 0) === 2000,
    JSON.stringify(row.installments?.map((i) => i.amount))
  );
}

console.log("\nsorting and timing");
{
  const l = await ledger();
  const times = l.rows.map((r) => new Date(r.issued_at).getTime());
  check(
    "newest float first",
    times.every((t, i) => i === 0 || times[i - 1] >= t),
    times.join(",")
  );

  // make carol's float overdue by moving its issue and due dates back
  await db.query(
    `update floats set issued_at = now() - interval '30 hours',
                       due_at    = now() - interval '6 hours'
      where user_id = $1`,
    [carol]
  );
  const l2 = await ledger();
  const c = l2.rows.find((r) => r.username === "carolfloat");
  check("an overdue float reports hours_overdue", Number(c.hours_overdue) === 6, String(c.hours_overdue));
  check("and reports its age", Math.abs(Number(c.age_hours) - 30) < 0.2, String(c.age_hours));

  check("totals count the overdue float", Number(l2.totals.overdue_now) === 1, JSON.stringify(l2.totals.overdue_now));
  check("totals report the oldest active age", Number(l2.totals.oldest_active_hours) >= 30, String(l2.totals.oldest_active_hours));
}

console.log("\noutstanding agrees with the cashout gate");
{
  // The ledger's outstanding_total must equal what a cashout would withhold,
  // summed. That is the invariant that makes this page trustworthy.
  const l = await ledger();
  const { rows } = await db.query(
    `select coalesce(sum(greatest(f.owed - f.repaid, 0) + public.float_accrued_levy(f.id)), 0)::bigint as withheld
       from floats f where f.status = 'active'`
  );
  const withheld = Number(rows[0].withheld);
  check(
    "outstanding_total equals what cashout would withhold across active floats",
    Number(l.totals.outstanding_total) === withheld,
    `ledger ${l.totals.outstanding_total} vs withheld ${withheld}`
  );
}

console.log("\ntotals");
{
  const l = await ledger();
  check("counts all three", Number(l.totals.count) === 3, String(l.totals.count));
  check("counts two active", Number(l.totals.active) === 2, String(l.totals.active));
  check("counts one settled", Number(l.totals.settled) === 1, String(l.totals.settled));
  check("lent_total is 6,000", Number(l.totals.lent_total) === 6000, String(l.totals.lent_total));
  check("repaid_total is 2,000", Number(l.totals.repaid_total) === 2000, String(l.totals.repaid_total));
  check(
    "outstanding_total is what two open 2,000 floats owe",
    Number(l.totals.outstanding_total) >= 4000,
    String(l.totals.outstanding_total)
  );
}

console.log("\nfilters");
{
  const active = await ledger("active");
  check("status filter returns only active", active.rows.every((r) => r.status === "active"), JSON.stringify(active.rows.map((r) => r.status)));
  check("status filter reports totals for that status only", Number(active.totals.count) === 2, String(active.totals.count));

  const settled = await ledger("settled");
  check("settled filter returns bob only", settled.rows.length === 1 && settled.rows[0].username === "bobfloat");

  const search = await ledger(null, "ali");
  check("search matches a username fragment", search.rows.length === 1 && search.rows[0].username === "alicefloat");
  check("search is case-insensitive", (await ledger(null, "ALICE")).rows.length === 1);

  let threw = false;
  try { await db.query(`select admin_float_ledger('nonsense', null, 10)`); } catch { threw = true; }
  check("an unknown status is rejected rather than silently ignored", threw);
}

console.log("\nthe ledger is admin-only");
{
  const { rows } = await db.query(
    `select has_function_privilege('authenticated', 'public.admin_float_ledger(text,text,int)', 'execute') as auth_can,
            has_function_privilege('anon', 'public.admin_float_ledger(text,text,int)', 'execute') as anon_can,
            has_function_privilege('service_role', 'public.admin_float_ledger(text,text,int)', 'execute') as svc_can`
  );
  check("anon cannot call it at all", rows[0].anon_can === false);
  check("authenticated may call it (the guard decides)", rows[0].auth_can === true);
  check("service_role can", rows[0].svc_can === true);

  // the guard itself: a real player must be refused, not given an empty list
  await as(db, alice);
  let msg = ""
  try { await db.query(`select admin_float_ledger(null, null, 10)`); } catch (e) { msg = e.message }
  check("a signed-in non-admin is refused", /admin access required/.test(msg), msg || "(returned data!)")

  // and an anonymous caller is refused
  await as(db, null)
  msg = ""
  try { await db.query(`select admin_float_ledger(null, null, 10)`); } catch (e) { msg = e.message }
  check("an anonymous caller is refused", /not authenticated/.test(msg), msg || "(returned data!)")

  // the admin still works
  const l = await ledger()
  check("an admin gets rows", Array.isArray(l.rows) && l.rows.length >= 1, String(l.rows?.length))
}

console.log("\nthe one-float-at-a-time rule still holds");
{
  // alice still has 2,000 open; asking again must be refused, not queued
  await as(db, alice);
  const off = (await db.query(`select float_offer() as o`)).rows[0].o;
  check("a player with an open float is not offered another", off.eligible === false, JSON.stringify(off));

  let msg = "";
  try { await db.query(`select request_float(2000)`); } catch (e) { msg = e.message; }
  check("request_float refuses a second concurrent float", /already have a float/.test(msg), msg || "(no error!)");

  const { rows } = await db.query(`select count(*)::int as n from floats where user_id = $1`, [alice]);
  check("and no second float row was created", rows[0].n === 1, String(rows[0].n));

  // the database itself refuses it, not just the function
  let constrained = false;
  try {
    await db.query(
      `insert into floats (user_id, principal, owed, due_at) values ($1, 2000, 2000, now() + interval '24 hours')`,
      [alice]
    );
  } catch { constrained = true; }
  check("a direct insert of a second active float is blocked by the index", constrained);
}

console.log("\nafter repayment the player may borrow again");
{
  await as(db, bob);
  const off = (await db.query(`select float_offer() as o`)).rows[0].o;
  check("bob, who repaid, is offered a new float", off.eligible === true, JSON.stringify(off));
  await db.query(`select request_float(2000)`);
  const { rows } = await db.query(`select count(*)::int as n from floats where user_id = $1`, [bob]);
  check("and it created a second, separate float", rows[0].n === 2, String(rows[0].n));

  const l = await ledger(null, "bobfloat");
  check("both of bob's floats appear in the ledger", l.rows.length === 2, String(l.rows.length));
  check("one settled, one active", l.rows.filter((r) => r.status === "settled").length === 1
    && l.rows.filter((r) => r.status === "active").length === 1,
    JSON.stringify(l.rows.map((r) => r.status)));
}

const total = pass + failures.length;
console.log(`\n${pass}/${total} passed`);
if (failures.length) {
  console.log("\nfailures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
