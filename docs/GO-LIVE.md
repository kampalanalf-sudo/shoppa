# FloatBet go-live runbook

Exact steps, in order. Nothing here is optional — each step is a hard dependency
for the next.

> **Current state (updated):** the Supabase project `floatbet`
> (`dtroufrfavmjldtlprpn`, eu-west-1) now exists and migrations 0001–0005 are
> **applied**. The schema, the signup trigger, the money RPCs and the privilege
> lockdown are verified against the live database.
>
> Still outstanding: Vercel env vars (step 4), Google OAuth credentials (step 2),
> your admin flag (step 5). No real DGateway call has ever succeeded, so step 7
> is not optional.

---

## 0. The Supabase project (done)

**Already created:** `floatbet` — ref `dtroufrfavmjldtlprpn`, region `eu-west-1`,
plan free, organization `wvbizaxothlogmkepsia` (ProxiTalk).

| Value | Where |
|---|---|
| Project URL | `https://dtroufrfavmjldtlprpn.supabase.co` |
| Anon / publishable key | `sb_publishable_NMfiDW0hFB9KXtgmurOqZw_18-UcMPX` (or the legacy `anon` JWT) |
| service_role key | Supabase → Project Settings → API → `service_role`. **Server only.** |

**Database password** (generated at creation, store it in a password manager):
`5ZRD8OYFSNEPj6f0yq4Azd7U3mpR`

Migrations **0001 through 0005 are applied**. The steps below are kept for the
record and for rebuilding the project from scratch.

### What was verified on the live database

| Check | Result |
|---|---|
| 10 tables, 15 functions present | pass |
| Signup creates profile + wallet + 10,000 PX `grant` ledger row | pass |
| `place_bet` 1,000 then `settle_round` 2.5× | balance 10,000 → 9,000 → **11,500** |
| A player cannot read another player's wallet/ledger | 0 rows |
| A player cannot write a balance directly | 0 rows updated |
| `request_cashout` blocked without KYC | raises `confirm you are 18 or older` |
| Realtime on `wallets`, `chat_messages`, `gifts` | 3 tables in publication |

### A hole that was found and closed (0005)

`0001`–`0004` used `revoke all on function … from public`, which is **not**
enough on Supabase: the platform explicitly GRANTs EXECUTE to `anon` and
`authenticated` at CREATE time, and an explicit role grant is not inherited from
PUBLIC. Measured before the fix:

```
authenticated could execute admin_release_store_topup  -> true
authenticated could execute apply_store_topup          -> true
authenticated could execute settle_cashout             -> true
anon          could execute place_bet                  -> true
```

All SECURITY DEFINER, all bypassing RLS — a player could have called
`admin_release_store_topup(reference, their_id, any_admin_id)` through PostgREST
and credited themselves. **`0005_function_privileges.sql` fixes it** and sets
`alter default privileges` so future functions fail closed. Re-verified after:
all four are now `false`, while `place_bet` and `claim_store_topup` remain
`true` for `authenticated`.

---

## 0b. If you ever rebuild from scratch

**Do not reuse another app's project.** The organization also holds
`proxicore-outbreak-system` and `proxitalk-mesh-cloud`; the migrations create
`wallets`, `ledger` and `payment_orders`, so pointing FloatBet at either would
put two apps' money in one database.

`PROJECT_REF` throughout this document is `dtroufrfavmjldtlprpn`.

Once it exists, note from **Project Settings → API**:

- `SUPABASE_URL` = `https://PROJECT_REF.supabase.co`
- `anon public` key → goes in the browser as `VITE_SUPABASE_ANON_KEY`
- `service_role` key → **server only**, `SUPABASE_SERVICE_ROLE_KEY`

⚠️ The `service_role` key bypasses every RLS policy. It must never appear in the
frontend, in a commit, or in a `VITE_` variable.

---

## 1. Apply the migrations (in order, in the Supabase SQL editor)

Run each file's **entire contents**, one after another. Order matters: 0002
depends on the enums from 0001, and 0004 alters what 0003 created.

```
supabase/migrations/0001_core.sql
supabase/migrations/0002_payment_orders.sql
supabase/migrations/0003_store_topups.sql
supabase/migrations/0004_store_topup_admin.sql
supabase/migrations/0005_function_privileges.sql   <-- must run last
```

Verify afterwards — this must return 4 rows:

```sql
select table_name from information_schema.tables
where table_schema = 'public'
  and table_name in ('wallets','payment_orders','store_topups','store_topup_actions')
order by 1;
```

And this must return 7 (the credit/claim/admin paths):

```sql
select proname from pg_proc
where proname in (
  'record_collect','record_disburse','apply_gateway_result',
  'apply_store_topup','claim_store_topup','admin_release_store_topup','dismiss_store_topup'
)
order by 1;
```

---

## 2. Auth settings (Supabase → Authentication → Providers / URL Configuration)

| Setting | Value |
|---|---|
| Email provider | **Enabled** |
| Confirm email | **Enabled** (you asked for verification) |
| Google provider | **Enabled** (verified on the live project — client id `763098030610-...`) |
| Site URL | `https://floatbet.space` |
| Redirect URLs (allow list) | `https://floatbet.space/**`, `https://www.floatbet.space/**` |
| | `https://shoppa-sigma.vercel.app/**` (kept as a fallback) |
| | `http://localhost:5173/**`, `**/auth/callback` |

### Launch state, verified 21 Nov 2026

Checked against the live project and live DNS, not from memory:

| Item | State |
|---|---|
| `floatbet.space` DNS + TLS | ✅ **live**, serving the app |
| `shoppa-sigma.vercel.app` | ✅ live (fallback host) |
| Supabase Site URL | ✅ `https://floatbet.space` |
| Redirect allow list | ✅ floatbet + www + vercel + localhost |
| Google provider | ✅ enabled with a real client id |
| Google OAuth origins | ❌ **`floatbet.space` must be added in Google Cloud** |
| Email provider | ✅ enabled, confirmation required |
| Phone OTP (gates cashouts) | ❌ **no Twilio credentials — always fails** |
| Admin accounts | ✅ one: `kampalanalf` |
| Free-tier email limit | ⚠️ 2 per hour, will block signup testing |

The phone row is the one to read twice. `external_phone_enabled` is `true` and
`startPhoneVerification()` calls `signInWithOtp({ phone })`, but `sms_provider`
is `twilio` with a null SID and auth token, so **every OTP send fails**. Because
`phone_verified` is checked by `request_cashout` before anything else, no player
can currently withdraw — even after the 7-day rule, and even with a balance.
That is not a bug in the app; it is a missing credential.

### Google Sign-In — enablement is done, the consent screen is yours

The provider is already enabled on `dtroufrfavmjldtlprpn` with a real client id,
so the button will open the Google sheet. Two things in Google Cloud still need
a human:

1. **OAuth consent screen** → *Publishing status* must be **In production**, or
   only the test users you listed can sign in.
2. Authorized JavaScript origin `https://floatbet.space` (and `https://www.floatbet.space`) and redirect URI
   `https://dtroufrfavmjldtlprpn.supabase.co/auth/v1/callback` must both be
   present on the client.

If sign-in bounces with `redirect_uri_mismatch`, it is (2). If it works for you
and nobody else, it is (1).

### How the three sign-in paths actually work

| Path | What happens | Where it can break |
|---|---|---|
| Email + password | `signInWithPassword`, session in localStorage | `#auth` shows "Backend is not configured" -> the `VITE_` vars are missing |
| Email sign-up | `signUp` with `emailRedirectTo=...#verified`; confirm mail required | free tier: **2 mails/hour**. Hits the limit fast while testing |
| Google | `signInWithOAuth`, redirect back to the site | popup blocked, provider off, or origin not allowed |
| Password reset | mail -> `#reset-password` -> `exchangeCodeForSession` -> `SetPassword` | a link is single-use and lasts one hour |

The reset path is worth spelling out because it used to be a dead end: GoTrue
appends its token to the redirect *hash*, and a hash-based router never sees
`?code=`. `AuthProvider` now parses the params out of the hash itself, exchanges
them, and strips them from the address bar so the link cannot be replayed.

### Already configured

| Setting | Value |
|---|---|
| Site URL | `https://floatbet.space` |
| Redirect allow list | `https://floatbet.space/**`, `https://www.floatbet.space/**`, `https://shoppa-sigma.vercel.app/**`, `**/auth/callback`, `http://localhost:5173/**` |
| Email provider | enabled |
| Confirm email | enabled (`mailer_autoconfirm: false`) |
| Refresh token rotation | enabled, 10s reuse interval |
| JWT expiry | 3600s |

⚠️ **Free-tier email limit is 2 per hour.** Email confirmation and password
resets will hit this almost immediately in testing. For anything beyond a smoke
test, either raise the limit on a paid plan or add custom SMTP (Resend, Postmark)
under Authentication → Settings → SMTP.

---

## 3. DGateway settings — this is the part you asked about

Full detail lives in **[DGATEWAY.md](DGATEWAY.md)**. This is the ordered runbook.
Console: <https://dgatewayadmin.desispay.com> · Docs:
<https://dgateway.desispay.com/llms.txt> (authoritative — read it before changing
anything; the prose brief disagreed with it in three places that each ship a bug).

### 3a. Webhook

| Field | Value |
|---|---|
| **Webhook URL** | `https://dtroufrfavmjldtlprpn.supabase.co/functions/v1/webhooks-dgateway` |
| **Webhook Secret** | auto-generated — **copy it, never invent one** |

Settings → My Apps → [app] → **Settings** → Webhook Secret → Show → Copy.

The functions also send this URL **per request** as `callback_url`, so a stale
value in the console cannot point the money at the wrong host. Registering it
anyway is harmless and makes the console's own test button work.

> There is no tunnel in this deployment. The webhook is the function's own public
> address. If you ever move to a proxy, `DGATEWAY_API_URL` is the only thing that
> changes.

⚠️ If this points at a retired `…/webhooks-zengapay` or `…shoppa-sigma.vercel.app`
path, payments are taken and **nothing credits**. That is the single most
expensive misconfiguration on this page.

### 3a-bis. Turning deposits on, in order

Nothing here is optional, and the order matters: setting the key before the
webhook secret exists takes real money that nothing can verify.

```bash
# 1. The webhook secret must already be copied (3a). It is NOT inventable.

# 2. Secrets. The API key unblocks the UI; the webhook secret is what makes a
#    credit possible at all. Use dgw_live_… for real money.
supabase secrets set --project-ref dtroufrfavmjldtlprpn \
  DGATEWAY_API_KEY=dgw_live_... \
  DGATEWAY_WEBHOOK_SECRET=... \
  APP_URL=https://floatbet.space
```

```bash
# 3. The functions read secrets at module load, so redeploy them. This is the
#    step everyone forgets; the old isolate keeps answering 503.
gh workflow run deploy-functions.yml -f functions=pay,gift,admin-ops,webhooks-dgateway
```

4. **Verify before telling anyone it works.** `GET /api/health` (or
   `#admin/health`) reads the same helper the payment path uses:

   | Reads | Meaning |
   |---|---|
   | `ready: true`, `mode: "live"` | deposits are on, real money |
   | `mode: "test"` + the blue banner in the top-up sheet | a `dgw_test_` key — no real money |
   | `DGATEWAY_API_KEY is not set…` | step 2 or step 3 did not take |
   | `…could be taken and never credited` | webhook secret missing — do **not** enable |

   Before this check existed the screen reported eight green rows while every
   deposit was refused, and a player found it first.

5. **One real minimum deposit, on a real number.** UGX 500 is the minimum. Watch
   three things, in this order: the phone gets a prompt ("Check your phone and
   approve the prompt", not a spinner), the webhook returns `200` in the function
   logs, and the balance moves. If the money leaves the phone and the balance does
   not move, stop and read the logs — that is the webhook secret, and every
   further payment makes it worse.

### 3b. API key

| Field | Value |
|---|---|
| **API key** | My Apps → [app] → **API Keys** → Generate Key |

`dgw_live_…` takes real money; `dgw_test_…` does not. **The prefix is the mode** —
there is no separate switch to leave in the wrong position. Test mode has no
Relworx and cannot create withdrawals, so payouts can only be proven with a live
key.

### 3c. IP whitelisting — there is none

DGateway does not filter by caller address, so the old "payouts are refused
because Supabase has no fixed egress IP" problem does not exist here. A payout
fails for one of two reasons, and they have opposite fixes:

| Code | Meaning | Fix |
|---|---|---|
| `PROVIDER_LINE_DOWN` (503) | the vendor's line is down | try the other network |
| `INSUFFICIENT_BALANCE` | the DGateway wallet is empty | top up the float in the console |

The **Withdrawals** row on `#admin/health` reads the wallet balance for exactly
this reason.


## 4. Vercel environment variables

**Which project?** There is exactly one, and it is called `shoppa`.

- **`shoppa-sigma.vercel.app`** is the public production site. It is project
  `shoppa`, team `charlielwanga88-4249` (`team_MBLhGymHWx77okkzTOjnw1pY`), linked
  to `kampalanalf-sudo/shoppa` and building `main`.
- It was previously named **`proxicore-visor`**, which caused a lot of
  confusion: the name suggested a different app, and `shoppa-ten.vercel.app`
  (which older copies of these docs cited) was never ours at all. It belongs to
  another project. Do not put it back.
- **`shoppa-sigma.vercel.app` must stay added as a *custom domain* on the
  project.** Automatic `*.vercel.app` aliases are behind Vercel Deployment
  Protection (SSO), and only custom domains are exempt. Removing it makes
  production private again.

These are **Supabase Edge Function secrets**, not Vercel env vars — the `/api`
routes are Edge Functions now (`pay`, `admin-ops`, …). Set them with:

```bash
supabase secrets set --project-ref dtroufrfavmjldtlprpn DGATEWAY_API_KEY=… …
```

or Dashboard → **Edge Functions → Secrets**. The two `VITE_` values are build
variables and belong in the Pages workflow instead (see the table note).

| Key | Value | Notes |
|---|---|---|
| `DGATEWAY_API_KEY` | `dgw_live_…` / `dgw_test_…` | **sensitive**, server only. The prefix decides the mode |
| `DGATEWAY_WEBHOOK_SECRET` | copied from the console | **required** — without it `paymentReadiness()` blocks and collect returns 503, because nothing could verify the credit. Never invent it |
| `DGATEWAY_WEBHOOK_URL` | `https://…/functions/v1/webhooks-dgateway` | reference only; sent per request as `callback_url` |
| `DGATEWAY_API_URL` | unset | defaults to `https://dgatewayapi.desispay.com` |
| `APP_URL` | `https://floatbet.space` | builds checkout return URLs. **Must be the domain players use** — the wrong host returns a paid checkout to a site that does not exist |
| `SUPABASE_URL` | `https://dtroufrfavmjldtlprpn.supabase.co` | |
| `SUPABASE_SERVICE_ROLE_KEY` | service_role key | **sensitive**, server only |
| `VITE_SUPABASE_URL` | `https://dtroufrfavmjldtlprpn.supabase.co` | public, shipped to browser |
| `VITE_SUPABASE_ANON_KEY` | anon key | public, shipped to browser |

**Rules that are not negotiable:**

1. Anything secret gets **no** `VITE_` prefix. A `VITE_` variable is compiled into
   the JavaScript bundle and readable by anyone.
2. `DGATEWAY_API_KEY`, `DGATEWAY_WEBHOOK_SECRET` and `SUPABASE_SERVICE_ROLE_KEY` go in as **Sensitive**.
3. After adding variables, **redeploy**. Existing deployments keep the old env.

**Automated helper.**

```bash
vercel login
vercel link --project shoppa
./scripts/set-vercel-env.sh
```

The script now refuses to run unless the linked project is exactly `shoppa` —
setting variables on the wrong project looks like success and changes nothing.
It prompts for the two secrets rather than taking them as arguments, and sets
everything except `SUPABASE_SERVICE_ROLE_KEY`, which you must add in the
dashboard so it can be marked *sensitive*.

### 4b. Which site is actually live?

There are **two** deployments of this repo, and this confused the whole picture
for a while:

| Host | Project | Signs in? |
|---|---|---|
| `https://kampalanalf-sudo.github.io/shoppa/` | GitHub Pages, branch `gh-pages`, built by `.github/workflows/deploy-pages.yml` on every push to `main` | **yes** |
| `https://shoppa-sigma.vercel.app` | Vercel project **`shoppa`** (renamed from `proxicore-visor`) | **yes** |

Both sign in now, because `src/lib/backend.ts` carries the public Supabase URL
and publishable key as defaults. Neither host needs a `VITE_` variable to work;
the env vars only exist to point a build at a *different* backend.

The Pages build was publishing with no `VITE_` variables at all, so the bundle it
served contained no Supabase client: sign-up, wallet and cashout simply did not
exist, and nothing on screen said so. That is fixed at the source, not in a
dashboard — `src/lib/backend.ts` now carries the **public** project URL and
publishable key as defaults, with the env vars still overriding them. A pipeline
can no longer publish an unauthenticated app by forgetting a setting.

The deploy workflow also refuses to publish if the built bundle has no backend
in it, so this cannot regress silently again.

Supabase's URL allow-list now includes `https://kampalanalf-sudo.github.io/shoppa/**`,
and auth redirects are sent as **relative** paths, so a player who signs up on
Pages stays on Pages instead of being bounced to the Vercel `site_url`.

### 4c. Vercel, and the trap that took it down

**Vercel deployments are refused outright if `vercel.json` declares a cron more
frequent than the Hobby plan allows.** The message is:

> Hobby accounts are limited to daily cron jobs. This cron expression
> (`0 */4 * * *`) would run more than once per day.

Vercel rejects the **whole deployment** — not just the cron — so a 4-hourly
`crons` entry takes the entire site down. That happened here: every production
deploy failed from PR #25 until it was removed, and each one reported
`buildSkipped: true` with `readyState: ERROR`.

The odds sync does **not** belong on Vercel. It runs on `pg_cron` inside
Supabase (see `docs/SPORTS.md` §9). The only Vercel cron left is a daily settle
sweep, which Hobby permits. `smoke/feed.ts` asserts the rule, so it cannot come
back by accident.

To deploy from here:

then paste this, once, with the real service role key:

```bash
SITE=https://shoppa-sigma.vercel.app
PROJECT_REF=dtroufrfavmjldtlprpn
ANON=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImR0cm91ZnJmYXZtamxkdGxwcnBuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTUwNDQyMTAsImV4cCI6MjExMDYyMDIxMH0.LIafhBin2Uy_tx4OWDtRu-DZ6fca3atMz9Ht-XUmf2s

for T in production preview; do
  printf %s "https://$PROJECT_REF.supabase.co" | vercel env add VITE_SUPABASE_URL          $T --force
  printf %s "$ANON"                             | vercel env add VITE_SUPABASE_ANON_KEY      $T --force
  printf %s "https://$PROJECT_REF.supabase.co" | vercel env add SUPABASE_URL                $T --force
  printf %s "$SITE"                             | vercel env add APP_URL                     $T --force
done

vercel env add SUPABASE_SERVICE_ROLE_KEY production   # paste, mark sensitive
vercel --prod                                          # env only applies to NEW builds
```

**The anon key is public by design** — it ships inside the browser bundle and
every table behind it is guarded by RLS. The `service_role` key must never be
given a `VITE_` prefix.

How you know it worked: open `https://shoppa-sigma.vercel.app/#auth`. The amber
"Backend is not configured" banner must be **gone**, and the Google button must
be clickable. If the banner is still there, `VITE_SUPABASE_URL` and
`VITE_SUPABASE_ANON_KEY` did not reach the build, and no sign-up can succeed
because the browser has nowhere to send it.

---

## 5. Make yourself an admin

After signing up once through the site:

```sql
update profiles set is_admin = true where id = (
  select id from auth.users where lower(email) = lower('YOUR_EMAIL_HERE')
);
```

Then open `https://floatbet.space/#admin/parked` (parked gateway payments) or
`https://floatbet.space/#admin/deposits` (the merchant-code queue).

Verify it took:

```sql
select id, username, is_admin from profiles where is_admin;
```

---

## 6. Sanity checks before any real money

```bash
curl -i https://shoppa-sigma.vercel.app/api/status?reference=TEST
curl -i https://shoppa-sigma.vercel.app/api/admin/parked
```

- `/api/status` → **400 or 404 with JSON**, not `500 FUNCTION_INVOCATION_FAILED`.
  A 500 means the env vars are missing, not that the code is broken.
- `/api/admin/parked` → **401** (JSON). Anything else means the admin gate is
  misconfigured.

---

## 7. First live payment — do this yourself, small

1. Sign in, open **Top up**, choose **500 UGX** (the minimum).
2. Approve the mobile-money prompt.
3. Watch the success page: it should move from "Waiting" to "Deposit confirmed".
4. Confirm in Supabase:

```sql
select reference, status, amount, currency, quantity, buyer_email,
       matched_by, user_id, parked_reason
from store_topups
order by created_at desc
limit 5;
```

Expected: `status = completed`, `matched_by = auto`, `user_id` set.

5. Check the balance and the ledger:

```sql
select balance_px from wallets where user_id = 'YOUR_USER_ID';
select delta_px, balance_after, meta from ledger
where ref = 'THE_REFERENCE' order by id desc limit 1;
```

For 500 UGX you should see **5,000 PX** (10 PX = 1 UGX).

6. Check the webhook actually fired. If `store_topups` has no row at all, the
   webhook URL is wrong or the signature secret does not match — the money was
   taken and nothing recorded it. That is the single worst failure mode here, so
   test with 500 UGX, not 50,000.

---

## 8. What "parked" means, and what to do

A payment lands in `#admin/parked` when DGateway confirmed the money but the
checkout email matched zero or several accounts.

| `parked_reason` | Meaning | Action |
|---|---|---|
| `no_checkout_email` | Store did not send one | Find the payer from phone + amount, release |
| `email_not_registered` | Buyer used a different email | Search their username, release |
| `email_ambiguous` | Two accounts share the email | Ask them which they paid with, release |

Releasing writes an attributed `ledger` row and a `store_topup_actions` row. There
is no way to credit without a named admin.

---

## 9. Before taking real money, know this

- **No KYC/AML, no NLC licence, no age verification enforcement beyond a
  checkbox.** Uganda's Lotteries and Gaming Act requires a licence to operate
  games of chance for money. This is not a technical gap I can close in code.
- **The DGateway key has been pasted in a chat transcript.** Rotate it, then put
  the new one in Vercel only.
- **Nothing in the payment path has run against real infrastructure.** Steps 1
  and 7 are the only things standing between this and "took money, credited
  nothing".
