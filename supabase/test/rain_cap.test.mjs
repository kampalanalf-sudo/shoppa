// Behavioural tests for 0036_rain_receive_cap.sql.
//
//   node supabase/test/rain_cap.test.mjs
//
// The thing being tested is not "is there a limit". It is: can the limit be
// used to wash money, and can the limit itself DESTROY money. Those are the two
// ways a receive cap goes wrong, and they pull in opposite directions.
//
//   washing   -> a player rains to their own second account, repeatedly
//   destroying -> a share is created, blocked by the cap, and nobody refunds it
//
// Every test below is one of those two questions.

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
const mine = migrationFailures.filter((f) => f.file.startsWith("0036"));
if (mine.length) {
  console.error("0036 itself failed to apply:");
  for (const f of mine) console.error(`  ${f.file}: ${f.error}`);
  process.exit(1);
}
console.log(`migrations applied (${migrationFailures.length} pre-existing failures ignored)`);

let seq = 0;
async function player({ username, balance = 1000000, suspended = false } = {}) {
  seq++;
  const name = username ?? `cap${seq}`;
  const { rows } = await db.query(`insert into auth.users (email) values ($1) returning id`, [
    `${name}@test.local`,
  ]);
  const id = rows[0].id;
  await db.query(`update profiles set username = $2, suspended = $3 where id = $1`, [id, name, suspended]);
  await db.query(`update wallets set balance_px = $2 where user_id = $1`, [id, balance]);
  return { id, username: name };
}

const as_ = async (p, sql, params = []) => {
  await as(db, p.id);
  return db.query(sql, params);
};

const balanceOf = async (p) =>
  Number((await db.query(`select balance_px from wallets where user_id=$1`, [p.id])).rows[0].balance_px);

const entered24 = async (p) =>
  Number((await db.query(`select public.rain_received_24h($1) as n`, [p.id])).rows[0].n);

const setCap = async (px, giftPx = null) =>
  db.query(`update gaming_settings set rain_receive_daily_px = $1, gift_receive_daily_px = $2`,
    [px, giftPx ?? px * 3]);

/** Put p in a room and keep them there. */
const seat = async (p, room) => {
  await as_(p, `select public.enter_room($1)`, [room]);
};

const rain = async (sender, total, room) =>
  (await as_(sender, `select public.float_room($1, null, $2) as out`, [total, room])).rows[0].out;

const claimErr = async (p, rainId) => {
  try {
    await as_(p, `select public.claim_rain($1)`, [rainId]);
    return null;
  } catch (e) {
    return String(e.message ?? e);
  }
};

// The default from the migration is the one players will meet, so test that first.
const settings = (await db.query(`select * from gaming_settings limit 1`)).rows[0];
check("the default rain ceiling is 200,000 a day", Number(settings.rain_receive_daily_px) === 200000,
  String(settings.rain_receive_daily_px));
check("gifts default higher, because one gift is one transaction", Number(settings.gift_receive_daily_px) === 500000,
  String(settings.gift_receive_daily_px));

// ======================================================== the wash, stopped ==
console.log("\nwashing money through your own second account");

{
  await setCap(200000);
  const attacker = await player({ username: "washA" });
  const mule = await player({ username: "washMule", balance: 0 });

  await seat(attacker, "wash");
  await seat(mule, "wash");

  // Rain 200,000 in one go: the mule is exactly at the cap after claiming.
  const r1 = await rain(attacker, 200000, "wash");
  check("the first rain reaches the mule", Number(r1.seats) === 1, JSON.stringify(r1));
  check("collected cleanly", (await claimErr(mule, r1.rain)) === null);
  check("the mule now holds the full allowance", (await entered24(mule)) === 200000,
    String(await entered24(mule)));

  // Second rain: the mule has no headroom, so the room has nobody payable.
  const before = await balanceOf(attacker);
  let refused = null;
  try {
    await rain(attacker, 50000, "wash");
  } catch (e) {
    refused = String(e.message ?? e);
  }
  check("a second rain the same day is refused", /daily limit/i.test(refused ?? ""), refused ?? "(allowed!)");
  check("and the attacker is not charged for finding out", (await balanceOf(attacker)) === before);

  // The mule cannot collect anything else either.
  check("the mule's own allowance reads zero left",
    Number((await as_(mule, `select public.my_rain_allowance() as a`)).rows[0].a.left_px) === 0);
}

{
  // The seam the rolling window is there to close: two claims either side of
  // midnight must not double the allowance. Simulated by backdating the claims.
  const attacker = await player({ username: "seamA" });
  const mule = await player({ username: "seamMule", balance: 0 });
  await seat(attacker, "seam");
  await seat(mule, "seam");

  const r = await rain(attacker, 200000, "seam");
  await claimErr(mule, r.rain);
  check("the mule is full now", (await entered24(mule)) === 200000);

  // Pretend those claims happened 25 hours ago.
  await db.query(`update rain_shares set claimed_at = now() - interval '25 hours' where user_id = $1`, [mule.id]);
  check("and the window has rolled off", (await entered24(mule)) === 0,
    String(await entered24(mule)));

  const r2 = await rain(attacker, 200000, "seam");
  check("so a new day's rain goes through", Number(r2.seats) === 1);
}

// ==================================================== money is not destroyed ==
console.log("\nthe cap must never destroy money");

{
  await setCap(200000);
  const sender = await player({ username: "lossA" });
  const almostFull = await player({ username: "lossB", balance: 0 });

  // Give `almostFull` 190,000 of headroom used, by hand, so only 10,000 is left.
  await seat(sender, "lossroom");
  await seat(almostFull, "lossroom");
  const first = await rain(sender, 190000, "lossroom");
  check("190,000 collected first", (await claimErr(almostFull, first.rain)) === null);

  const allowance = (await as_(almostFull, `select public.my_rain_allowance() as a`)).rows[0].a;
  check("the recipient has 10,000 left", Number(allowance.left_px) === 10000, JSON.stringify(allowance));

  // Now a rain of 100,000. One share would be 100,000, which does not fit in
  // 10,000 of headroom. The rain must be refused rather than paying a partial
  // share, because a partial share is money taken from the sender and delivered
  // to nobody.
  const senderBefore = await balanceOf(sender);
  let outcome = null;
  let r = null;
  try {
    r = await rain(sender, 100000, "lossroom");
  } catch (e) {
    outcome = String(e.message ?? e);
  }
  check("a rain nobody can take a full share of is refused",
    outcome !== null && /full share/i.test(outcome), outcome ? `refused: ${outcome}` : JSON.stringify(r));
  check("and the sender keeps every shilling", (await balanceOf(sender)) === senderBefore,
    `${senderBefore} -> ${await balanceOf(sender)}`);
}

{
  // The dangerous case: a cap LOWERED while shares are outstanding. Shares exist,
  // cannot be claimed, and must be refundable or the sender has lost the money.
  await setCap(200000);
  const sender = await player({ username: "lowerA" });
  const recv = await player({ username: "lowerB", balance: 0 });
  await seat(sender, "lower");
  await seat(recv, "lower");

  const r = await rain(sender, 150000, "lower");
  check("the rain went through at the old cap", Number(r.seats) === 1, JSON.stringify(r));

  const senderAfterRain = await balanceOf(sender);

  // Operator tightens the cap to below what this share needs.
  await setCap(1000);

  const err = await claimErr(recv, r.rain);
  check("the claim is refused at the new cap", /daily limit/i.test(err ?? ""), err ?? "(allowed!)");
  check("the recipient was not paid", (await balanceOf(recv)) === 0);

  // Nothing was lost: the sender can reclaim it.
  await db.query(`update room_rains set expires_at = now() - interval '1 minute' where id = $1`, [r.rain]);
  await as_(sender, `select public.refund_rain($1)`, [r.rain]);
  check("the sender gets the stranded money back", (await balanceOf(sender)) === senderAfterRain + 150000,
    `${senderAfterRain} + 150000 -> ${await balanceOf(sender)}`);

  // A bigint comes back as a number here, not a string: comparing to "0" would
  // pass for the wrong reason and fail as soon as the driver changes.
  const secondRefund = Number(
    (await as_(sender, `select public.refund_rain($1) as n`, [r.rain])).rows[0].n,
  );
  check("and it does not pay twice", secondRefund === 0, `second refund paid ${secondRefund}`);
}

{
  // Put the cap back: the previous block deliberately tightened it, and leaving
  // it tight would make this block fail for a reason that has nothing to do with
  // what it is testing.
  await setCap(200000);

  // A stranger must not be able to trigger a refund to themselves, and must not
  // be able to unwind somebody else's escrow.
  const sender = await player({ username: "strA" });
  const other = await player({ username: "strB" });
  const nosy = await player({ username: "strC" });
  await seat(sender, "str");
  await seat(other, "str");
  const r = await rain(sender, 20000, "str");
  await db.query(`update room_rains set expires_at = now() - interval '1 minute' where id = $1`, [r.rain]);

  let refused = null;
  try {
    await as_(nosy, `select public.refund_rain($1)`, [r.rain]);
  } catch (e) {
    refused = String(e.message ?? e);
  }
  check("a stranger cannot refund somebody else's rain", /not your rain/i.test(refused ?? ""),
    refused ?? "(allowed!)");

  const before = await balanceOf(sender);
  await as_(sender, `select public.refund_rain($1)`, [r.rain]);
  check("the sender can", (await balanceOf(sender)) > before);
}

{
  // The sweep must clear everything that can be cleared, in one go.
  await setCap(200000);
  const sender = await player({ username: "swA" });
  const r1 = await player({ username: "swB" });
  await seat(sender, "sweep");
  await seat(r1, "sweep");

  const a = await rain(sender, 20000, "sweep");
  const b = await rain(sender, 30000, "sweep");
  await db.query(`update room_rains set expires_at = now() - interval '1 minute' where room = 'sweep'`);

  const admin = await player({ username: "swAdmin" });
  await db.query(`update profiles set is_admin = true where id = $1`, [admin.id]);

  const before = await balanceOf(sender);
  const out = (await as_(admin, `select public.sweep_expired_rains() as out`)).rows[0].out;
  check("the sweep picks up both expired rains", Number(out.rains) === 2, JSON.stringify(out));
  check("and returns the whole unclaimed amount",
    (await balanceOf(sender)) === before + 50000, JSON.stringify(out) + ` -> ${await balanceOf(sender)}`);

  const nothing = (await as_(admin, `select public.sweep_expired_rains() as out`)).rows[0].out;
  check("running it again pays nothing more", Number(nothing.refunded_px) === 0, JSON.stringify(nothing));
}

{
  // A non-admin must not be able to run the sweep.
  const notAdmin = await player({ username: "swPlain" });
  let refused = null;
  try {
    await as_(notAdmin, `select public.sweep_expired_rains()`);
  } catch (e) {
    refused = String(e.message ?? e);
  }
  check("only an admin may run the sweep", /admin only/i.test(refused ?? ""), refused ?? "(allowed!)");
}

// ============================================================== gifts too ==
console.log("\nthe same wash through one-to-one gifts");

{
  // Gift cap explicitly at the ceiling, so "just over" is unambiguous.
  await setCap(200000, 200000);
  const sender = await player({ username: "giftA" });
  const mule = await player({ username: "giftMule", balance: 0 });

  await as_(sender, `select public.send_gift($1, 200000, null)`, [mule.id]);
  await as_(mule, `select public.claim_gift((select id from gifts where recipient_id = $1 limit 1))`, [mule.id]);
  check("a gift at the ceiling goes through", true);

  const before = await balanceOf(sender);
  let refused = null;
  try {
    await as_(sender, `select public.send_gift($1, 1000, null)`, [mule.id]);
  } catch (e) {
    refused = String(e.message ?? e);
  }
  check("the next gift is refused", /at most/i.test(refused ?? ""), refused ?? "(allowed!)");
  check("and the sender was not debited", (await balanceOf(sender)) === before);

  // Pending escrow counts too, or a burst of pending gifts all pass the check.
  await setCap(200000, 200000);
  const mule2 = await player({ username: "giftMule2", balance: 0 });
  const s2 = await player({ username: "giftB" });
  await as_(s2, `select public.send_gift($1, 150000, null)`, [mule2.id]);
  let second = null;
  try {
    await as_(s2, `select public.send_gift($1, 100000, null)`, [mule2.id]);
  } catch (e) {
    second = String(e.message ?? e);
  }
  check("unclaimed gifts count against the recipient's ceiling", /at most/i.test(second ?? ""),
    second ?? "(allowed!)");
}

// =========================================================== the allowance ==
console.log("\nthe player can see their own allowance");

{
  await setCap(200000);
  const p = await player({ username: "allow" });
  const a = (await as_(p, `select public.my_rain_allowance() as a`)).rows[0].a;
  check("a fresh player sees the whole ceiling", Number(a.cap_px) === 200000 && Number(a.left_px) === 200000,
    JSON.stringify(a));
  check("and nothing used", Number(a.used_px) === 0);
}

console.log(failures.length ? `\n${failures.length} FAILED` : `\n${pass}/${pass} passed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f.name}${f.detail ? `: ${f.detail}` : ""}`);
  process.exit(1);
}
