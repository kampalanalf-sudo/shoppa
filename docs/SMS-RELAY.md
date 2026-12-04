# The SMS relay — the phone in the shop

One page, for the person setting up the phone.

## What this is

A player pays the merchant code `19183723` from their own handset. MTN texts a
confirmation to **the phone holding the merchant SIM**. A small app on that phone
reads the text and posts it to FloatBet, where it is parsed and — if it can be
matched to exactly one player — credited without anyone touching a console.

**This is not the player app.** Do not install it on a player's phone. The two apps
are separate by design: the phone holding the merchant SIM must not be the phone
holding a player's balance.

## Getting it

```
https://github.com/kampalanalf-sudo/shoppa/releases/tag/relay-latest
```

Open that on the phone and install the `.apk`. Android will warn about an unknown
source — allow it for this file only.

## Setting it up (once, about two minutes)

The app has one screen. Three things:

| Field | What goes in it |
|---|---|
| **Relay endpoint** | prefilled — leave it |
| **Phone name** | `merchant-phone`, or anything that identifies this handset |
| **Relay secret** | the `SMS_RELAY_SECRET` value from whoever set up Supabase |

1. Open the app. It asks for SMS access — **allow it**, or nothing works.
2. Check the endpoint is filled in.
3. Paste the relay secret. It is 64 characters; the whole thing, no spaces.
4. Press **Save**.

The status line should now read:

```
SMS access: granted
Setup: complete
Sent 0, failed 0
```

5. Press **Test the connection**.

   It sends a special message that the server answers without recording
   anything or moving money. You want:

   ```
   Sent 1, failed 0
   Sent
   {"status":"pong","reason":"signature, clock and parsing all work; nothing was recorded"}
   ```

   That one press proves the secret, the clock, the network and the JSON all work.
   **Do not skip it** — the alternative is finding out with a real player's money.

Leave the phone switched on and plugged in, in the drawer by the till.

## Checking it is working

After the first real payment the bottom of the screen shows what happened, in the
server's own words:

| It says | It means |
|---|---|
| `credited` | money is in the player's balance. Nothing to do. |
| `pending` | it reached us but needs a person — usually the payer's name does not match their account. It is in the admin queue. |
| `unparsed` | the message could not be read. It is stored with its raw text for an admin. |
| `rejected (401)` | the secret is wrong, or the phone's clock is more than five minutes out. |
| `rejected (503)` | the relay is not configured on the server. |
| `Not sent` | the request never left the phone. The line under it now names why: no network, a timeout, or a fault in the app. |
| `Rejected (404)` | the endpoint URL is wrong — see the 404 entry below. |

**`Sent N, failed N` is the one to glance at.** A few failures over weeks are
nothing. Forty in a row means it is broken.

## Things it will not do

- **It never sends a text.** The permission is not in the app, and the build fails
  if anyone adds it. A relay that could send SMS could spend the merchant's float.
- **It does not decide who gets credited.** It sends the text; the server parses it.
  A compromised phone can post garbage, but it cannot post a payment that credits
  twice — every credit is tied to a unique MTN transaction id.
- **It does not read other messages.** Only messages matching the money-received
  wording are acted on. Everything else is ignored where it sits.

## If the phone is replaced

1. Install the app on the new phone, same secret.
2. Change **Phone name** so the two are distinguishable in the log.
3. Remove the old phone, or leave it — a message from either phone is fine, and the
   transaction id means a message arriving from both is harmless.

## If the secret is lost

Generate a new one (`openssl rand -hex 32`), set it in Supabase, and paste it into
the phone. While the two disagree every message is refused, and nothing is lost:
refusals are not recorded as payments, and the texts stay on the phone.

## The first test on a real handset

Do this once, on the phone that will live by the till, before any player pays in.
Each step says what to look at, so a failure points at the broken part.

**0. Check the build number under the title.** It reads `Build abc1234 · v1.0.0.N`.
A side-loaded app cannot update itself, and installing the new APK over the old one
is otherwise invisible — the screen looks the same, so an old bug looks like a
broken fix. Compare this against the release page before testing anything.

**1. The app installs and opens.** Grant the SMS permission when asked. The
status line must read `SMS access: granted`.

**2. Press Test the connection.** This is the whole point of the dry run: it
proves the secret, the clock, the network, the JSON and the parser together and
records nothing.

- `Sent 1, failed 0` with `{"status":"pong", …}` — **the chain works.** Stop here
  and go to step 4.
- `bad signature` — the secret on the phone differs from `SMS_RELAY_SECRET`.
  Repaste it; do not regenerate it.
- `stale or invalid timestamp` — the phone's clock is wrong. The reply names the
  number of seconds and the direction. Set **automatic time** and retry. A phone
  bought with a drifting clock fails here and nowhere else, which is why this
  step exists.
- `Rejected (404)` / `{"code":"not found"}` — **the URL is wrong, not the secret.**
  Supabase answered, so the network is fine; no function lives at that path. The
  reply now prints the address it sent to beside the one that works; compare them
  a character at a time. The usual causes are a mistyped project ref, a trailing
  slash, or a keyboard capitalising `https`. The field is prefilled with the right
  value, so the safest fix is to clear it and let it be filled again rather than
  to retype the domain.
- `Not sent` / `null` — in a build **older than** the one that shows a build
  number, this was an app bug, now fixed: the request was being
  attempted on the thread that draws the screen, which Android forbids, and the
  exception it throws carries no message. In any build after this one the screen
  names the cause instead of printing `null`.
- No reply at all, or `Not sent`: press **Check the network**. It resolves the
  relay host and reports the result without sending anything. "No network" means
  the phone has no usable data — a merchant SIM can receive texts without having
  data at all, which is easy to assume otherwise. The relay needs a working SIM with
  data, not the merchant SIM's voice-only plan.

**3. Turn the phone's wifi off and repeat step 2.** It must still say `pong`.
A phone that only works on the shop's wifi stops relaying the moment the wifi
drops, and nobody notices until a player is waiting.

**4. Pay UGX 100 into the till yourself.** Wait for MTN's text. Within seconds the
status line shows `Sent 1` more than before, and the reply names the parsed
amount and `matched_on: name`.

**5. Expect the payment to be `pending`, not credited.** This is correct and not a
bug. MTN's merchant-till text carries the payer's *name* and no number, and a
name is not proof — anyone can register a wallet under any name. So the phone
parses it, files it with the name attached, and an admin confirms in one click
at **Admin → SMS deposits**, where the player is already prefilled.

That is the whole design in one sentence: **the phone is proof that money
arrived; the name is a lead to who sent it, and a human closes the gap.**

**6. Check the audit trail.** Admin → SMS deposits shows the row with the raw text
exactly as MTN sent it, beside what was concluded from it.
