// Behavioural tests for 0037_merchant_deposits.sql.
//
//   node supabase/test/merchant_deposits.test.mjs
//
// The merchant-code rail is the only deposit path that has no callback. Nothing
// confirms the money arrived; an admin reads a statement and types a reference.
// That makes the interesting questions different from a gateway's:
//
//   1. Can the wrong person credit? (theft)
//   2. Can the same money be credited twice? (double-spend)
//   3. Can one player claim money that was not theirs? (attribution)
//   4. When an admin gets it wrong, does the record show it? (audit)
//
// Every check below is one of those four. There is no check for "the money moves
// when someone says it did" because that must never be true.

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
const mine = migrationFailures.filter((f) => f.file.startsWith("0037"));
if (mine.length) {
  console.error("0037 itself failed to apply:");
  for (const f of mine) console.error(`  ${f.file}: ${f.error}`);
  process.exit(1);
}
console.log(`migrations applied (${migrationFailures.length} pre-existing failures ignored)`);

let seq = 0;
async function player({ username, balance = 0, suspended = false, admin = false } = {}) {
  seq++;
  const name = username ?? `md${seq}`;
  const { rows } = await db.query(`insert into auth.users (email) values ($1) returning id`, [
    `${name}@test.local`,
  ]);
  const id = rows[0].id;
  await db.query(
    `update profiles set username = $2, suspended = $3, is_admin = $4 where id = $1`,
    [id, name, suspended, admin]
  );
  await db.query(`update wallets set balance_px = $2 where user_id = $1`, [id, balance]);
  return { id, username: name };
}

const as_ = async (p, sql, params = []) => {
  await as(db, p.id);
  return db.query(sql, params);
};

const balanceOf = async (p) =>
  Number((await db.query(`select balance_px from wallets where user_id=$1`, [p.id])).rows[0].balance_px);

const err = async (p, sql, params = []) => {
  try {
    await as_(p, sql, params);
    return null;
  } catch (e) {
    return String(e.message ?? e);
  }
};

const newDeposit = async (p, ugx) =>
  (await as_(p, `select public.create_merchant_deposit($1) as out`, [ugx])).rows[0].out;

const credit = async (admin, code, ref, ugx = null, note = null) =>
  (await as_(admin, `select public.mark_merchant_deposit_paid($1, $2, $3, $4, $5) as out`,
    [code, admin.id, ref, ugx, note])).rows[0].out;

const creditErr = async (admin, code, ref, ugx = null) => {
  try {
    await as_(admin, `select public.mark_merchant_deposit_paid($1, $2, $3, $4, $5) as out`,
      [code, admin.id, ref, ugx, null]);
    return null;
  } catch (e) {
    return String(e.message ?? e);
  }
};

const reverseErr = async (admin, code, reason) => {
  try {
    await as_(admin, `select public.reverse_merchant_deposit($1, $2, $3) as out`,
      [code, admin.id, reason]);
    return null;
  } catch (e) {
    return String(e.message ?? e);
  }
};

const statusOf = async (code) =>
  (await db.query(`select status, credited_px, mtn_reference, credited_by, credited_at,
                          reversal_reason from merchant_deposits where code=$1`, [code])).rows[0];

const admin = await player({ username: "boss", admin: true });
const alice = await player({ username: "alice" });
const bob = await player({ username: "bob" });

// ---------------------------------------------------------------- config ----
console.log("\nthe merchant code is a setting, not a constant");

const settings = (await db.query(`select * from gaming_settings limit 1`)).rows[0];
check("the merchant code defaults to 19183723", settings.merchant_pay_code === "19183723",
  String(settings.merchant_pay_code));
check("the route is on by default, because the gateway is not",
  settings.merchant_pay_enabled === true, String(settings.merchant_pay_enabled));

const details = (await as_(alice, `select public.merchant_pay_details() as d`)).rows[0].d;
check("players can read the code without being admins", details.code === "19183723", details.code);
check("the minimum is expressed in shillings, not PX", Number(details.min_ugx) === 1000,
  String(details.min_ugx));
check("the maximum is expressed in shillings, not PX", Number(details.max_ugx) === 5000000,
  String(details.max_ugx));

// ------------------------------------------------------------------ codes ----
console.log("\na deposit code survives being read over a phone");

const d1 = await newDeposit(alice, 5000);
check("the code is 8 characters, short enough to type into a momo prompt",
  d1.code.length === 8, d1.code);
check("the code has no 0/O/1/I/L, the characters people misread or mistype",
  /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/.test(d1.code), d1.code);
check("the amount comes back as asked", Number(d1.amount_ugx) === 5000, String(d1.amount_ugx));

const d2 = await newDeposit(alice, 10000);
check("a second deposit gets a different code", d1.code !== d2.code, `${d1.code} ${d2.code}`);

const thirdErr = await err(alice, `select public.create_merchant_deposit(5000)`);
check("a third open code is refused — two codes for one payment invites a double credit",
  /already have deposit codes waiting/.test(thirdErr ?? ""), thirdErr);

const lowErr = await err(alice, `select public.create_merchant_deposit(500)`);
check("below the minimum is refused", /smallest merchant deposit/.test(lowErr ?? ""), lowErr);

const highErr = await err(alice, `select public.create_merchant_deposit(90000000)`);
check("above the maximum is refused", /largest merchant deposit/.test(highErr ?? ""), highErr);

const gone = await player({ username: "gone", suspended: true });
const goneErr = await err(gone, `select public.create_merchant_deposit(5000)`);
check("a suspended account cannot open a deposit", /suspended/.test(goneErr ?? ""), goneErr);

await as(db, "");
const anonErr = await err({ id: null }, `select public.create_merchant_deposit(5000)`);
check("an anonymous caller cannot open a deposit", /not authenticated/.test(anonErr ?? ""), anonErr);

// ------------------------------------------------------------- the screen ----
console.log("\nwhat the deposit screen shows after a refresh");

const live = (await as_(alice, `select public.my_merchant_deposit() as d`)).rows[0].d;
check("the live deposit survives a refresh", live.live === true, JSON.stringify(live));
check("the newest code is the live one", live.code === d2.code, `${live.code} vs ${d2.code}`);
check("the expiry is carried to the screen", Boolean(live.expires_at), String(live.expires_at));

const bobLive = (await as_(bob, `select public.my_merchant_deposit() as d`)).rows[0].d;
check("another player sees no deposit of Alice's", bobLive.live === false, JSON.stringify(bobLive));

// --------------------------------------------------------------- cancelling --
console.log("\ncancelling frees the slot without touching money");

const stealErr = await err(bob, `select public.cancel_merchant_deposit($1)`, [d1.code]);
check("a stranger cannot cancel someone else's deposit", /not your deposit/.test(stealErr ?? ""),
  stealErr);

await as_(alice, `select public.cancel_merchant_deposit($1)`, [d1.code]);
check("the player can cancel their own", (await statusOf(d1.code)).status === "cancelled",
  (await statusOf(d1.code)).status);

const recancelErr = await err(alice, `select public.cancel_merchant_deposit($1)`, [d1.code]);
check("cancelling twice is refused rather than silently ignored",
  /already cancelled/.test(recancelErr ?? ""), recancelErr);

await as_(admin, `select public.cancel_merchant_deposit($1)`, [d2.code]);
check("an admin can clear a stale deposit", (await statusOf(d2.code)).status === "cancelled",
  (await statusOf(d2.code)).status);

// ----------------------------------------------------------- the credit ------
console.log("\ncrediting is an admin act against a statement line");

const d3 = await newDeposit(bob, 20000);

// A player calling the function with the admin id as an argument: the argument
// is not the authority, `profiles.is_admin` is.
const forged = await creditErr(bob, d3.code, "MTN0001");
check("a player cannot credit, even by naming an admin id in the argument",
  /admin access required/.test(forged ?? ""), forged);

// The function is service_role only, so the browser role cannot reach it at all.
const reach = (await db.query(
  `select has_function_privilege('authenticated',
     'public.mark_merchant_deposit_paid(text,uuid,text,bigint,text)', 'execute') as ok`
)).rows[0];
check("the credit function is not executable by the authenticated role", reach.ok === false,
  String(reach.ok));

const revReach = (await db.query(
  `select has_function_privilege('authenticated',
     'public.reverse_merchant_deposit(text,uuid,text)', 'execute') as ok`
)).rows[0];
check("the reversal function is not executable by the authenticated role either",
  revReach.ok === false, String(revReach.ok));

const noRefErr = await creditErr(admin, d3.code, "   ");
check("crediting without an MTN reference is refused — no audit trail, no credit",
  /MTN reference is required/.test(noRefErr ?? ""), noRefErr);

const unknownErr = await creditErr(admin, "ZZZZZZZZ", "MTN0002");
check("an unknown code is refused", /no deposit with that code/.test(unknownErr ?? ""), unknownErr);

const before = await balanceOf(bob);
const credited = await credit(admin, d3.code, "MTN0001", null, "statement 14 Nov");
check("the balance moves by 10 PX per shilling", Number(credited.credited_px) === 200000,
  String(credited.credited_px));
check("the wallet agrees with the return value", (await balanceOf(bob)) === before + 200000,
  `${before} -> ${await balanceOf(bob)}`);

const after = await statusOf(d3.code);
check("the deposit is marked credited", after.status === "credited", after.status);
check("the statement reference is stored on the row", after.mtn_reference === "MTN0001",
  after.mtn_reference);
check("the admin who did it is recorded", after.credited_by === admin.id, String(after.credited_by));
check("the time is recorded", after.credited_at !== null, String(after.credited_at));

const led = (await db.query(
  `select kind, delta_px, balance_after, meta from ledger
    where user_id=$1 and ref=$2 order by id desc limit 1`, [bob.id, "merchant:" + d3.code]
)).rows[0];
check("the ledger entry uses the same kind as every other deposit", led.kind === "adjustment", led.kind);
check("and the same meta shape, so existing reports keep working",
  led.meta.kind === "deposit" && led.meta.currency === "UGX", JSON.stringify(led.meta));
check("the channel is distinguishable from a gateway deposit",
  led.meta.channel === "merchant_code", String(led.meta.channel));
check("the statement reference is in the ledger, not only the deposit table",
  led.meta.mtn_reference === "MTN0001", String(led.meta.mtn_reference));
check("balance_after matches the wallet", Number(led.balance_after) === await balanceOf(bob),
  `${led.balance_after} vs ${await balanceOf(bob)}`);

const audit = (await db.query(
  `select action, detail from admin_actions where admin_id=$1 order by id desc limit 1`, [admin.id]
)).rows[0];
check("the admin action log has an entry naming the deposit",
  audit.action === "credit_deposit" && audit.detail.deposit === d3.code,
  `${audit.action} ${JSON.stringify(audit.detail)}`);

// ------------------------------------------------------- double crediting ----
console.log("\nthe same money cannot be paid in twice");

const twiceErr = await creditErr(admin, d3.code, "MTN0003");
check("crediting the same deposit again is refused", /already credited/.test(twiceErr ?? ""),
  twiceErr);

const d4 = await newDeposit(alice, 15000);
const reuseErr = await creditErr(admin, d4.code, "MTN0001");
check("reusing a statement reference on another account is refused",
  /already paid another deposit/.test(reuseErr ?? ""), reuseErr);
check("and the refused credit left Alice's balance alone", (await balanceOf(alice)) === 0,
  String(await balanceOf(alice)));

// ------------------------------------------------------- amount mismatches ---
console.log("\nwhat the player asked for is not what the admin is bound by");

const credited2 = await credit(admin, d4.code, "MTN0004", 18000);
check("the operator can credit what was actually sent, not what was requested",
  Number(credited2.amount_ugx) === 18000, String(credited2.amount_ugx));
check("the credit follows the paid amount, not the requested one",
  Number(credited2.credited_px) === 180000, String(credited2.credited_px));
check("the mismatch is reported back", Number(credited2.mismatch_ugx) === 3000,
  String(credited2.mismatch_ugx));

const led2 = (await db.query(
  `select meta from ledger where user_id=$1 and ref=$2 order by id desc limit 1`,
  [alice.id, "merchant:" + d4.code]
)).rows[0];
check("both figures are in the ledger, so over-crediting is a pattern an auditor can see",
  Number(led2.meta.amount_ugx) === 18000 && Number(led2.meta.requested_ugx) === 15000,
  JSON.stringify(led2.meta));

// ------------------------------------------------------------- reversal ------
console.log("\na wrong credit is reversed, never edited");

const shortReasonErr = await reverseErr(admin, d4.code, "oops");
check("a reversal needs a real reason", /at least 8 characters/.test(shortReasonErr ?? ""),
  shortReasonErr);

const notCreditedErr = await reverseErr(admin, d2.code, "cancelled deposit, nothing credited");
check("a deposit that was never credited cannot be reversed",
  /only a credited deposit/.test(notCreditedErr ?? ""), notCreditedErr);

const beforeRev = await balanceOf(alice);
await as_(admin, `select public.reverse_merchant_deposit($1,$2,$3)`,
  [d4.code, admin.id, "wrong account, refunded to sender"]);

const revRow = await statusOf(d4.code);
check("the deposit is marked reversed", revRow.status === "reversed", revRow.status);
check("the reason is on the row", /wrong account/.test(revRow.reversal_reason ?? ""),
  String(revRow.reversal_reason));
check("the money is back out of the wallet", (await balanceOf(alice)) === beforeRev - 180000,
  `${beforeRev} -> ${await balanceOf(alice)}`);

const againErr = await reverseErr(admin, d4.code, "trying a second time for fun");
check("reversing twice is refused", /only a credited deposit can be reversed/.test(againErr ?? ""),
  againErr);

const recreditErr = await creditErr(admin, d4.code, "MTN0009");
check("a reversed deposit cannot be credited again — a new one is the right answer",
  /reversed/.test(recreditErr ?? ""), recreditErr);

const pair = (await db.query(
  `select kind, delta_px from merchant_credits where deposit_id=
     (select id from merchant_deposits where code=$1) order by id`, [d4.code]
)).rows;
check("the credit and its reversal both survive in the append-only log",
  pair.length === 2 && pair[0].kind === "credit" && pair[1].kind === "reversal",
  JSON.stringify(pair));
check("the pair nets to zero, which is how a reader checks the arithmetic",
  Number(pair[0].delta_px) + Number(pair[1].delta_px) === 0, JSON.stringify(pair));

// ------------------------------------------------------------ shortfalls -----
console.log("\nwhen the player has already played the money");

const carol = await player({ username: "carol" });
const d5 = await newDeposit(carol, 10000);
await credit(admin, d5.code, "MTN0005");

// Carol plays 60,000 of the 100,000 credited, so only 40,000 is still there.
await db.query(`update wallets set balance_px = 40000 where user_id=$1`, [carol.id]);

const rev = (await as_(admin,
  `select public.reverse_merchant_deposit($1,$2,$3) as out`,
  [d5.code, admin.id, "chargeback from the network"])).rows[0].out;

check("what is recoverable is taken", Number(rev.recovered_px) === 40000, String(rev.recovered_px));
check("the shortfall is recorded, not written off in silence",
  Number(rev.shortfall_px) === 60000, String(rev.shortfall_px));
check("the balance stops at zero rather than going negative",
  (await balanceOf(carol)) === 0, String(await balanceOf(carol)));

const shortLed = (await db.query(
  `select meta from ledger where user_id=$1 and ref=$2 order by id desc limit 1`,
  [carol.id, "merchant-reversal:" + d5.code]
)).rows[0];
check("the ledger carries the shortfall too", Number(shortLed.meta.shortfall_px) === 60000,
  JSON.stringify(shortLed.meta));

// --------------------------------------------------------------- the queue ---
console.log("\nthe admin queue is what the operator works from");

const dave = await player({ username: "dave" });
const d6 = await newDeposit(dave, 30000);

const queueErr = await err(alice, `select * from public.merchant_deposit_queue()`);
check("a player cannot read the deposit queue", /admin access required/.test(queueErr ?? ""),
  queueErr);

const queue = (await as_(admin, `select * from public.merchant_deposit_queue()`)).rows;
check("the queue shows the waiting deposit", queue.some((r) => r.code === d6.code),
  JSON.stringify(queue.map((r) => r.code)));
check("the queue names the player so a payment can be attributed",
  queue.find((r) => r.code === d6.code)?.username === "dave",
  queue.find((r) => r.code === d6.code)?.username);
check("credited deposits are not in the queue", !queue.some((r) => r.code === d3.code),
  JSON.stringify(queue.map((r) => r.code)));

// -------------------------------------------------------------- the table ----
console.log("\nnothing writes to these tables except a function");

const directInsert = (await db.query(
  `select has_table_privilege('authenticated', 'merchant_deposits', 'insert') as ok`)).rows[0];
check("a browser cannot insert a deposit row directly", directInsert.ok === false,
  String(directInsert.ok));

const directUpdate = (await db.query(
  `select has_table_privilege('authenticated', 'merchant_credits', 'update') as ok`)).rows[0];
check("the credit log cannot be updated by a browser", directUpdate.ok === false,
  String(directUpdate.ok));

const directDelete = (await db.query(
  `select has_table_privilege('authenticated', 'merchant_credits', 'delete') as ok`)).rows[0];
check("and it cannot be deleted from either, so it stays evidence",
  directDelete.ok === false, String(directDelete.ok));

const creditsRows = (await db.query(`select count(*)::int as n from merchant_credits`)).rows[0];
// d3 credit, d4 credit + reversal, d5 credit + reversal
check("the credit log has every credit and every reversal", Number(creditsRows.n) === 5,
  String(creditsRows.n));

const kinds = (await db.query(
  `select kind, count(*)::int as n from merchant_credits group by kind order by kind`)).rows;
check("and they are labelled, so a reader can pair each credit with its reversal",
  kinds.length === 2 && Number(kinds[0].n) === 3 && Number(kinds[1].n) === 2,
  JSON.stringify(kinds));

// ------------------------------------------------------------------ summary --
console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
  process.exit(1);
}
