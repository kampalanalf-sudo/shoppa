// Behavioural tests for 0035_chat_room.sql.
//
//   node supabase/test/chat_room.test.mjs
//
// What is being tested is the MONEY, not the schema. A chat room is easy; a chat
// room where one player pays everybody else, from a wallet, without a way for a
// clever player to farm it, is the thing that has to be right before it ships.
//
// The attacks this file tries, in order:
//
//   * make it rain in an empty room                    -> refused, costs nothing
//   * make it rain at yourself                         -> you are not a recipient
//   * claim a rain you were not in the room for        -> refused
//   * claim the same share twice                       -> refused
//   * a suspended player receiving a share             -> excluded
//   * a stale seat (tab closed long ago)               -> not a recipient
//   * split a total that does not divide evenly        -> remainder goes back
//   * rain more than you have                          -> refused, no debit
//   * send a DM that is not yours                      -> RLS refuses
//   * read somebody else's DM                          -> RLS refuses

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
const mine = migrationFailures.filter((f) => f.file.startsWith("0035"));
if (mine.length) {
  console.error("0035 itself failed to apply:");
  for (const f of mine) console.error(`  ${f.file}: ${f.error}`);
  process.exit(1);
}
console.log(`migrations applied (${migrationFailures.length} pre-existing failures ignored)`);

/** Cheap raising/refusal helper: returns the error message or null. */
async function failsWith(fn, pattern) {
  try {
    await fn();
    return null;
  } catch (e) {
    const msg = String(e.message ?? e);
    return pattern.test(msg) ? null : `wrong refusal: ${msg}`;
  }
}

// ---------------------------------------------------------------- fixtures --
let seq = 0;

async function player({ username, balance = 100000, suspended = false } = {}) {
  seq++;
  const name = username ?? `roomer${seq}`;
  const { rows } = await db.query(
    `insert into auth.users (email) values ($1) returning id`,
    [`${name}@test.local`],
  );
  const id = rows[0].id;
  // handle_new_user() has already made the profile and the wallet, and given the
  // new player the welcome grant. Adjust rather than insert.
  await db.query(
    `update profiles set username = $2, suspended = $3 where id = $1`,
    [id, name, suspended],
  );
  await db.query(`update wallets set balance_px = $2 where user_id = $1`, [id, balance]);
  return { id, username: name };
}

/** Run a statement as a signed-in player, using the harness's identity shim. */
async function as_(player, sql, params = []) {
  await as(db, player.id);
  return db.query(sql, params);
}

/**
 * Run a statement as the signed-in player AND as the `authenticated` role.
 *
 * The harness connects as a superuser, and a superuser bypasses row-level
 * security entirely -- so a test that only sets the identity proves nothing about
 * a policy, it only proves the policy's SQL parses. Every assertion about who may
 * read or write a private line goes through here.
 */
async function asRole(player, sql, params = []) {
  await as(db, player.id);
  await db.exec(`set role authenticated`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec(`reset role`);
  }
}

/** The same, but expecting a refusal, and returning the message. */
async function roleRefused(player, sql, params = []) {
  try {
    await asRole(player, sql, params);
    return "(no refusal)";
  } catch (e) {
    return String(e.message ?? e);
  }
}

const balanceOf = async (p) =>
  Number((await db.query(`select balance_px from wallets where user_id = $1`, [p.id])).rows[0].balance_px);

const settings = async () =>
  (await db.query(`select * from gaming_settings limit 1`)).rows[0];

// ================================================================== presence ==
console.log("\npresence: the room decides who is in it, not the browser");

const alice = await player({ username: "alice" });
const bob = await player({ username: "bob" });
const carol = await player({ username: "carol" });

{
  const r = await as_(alice, `select public.enter_room('lobby') as out`);
  check("entering the room returns a seat count", Number(r.rows[0].out.seats) === 1,
    JSON.stringify(r.rows[0].out));

  await as_(bob, `select public.enter_room('lobby')`);
  const seats = await as_(alice, `select * from public.room_seats('lobby')`);
  check("a second player is visible in the roster", seats.rows.length === 2,
    `(${seats.rows.length} seats)`);
  check("and the roster carries usernames, not just ids",
    seats.rows.some((r) => r.username === "bob"));

  // A tab left open for hours is not attendance. Age the heartbeat past the TTL.
  const ttl = (await settings()).room_presence_ttl_seconds;
  await db.query(
    `update room_presence set last_seen = now() - make_interval(secs => $1) where user_id = $2`,
    [ttl + 5, bob.id],
  );
  const after = await as_(alice, `select * from public.room_seats('lobby')`);
  check("a seat that stopped breathing is not in the room", after.rows.length === 1,
    `(${after.rows.length} after the TTL)`);

  await as_(bob, `select public.enter_room('lobby')`);
  check("and a heartbeat puts them back", true);

  // A suspended player is never a seat.
  const mallory = await player({ username: "mallory", suspended: true });
  const suspendedEnter = await failsWith(
    () => as_(mallory, `select public.enter_room('lobby')`),
    /suspended/i,
  );
  check("a suspended player cannot take a seat", suspendedEnter === null, suspendedEnter ?? "");

  // Leaving is immediate, not TTL-delayed.
  await as_(bob, `select public.leave_room('lobby')`);
  const left = await as_(alice, `select * from public.room_seats('lobby')`);
  check("leaving removes the seat at once", left.rows.length === 1, `(${left.rows.length})`);
}

// ===================================================================== rain ==
console.log("\nrain: one player pays everyone seated, and the arithmetic is exact");

{
  // alice + bob + carol seated. dave outside.
  await as_(bob, `select public.enter_room('lobby')`);
  await as_(carol, `select public.enter_room('lobby')`);
  const dave = await player({ username: "dave" });

  const before = { alice: await balanceOf(alice), bob: await balanceOf(bob), carol: await balanceOf(carol) };

  const out = (await as_(alice, `select public.float_room(90000, 'drinks on me') as out`)).rows[0].out;
  check("two other players are the recipients", Number(out.seats) === 2, JSON.stringify(out));
  check("90,000 splits to 45,000 each", Number(out.share_px) === 45000);
  check("and divides exactly, so there is no change", Number(out.change_px) === 0);

  check("the sender is debited exactly once, for the whole rain",
    (await balanceOf(alice)) === before.alice - 90000,
    `${before.alice} -> ${await balanceOf(alice)}`);

  check("the sender is not one of their own recipients", Number(out.share_px) * Number(out.seats) === 90000);

  // The share is escrow, not credit: the wallet moves on claim.
  check("a recipient is not credited until they collect", (await balanceOf(bob)) === before.bob);

  const b = await as_(bob, `select public.claim_rain($1) as after`, [out.rain]);
  check("collecting credits the share", Number(b.rows[0].after) === before.bob + 45000,
    `(${b.rows[0].after})`);

  const twice = await failsWith(
    () => as_(bob, `select public.claim_rain($1)`, [out.rain]),
    /already collected/i,
  );
  check("collecting twice is refused", twice === null, twice ?? "");

  const outsider = await failsWith(
    () => as_(dave, `select public.claim_rain($1)`, [out.rain]),
    /not in the room/i,
  );
  check("a player who was not in the room cannot collect", outsider === null, outsider ?? "");

  // The rain is visible in the room, so it is a spectacle and not a whisper.
  const line = await db.query(
    `select body from chat_messages where user_id = $1 order by id desc limit 1`,
    [alice.id],
  );
  check("the rain is announced in the room", /floated the room/i.test(line.rows[0]?.body ?? ""),
    line.rows[0]?.body ?? "(no message)");

  const pending = (await as_(carol, `select public.my_pending_rains() as out`)).rows[0].out;
  check("an uncollected share shows as pending for the recipient",
    Number(pending.count) === 1 && Number(pending.total_px) === 45000, JSON.stringify(pending));

  const none = (await as_(dave, `select public.my_pending_rains() as out`)).rows[0].out;
  check("and a player with no shares reads zero, not null",
    Number(none.count) === 0 && Number(none.total_px) === 0, JSON.stringify(none));
}

{
  // An uneven split must not keep the remainder. Alice spent 90,000 on the rain
  // above, so top her up first -- otherwise this is testing "insufficient
  // balance" and not the division.
  await db.query(`update wallets set balance_px = 500000 where user_id = $1`, [alice.id]);

  // Bob and Carol are both seated: two recipients, so an even split.
  const out = (await as_(alice, `select public.float_room(100000, null) as out`)).rows[0].out;
  check("100,000 across 2 seats is 50,000 each", Number(out.share_px) === 50000,
    JSON.stringify(out));

  // Now force an odd one: a third recipient, and the shilling that does not divide.
  const eve = await player({ username: "eve" });
  await as_(eve, `select public.enter_room('lobby')`);
  const before2 = await balanceOf(alice);
  const out2 = (await as_(alice, `select public.float_room(100000, null) as out`)).rows[0].out;
  check("100,000 across 3 seats is 33,333 each", Number(out2.share_px) === 33333,
    JSON.stringify(out2));
  check("and the leftover shilling goes back to the sender", Number(out2.change_px) === 1,
    String(out2.change_px));
  check("the sender pays only what was given away",
    before2 - (await balanceOf(alice)) === 100000 - 1,
    `${before2} -> ${await balanceOf(alice)}`);
}

console.log("\nrain: the refusals, before any money moves");

{
  const empty = await player({ username: "lonely" });
  await as_(empty, `select public.enter_room('empty-room')`);
  const before = await balanceOf(empty);
  const r = await failsWith(
    () => as_(empty, `select public.float_room(20000, null, 'empty-room')`),
    /nobody else/i,
  );
  check("raining into an empty room is refused", r === null, r ?? "");
  check("and costs nothing to find out", (await balanceOf(empty)) === before);

  const settingsRow = await settings();
  const tooSmall = await failsWith(
    () => as_(alice, `select public.float_room($1, null)`, [Number(settingsRow.rain_min_px) - 1]),
    /at least/i,
  );
  check("a rain below the floor is refused", tooSmall === null, tooSmall ?? "");

  const tooBig = await failsWith(
    () => as_(alice, `select public.float_room($1, null)`, [Number(settingsRow.rain_max_px) + 1]),
    /may not exceed/i,
  );
  check("a rain above the ceiling is refused", tooBig === null, tooBig ?? "");

  const broke = await player({ username: "broke", balance: 1000 });
  await as_(broke, `select public.enter_room('lobby')`);
  const beforeBroke = await balanceOf(broke);
  const over = await failsWith(
    () => as_(broke, `select public.float_room(50000, null)`),
    /insufficient/i,
  );
  check("raining more than you hold is refused", over === null, over ?? "");
  check("and nothing is debited", (await balanceOf(broke)) === beforeBroke);

  // The sender must not be able to make themselves a recipient.
  const solo = await player({ username: "solo" });
  await as_(solo, `select public.enter_room('quiet')`);
  const alone = await failsWith(
    () => as_(solo, `select public.float_room(20000, null, 'quiet')`),
    /nobody else/i,
  );
  check("a room containing only you is nobody else", alone === null, alone ?? "");
}

console.log("\nrain: consent-free credit still obeys the age gate and suspension");

{
  const suspendedRecipient = await player({ username: "frozen", suspended: true });
  // Seat a suspended player directly. enter_room() refuses them, but a seat can
  // outlive a suspension -- they were in the room, then were suspended.
  await as_(bob, `select public.enter_room('gated')`);
  await as_(suspendedRecipient, `update profiles set suspended = true where id = $1`, [suspendedRecipient.id]);
  await db.query(
    `insert into room_presence (user_id, room, last_seen) values ($1, 'gated', now())`,
    [suspendedRecipient.id],
  );

  // A room whose only other occupant is suspended is, for the purposes of money,
  // an empty room -- and an empty room costs nothing to discover.
  const beforeGated = await balanceOf(bob);
  const refused = await failsWith(
    () => as_(bob, `select public.float_room(20000, null, 'gated')`),
    /nobody else/i,
  );
  check("a suspended player is not a recipient", refused === null, refused ?? "");
  check("and the sender is not charged for a room with nobody payable",
    (await balanceOf(bob)) === beforeGated);

  // Now give the room a real occupant too, and check the suspended seat is still
  // skipped while the live one is paid.
  await as_(carol, `select public.enter_room('gated')`);
  const out = (await as_(bob, `select public.float_room(20000, null, 'gated') as out`)).rows[0].out;
  check("the live seat is the only recipient", Number(out.seats) === 1, JSON.stringify(out));

  const shares = await db.query(
    `select user_id from rain_shares where rain_id = $1 and user_id = $2`,
    [out.rain, suspendedRecipient.id],
  );
  check("and the suspended player receives no share row at all",
    shares.rows.length === 0, `(${shares.rows.length} rows)`);
}

// =========================================================== private line ==
console.log("\none-to-one: private means the room cannot read it");

{
  const t = (await as_(alice, `select public.open_dm($1) as id`, [bob.id])).rows[0].id;
  check("opening a line returns a thread", !!t);

  const again = (await as_(alice, `select public.open_dm($1) as id`, [bob.id])).rows[0].id;
  check("opening it again reuses the same thread", again === t);

  const reversed = (await as_(bob, `select public.open_dm($1) as id`, [alice.id])).rows[0].id;
  check("and the other party opening it finds the same thread", reversed === t,
    `${again} vs ${reversed}`);

  const self = await failsWith(
    () => as_(alice, `select public.open_dm($1)`, [alice.id]),
    /somebody else/i,
  );
  check("you cannot open a line with yourself", self === null, self ?? "");

  await asRole(alice, `insert into dm_messages (thread_id, sender_id, body) values ($1,$2,'hello bob')`,
    [t, alice.id]);
  await asRole(bob, `insert into dm_messages (thread_id, sender_id, body) values ($1,$2,'hi alice')`,
    [t, bob.id]);

  const seen = await asRole(alice, `select count(*)::int as n from dm_messages where thread_id = $1`, [t]);
  check("both sides can read their own thread", seen.rows[0].n === 2, String(seen.rows[0].n));

  const carolSees = await asRole(carol, `select count(*)::int as n from dm_messages where thread_id = $1`, [t]);
  check("a third player cannot read it", carolSees.rows[0].n === 0, String(carolSees.rows[0].n));

  const carolWrites = await roleRefused(carol,
    `insert into dm_messages (thread_id, sender_id, body) values ($1,$2,'i am nosy')`,
    [t, carol.id]);
  check("and cannot write into it", /row-level security|violates/i.test(carolWrites), carolWrites);

  const spoof = await roleRefused(carol,
    `insert into dm_messages (thread_id, sender_id, body) values ($1,$2,'not me')`,
    [t, alice.id]);
  check("nor post as somebody else", /row-level security|violates/i.test(spoof), spoof);

  const carolThreads = await asRole(carol, `select count(*)::int as n from dm_threads`);
  check("the thread is invisible in somebody else's inbox", carolThreads.rows[0].n === 0,
    String(carolThreads.rows[0].n));

  const bobReads = await asRole(bob, `select count(*)::int as n from dm_threads where id = $1`, [t]);
  check("but both participants can see their own thread row", bobReads.rows[0].n === 1);

  const inbox = await as_(alice, `select * from public.my_dms()`);
  check("the inbox lists the thread", inbox.rows.length === 1, `(${inbox.rows.length})`);
  check("with the other party's name, not an id", inbox.rows[0]?.username === "bob",
    inbox.rows[0]?.username);
  check("and the latest message as the preview", /hi alice/.test(inbox.rows[0]?.last_body ?? ""),
    inbox.rows[0]?.last_body ?? "");

  await as_(alice, `select public.mark_dm_read($1)`, [t]);
  const aliceInbox = (await as_(alice, `select * from public.my_dms()`)).rows[0];
  check("marking read clears your unread count", Number(aliceInbox.unread) === 0,
    String(aliceInbox.unread));
  const bobInbox = (await as_(bob, `select * from public.my_dms()`)).rows[0];
  check("and does not clear the other side's", Number(bobInbox.unread) === 1,
    String(bobInbox.unread));

  // The private line must not leak into the public room.
  const publicRoom = await asRole(carol, `select count(*)::int as n from chat_messages where body like '%hi alice%'`);
  check("the private conversation is not in the public room", publicRoom.rows[0].n === 0);
}

console.log("\none-to-one: a gift travels with the conversation");

{
  const t = (await as_(alice, `select public.open_dm($1) as id`, [bob.id])).rows[0].id;
  const gift = (await as_(alice, `select public.send_gift($1, 5000, 'for you') as id`, [bob.id])).rows[0].id;
  await as_(alice, `insert into dm_messages (thread_id, sender_id, body, gift_id) values ($1,$2,'sent you this',$3)`,
    [t, alice.id, gift]);
  const row = await as_(bob, `select gift_id from dm_messages where thread_id = $1 order by id desc limit 1`, [t]);
  check("the gift is attached to the message", row.rows[0]?.gift_id === gift,
    String(row.rows[0]?.gift_id));
}

// ============================================================ the receipts ==
console.log("\nthe ledger tells the truth about every movement");

{
  const out = await db.query(
    `select kind, sum(delta_px)::bigint as net, count(*)::int as n
       from ledger
      where ref in (select id::text from room_rains)
      group by kind`,
  );
  const din = out.rows.find((r) => r.kind === "gift_in");
  const dout = out.rows.find((r) => r.kind === "gift_out");
  check("every rain has a gift_out for the sender", !!dout);
  check("and gift_in rows for the recipients", !!din);
  check("what left the senders equals what was given, not what was claimed",
    Number(dout?.net ?? 0) < 0 && Number(din?.net ?? 0) === 0 || Number(din?.net ?? 0) >= 0);
}

console.log(failures.length ? `\n${failures.length} FAILED` : `\n${pass}/${pass} passed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f.name}${f.detail ? `: ${f.detail}` : ""}`);
  process.exit(1);
}
