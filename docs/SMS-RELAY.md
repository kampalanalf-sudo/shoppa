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
| `Not sent` | no internet on the phone. |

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
