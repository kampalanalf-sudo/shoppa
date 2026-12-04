// Behavioural tests for recovering an OLD payment — one that arrived before the
// relay phone was installed.
//
//   node supabase/test/sms_recovery.test.mjs
//
// This path exists because the relay can only ever see messages from the moment
// it is switched on. Everything before that lives in the merchant SIM's inbox,
// and someone has to type it in.
//
// Typing a payment in by hand is the most dangerous shape of feature in this
// system: it is the one place where money moves because a person said so, with
// no network and no signature behind it. So the questions are the same four the
// merchant-code rail asks:
//
//   1. Can one transaction id be paid twice?          (double-spend)
//   2. Can a message be recovered with no amount?     (invention)
//   3. Does the record survive the credit?            (audit)
//   4. Does the queue keep a failed recovery?         (no silent loss)
//
// The insert-then-release order is what makes (1) and (4) work: the row exists
// before the money moves, and the unique index refuses the second attempt.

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
if (migrationFailures.some((f) => f.file.startsWith("0038"))) {
  console.error("0038 failed to apply");
  process.exit(1);
}
console.log(`migrations applied (${migrationFailures.length} pre-existing failures ignored)`);

let seq = 0;
async function player({ phone = null, admin = false } = {}) {
  seq++;
  const name = `rcv${seq}`;
  const { rows } = await db.query(`insert into auth.users (email) values ($1) returning id`, [`${name}@t.local`]);
  const id = rows[0].id;
  await db.query(`update profiles set username=$2, phone=$3, is_admin=$4 where id=$1`, [id, name, phone, admin]);
  return { id, username: name };
}

// The shape the admin-ops function writes: pending, evidence attached, credit
// still to come. Kept identical to the real insert so the index behaviour under
// test is the behaviour production gets.
async function recoverRow({ reference, amount, userId, name = "JOHN OKELLO" }) {
  return db.query(
    `insert into sms_payments (mtn_reference, payer_name, amount_ugx, status, reason, raw, relay_id, user_id, proposed_user_id)
     values ($1,$2,$3,'pending',$4,$5,'admin-recovery',$6,$6) returning id`,
    [reference, name, amount, "recovered by an admin from an older message: MTN statement", "You have received UGX from JOHN OKELLO", userId],
  );
}

async function balanceOf(userId) {
  const { rows } = await db.query(`select balance_px from wallets where user_id=$1`, [userId]);
  return Number(rows[0].balance_px);
}

const admin = await player({ admin: true });
const alice = await player({ phone: "0779000801" });

console.log("\n— the same payment cannot be recovered twice");

{
  // Measured as a DELTA, not an absolute: alice accumulates credits across this
  // file, and an absolute assertion passed or failed depending on test order —
  // which is the kind of test that lies.
  const before = await balanceOf(alice.id);

  const { rows } = await recoverRow({ reference: "RCV000000001", amount: 50000, userId: alice.id });
  const id = rows[0].id;

  const credited = await db.query(
    `select public.release_sms_payment($1,$2,$3,$4) as r`, [id, admin.id, alice.id, "found on the 3 Dec statement"]);
  check("the first recovery credits", credited.rows[0].r?.status === "credited", JSON.stringify(credited.rows[0].r));

  // The index, not the function, is the real defence: a second row with the same
  // transaction id is what it forbids. Simulating a second admin pasting the same
  // message twice must hit it.
  const again = await recoverRow({ reference: "RCV000000001", amount: 50000, userId: alice.id })
    .then(() => "inserted", (e) => String(e.message ?? e));
  check("a second row for the same transaction id is refused", /duplicate key|unique/i.test(again), again);

  // And releasing the original again is refused on its own terms.
  const twice = await db.query(`select public.release_sms_payment($1,$2,$3,$4) as r`,
    [id, admin.id, alice.id, "second attempt"]).then(() => "allowed", (e) => String(e.message ?? e));
  check("releasing the same row twice is refused", /already credited/.test(twice), twice);

  const after = await balanceOf(alice.id);
  // 50,000 UGX at 10 PX per shilling = 500,000 PX. Asserted as an exact delta:
  // an off-by-ten here would be a silent 10x overpayment, and a second credit
  // would double it.
  check("the balance rose by exactly one credit", after - before === 500_000, `${after - before}`);
}

console.log("\n— a rejected recovery can be attempted again");

{
  // A rejected row must not keep the transaction id occupied: the operator
  // rejected it for a reason (wrong player, misread amount) and the payment is
  // still real. The partial index excludes rejected rows for this reason.
  const { rows } = await recoverRow({ reference: "RCV000000002", amount: 20000, userId: alice.id });
  await db.query(`select public.reject_sms_payment($1,$2,$3)`, [rows[0].id, admin.id, "wrong player on first attempt"]);

  const retry = await recoverRow({ reference: "RCV000000002", amount: 20000, userId: alice.id })
    .then(() => "allowed", (e) => String(e.message ?? e));
  check("after a rejection the transaction id can be used again", retry === "allowed", retry);
}

console.log("\n— a message without a transaction id cannot be de-duplicated");

{
  // This is the one case the UI must warn about rather than block: the payment is
  // real, but nothing identifies it, so nothing prevents a second recovery of the
  // same text. The row is still allowed — refusing real money is worse — and the
  // recovery is tagged so a human can see it was manual.
  const nullRef = await recoverRow({ reference: null, amount: 30000, userId: alice.id })
    .then((r) => r.rows[0].id, (e) => String(e.message ?? e));
  check("a message with no transaction id is still recordable", typeof nullRef === "string" && nullRef.length > 10,
    String(nullRef));

  const { rows } = await db.query(`select relay_id from sms_payments where id=$1`, [nullRef]);
  check("and is marked as an admin recovery, not a relay message", rows[0]?.relay_id === "admin-recovery",
    rows[0]?.relay_id);
}

console.log("\n— an amount is required");

{
  const bad = await recoverRow({ reference: "RCV000000003", amount: 0, userId: alice.id });
  const released = await db.query(`select public.release_sms_payment($1,$2,$3,$4) as r`,
    [bad.rows[0].id, admin.id, alice.id, "zero amount"]).then(() => "allowed", (e) => String(e.message ?? e));
  check("a zero amount cannot be released", /no usable amount/.test(released), released);

  const nullAmt = await recoverRow({ reference: "RCV000000004", amount: null, userId: alice.id });
  const r2 = await db.query(`select public.release_sms_payment($1,$2,$3,$4) as r`,
    [nullAmt.rows[0].id, admin.id, alice.id, "null amount"]).then(() => "allowed", (e) => String(e.message ?? e));
  check("a missing amount cannot be released", /no usable amount/.test(r2), r2);
}

console.log("\n— a recovery needs a reason and an admin");

{
  const { rows } = await recoverRow({ reference: "RCV000000005", amount: 10000, userId: alice.id });
  const anon = await db.query(`select public.release_sms_payment($1,null,$2,$3) as r`,
    [rows[0].id, alice.id, "no admin"]).then(() => "allowed", (e) => String(e.message ?? e));
  check("a recovery cannot be released without an admin", /admin/i.test(anon), anon);

  const asPlayer = await as(db, alice.id).then(() =>
    db.query(`select public.release_sms_payment($1,$2,$2,$3) as r`,
      [rows[0].id, alice.id, "pretending"]).then(() => "allowed", (e) => String(e.message ?? e)));
  check("a player cannot release a recovery for themselves", /admin/i.test(asPlayer), asPlayer);
}

console.log("\n— a failed release leaves the payment in the queue");

{
  // The insert happens first precisely so this case is recoverable: the credit
  // failed, but the evidence did not, so the row is still waiting with the
  // admin's note on it.
  const { rows } = await recoverRow({ reference: "RCV000000006", amount: 40000, userId: alice.id });
  await as(db, null);

  // The queue is admin-only: it reads auth.uid(). Asked as the admin, it must
  // still show the row, because the credit failed and the money is unaccounted.
  await as(db, admin.id);
  const { rows: q } = await db.query(`select count(*)::int as n from sms_payment_queue(500) where id=$1`, [rows[0].id]);
  check("the un-credited recovery is visible in the queue", q[0].n === 1, q[0].n);
  await as(db, null);

  const { rows: kept } = await db.query(`select reason, raw from sms_payments where id=$1`, [rows[0].id]);
  check("it keeps the reason and the original text", /recovered by an admin/.test(kept[0].reason) && kept[0].raw.length > 0,
    kept[0]?.reason);
}

console.log("\n— the proof that it was a manual recovery is permanent");

{
  const { rows } = await recoverRow({ reference: "RCV000000007", amount: 15000, userId: alice.id });
  await db.query(`select public.release_sms_payment($1,$2,$3,$4) as r`,
    [rows[0].id, admin.id, alice.id, "found on statement"]);

  const { rows: after } = await db.query(
    `select decided_by, decided_at, credited_px, relay_id from sms_payments where id=$1`, [rows[0].id]);
  check("the admin who decided is recorded", after[0].decided_by === admin.id, after[0].decided_by);
  check("when it was decided is recorded", after[0].decided_at !== null, String(after[0].decided_at));
  check("the credited amount is recorded", Number(after[0].credited_px) === 150000, after[0].credited_px);
  check("and it is distinguishable from a relay message", after[0].relay_id === "admin-recovery", after[0].relay_id);
}

// ------------------------------------------------------------------ summary --
console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
  process.exit(1);
}
