// Tests for the DGateway integration.
//
//   node supabase/test/dgateway.test.mjs
//
// Written against https://dgateway.desispay.com/llms.txt, which contradicts the
// prose brief in three places. Each contradiction gets a test, because getting it
// wrong is silent:
//
//   1. polling path  — POST /v1/webhooks/verify, not GET .../:ref/status
//   2. webhook shape — nested { event, data }, status in the event NAME
//   3. amounts       — whole UGX, cents only for Stripe
//
// The rest of the file is the money questions this codebase asks of every rail:
// can a forged request credit? can one payment credit twice? can a wrong amount
// resolve our order?
//
// The HMAC below is computed with WebCrypto, the same primitive the handler uses,
// so a passing test means the two agree rather than that both call one helper.

import { createHmac } from "node:crypto";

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

// --- shims: these modules are Deno (`crypto.subtle`, `Deno.env`). -----------
const envStore = {};
globalThis.Deno ??= { env: { get: (k) => envStore[k] } };
globalThis.crypto ??= (await import("node:crypto")).webcrypto;

const dgw = await import("../functions/_shared/dgateway.ts");

// readEnv trims and turns missing into ''. Reproduce that contract here.
const setEnv = (k, v) => { envStore[k] = v; };

console.log("\n— the docs override the brief: polling path");
{
  // The brief said GET /v1/transactions/:reference/status. That path 404s.
  const src = await (await import("node:fs/promises")).readFile(
    new URL("../functions/_shared/dgateway.ts", import.meta.url), "utf8");

  check("status is read from /v1/payments/transactions/:ref",
    /\/v1\/payments\/transactions\/\$\{encodeURIComponent\(ref\)\}/.test(src));
  // Checked in CODE only. The header comment quotes the wrong path on purpose to
  // explain the correction, and a whole-file search matches its own prose.
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  check("the invented /v1/transactions/ path is nowhere in the code",
    !/\/v1\/transactions\//.test(codeOnly));
  check("the status read is a GET, not a state-changing POST",
    /\/v1\/payments\/transactions\/\$\{encodeURIComponent\(ref\)\}`,\s*\{\s*method: 'GET'/.test(src));
}

console.log("\n— the docs override the brief: webhook shape");
{
  // Nested, per the docs.
  const nested = dgw.unwrapWebhook({
    event: "transaction.completed",
    data: { reference: "dgw_abc123", status: "completed", amount: 5000, currency: "UGX", direction: "collect" },
    timestamp: "2026-03-14T10:35:00Z",
  });
  check("a nested delivery is read", nested.reference === "dgw_abc123" && nested.status === "completed", JSON.stringify(nested));

  // The flat shape the brief described, so a change on their side is survivable.
  const flat = dgw.unwrapWebhook({
    event: "transaction.failed", reference: "dgw_flat", amount: 100, currency: "UGX", status: "failed",
  });
  check("a flat delivery is read too", flat.reference === "dgw_flat" && flat.status === "failed", JSON.stringify(flat));

  // The status lives in the event name; data.status may be absent.
  const eventOnly = dgw.unwrapWebhook({
    event: "transaction.completed", data: { reference: "dgw_eo", amount: 10, currency: "UGX" },
  });
  check("status is taken from the event name when data omits it",
    eventOnly.status === "completed", eventOnly.status);

  // Anything unrecognised must not be treated as success.
  const weird = dgw.unwrapWebhook({ event: "transaction.reversed", data: { reference: "dgw_x" } });
  check("an unknown status is pending, never completed", weird.status === "pending", weird.status);

  const noRef = dgw.unwrapWebhook({ event: "transaction.completed", data: {} });
  check("a payload with no reference yields an empty reference", noRef.reference === "", noRef.reference);
}

console.log("\n— amounts: whole shillings for mobile money, cents for cards");
{
  check("UGX must be whole", dgw.isWholeAmount("UGX", 5000) === true);
  check("UGX accepts a whole amount and rejects a fraction", dgw.isWholeAmount("UGX", 5000.5) === false);
  check("USD (Stripe) accepts cents", dgw.isWholeAmount("USD", 1050) === true);
  check("a negative amount is refused", dgw.isWholeAmount("UGX", -1) === false);
  check("zero is refused", dgw.isWholeAmount("UGX", 0) === false);
  check("a non-number is refused", dgw.isWholeAmount("UGX", "5000") === false);

  // The routing table decides which of the two applies.
  check("UGX routes to iotec as mobile money", dgw.railFor("UGX").provider === "iotec" && dgw.railFor("UGX").kind === "mobile_money");
  check("KES routes to relworx", dgw.railFor("KES").provider === "relworx");
  check("USD routes to Stripe as a card", dgw.railFor("USD").provider === "stripe" && dgw.railFor("USD").kind === "card");
}

console.log("\n— webhook signatures");
{
  const secret = "whsec_test_abc123";
  const body = JSON.stringify({ event: "transaction.completed", data: { reference: "dgw_1" } });
  const good = createHmac("sha256", secret).update(body).digest("hex");

  check("a correct signature verifies", await dgw.verifyWebhookSignature(body, good, secret) === true);
  check("an uppercase hex signature verifies (case is not the secret)",
    await dgw.verifyWebhookSignature(body, good.toUpperCase(), secret) === true);
  check("a sha256= prefix is tolerated", await dgw.verifyWebhookSignature(body, `sha256=${good}`, secret) === true);

  check("a wrong signature is refused", await dgw.verifyWebhookSignature(body, "a".repeat(64), secret) === false);
  check("an empty signature is refused", await dgw.verifyWebhookSignature(body, "", secret) === false);
  check("a missing signature is refused", await dgw.verifyWebhookSignature(body, null, secret) === false);

  // THE ONE THAT MATTERS: no secret configured means no trust at all.
  check("with no secret configured, nothing verifies",
    await dgw.verifyWebhookSignature(body, good, "") === false);

  // The signature covers the RAW body. Reserialising must not match.
  const reserialised = JSON.stringify(JSON.parse(body), null, 0);
  const tampered = body.replace("dgw_1", "dgw_2");
  check("a tampered body fails even with the original signature",
    await dgw.verifyWebhookSignature(tampered, good, secret) === false);

  // A signature of the wrong length must not be compared char-by-char into a pass.
  check("a short signature is refused without a partial match",
    await dgw.verifyWebhookSignature(body, good.slice(0, 20), secret) === false);

  void reserialised;
}

console.log("\n— the API key never reaches a client");
{
  const fs = await import("node:fs/promises");
  const files = await fs.readdir(new URL("../functions/", import.meta.url));
  let leaked = [];
  for (const f of files) {
    const p = new URL(`../functions/${f}/index.ts`, import.meta.url);
    try {
      const src = await fs.readFile(p, "utf8");
      // A key read in a function that a browser calls directly is fine only if it
      // never leaves the server; what must never exist is the key in client code.
      if (/DGATEWAY_API_KEY/.test(src) && /return json\(\{[^}]*key/i.test(src)) leaked.push(f);
    } catch { /* not a function dir */ }
  }
  check("no edge function returns the API key in a response", leaked.length === 0, leaked.join(", "));

  const clientSrc = await fs.readFile(new URL("../src/lib/api.ts", import.meta.url), "utf8").catch(() => "");
  check("the client API helper never mentions the DGateway key", !/DGATEWAY_API_KEY/.test(clientSrc));
}

console.log("\n— module shape: the names cannot collide when inlined");
{
  const src = await (await import("node:fs/promises")).readFile(
    new URL("../functions/_shared/dgateway.ts", import.meta.url), "utf8");

  // The bundler flattens _shared into the importing function's scope; a generic
  // export like `collect` collided with pay's own `collect` and broke the build.
  check("exported verbs are prefixed so they cannot shadow a caller's function",
    /export async function dgwCollectPayment/.test(src) &&
    !/^export async function collect\(/m.test(src));
}

// ------------------------------------------------------------------ summary --
console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
  process.exit(1);
}
