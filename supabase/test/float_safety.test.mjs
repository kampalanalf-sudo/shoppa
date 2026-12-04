// Behavioural tests for 0029_float_safety.sql.
//
// These are not "does it apply" tests. Each one sets up a plausible player and
// checks the answer to a question a regulator, a support agent or the player
// themselves would ask: can this person borrow, and why not?
//
//   node supabase/test/float_safety.test.mjs
//
// Runs against PGlite (Postgres 16) with every migration applied. See
// harness.mjs for what is shimmed and why.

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
if (migrationFailures.some((f) => f.file === "0029_float_safety.sql")) {
  console.error("0029 itself failed to apply:");
  for (const f of migrationFailures.filter((x) => x.file.startsWith("0029")))
    console.error(`  ${f.file}: ${f.error}`);
  process.exit(1);
}
console.log(
  `migrations: ${26 - migrationFailures.length} applied` +
    (migrationFailures.length ? `, ${migrationFailures.length} pre-existing failures ignored` : "")
);

// ---------------------------------------------------------------- fixtures --
async function player({ username, dob = null, ageConfirmed = true, suspended = false }) {
  const { rows } = await db.query(
    `insert into auth.users (email) values ($1) returning id`,
    [`${username}@test.local`]
  );
  const id = rows[0].id;
  // 0001 installs a trigger that creates the profile and wallet on signup, so the
  // fixture adjusts rather than inserts. `update` also proves the columns exist.
  await db.query(
    `update profiles
        set username = $2, date_of_birth = $3, age_confirmed = $4, suspended = $5
      where id = $1`,
    [id, username, dob, ageConfirmed, suspended]
  );
  await db.query(
    `update wallets set balance_px = 0 where user_id = $1`, [id]
  );
  return id;
}

/** Record a completed deposit, which is what the ladder reads. */
async function deposit(userId, amount, when = "now") {
  await db.query(
    `insert into payment_orders
       (order_id, user_id, direction, amount, reference, status, created_at)
     values ($1, $2, 'collect', $3, $4, 'completed', ${when === "now" ? "now()" : "$5"})`,
    when === "now"
      ? [`o-${Math.random().toString(36).slice(2)}`, userId, amount, `r-${Math.random().toString(36).slice(2)}`]
      : [`o-${Math.random().toString(36).slice(2)}`, userId, amount, `r-${Math.random().toString(36).slice(2)}`, when]
  );
}

const offer = async (uid) => {
  await as(db, uid);
  const { rows } = await db.query(`select float_offer() as o`);
  return rows[0].o;
};

const DOB_ADULT = "1990-05-01";
const DOB_20 = `${new Date().getFullYear() - 20}-05-01`;
const DOB_26 = `${new Date().getFullYear() - 26}-01-01`;

// ============================================================ age ===========
console.log("\nage");
{
  const ok = await player({ username: "adult", dob: DOB_ADULT });
  let o = await offer(ok);
  check("a 36-year-old with a date of birth is offered the 2,000 first float",
    o.eligible === true && o.limit === 2000, JSON.stringify(o));

  const young = await player({ username: "twenty", dob: DOB_20, ageConfirmed: true });
  o = await offer(young);
  check("a 20-year-old is refused even though age_confirmed is true",
    o.eligible === false && /25/.test(o.reason || ""), JSON.stringify(o));

  const youngDepositor = await player({ username: "twenty2", dob: DOB_20 });
  await deposit(youngDepositor, 60000);
  o = await offer(youngDepositor);
  check("a 20-year-old who has deposited 60,000 gets nothing (the ladder does not override the age)",
    o.eligible === false && o.limit === 0, JSON.stringify(o));

  const just26 = await player({ username: "just26", dob: DOB_26 });
  o = await offer(just26);
  check("a 26-year-old passes the age gate", o.eligible === true, JSON.stringify(o));

  const noDob = await player({ username: "nodob", dob: null, ageConfirmed: true });
  o = await offer(noDob);
  check("no date of birth + age_confirmed falls back to eligible (so the pilot is not switched off)",
    o.eligible === true, JSON.stringify(o));

  const noDobNoConfirm = await player({ username: "nodob2", dob: null, ageConfirmed: false });
  o = await offer(noDobNoConfirm);
  check("no date of birth and not confirmed is refused",
    o.eligible === false, JSON.stringify(o));
}

// ======================================================== exclusion =========
console.log("\nself-exclusion");
{
  const uid = await player({ username: "excluder", dob: DOB_ADULT });
  await as(db, uid);
  const { rows } = await db.query(`select self_exclude(7, 'testing') as r`);
  check("self_exclude returns an end date", !!rows[0].r.until, JSON.stringify(rows[0].r));

  const o = await offer(uid);
  check("an excluded player is not offered a float",
    o.eligible === false && /break/.test(o.reason || ""), JSON.stringify(o));

  const { rows: blocked } = await db.query(`select blocked_for_play($1) as b`, [uid]);
  check("blocked_for_play() reports true", blocked[0].b === true);

  // a second player, unaffected
  const other = await player({ username: "notexcluded", dob: DOB_ADULT });
  const o2 = await offer(other);
  check("exclusion is per-account, not global", o2.eligible === true);

  // expired exclusion
  const expired = await player({ username: "expired", dob: DOB_ADULT });
  await db.query(
    `insert into self_exclusions (user_id, until) values ($1, now() - interval '1 day')`,
    [expired]
  );
  const o3 = await offer(expired);
  check("an exclusion that has run out no longer blocks", o3.eligible === true);

  // permanent
  const perm = await player({ username: "perm", dob: DOB_ADULT });
  await db.query(`insert into self_exclusions (user_id, until) values ($1, null)`, [perm]);
  const o4 = await offer(perm);
  check("a permanent exclusion blocks", o4.eligible === false);

  // cannot self-exclude for zero/negative days
  let threw = false;
  try {
    await as(db, perm);
    await db.query(`select self_exclude(0)`);
  } catch { threw = true; }
  check("self_exclude(0) is rejected (no accidental no-op)", threw);
}

// ========================================================== limits ==========
console.log("\ndeposit limits");
{
  const uid = await player({ username: "limiter", dob: DOB_ADULT });
  await as(db, uid);

  let r = (await db.query(`select set_play_limits(10000, 40000) as r`)).rows[0].r;
  check("setting a limit where there was none applies immediately",
    r.pending === false && Number(r.daily) === 10000, JSON.stringify(r));

  // at the limit -> no float
  await deposit(uid, 10000);
  const o = await offer(uid);
  check("a player who has hit their daily limit is not offered credit",
    o.eligible === false && /deposit limit/.test(o.reason || ""), JSON.stringify(o));

  const head = (await db.query(`select deposit_headroom($1) as h`, [uid])).rows[0].h;
  check("headroom reports 10,000 used of 10,000", Number(head.daily_used) === 10000 && head.at_limit === true,
    JSON.stringify(head));

  // under the limit -> float fine
  const uid2 = await player({ username: "limiter2", dob: DOB_ADULT });
  await as(db, uid2);
  await db.query(`select set_play_limits(10000, null)`);
  await deposit(uid2, 4000);
  const o2 = await offer(uid2);
  check("4,000 of a 10,000 daily limit still gets a float", o2.eligible === true, JSON.stringify(o2));

  // raising is delayed
  r = (await db.query(`select set_play_limits(50000, null) as r`)).rows[0].r;
  check("raising a limit is parked, not applied",
    r.pending === true && Number(r.daily) === 10000 && Number(r.pending_daily) === 50000,
    JSON.stringify(r));

  const before = (await db.query(`select daily_limit from play_limits where user_id = $1`, [uid2])).rows[0];
  check("the stored limit is still the old one while the raise is pending",
    Number(before.daily_limit) === 10000, JSON.stringify(before));

  // fast-forward 24h and apply
  await db.query(`update play_limits set pending_at = now() - interval '25 hours' where user_id = $1`, [uid2]);
  await db.query(`select apply_pending_limits($1)`, [uid2]);
  const after = (await db.query(`select daily_limit, daily_pending from play_limits where user_id = $1`, [uid2])).rows[0];
  check("after 24 hours the raise lands and the pending slot clears",
    Number(after.daily_limit) === 50000 && after.daily_pending === null, JSON.stringify(after));

  // cutting is immediate even while a raise is pending
  const uid3 = await player({ username: "limiter3", dob: DOB_ADULT });
  await as(db, uid3);
  await db.query(`select set_play_limits(20000, null)`);
  r = (await db.query(`select set_play_limits(100000, null) as r`)).rows[0].r;
  r = (await db.query(`select set_play_limits(5000, null) as r`)).rows[0].r;
  check("a cut takes effect immediately even with a raise pending",
    Number(r.daily) === 5000 && r.pending === false, JSON.stringify(r));

  // negative rejected
  let threw = false;
  try { await db.query(`select set_play_limits(-1, null)`); } catch { threw = true; }
  check("a negative limit is rejected", threw);
}

// ================================================== the terms are unchanged =
console.log("\nthe float's own terms are untouched");
{
  const uid = await player({ username: "ladder0", dob: DOB_ADULT });
  let o = await offer(uid);
  check("no deposits -> 2,000", o.limit === 2000);
  check("levy rate still 6%", Number(o.levy_rate) === 0.06, String(o.levy_rate));
  check("still 3 instalments in 24 hours", o.installments === 3 && o.window_hours === 24);

  const d5 = await player({ username: "ladder5", dob: DOB_ADULT });
  await deposit(d5, 5000);
  o = await offer(d5);
  check("one deposit -> 5,000", o.limit === 5000);

  const d50 = await player({ username: "ladder50", dob: DOB_ADULT });
  await deposit(d50, 50000);
  o = await offer(d50);
  check("50,000 deposited -> 15,000", o.limit === 15000);

  // one at a time
  await as(db, d50);
  await db.query(`select request_float(15000)`);
  o = await offer(d50);
  check("a second float is still refused while one is open",
    o.eligible === false && /already have a float/.test(o.reason || ""), JSON.stringify(o));

  const bal = (await db.query(`select balance_px from wallets where user_id = $1`, [d50])).rows[0];
  check("request_float credited the wallet", Number(bal.balance_px) === 15000, JSON.stringify(bal));
}

// ============================================ request_float cannot be tricked =
console.log("\nrequest_float obeys the gates");
{
  const young = await player({ username: "youngreq", dob: DOB_20 });
  await as(db, young);
  let msg = "";
  try { await db.query(`select request_float(2000)`); } catch (e) { msg = e.message; }
  check("a 20-year-old calling request_float directly is refused, not credited",
    /25/.test(msg), msg || "(no error raised!)");

  const bal = (await db.query(`select balance_px from wallets where user_id = $1`, [young])).rows[0];
  check("and their wallet was not credited", Number(bal.balance_px) === 0, JSON.stringify(bal));

  const ex = await player({ username: "exreq", dob: DOB_ADULT });
  await as(db, ex);
  await db.query(`select self_exclude(30, null)`);
  msg = "";
  try { await db.query(`select request_float(2000)`); } catch (e) { msg = e.message; }
  check("an excluded player calling request_float is refused", /break/.test(msg), msg || "(no error!)");
}

// ======================================================== play_status =======
console.log("\nplay_status");
{
  const uid = await player({ username: "status", dob: DOB_ADULT });
  await as(db, uid);
  const s = (await db.query(`select play_status() as s`)).rows[0].s;
  check("reports 25 as the required age", Number(s.age_required) === 25, JSON.stringify(s.age_required));
  check("reports the age as verified when a DOB exists", s.age_verified === true);
  check("reports not excluded", s.excluded === false);
  check("embeds the float offer", s.float && s.float.eligible === true);
}

// ================================================ signup keeps the date =====
console.log("\nsignup (handle_new_user)");
{
  // The bug this covers: Auth.tsx passed date_of_birth to signUp(), and the
  // trigger never wrote it to profiles. The date was collected and discarded.
  const { rows } = await db.query(
    `insert into auth.users (email, raw_user_meta_data)
     values ('signup@test.local', '{"username":"signupny","date_of_birth":"1994-03-02"}'::jsonb)
     returning id`
  );
  const id = rows[0].id;
  const prof = (await db.query(
    `select date_of_birth, age_confirmed, username from profiles where id = $1`, [id]
  )).rows[0];

  // pg returns a Date object here, not the ISO string it was given
  const dobIso = prof.date_of_birth
    ? new Date(prof.date_of_birth).toISOString().slice(0, 10)
    : null;
  check("a signup date of birth is persisted to profiles",
    dobIso === "1994-03-02", `got ${dobIso}`);
  check("a signup with a valid date sets age_confirmed",
    prof.age_confirmed === true, JSON.stringify(prof));

  const o = await offer(id);
  check("a 30-something signing up is offered a float", o.eligible === true, JSON.stringify(o));

  // an under-25 signup must not be able to play their way around it
  const { rows: young } = await db.query(
    `insert into auth.users (email, raw_user_meta_data)
     values ('young@test.local', '{"username":"youngsig","date_of_birth":"2008-01-01"}'::jsonb)
     returning id`
  );
  const yid = young[0].id;
  await deposit(yid, 100000);
  const oy = await offer(yid);
  check("a 17-year-old signing up is refused despite 100,000 deposited",
    oy.eligible === false && /25/.test(oy.reason || ""), JSON.stringify(oy));

  // a malformed date must not break signup
  const bad = await db.query(
    `insert into auth.users (email, raw_user_meta_data)
     values ('bad@test.local', '{"username":"baddate","date_of_birth":"not-a-date"}'::jsonb)
     returning id`
  );
  check("a malformed date of birth does not fail the signup", !!bad.rows[0].id);
  const bp = (await db.query(
    `select date_of_birth, age_confirmed from profiles where id = $1`, [bad.rows[0].id]
  )).rows[0];
  check("and it is stored as null, not a bogus date",
    bp.date_of_birth === null && bp.age_confirmed === false, JSON.stringify(bp));
}

// ---------------------------------------------------------------- summary --
const total = pass + failures.length;
console.log(`\n${pass}/${total} passed`);
if (failures.length) {
  console.log("\nfailures:");
  for (const f of failures) console.log(`  - ${f.name}`);
  process.exit(1);
}
