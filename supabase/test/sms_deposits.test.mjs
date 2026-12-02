// Tests for supabase/functions/_shared/mtn-sms.ts and 0038_sms_deposits_and_messages.sql.
//
//   node supabase/test/sms_deposits.test.mjs
//
// Two halves, and they test different things:
//
//   THE PARSER   does it read a real message correctly, and does it REFUSE the
//                ones it should not guess at? A parser that is merely accurate
//                on happy examples is dangerous, because the dangerous input is
//                not a happy example.
//
//   THE DATABASE is a forged or repeated relay call able to credit twice, credit
//                the wrong person, or credit an account that should be queued?
//
// The overlap is deliberate: the parser extracts, the database decides, and each
// is tested for the failures of its own layer.

import { makeDb, migrate, as } from "./harness.mjs";
import { parseMtnSms, normalisePhone, phoneKey, extractAmounts } from "../functions/_shared/mtn-sms.ts";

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

const MERCHANT = "19183723";

// ============================================================ the parser ====
console.log("\nthe parser reads a real MTN confirmation");

// The shapes MTN Uganda actually sends. Written from the published wording; a
// real paste from the operator refines these, and the dry-run screen exists so
// that refinement happens without a shilling moving.
const REAL_EXAMPLES = [
  {
    name: "merchant payment, plain",
    text: "You have received UGX 20,000 from 0772 445 118. Ref: MP260214.1234.A55219. Your balance is UGX 148,200.",
    amount: 20000,
    payer: "256772445118",
  },
  {
    name: "received from, spaced number",
    text: "You have received UGX 50,000 from 0758443666 on 14/02/26. Transaction ID: 1234567890. Thank you.",
    amount: 50000,
    payer: "256758443666",
  },
  {
    name: "international format payer",
    text: "Payment received: UGX 5,000 from +256 700 123 456.",
    amount: 5000,
    payer: "256700123456",
  },
  {
    name: "shs spelling, no decimals",
    text: "You have received Shs 12500 from 0700123456.",
    amount: 12500,
    payer: "256700123456",
  },
];

for (const ex of REAL_EXAMPLES) {
  const r = parseMtnSms(ex.text, MERCHANT);
  check(`${ex.name}: amount read as ${ex.amount}`, r.amountUgx === ex.amount, String(r.amountUgx));
  check(`${ex.name}: payer read as ${ex.payer}`, r.payerPhone === ex.payer, String(r.payerPhone));
  check(`${ex.name}: no problem reported`, r.problem === null, String(r.problem));
}

console.log("\nthe parser refuses what it must not guess at");

// A decimal that is not .00 is a factor-of-ten error in waiting.
{
  const r = parseMtnSms("You have received UGX 5.5 from 0772445118.", MERCHANT);
  check("a non-zero decimal amount is refused, not read as 5,500", r.amountUgx === null,
    String(r.amountUgx));
}

{
  const { values } = extractAmounts("UGX 5,000.00");
  check("a .00 suffix is dropped, because shillings are whole", values[0] === 5000, JSON.stringify(values));
}

// Two amounts: the classic is amount sent plus new balance. Either choice is a
// guess, and a guess here is silent.
{
  // One payment amount and one balance. The balance is labelled and is correctly
  // ignored — reading both and refusing would reject a perfectly ordinary message.
  const r = parseMtnSms("You have received UGX 20,000. Your balance is UGX 148,200.", MERCHANT);
  check("a labelled balance is not read as a second amount",
    r.amountUgx === 20000 && !/more than one amount/.test(r.problem ?? ""),
    `${r.amountUgx} / ${r.problem}`);

  // Two UNLABELLED payment-shaped amounts is a different thing: neither can be
  // identified as the payment, so nothing is credited.
  const two = parseMtnSms("You have received 20,000 and 50,000 from 0772445118.", MERCHANT);
  check("two payment amounts in one message is refused rather than guessed at",
    two.amountUgx === null && /more than one amount/.test(two.problem ?? ""), String(two.problem));
}

// The payer AND the recipient in one message. Picking one is a coin toss.
{
  const r = parseMtnSms("You have received UGX 20,000 from 0772445118 to 0758443666.", MERCHANT);
  check("two numbers in one message is refused rather than guessed at",
    r.amountUgx === 20000 && r.payerPhone === null && /more than one number/.test(r.problem ?? ""),
    String(r.problem));
}

// The merchant code is a numeric string in the body and the commonest false payer.
{
  const r = parseMtnSms(`Payment to merchant ${MERCHANT} from 0772445118: UGX 9,000.`, MERCHANT);
  check("the merchant code is never mistaken for the payer", r.payerPhone === "256772445118",
    String(r.payerPhone));
}

// Outbound and failed messages are not deposits.
for (const bad of [
  "You have withdrawn UGX 20,000 from your account.",
  "Payment of UGX 20,000 failed. You have not been charged.",
  "Reversal: UGX 20,000 has been deducted from your balance.",
]) {
  const r = parseMtnSms(bad, MERCHANT);
  check(`not a deposit: "${bad.slice(0, 34)}…"`, r.amountUgx === null && r.problem !== null,
    String(r.problem));
}

// A bare number with no label is not a reference.
{
  const r = parseMtnSms("You have received UGX 20,000 from 0772445118.", MERCHANT);
  check("an unlabelled digit run is not taken as a transaction id", r.reference === null,
    String(r.reference));
}

{
  const r = parseMtnSms("You have received UGX 20,000 from 0772445118. Ref: MP260214.A55219", MERCHANT);
  check("a labelled reference is taken", r.reference === "MP260214.A55219", String(r.reference));
}

console.log("\nphone normalisation is one rule, applied everywhere");

for (const [raw, want] of [
  ["0772445118", "256772445118"],
  ["+256 772 445 118", "256772445118"],
  ["256772445118", "256772445118"],
  ["772445118", "256772445118"],
  ["0758 443 666", "256758443666"],
]) {
  check(`normalise ${raw} → ${want}`, normalisePhone(raw) === want, String(normalisePhone(raw)));
}

check("two spellings of one number compare equal",
  phoneKey("0772445118") === phoneKey("+256772445118"),
  `${phoneKey("0772445118")} vs ${phoneKey("+256772445118")}`);

// =========================================================== the database ===
console.log("\nthe database decides, and a relay cannot decide for it");

const db = await makeDb();
const { failures: migrationFailures } = await migrate(db);
const mine = migrationFailures.filter((f) => f.file.startsWith("0038"));
if (mine.length) {
  console.error("0038 itself failed to apply:");
  for (const f of mine) console.error(`  ${f.file}: ${f.error}`);
  process.exit(1);
}
console.log(`migrations applied (${migrationFailures.length} pre-existing failures ignored)`);

let seq = 0;
async function player({ phone = null, balance = 0, admin = false, suspended = false } = {}) {
  seq++;
  const name = `sms${seq}`;
  const { rows } = await db.query(`insert into auth.users (email) values ($1) returning id`, [`${name}@t.local`]);
  const id = rows[0].id;
  await db.query(`update profiles set username=$2, phone=$3, is_admin=$4, suspended=$5 where id=$1`,
    [id, name, phone, admin, suspended]);
  await db.query(`update wallets set balance_px=$2 where user_id=$1`, [id, balance]);
  return { id, username: name };
}

const as_ = async (p, sql, params = []) => {
  await as(db, p.id);
  return db.query(sql, params);
};
const balanceOf = async (p) =>
  Number((await db.query(`select balance_px from wallets where user_id=$1`, [p.id])).rows[0].balance_px);

const recordSms = async (ref, phone, ugx, raw = "test message") =>
  (await db.query(`select public.record_sms_payment($1,$2,$3,$4,$5) as out`,
    [ref, phone, ugx, raw, "relay-1"])).rows[0].out;

const admin = await player({ admin: true });
const jane = await player({ phone: "0772445118" });

// -------------------------------------------------------------- crediting ---
{
  const out = await recordSms("MTN-A1", "0772445118", 20000);
  check("a matched payment is credited", out.status === "credited", JSON.stringify(out));
  check("at ten to one", Number(out.credited_px) === 200000, String(out.credited_px));
  check("and the wallet agrees", (await balanceOf(jane)) === 200000, String(await balanceOf(jane)));

  const led = (await db.query(
    `select kind, meta from ledger where user_id=$1 and ref=$2`, [jane.id, "sms:MTN-A1"]
  )).rows[0];
  check("the ledger says it came by SMS relay",
    led?.meta?.channel === "sms_relay" && led?.kind === "adjustment", JSON.stringify(led));
}

// ------------------------------------------------------------------ replay ---
{
  const before = await balanceOf(jane);
  const out = await recordSms("MTN-A1", "0772445118", 20000);
  check("replaying the same transaction id credits nothing further",
    out.status === "duplicate", JSON.stringify(out));
  check("and the balance did not move", (await balanceOf(jane)) === before, String(await balanceOf(jane)));
}

// ------------------------------------------------------------- attribution ---
{
  const out = await recordSms("MTN-B1", "0700999888", 15000);
  check("a number nobody holds is not credited", out.status === "unmatched", JSON.stringify(out));
}

{
  const twin1 = await player({ phone: "0700111222" });
  const twin2 = await player({ phone: "256700111222" });
  const out = await recordSms("MTN-B2", "+256700111222".replace("+", ""), 15000);
  check("two accounts on one number is ambiguous, not a coin toss",
    out.status === "ambiguous", JSON.stringify(out));
  check("neither twin was credited",
    (await balanceOf(twin1)) === 0 && (await balanceOf(twin2)) === 0,
    `${await balanceOf(twin1)}/${await balanceOf(twin2)}`);
}

// ----------------------------------------------------------------- ceilings ---
{
  const big = await player({ phone: "0773000001" });
  const out = await recordSms("MTN-C1", "0773000001", 3_000_000);
  check("a message above the single-message ceiling queues instead of crediting",
    out.status === "pending" && /ceiling/.test(out.reason ?? ""), JSON.stringify(out));
  check("and nothing was credited", (await balanceOf(big)) === 0, String(await balanceOf(big)));
}

// ------------------------------------------------------------------- switch ---
{
  await db.query(`update gaming_settings set sms_auto_credit = false`);
  const sally = await player({ phone: "0773000002" });
  const out = await recordSms("MTN-D1", "0773000002", 10000);
  check("with auto-credit off, a matched payment queues", out.status === "pending", JSON.stringify(out));
  check("but it is matched to the player, so releasing is one click",
    String(out.user ?? "") !== "" || (await db.query(
      `select user_id from sms_payments where mtn_reference='MTN-D1'`)).rows[0].user_id === sally.id,
    JSON.stringify(out));
  check("and nothing was credited while it was off",
    Number((await db.query(`select credited_px from sms_payments where mtn_reference='MTN-D1'`)).rows[0].credited_px) === 0,
    "credited_px");

  await db.query(`update gaming_settings set sms_auto_credit = true`);

  // Releasing it afterwards is the same path the over-ceiling case uses.
  const id = (await db.query(`select id from sms_payments where mtn_reference='MTN-D1'`)).rows[0].id;
  await db.query(`select public.release_sms_payment($1,$2)`, [id, admin.id]);
  check("an admin release credits it", (await balanceOf(sally)) === 100000, String(await balanceOf(sally)));

  const again = await db.query(`select public.release_sms_payment($1,$2)`, [id, admin.id]).then(
    () => null, (e) => String(e.message ?? e));
  check("and releasing twice is refused, so a double-click pays once",
    /already credited/.test(again ?? ""), again);
}

// ------------------------------------------------------------------ unparsed --
{
  const out = await recordSms("MTN-E1", null, null, "someone sent money, amount unclear");
  check("a message with no readable amount is kept, not guessed at",
    out.status === "unparsed", JSON.stringify(out));
  const row = (await db.query(`select raw, status from sms_payments where mtn_reference='MTN-E1'`)).rows[0];
  check("and its raw text is stored so a person can read it",
    /amount unclear/.test(row?.raw ?? ""), String(row?.raw));
}

// ------------------------------------------------------------------- queue ---
{
  const q = (await as_(admin, `select * from public.sms_payment_queue()`)).rows;
  check("the queue shows what needs a human", q.length > 0, String(q.length));
  check("and the ambiguous one is in it", q.some((r) => r.status === "ambiguous"),
    q.map((r) => r.status).join(","));

  // Must actually act as the player: querying straight after the admin's call
  // leaves the session signed in as the admin, so the check would pass by
  // testing the wrong caller.
  const playerSees = await as_(jane, `select public.sms_payment_queue()`).then(
    () => "allowed", (e) => String(e.message ?? e));
  check("a player cannot read the queue", /admin access required/.test(playerSees ?? ""), playerSees);
}

// ------------------------------------------------------------- privilege ----
{
  const reach = (await db.query(
    `select has_function_privilege('authenticated','public.record_sms_payment(text,text,bigint,text,text)','execute') as ok`
  )).rows[0];
  check("the credit function is not executable by a browser", reach.ok === false, String(reach.ok));

  const rel = (await db.query(
    `select has_function_privilege('authenticated','public.release_sms_payment(uuid,uuid,uuid,text)','execute') as ok`
  )).rows[0];
  check("nor is the release function", rel.ok === false, String(rel.ok));

  const ins = (await db.query(
    `select has_table_privilege('authenticated','sms_payments','insert') as ok`)).rows[0];
  check("a browser cannot insert a payment row directly", ins.ok === false, String(ins.ok));
}

// ============================================================== messages ====
console.log("\nmessages and broadcasts");

{
  const out = (await as_(admin, `select public.send_message($1,$2,$3,$4) as out`,
    [admin.id, "Deposit first", "You must deposit before you can withdraw.", "all"])).rows[0].out;
  check("a broadcast reports how many players it reaches", Number(out.recipients) >= 3,
    String(out.recipients));
}

{
  const mine = (await as_(jane, `select public.my_messages() as m`)).rows[0].m;
  check("a player sees the broadcast", mine.messages.length === 1, JSON.stringify(mine.messages?.length));
  check("and it counts as unread, which is what makes the icon flash",
    Number(mine.unread) === 1, String(mine.unread));

  const n = (await as_(jane, `select public.my_unread_messages() as n`)).rows[0].n;
  check("the badge count agrees", Number(n) === 1, String(n));
}

{
  const id = (await as_(jane, `select (public.my_messages())->'messages'->0->>'id' as id`)).rows[0].id;
  await as_(jane, `select public.mark_message_read($1)`, [id]);
  await as_(jane, `select public.mark_message_read($1)`, [id]);
  const n = (await as_(jane, `select public.my_unread_messages() as n`)).rows[0].n;
  check("reading it clears the badge", Number(n) === 0, String(n));
  check("reading twice is harmless", Number(n) === 0, String(n));
}

{
  // A message for one player must not be visible to another.
  const bob = await player({ phone: "0788000111" });
  await as_(admin, `select public.send_message($1,$2,$3,$4,$5)`,
    [admin.id, "Just for Jane", "This is between us.", "user", jane.id]);

  const janes = (await as_(jane, `select public.my_messages() as m`)).rows[0].m;
  const bobs = (await as_(bob, `select public.my_messages() as m`)).rows[0].m;
  check("a direct message reaches its recipient",
    janes.messages.some((m) => m.title === "Just for Jane"), JSON.stringify(janes.messages?.map((m) => m.title)));
  check("and nobody else", !bobs.messages.some((m) => m.title === "Just for Jane"),
    JSON.stringify(bobs.messages?.map((m) => m.title)));
}

{
  const before = (await as_(jane, `select public.my_unread_messages() as n`)).rows[0].n;
  await as_(jane, `select public.mark_all_messages_read()`);
  const after = (await as_(jane, `select public.my_unread_messages() as n`)).rows[0].n;
  check("mark-all clears everything at once", Number(after) === 0 && Number(before) >= 1,
    `${before} → ${after}`);
}

{
  const bad = await as_(admin, `select public.send_message($1,$2,$3)`, [admin.id, "  ", "body"]).then(
    () => null, (e) => String(e.message ?? e));
  check("an empty title is refused, because a blank broadcast cannot be recalled",
    /title is required/.test(bad ?? ""), bad);

  const noUser = await as_(admin, `select public.send_message($1,$2,$3,$4)`,
    [admin.id, "hi", "body", "user"]).then(() => null, (e) => String(e.message ?? e));
  check("a direct message with no recipient is refused", /choose the player/.test(noUser ?? ""), noUser);
}

{
  const asPlayer = await as_(jane, `select public.send_message($1,$2,$3)`, [admin.id, "x", "y"]).then(
    () => "allowed", (e) => String(e.message ?? e));
  check("a player cannot send a message to everyone", /admin access required/.test(asPlayer ?? ""), asPlayer);
}

{
  const reach = (await db.query(
    `select has_function_privilege('authenticated','public.send_message(uuid,text,text,text,uuid,text,text,integer)','execute') as ok`
  )).rows[0];
  check("and cannot reach the function even by naming an admin id", reach.ok === false, String(reach.ok));
}

{
  const id = (await db.query(
    `select id from player_messages where title='Deposit first' limit 1`)).rows[0].id;
  await db.query(`select public.withdraw_message($1,$2)`, [id, admin.id]);
  const mine = (await as_(jane, `select public.my_messages() as m`)).rows[0].m;
  check("a withdrawn message disappears for players",
    !mine.messages.some((m) => m.title === "Deposit first"),
    JSON.stringify(mine.messages?.map((m) => m.title)));

  const twice = await db.query(`select public.withdraw_message($1,$2)`, [id, admin.id]).then(
    () => null, (e) => String(e.message ?? e));
  check("withdrawing twice is refused rather than silently ignored",
    /already withdrawn/.test(twice ?? ""), twice);
}

{
  const log = (await as_(admin, `select * from public.message_log()`)).rows;
  check("the admin log keeps withdrawn messages as history", log.some((r) => r.withdrawn_at !== null),
    String(log.length));
  check("and reports how many have read each one",
    log.some((r) => Number(r.read_count) > 0), JSON.stringify(log.map((r) => r.read_count)));
}

// -------------------------------------------------------------- pay ref -----
{
  const ref = (await as_(jane, `select public.my_pay_reference() as r`)).rows[0].r;
  check("a player is told to quote their own number", ref.phone === "0772445118", JSON.stringify(ref));
  check("in local form, which is what they can read out", ref.local === "0772445118", String(ref.local));
  check("and has_phone tells the screen whether to ask first", ref.has_phone === true, String(ref.has_phone));
}

// =========================================================== the cashout gate ===
console.log("\nno withdrawal before a deposit");

{
  const freeloader = await player({ phone: "0779000222" });
  // Give them a balance the way a bonus would — play credit, not money in.
  await db.query(`update wallets set balance_px = 500000 where user_id=$1`, [freeloader.id]);

  const blocked = await as_(freeloader,
    `insert into cashouts (user_id, kind, amount_px, ugx, phone, rail)
     values ($1,'momo',100000,10000,'0779000222','MTN')`, [freeloader.id]).then(
    () => "allowed", (e) => String(e.message ?? e));
  check("a player with play credit but no deposit cannot cash out",
    /Deposit before you can withdraw/.test(blocked ?? ""), blocked);
}

{
  // Jane deposited earlier in this suite by SMS, so she may withdraw.
  const ok = await as_(jane,
    `insert into cashouts (user_id, kind, amount_px, ugx, phone, rail)
     values ($1,'momo',100000,10000,'0772445118','MTN')`, [jane.id]).then(
    () => "allowed", (e) => String(e.message ?? e));
  check("a player who has deposited may cash out", ok === "allowed", ok);
}

{
  // An admin credit through the merchant route is real money too.
  const paid = await player({ phone: "0779000333" });
  const { rows } = await db.query(
    `insert into merchant_deposits (code, user_id, amount_ugx, status, credited_at, credited_px)
     values ('ABCD1234',$1,10000,'credited',now(),100000) returning id`, [paid.id]);
  check("a merchant deposit exists to credit against", rows.length === 1);

  const ok = await as_(paid,
    `insert into cashouts (user_id, kind, amount_px, ugx, phone, rail)
     values ($1,'momo',100000,10000,'0779000333','MTN')`, [paid.id]).then(
    () => "allowed", (e) => String(e.message ?? e));
  check("a merchant-code deposit also opens withdrawals", ok === "allowed", ok);
}

// ------------------------------------------------------------------ summary --
console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
  process.exit(1);
}
