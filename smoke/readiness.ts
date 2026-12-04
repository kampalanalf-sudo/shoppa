// smoke/readiness.ts
//
// Can this deployment take real money, and does the app know?
//
// WHY THIS SUITE EXISTS
//
// The live site refused every deposit with "Mobile money is not configured"
// while the admin health screen reported everything healthy. Two separate
// failures, both silent:
//
//   1. no env was set, and nothing surfaced that except a 503 to one player
//   2. the health screen checked eight things and payments was not one of them
//
// and one dishonest one: the hosted-checkout return URL carried `?session=`
// while the router read `?reference=`, so the success page had no reference and
// set its state to "paid" without asking anyone.
//
// These checks are on the REAL modules, injected with different env values, so
// the answer here is the answer production will give.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { execSync } from 'node:child_process'

// The payment client is a Deno module and reads Deno.env at import time. Under
// Node that is a ReferenceError before any assertion runs, so the shim is
// installed first and the module imported dynamically -- the same pattern
// smoke/feed.ts uses for the odds-feed client.
const envStore: Record<string, string> = {}
;(globalThis as any).Deno ??= {
  env: {
    get: (k: string) => envStore[k],
    set: (k: string, v: string) => { envStore[k] = v },
    delete: (k: string) => { delete envStore[k] },
  },
}
const { paymentReadiness, isPayablePhone } =
  await import('../supabase/functions/_shared/dgateway.ts')

let fail = 0
const check = (name: string, cond: boolean, extra = '') => {
  if (!cond) fail++
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name} ${extra}`)
}

const read = (p: string) => readFileSync(p, 'utf8')
const withEnv = (env: Record<string, string>) => {
  const saved: Record<string, string | undefined> = {}
  for (const k of ['DGATEWAY_API_KEY', 'DGATEWAY_WEBHOOK_SECRET', 'DGATEWAY_API_URL']) {
    saved[k] = Deno.env.get(k)
  }
  for (const k of Object.keys(saved)) Deno.env.delete(k)
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v)
  return () => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) Deno.env.delete(k)
      else Deno.env.set(k, saved[k]!)
    }
  }
}

// ------------------------------------------------------------ the verdicts --
{
  const restore = withEnv({})
  const r = paymentReadiness()
  check('with no env at all, deposits are reported blocked', r.blockers.length > 0, r.mode)
  check('unconfigured is its own mode, not "sandbox"', r.mode === 'unconfigured')
  check('the blocker names the missing variable',
    r.blockers.some((b) => b.includes('DGATEWAY_API_KEY')))
  check('the message a player sees is the same one the health screen reports',
    r.blockers.some((b) => /no deposit can be requested/.test(b)))
  restore()
}

{
  const restore = withEnv({
    DGATEWAY_API_KEY: 'dgw_live_abc123',
    DGATEWAY_WEBHOOK_SECRET: 'shh',
  })
  const r = paymentReadiness()
  check('a live key plus a webhook secret reports ready', r.blockers.length === 0, r.blockers.join('; '))
  check('and is reported as live, not sandbox', r.mode === 'live')
  restore()
}

{
  // The prefix decides test vs live, and saying "live" when the key is a test key
  // is how a shop takes fake money and ships real goods.
  const restore = withEnv({ DGATEWAY_API_KEY: 'dgw_test_abc123', DGATEWAY_WEBHOOK_SECRET: 'shh' })
  const r = paymentReadiness()
  check('a dgw_test_ key is reported as test, not live', r.mode === 'test', r.mode)
  check('a test key is not a blocker — it is a legitimate configuration',
    r.blockers.length === 0, r.blockers.join('; '))
  restore()
}

{
  // The dangerous half-configured state: money can be charged but no webhook can
  // be verified, so the credit never lands.
  const restore = withEnv({ DGATEWAY_API_KEY: 'dgw_live_abc123' })
  const r = paymentReadiness()
  check('a key without a webhook secret is blocked',
    r.blockers.some((b) => b.includes('DGATEWAY_WEBHOOK_SECRET')))
  check('and says the charge could be taken and never credited',
    r.blockers.some((b) => /never credited/.test(b)))
  restore()
}

{
  // The dashboard calls it an "API key", and storing it under that name is easy
  // to do. It happened on this project and the symptom was a 503 while the
  // secret sat there set under a name nothing read.
  const restore = withEnv({ DGATEWAY_API_KEY: 'not-a-dgateway-key', DGATEWAY_WEBHOOK_SECRET: 'shh' })
  const r = paymentReadiness()
  check('a key that is not a dgw_ key is called out',
    r.blockers.some((b) => b.includes('dgw_live_...')))
  restore()
}

{
  // Copying a secret with a trailing newline is the most common paste accident.
  // It must be trimmed, not reported as a blocker and not embedded in a message.
  const restore = withEnv({ DGATEWAY_API_KEY: 'dgw_live_abc123\n', DGATEWAY_WEBHOOK_SECRET: 'shh\n' })
  const r = paymentReadiness()
  check('a newline in a secret does not break the screen', !r.blockers.some((b) => b.includes('\n')))
  check('a newline-padded key is still live', r.mode === 'live', r.mode)
  restore()
}

// ------------------------------------------- the phone must not be stripped --
/*
 * The brief is exact about this and it is a money bug if it is wrong: `07…`,
 * `2567…` and `+2567…` are all acceptable, and none of them may be rewritten on
 * the way to the provider. Both halves are asserted, because "accepts all three"
 * is satisfiable by a function that also silently rewrites them.
 */
for (const [label, value] of [
  ['07 form', '0758443666'],
  ['256 form', '256758443666'],
  ['+256 form', '+256758443666'],
  ['07 form with spaces', '0758 443 666'],
] as const) {
  check(`a phone in the ${label} is accepted`, isPayablePhone(value) === true, value)
}
for (const [label, value] of [
  ['a landline', '0412345678'],
  ['a short number', '075844366'],
  ['letters', 'not-a-phone'],
  ['empty', ''],
] as const) {
  check(`a phone that is ${label} is refused`, isPayablePhone(value) === false, value)
}

// ------------------------------------------------- the health screen knows --
const adminOps = read('supabase/functions/admin-ops/index.ts')
check('the admin health screen reports a payments check', /key: 'payments'/.test(adminOps))
check('it reads the same helper the payment path uses', /paymentReadiness\(\)/.test(adminOps))
check('a blocked payment path is state bad, not warn',
  /key: 'payments',[\s\S]{0,400}?p\.blockers\.length === 0 \? 'ok' : 'bad'/.test(adminOps))

// ------------------------------------------------- the success page is honest --
const success = read('src/pages/TopUpSuccess.tsx')
check('with no reference the page no longer claims the payment is paid',
  !/if \(!reference\) \{[\s\S]{0,300}?setState\('paid'\)/.test(success))
check('a hosted-checkout session is resolved before any claim',
  /resolveCheckoutSession\(sessionId\)/.test(success))
const pay = read('supabase/functions/pay/index.ts')
/*
 * HOSTED CHECKOUT IS GONE, and these checks say so.
 *
 * It relied on a Zengapay-hosted page. DGateway has no hosted checkout for API
 * apps, so the route now answers 410 and names `collect` as the replacement. A
 * route that quietly vanished would strand a bookmarked success link; a 410 that
 * names the replacement is the honest version. Asserting the OLD behaviour would
 * be asserting a feature that cannot work.
 */
check('the removed checkout route says so instead of 404ing',
  /CHECKOUT_REMOVED/.test(pay) && /use: 'collect'/.test(pay))
check('the router parses both rails', /qs\.get\('session'\)/.test(read('src/App.tsx')))
check('there is a signed-in endpoint to resolve a session', /op === 'session'/.test(pay))
// APP_URL was never set on this project, so the fallback built return URLs from
// the request host -- the Supabase function host -- and returned a paying player
// to a 401 page. The default must be the site.
check('checkout returns to the site even when APP_URL is unset',
  /DEFAULT_APP_ORIGIN = 'https:\/\/floatbet\.space'/.test(pay) &&
  /if \(!\/supabase/.test(pay))
check('a session id can no longer reach any provider',
  /function sessionStatus\(\): Response/.test(pay) &&
  !/fetchCheckoutSession/.test(pay))
check('the client can call it', /'\/api\/session': 'pay\?op=session'/.test(read('src/lib/backend.ts')))

// ------------------------------------------- a blocked form explains itself --
// The pay button was silently disabled when the amount was under 500 or the
// phone was short. A tap on a disabled button does nothing at all, so a player
// reported "no outward sign" and had no way to learn the phone field was empty.
// The panel became the Deposit page: a modal could not be linked to, and a
// "Float Me" link has to open the payer's screen directly.
const panel = read('src/pages/Deposit.tsx')
check('a blocked deposit states the requirement up front',
  /smallest merchant deposit is UGX/i.test(panel) && /Amount \(UGX\)/.test(panel))
check('the deposit button is not disabled for a form problem, only while sending',
  /disabled=\{busy\}/.test(panel))
check('a blocked deposit sets an error instead of doing nothing',
  /setError\(`The smallest merchant deposit is/.test(panel))

// ------------------------------- a confirmed top-up must reach the screen --
// A real UGX 600 deposit completed on 2026-11-28 (order TOP-MWZSSJUU): the
// webhook credited wallets.balance_px and wrote a +600 ledger row, and the app
// showed no change. The real balance lived only in localStorage, seeded to
// STARTING_UGX, and nothing ever read it back from the database.
const store = read('src/lib/store.tsx')
check('the store adopts the server wallet balance',
  /stateRef\.current\.balance === server/.test(store) || /balance: server/.test(store))
check('and it reads the balance from the server row, not a local seed',
  /serverWallet\.balance_px/.test(store))
check('the deposit page refreshes once the payment is matched',
  /status === 'credited'[\s\S]{0,200}refreshWallet\(\)/.test(read('src/pages/Deposit.tsx')))

// ------------------------ every migration a test reads is actually in git ----
// 0028_max_win_cap.sql was applied to the live database months ago, referenced
// by test:spins, and never committed. Nothing noticed until a clean checkout ran
// the test and got ENOENT — which killed the Pages deploy three merges in a row,
// so the site was stale while CI went red for a reason nobody could see.
//
// A test that reads a file is a dependency on that file existing. This asserts
// the dependency for the whole directory rather than waiting for the next one.
const migrationFiles = readdirSync('supabase/migrations').filter((f) => f.endsWith('.sql'))
const trackedMigrations = execSync('git ls-files supabase/migrations', { encoding: 'utf8' })
  .split('\n').filter((f) => f.endsWith('.sql')).map((f) => f.split('/').pop() as string)
const untracked = migrationFiles.filter((f) => !trackedMigrations.includes(f))
check('every migration on disk is committed, so a clean checkout can run the tests',
  untracked.length === 0, untracked.join(', ') || 'all tracked')
check('the migrations a smoke test reads by name are among them',
  migrationFiles.includes('0028_max_win_cap.sql'),
  migrationFiles.length ? 'checked' : 'none found')

// ------------------------------ Vercel is not a host, so it is not a gate ----
// Every pull request carried a red Vercel check, on every commit, back before
// this branch existed. It was deploying a build nobody visits: the site ships
// from GitHub Pages and the API from Supabase Edge Functions. A permanently red
// check trains people to ignore CI, which is worse than having no check at all.
const vercel = JSON.parse(read('vercel.json')) as {
  git?: { deploymentEnabled?: boolean }; rewrites?: unknown[]
}
check('Vercel does not deploy on push, because it does not serve the site',
  vercel?.git?.deploymentEnabled === false, String(vercel?.git?.deploymentEnabled))
check('the SPA still has its fallback rewrite, so a deep link is not a 404',
  Array.isArray(vercel?.rewrites) && vercel.rewrites.length > 0)

// --------------------------- the merchant-code rail cannot credit by itself --
// The gateway called us back. A merchant code calls nobody, so a deposit is a
// line on a statement that a person has to read. That makes the crediting
// function the money printer, and the only thing standing between a player and
// it is the grant: service_role, never authenticated.
const sql37 = read('supabase/migrations/0037_merchant_deposits.sql')
const sql38 = read('supabase/migrations/0038_sms_deposits_and_messages.sql')
  .split('\n').map((l: string) => l.replace(/--.*$/, '')).join('\n')
check('the crediting function is revoked from every browser role',
  /revoke all on function public\.mark_merchant_deposit_paid[\s\S]{0,200}from public, anon, authenticated/.test(sql37))
check('and granted to service_role alone',
  /grant execute on function public\.mark_merchant_deposit_paid[\s\S]{0,160}to service_role/.test(sql37))
check('the reversal is equally out of reach',
  /revoke all on function public\.reverse_merchant_deposit[\s\S]{0,160}from public, anon, authenticated/.test(sql37))
check('a credit needs the statement reference, not just the deposit code',
  /an MTN reference is required to credit a deposit/.test(sql37))
check('one statement line cannot pay two accounts',
  /already paid another deposit/.test(sql37) && /mtn_reference/.test(sql37))
check('the deposit tables are read-only to a browser',
  /grant select on merchant_deposits to authenticated/.test(sql37) &&
  /grant select on merchant_credits to authenticated/.test(sql37))
check('the merchant code lives in settings, so it is not baked into a bundle',
  /merchant_pay_code text not null default '19183723'/.test(sql37))
check('the app reads the code from the database rather than hardcoding it',
  /rpc\('merchant_pay_details'\)/.test(read('src/lib/deposits.ts')))
check('the deposit screen says the credit is not automatic',
  /not automatically|credited when we match/i.test(panel))
check('the player has no path to the crediting function in the client',
  !/mark_merchant_deposit_paid|reverse_merchant_deposit/.test(read('src/lib/deposits.ts').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')))
/*
 * The real MTN message has no payer NUMBER in it. It carries the payer's name,
 * the till code, and a transaction id. This suite exists partly so the app cannot
 * drift back to promising something the network does not send.
 */
const paymentUi = read('src/pages/Deposit.tsx')
check('the deposit screen does not claim the payment is matched on the phone number',
  !/we match your payment to it|pay from this exact number/i.test(paymentUi))
check('the deposit screen asks for the name to match the mobile-money name',
  /name on this account must match|mobile-money name/i.test(paymentUi))

const smsMjs = read('supabase/functions/_shared/mtn-sms.ts')
check('the parser reads the payer name a till message actually carries',
  /extractPayerName/.test(smsMjs) && /payerName/.test(smsMjs))
check('the parser is tested against the real pasted message',
  /ALFRED IDUSSO/.test(read('supabase/test/sms_deposits.test.mjs')))
/*
 * A wrong column name in a select() is invisible until it runs, and here it
 * would silently disable the off-switch. The relay and the admin screen must
 * name the columns the migration actually creates.
 */
const relaySrc = read('supabase/functions/sms-relay/index.ts')
check('the relay reads the merchant code from the column that exists',
  /merchant_pay_code/.test(relaySrc) && !/select\('merchant_code/.test(relaySrc))
check('the relay refuses when it cannot read the settings, rather than guessing',
  /settingsError/.test(relaySrc) && /could not read settings/.test(relaySrc))
check('the migration creates merchant_pay_code, which is what the relay names',
  /merchant_pay_code/.test(sql37))

/*
 * The relay is a SECOND app, and the separation is a safety property rather than a
 * packaging preference. The phone holding the merchant SIM must not be the phone
 * holding a player's balance, and an SMS listener must never be part of the APK a
 * player installs.
 *
 * These checks hold that line mechanically: two Gradle projects, two applicationIds,
 * one link to each, and the player app carries no background SMS listener while the
 * relay can never send a text.
 */
const playerManifest = read('android/app/src/main/AndroidManifest.xml')
const relayManifest  = read('android-relay/app/src/main/AndroidManifest.xml')
const relayBuild     = read('android-relay/app/build.gradle')
const playerBuild    = read('android/app/build.gradle')

check('the relay is a separate Gradle project, not part of the player app',
  read('android-relay/settings.gradle').includes("rootProject.name = 'FloatBet SMS Relay'"))
check('the two apps have different applicationIds',
  /com\.floatbet\.relay/.test(relayBuild) && !/com\.floatbet\.relay/.test(playerBuild))
check('the player app registers no SMS broadcast receiver',
  !/SMS_RECEIVED/.test(playerManifest))
check('the relay registers the receiver with the signature permission that stops forgeries',
  /SMS_RECEIVED/.test(relayManifest) && /android:permission="android\.permission\.BROADCAST_SMS"/.test(relayManifest))
/*
 * Look for the DECLARATION, not the word. Both files discuss SEND_SMS at length in
 * comments explaining why it is absent, and a naive substring test fails on the
 * explanation — which is how a check gets deleted rather than fixed.
 */
const stripXmlComments = (x: string) => x.replace(/<!--[\s\S]*?-->/g, '')
const stripJavaComments = (x: string) =>
  x.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

check('the relay declares no SEND_SMS, so it cannot spend the float',
  !/<uses-permission[^>]*SEND_SMS/.test(stripXmlComments(relayManifest)) &&
  !/SEND_SMS/.test(stripJavaComments(read('android-relay/app/src/main/java/com/floatbet/relay/RelaySender.java'))))

const relayWorkflow = read('.github/workflows/android-relay.yml')
  .split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
check('the relay APK publishes to its own link, not the player download',
  /relay-latest/.test(relayWorkflow) && !/android-latest/.test(relayWorkflow))
/*
 * The signing string has to be identical on both sides or every message is
 * refused, and the failure looks like "the relay is broken". All three places
 * must agree: the Java app, the shared verifier, and the test that pins it.
 */
check('the Java app and the verifier build the same canonical string',
  /relayId \+ "\." \+ stamp \+ "\." \+ payload/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelaySender.java')) &&
  /\$\{relayId\}\.\$\{timestamp\}\.\$\{opts\.body\}/.test(read('supabase/functions/_shared/relay-auth.ts')))
check('and a test pins that string, so a change on one side fails loudly',
  /relayId\.timestamp\.body/.test(read('supabase/test/relay_auth.test.mjs')))

/*
 * The messaging framework the owner asked for: a broadcast to everyone that shows
 * UPON LOGIN, and private messages only the intended player receives.
 *
 * Both halves are asserted because both can fail quietly. A greeting that does not
 * render is invisible in every test that does not look for it, and a private
 * message leaking to another account is the kind of bug that is only noticed by
 * the person whose news it was not.
 */
const loginMsgs = read('src/components/LoginMessages.tsx')
check('an unread message greets the player at login, not only behind the bell',
  /LoginMessages/.test(read('src/App.tsx')) && /my_messages/.test(loginMsgs))
check('the login greeting shows only when something is unread',
  /unread === 0/.test(loginMsgs))
check('the login greeting is shown once per sign-in, keyed on the user',
  /sessionStorage/.test(loginMsgs) && /fb\.loginmsgs\./.test(loginMsgs))
check('the greeting reads the server-filtered list, so no client can ask for another player',
  /rpc\('my_messages'\)/.test(loginMsgs) && !/userId|user_id/.test(loginMsgs.split('my_messages')[0] ?? ''))
check('the message centre scopes a direct message to its recipient',
  /audience = 'all' or m\.user_id = v_uid/.test(sql38))
check('sending is service_role only, so a player cannot broadcast',
  /grant execute on function public\.send_message[\s\S]{0,120}to service_role/.test(sql38))
check('an operator can broadcast to everyone and to one player',
  // The database rejects any audience other than the two it knows.
  /p_audience not in \('all','user'\)/.test(sql38) &&
  // ...and the composer offers exactly those two.
  /useState<'all' \| 'user'>/.test(read('src/pages/AdminMessages.tsx')))

/*
 * The relay auth check used to live inside the edge function, where nothing could
 * run it. It now has its own module and its own suite, and the phone has a way to
 * test itself without a payment.
 */
check('relay verification is a testable module, not inline in the function',
  /export async function verifyRelayRequest/.test(read('supabase/functions/_shared/relay-auth.ts')) &&
  /verifyRelayRequest/.test(read('supabase/functions/sms-relay/index.ts')))
check('the relay auth suite exists and covers the clock window',
  /MAX_SKEW_MS/.test(read('supabase/test/relay_auth.test.mjs')))
check('a failure tells the operator what to fix, not just that it failed',
  /hint/.test(read('supabase/functions/_shared/relay-auth.ts')) &&
  /clock/i.test(read('supabase/functions/_shared/relay-auth.ts')))
check('the phone can prove itself before a payment moves money',
  /__ping__/.test(read('supabase/functions/sms-relay/index.ts')) &&
  /ping/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelaySender.java')))
/*
 * The endpoint is typed once, by hand, on a phone, and a single wrong character
 * answers 404 `code: not found` — which reads like the function was deleted rather
 * than like the URL is wrong. So it lives in exactly one place and the project ref
 * is asserted here: a typo in Java is invisible until a real phone fails.
 */
check('the relay endpoint is defined once, with the right project ref',
  (read('android-relay/app/src/main/java/com/floatbet/relay/RelayStore.java')
     .match(/dtroufrfavmjldtlprpn/g) ?? []).length === 1 &&
  !read('android-relay/app/src/main/java/com/floatbet/relay/RelayActivity.java')
     .includes('dtroufrfavmjldtlprpn'))
check('a pasted endpoint is repaired rather than silently 404ing',
  /normaliseEndpoint/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelayStore.java')) &&
  /normaliseEndpoint/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelaySender.java')))
/*
 * NetworkOnMainThreadException carries a null message, so the screen said only
 * "Not sent / null" — a failure with no cause. Both halves are asserted: the
 * sender must refuse to run on the UI thread, and a null message must never be
 * printed as the explanation.
 */
check('the sender moves itself off the UI thread instead of trusting call sites',
  /Looper\.myLooper\(\) == Looper\.getMainLooper\(\)/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelaySender.java')))
check('a failure with no message still names its cause',
  !read('android-relay/app/src/main/java/com/floatbet/relay/RelaySender.java')
     .includes('String.valueOf(e.getMessage())') &&
  /getSimpleName\(\)/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelaySender.java')))
/*
 * A side-loaded app has no store to report its version. Installing the fix over
 * the broken build looked identical on screen, so an old symptom read as a broken
 * fix. The build must be visible, and CI must stamp it with the real commit.
 */
/*
 * A function that imports its client from a CDN the other ten do not use is a
 * function that can fail to BOOT while every other one is fine — and because a
 * boot failure returns 503 BOOT_ERROR before any of our code runs, it looks like a
 * network problem at the phone. sms-relay was the only esm.sh user and the only
 * function that ever returned BOOT_ERROR. One import, pinned, for all of them.
 */
/*
 * An `as` alias in a _shared import used to compile, deploy and then throw at
 * runtime with "<alias> is not defined": the inliner dropped the import line but
 * left the body calling the alias. Assert the bundler emits the binding.
 */
check('the bundler preserves import aliases instead of dropping them',
  /const \$\{a\.to\} = \$\{a\.from\}/.test(read('scripts/build-edge-functions.mjs')))
check('a shared import alias has a real binding in the built bundle',
  (() => {
    const dist = 'supabase/.dist/pay.ts'
    if (!existsSync(dist)) return true // built by CI before it is checked
    const src = read(dist)
    const used = [...src.matchAll(/\bdgwIsWhole\b/g)].length
    const bound = /const dgwIsWhole = isWholeAmount/.test(src)
    return used === 0 || bound
  })())

check('every edge function imports the client the same way',
  (() => {
    const dir = 'supabase/functions'
    const specs = new Set<string>()
    for (const name of readdirSync(dir)) {
      const file = `${dir}/${name}/index.ts`
      if (!existsSync(file)) continue
      const m = read(file).match(/from '(npm:@supabase\/supabase-js@[^']+|https:\/\/esm\.sh[^']*)'/)
      if (m) specs.add(m[1])
    }
    return specs.size === 1 && [...specs][0].startsWith('npm:@supabase/supabase-js@')
  })())

/*
 * Recovering an old payment is the one place money moves because a person typed
 * it. The order is the safety: the row with the raw text is inserted BEFORE the
 * credit, so the unique index can refuse a second attempt at the same
 * transaction id — and a failed credit leaves the evidence in the queue.
 */
/*
 * A BALANCE MUST NOT RISE EXCEPT FROM THE SERVER.
 *
 * `settleExchange` added an exchange order's net to the local balance from a
 * Confirm button on the player's own screen. Any player could create an order for
 * any amount and press it: no money received, nothing sent to the server, no
 * ledger row, and the deposit gate saw nothing to object to.
 *
 * These checks are deliberately blunt. The first is the specific bug; the rest
 * make the whole shape hard to reintroduce, because the next feature that wants a
 * local credit will look like one of them.
 */
check('no screen can settle an exchange into a balance', (() => {
  /*
   * Checked by NAME, in code (not comments): the store still explains in a
   * comment why settleExchange was removed, and a plain substring search would
   * either pass on the comment or fail on it depending on wording.
   */
  const code = (p: string) => read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  return !code('src/lib/store.tsx').includes('settleExchange') &&
    !code('src/pages/ProxiCash.tsx').includes('settleExchange')
})())
check('the exchange screen says it does not move money',
  /not live/.test(read('src/pages/ProxiCash.tsx')) &&
  /no money moves/.test(read('src/pages/ProxiCash.tsx')))
check('an exchange has no server route, so nothing can credit from it',
  ![...read('src/lib/backend.ts').matchAll(/exchange/gi)].length)
check('a recovery records the evidence before it moves money',
  (() => {
    // Scoped to the recovery block: release_sms_payment appears earlier in this
    // file for the live queue, so a whole-file index comparison is meaningless.
    const src = read('supabase/functions/admin-ops/index.ts')
    const start = src.indexOf("case 'recover_sms'")
    if (start < 0) return false
    const block = src.slice(start, src.indexOf("case 'reverse_deposit'", start))
    const insertAt = block.indexOf("from('sms_payments')")
    const creditAt = block.indexOf("runRpc('release_sms_payment'")
    return insertAt > 0 && creditAt > 0 && insertAt < creditAt
  })())
check('a recovery refuses to invent an amount',
  /if \(!parsed\.amountUgx \|\| parsed\.amountUgx <= 0\)/.test(read('supabase/functions/admin-ops/index.ts')))
check('a recovery needs a reason long enough to be evidence',
  /note\.length < 8/.test(read('supabase/functions/admin-ops/index.ts')))
check('the recovery screen reads before it credits',
  /Read the message/.test(read('src/pages/AdminSms.tsx')) &&
  /claimable === 'yes'/.test(read('src/pages/AdminSms.tsx')))
check('a duplicate transaction id is reported as a conflict, not a crash',
  /23505/.test(read('supabase/functions/admin-ops/index.ts')))

check('the app shows which build is installed',
  /BuildConfig\.BUILD_STAMP/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelayActivity.java')) &&
  /FB_BUILD_STAMP/.test(read('.github/workflows/android-relay.yml')))
check('a network fault is diagnosed without sending a message',
  /static void reachability/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelaySender.java')))
check('the test button waits for the answer instead of guessing a delay',
  /watchForResult/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelayActivity.java')))
check('a 404 tells the operator the URL is wrong, not the secret',
  /case 404:/.test(read('android-relay/app/src/main/java/com/floatbet/relay/RelaySender.java')))
check('the ping records nothing',
  /__ping__[\s\S]{0,400}nothing was recorded/.test(read('supabase/functions/sms-relay/index.ts')))

check('a name alone is never enough to credit',
  /matched by name only — a name is not proof/.test(sql38))

check('the console reaches it through admin-ops, where the admin is checked',
  /op === 'deposits'/.test(read('supabase/functions/admin-ops/index.ts')) &&
  /credit_deposit/.test(read('supabase/functions/admin-ops/index.ts')))

// ------------------------------- the cashout gates the owner asked for ----
// Comments in this migration name the gates it removed, so strip them before
// asserting on the code.
const sql17 = read('supabase/migrations/0017_cashout_gates.sql')
  .split('\n').map((l) => l.replace(/--.*$/, '')).join('\n')
check('no 7-day account-age gate remains', !/86400|v_age_days/.test(sql17))
check('no phone-verification gate remains', !/phone_verified/.test(sql17))
check('the 18+ gate is kept (not part of the request)', /age_confirmed/.test(sql17))
check('the minimum and the balance lock survive',
  /minimum cashout is 1,000 UGX/.test(sql17) && /for update/.test(sql17))
check('the cashout page no longer asks for phone verification',
  !/Verify your phone number in Settings/.test(read('src/pages/Cashout.tsx')))

// ------------------------------- an outage reads as an outage, not a bug ---
/*
 * The old rail refused whitelisted endpoints from an unlisted IP, and we called
 * every 403 "rejected our API token" — so the operator's obvious move was to
 * rotate a perfectly good token, which could never have fixed it.
 *
 * DGateway has no IP whitelist: a payout fails because a VENDOR LINE is down
 * (503 PROVIDER_LINE_DOWN) or because the WALLET is empty (INSUFFICIENT_BALANCE).
 * Those two have opposite fixes — try the other network, versus top up the float —
 * so they must not read the same either.
 */
{
  const realFetch = globalThis.fetch
  const stub = (status: number, body: unknown) => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })) as any
  }
  const restore = withEnv({ DGATEWAY_API_KEY: 'dgw_live_abc', DGATEWAY_WEBHOOK_SECRET: 'shh' })
  try {
    const { dgwDisbursePayment, DgwError } = await import('../supabase/functions/_shared/dgateway.ts')

    stub(503, { error: { code: 'PROVIDER_LINE_DOWN', message: 'MTN line is temporarily unavailable' } })
    let err: any = null
    try { await dgwDisbursePayment({ amount: 1000, currency: 'UGX', phone: '0758443666' }) }
    catch (e) { err = e }
    check('a down vendor line becomes PROVIDER_LINE_DOWN',
      err instanceof DgwError && err.code === 'PROVIDER_LINE_DOWN', `(${err?.code})`)
    check('and it does not blame the API key',
      !/rejected our API token/i.test(err?.message ?? ''))

    stub(400, { error: { code: 'INSUFFICIENT_BALANCE', message: 'Wallet balance is too low' } })
    err = null
    try { await dgwDisbursePayment({ amount: 1000, currency: 'UGX', phone: '0758443666' }) }
    catch (e) { err = e }
    check('an empty wallet is its own code, not a generic 400',
      err instanceof DgwError && err.code === 'INSUFFICIENT_BALANCE', `(${err?.code})`)

    stub(401, { error: { code: 'UNAUTHORIZED', message: 'Invalid API key' } })
    err = null
    try { await dgwDisbursePayment({ amount: 1000, currency: 'UGX', phone: '0758443666' }) }
    catch (e) { err = e }
    check('a 401 is a credential fault', err instanceof DgwError && err.httpStatus === 401, `(${err?.httpStatus})`)

    // A body that is not JSON must not crash the payment path; it becomes a typed
    // error carrying the provider's status, which is what the UI reads.
    globalThis.fetch = (async () => new Response('not json at all', { status: 502 })) as any
    err = null
    try { await dgwDisbursePayment({ amount: 1000, currency: 'UGX', phone: '0758443666' }) }
    catch (e) { err = e }
    check('a non-JSON error body still becomes a DgwError',
      err instanceof DgwError && err.httpStatus === 502, `(${err?.httpStatus})`)
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
}

// ------------------------------- every call is bounded and authenticated ---
{
  const dgw = read('supabase/functions/_shared/dgateway.ts')
  check('the provider call has a timeout', /TIMEOUT_MS\s*=\s*30_000/.test(dgw))
  check('the timeout is applied with an AbortController and cleared',
    /new AbortController\(\)/.test(dgw) && /clearTimeout\(timer\)/.test(dgw))
  check('the key travels in the X-Api-Key header', /X-Api-Key/.test(dgw))
  check('the key is never put in a URL query', !/[?&]api_?key=/i.test(dgw))
  check('the key is read server-side only and never through a VITE_ var',
    !/import\.meta\.env|VITE_DGATEWAY/i.test(dgw))
}

// ------------------------------- the credit path names a user, explicitly ----
/*
 * The bug this guards against: the webhook credited through `apply_store_topup`,
 * which has NO user parameter and resolves the wallet only by matching an email.
 * With a null email it returned {credited:false} and the handler marked the order
 * completed anyway. Money in, balance unmoved, nothing on screen.
 */
{
  const dgw = read('supabase/functions/webhooks-dgateway/index.ts')
  check('the top-up credit names the user the order belongs to',
    /apply_store_topup_by_user/.test(dgw) && /p_user: order\.user_id/.test(dgw))
  check('it does not fall back to the email-matching function',
    !/rpc\('apply_store_topup'/.test(dgw))
  check('it sends the order amount for the database to check',
    /p_expected_amount: order\.amount/.test(dgw))
  // The refusal is the point: a false `credited` must not become a completed order.
  check('a refused credit is not reported as completed',
    /if \(!result\.credited\)/.test(dgw))
  check('and the order is not marked completed on a refusal',
    /ok: false,[\s\S]{0,80}credit refused/.test(dgw))
}

// ------------------------------- one currency, no peg, no factor ------------
/*
 * Every historical money bug in this project came from a multiplier. The peg moved
 * from 10 to 100 PX per UGX and one function kept multiplying by 10, shorting every
 * top-up. PX is now gone and a balance is simply shillings.
 */
{
  const sql = read('supabase/migrations/0039_dgateway_credit_by_user.sql')
    .split('\n').map((l) => l.replace(/--.*$/, '')).join('\n')
  check('the credit adds the amount, it does not scale it',
    /v_after := v_after \+ p_amount;/.test(sql))
  check('and the ledger delta is the amount itself',
    /delta_px, balance_after, ref, meta\)\s*\n\s*values \(p_user, 'adjustment', p_amount/.test(sql))
  check('no PX factor survives anywhere in the credit path',
    !/p_amount \* \d/.test(sql) && !/\* 10\b/.test(sql))
  check('the currency rule is stated where the money moves',
    /ONE currency/.test(read('supabase/migrations/0039_dgateway_credit_by_user.sql')))
}

// ------------------------------- the health screen can see a payout failure --
// The wallet probe exists so an operator does not have to find out from a player.
{
  const admin = read('supabase/functions/admin-ops/index.ts')
  check('the health screen probes the payout path, not just deposits',
    /walletBalance\(\)/.test(admin) && /key: 'payouts'/.test(admin))
  check('and it names the code the payout path will actually fail with',
    /INSUFFICIENT_BALANCE/.test(admin))
  check('it says deposits are unaffected, because they are',
    /Deposits still work/.test(admin))
  check('a balance that cannot be read is a warn, not a false ok',
    /state: 'warn'/.test(admin))
}

// ------------------------------- a refused payout must not keep the money ---
// request_cashout moves the amount out of the balance into a hold BEFORE the
// provider is asked. If the provider then refuses, nothing gave it back: the
// cashout sat at `requested` forever and the player was short with no
// explanation. This is what an un-whitelisted IP did in production.
{
  const cashout = read('src/pages/Cashout.tsx')
  check('a failed payout releases the hold it created',
    /cancel_cashout/.test(cashout) && /held/.test(cashout))
  check('the player is told the balance was restored',
    /balance has been restored/.test(cashout))

  const sql18 = read('supabase/migrations/0018_cancel_cashout.sql')
    .split('\n').map((l: string) => l.replace(/--.*$/, '')).join('\n')
  check('cancel_cashout refunds through settle_cashout, not a second money path',
    /perform settle_cashout\(/.test(sql18))
  check('it is limited to the caller\'s own cashout',
    /v_co\.user_id <> v_uid/.test(sql18))
  check('it cannot cancel a payout the provider already accepted',
    /v_co\.status <> 'requested'/.test(sql18))
  check('it is not callable by anon', /revoke all on function public\.cancel_cashout\(uuid\) from anon/.test(sql18))
}

// --------------------------- a refresh must not erase a player's win --------
// The sync effect adopted wallets.balance_px unconditionally. The arcade settles
// in the browser and writes the result nowhere, so on the next wallet refresh
// the displayed balance snapped back to the server figure: "when a player
// refreshes his session, the balance displayed is the balance from the
// beginning of the session."
{
  const store = read('src/lib/store.tsx')
  check('the sync effect keeps unsent gameplay on top of the server figure',
    /unsent/.test(store) && /serverBaselineRef/.test(store))
  check('it does not overwrite the balance when the server has not moved',
    /server === prevServer\) \{\s*\n\s*\/\/ Server has not moved/.test(store))
  check('a deposit still shows immediately, which is the original bug',
    /serverBaselineRef\.current = server/.test(store))
  check('the wallet tells the player which part is not withdrawable',
    /unsentCredit/.test(read('src/components/Modals.tsx')) &&
    /not\s+withdrawable yet/i.test(read('src/components/Modals.tsx')))
}

// --------------------------- no player can settle their own round ----------
// settle_round(p_multiplier) credits floor(wager * multiplier) and takes the
// multiplier from the caller. It was granted to `authenticated`, so any player
// could call it from a console: place_bet(100) then settle_round(100, 100000)
// turns UGX 100 into UGX 10,000,000, which then withdraws normally. This is the
// same defect class as the wallet printer, except reachable by anyone with an
// account rather than only through our own UI.
{
  const sql19 = read('supabase/migrations/0019_disable_client_settle.sql')
    .split('\n').map((l: string) => l.replace(/--.*$/, '')).join('\n')
  check('settle_round is revoked from authenticated',
    /revoke all on function public\.settle_round\([^)]*\) from authenticated/.test(sql19))
  check('place_bet is revoked from authenticated',
    /revoke all on function public\.place_bet\([^)]*\) from authenticated/.test(sql19))
  check('service_role keeps them, since it cannot be reached from a browser',
    /grant execute on function public\.settle_round/.test(sql19))

  // Nothing in the app calls them, so revoking removes no working feature.
  const clientFiles = ['src/lib/store.tsx', 'src/lib/sportsbook.ts', 'src/pages/Sportsbook.tsx']
  check('no client code calls the removed round functions',
    clientFiles.every((f) => !/rpc\(\s*['"](place_bet|settle_round)['"]/.test(read(f))))

  // The games still cannot reach the database: the arcade settles locally, which
  // is the whole reason the balance above is not the server's.
  check('the arcade settles locally rather than through the database',
    /balance: Math\.round\(s\.balance \+ payout\)/.test(read('src/lib/store.tsx')))
}

// ------------------------------------------------------- the env is honest --
const env = read('.env.example')
check('the env template no longer documents the retired gateway',
  !/ZENGAPAY_(API|WEBHOOK|PROXY)/i.test(env))
const wanted = ['DGATEWAY_API_KEY', 'DGATEWAY_WEBHOOK_SECRET', 'DGATEWAY_WEBHOOK_URL', 'APP_URL', 'ODDS_API_KEY']
check('the env template names them', wanted.every((k) => env.includes(k)))
check('APP_URL is the domain players actually use', /^APP_URL=https:\/\/floatbet\.space$/m.test(env))
check('the env template says the webhook secret is required', /REQUIRED/i.test(env))
// The secret is auto-generated per app. An invented one makes every delivery fail
// its HMAC check, so every deposit is taken and never credited.
check('the env template forbids inventing the webhook secret',
  /DO NOT INVENT THIS VALUE/i.test(env))
check('the env template says the key prefix decides the mode',
  /dgw_live_.*dgw_test_|PREFIX decides the mode/s.test(env))
// The hard rule, asserted against the template itself: a server secret must never
// be documented with a VITE_ name, which is what embeds it in the public bundle.
check('no server secret is ever given a VITE_ name',
  !/VITE_(DGATEWAY_API_KEY|DGATEWAY_WEBHOOK_SECRET|SUPABASE_SERVICE_ROLE_KEY)/.test(env))

// ------------------------------------------------------ the webhook is wired --
const live = read('docs/GO-LIVE.md')
check('the runbook points the webhook at the edge function, not the dead Vercel path',
  /functions\/v1\/webhooks-dgateway/.test(live))
check('the runbook no longer sends anyone to the retired gateway', !/ZENGAPAY_API_TOKEN/.test(live))
// The runbook's env table is what an operator copies. If it still names the old
// host, APP_URL gets set to a domain that is not the one players use, and a paid
// checkout returns them to a site that does not exist.
check('the runbook no longer sets APP_URL to the retired host',
  !/\|\s*`APP_URL`\s*\|[^|]*shoppa-sigma/.test(live))

console.log(fail ? `\n${fail} FAILED` : '\npayments: the config, the health screen and the success page all agree')
process.exit(fail ? 1 : 0)
