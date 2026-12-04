// supabase/functions/_shared/mtn-sms.ts
//
// Reading a mobile-money confirmation SMS.
//
// THE ONLY EVIDENCE
//
// When a player pays the merchant code, the confirmation arrives as a text
// message on a phone in the shop. There is no callback, no signature from MTN,
// no webhook. That message is the entire proof a payment happened, so the parser
// is the most consequential piece of string handling in the codebase.
//
// TWO FAILURES, AND THEY ARE NOT EQUAL
//
//   Reading a message as MORE than it is  — crediting 500,000 for "UGX 5,000"
//     — is real money out of the business and into someone's balance.
//   Reading it as LESS  — refusing a genuine 50,000 — is a support ticket and a
//     delayed credit, recoverable by a human.
//
// Every decision below leans towards the second. When a message is ambiguous the
// parser returns nothing and the row lands in the admin queue with its raw text,
// where a person can read the actual wording. A parser that guesses is worse than
// one that declines, because the guess is silent and the decline is not.
//
// WHAT IS DELIBERATELY STRICT
//
//   * The amount must be a whole number of shillings. "5,000.00" is accepted as
//     5,000; "5.500" is refused rather than read as 5,500 or 5.5 — that is a
//     decimal shift, and it is the classic way an amount parser pays ten times
//     too much.
//   * A number must look like a Ugandan mobile number. An account number, a
//     float balance, or the merchant code itself would otherwise be picked up as
//     a payer.
//   * The merchant code must NOT be mistaken for a payer. It is a long numeric
//     string in the middle of the message and it is the most likely false match.
//   * Nothing here decides whether to CREDIT. It extracts; the database decides.

export type ParsedSms = {
  /** The amount in whole shillings, or null when none could be read safely. */
  amountUgx: number | null
  /** The payer's number, normalised to 256XXXXXXXXX, or null. */
  payerPhone: string | null
  /**
   * The payer's NAME as MTN writes it, e.g. "ALFRED IDUSSO".
   *
   * This is the only identity a merchant-till confirmation carries. It is NOT a
   * key — names repeat and anyone can set their display name to anything — but it
   * is what a person uses to resolve a queued payment, and matching it is what
   * lets an unmatched-by-number payment skip the queue at all.
   */
  payerName: string | null
  /** MTN's transaction id if the message carries one. */
  reference: string | null
  /** Why an amount or number is missing, in words for the admin queue. */
  problem: string | null
  /** Which words matched, so a dry-run screen can show its working. */
  evidence: string[]
}

/**
 * Normalise to 256XXXXXXXXX.
 *
 * Kept byte-for-byte in step with `public.normalise_phone()` in 0038. If these
 * two disagree, a message parses here and then matches nobody in the database,
 * which looks to everyone involved like "the SMS does not work".
 */
export function normalisePhone(raw: string): string | null {
  const digits = (raw || '').replace(/[^0-9]/g, '')
  if (!digits) return null
  let v = digits
  if (v.length > 12 && v.startsWith('256')) v = v.slice(0, 12)
  if (v.length === 13 && v.startsWith('0256')) v = v.slice(1)
  if (v.startsWith('256')) return v
  if (v.startsWith('0') && v.length === 10) return `256${v.slice(1)}`
  if (v.length === 9) return `256${v}`
  return v
}

/**
 * The last nine digits — the subscriber part.
 *
 * Two spellings of one number must compare equal, or a formatting difference
 * splits an identity and a real deposit goes unmatched.
 */
export const phoneKey = (raw: string | null | undefined): string | null => {
  const n = normalisePhone(raw ?? '')
  if (!n) return null
  return n.slice(-9)
}

/**
 * Ugandan mobile numbers: 07X / 03X, optionally with the 256 country code.
 *
 * Separators are allowed and normalised away because MTN writes them with
 * spaces — "0772 445 118" is the commonest form in a message body, and a parser
 * that only matches unspaced digits finds nothing and refuses real deposits.
 *
 * The [37] is load-bearing: it is what stops an amount, a merchant code or a
 * reference from ever being read as a payer.
 */
// 256 7XX YYY ZZZ  /  07XX YYY ZZZ, with or without separators. The groups are
// written so the spaces in "0772 445 118" fall in the right places: a fixed
// 3+4 split does not fit real messages and silently matches nothing.
const INT_PHONE = /\+?256[\s.-]?([37]\d{2})[\s.-]?(\d{3})[\s.-]?(\d{3})\b/g
const LOCAL_PHONE = /(?<![\d])0([37]\d{2})[\s.-]?(\d{3})[\s.-]?(\d{3})(?![\d])/g

/**
 * Every phone number in the text, normalised.
 *
 * These are found FIRST and masked out of the body before amounts are read.
 * Without that, the digits of a phone number are indistinguishable from digits
 * of an amount: "0772 445 118" reads as 772445118, which is a five-hundred-
 * million-shilling deposit invented out of a phone number.
 */
export function extractPhones(text: string, merchantCode?: string): string[] {
  let body = text
  if (merchantCode) body = body.split(merchantCode).join(' ')

  const found = new Set<string>()
  for (const re of [INT_PHONE, LOCAL_PHONE]) {
    re.lastIndex = 0
    for (const m of body.matchAll(re)) {
      const n = normalisePhone(m[0])
      if (n) found.add(n)
    }
  }
  return [...found]
}

/** Replace every phone number with blanks, so its digits cannot be read as money. */
function maskPhones(text: string, merchantCode?: string): string {
  let body = text
  if (merchantCode) body = body.split(merchantCode).join(' ')
  for (const re of [INT_PHONE, LOCAL_PHONE]) {
    re.lastIndex = 0
    body = body.replace(re, ' ')
  }
  return body
}

/**
 * Words that introduce a number which is NOT the payment.
 *
 * "Your balance is UGX 148,200" and "Fee: UGX 500" both carry a currency marker
 * and a plausible amount. They are the reason a message that looks like it has
 * two amounts usually has one payment and one of these.
 */
const NOT_THE_PAYMENT = /\b(balance|bal|available|fee|fees|charge|charges|commission|tax|limit|total\s+balance)\b[^.]*$/i

/**
 * The amounts in a message, as whole shillings.
 *
 * Two rules, and both exist because the naive version was wrong in a way that
 * would have paid out real money:
 *
 *   1. A number must be marked as money — preceded by UGX / Shs / Shillings — or
 *      written with thousands separators. A bare run of digits is NOT an amount:
 *      it is far more often a transaction reference ("MP260214") and reading one
 *      as 260,214 shillings would credit a reference number.
 *
 *   2. A number introduced by "balance", "fee" or "charge" is not the payment.
 *
 * A trailing `.00` is dropped (shillings are whole). Any OTHER decimal is
 * refused outright: `5.5` is not 5,500 or 5, and guessing which is exactly how an
 * amount parser pays ten times too much.
 */
export function extractAmounts(text: string, merchantCode?: string): { values: number[]; refused: string[]; ignored: string[] } {
  const body = maskPhones(text, merchantCode)
  const values: number[] = []
  const refused: string[] = []
  const ignored: string[] = []

  const consider = (raw: string, index: number, groups: string) => {
    const before = body.slice(Math.max(0, index - 40), index)
    // A balance or fee is explicitly labelled and is never the payment.
    if (NOT_THE_PAYMENT.test(before)) {
      ignored.push(`${raw} (labelled ${(before.match(NOT_THE_PAYMENT)?.[1] ?? '').trim()})`)
      return
    }

    if (raw.includes('.')) {
      const [, dec] = raw.split('.')
      if (!/^0*$/.test(dec ?? '')) {
        refused.push(raw)
        return
      }
    }

    const whole = raw.split('.')[0].replace(/[^0-9]/g, '')
    if (!whole) return
    // A grouped number ("20 000", "148,200") is money even unmarked; an ungrouped
    // one must have carried a currency marker to get here at all.
    const n = Number(whole)
    if (!Number.isFinite(n) || n <= 0 || n > 1_000_000_000) return
    void groups
    values.push(n)
  }

  // Marked amounts: UGX 20,000 / Shs 12500 / UGX5,000.00
  const marked = /(?:ugx|shs|shillings)[\s:]*([0-9][0-9,\s]{0,14}(?:\.\d{1,2})?)/gi
  for (const m of body.matchAll(marked)) {
    const at = m.index ?? 0
    const raw = m[1].trim().replace(/\s+$/, '')
    if (/[0-9]/.test(raw)) consider(raw, at, m[0])
  }

  // Grouped but unmarked: 20,000 / 148,200
  const grouped = /(?:^|[^\d.,])(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?)/g
  for (const m of body.matchAll(grouped)) {
    const at = (m.index ?? 0) + (m[0].length - m[1].length)
    consider(m[1], at, m[0])
  }

  return {
    values: [...new Set(values)],
    refused: [...new Set(refused)],
    ignored: [...new Set(ignored)],
  }
}

/**
 * The payer's name, from "You have received UGX 44 from ALFRED IDUSSO at ...".
 *
 * Character class is letters, spaces, apostrophes, hyphens and dots, which covers
 * the names MTN prints. Digits are excluded on purpose so a date or a number can
 * never be swallowed into a name.
 */
export function extractPayerName(text: string): string | null {
  const m = text.match(
    /\bfrom\s+([A-Za-z][A-Za-z' .-]{2,60}?)\s+(?=at\b|on\b|\.|,|\d{4}-\d{2}-\d{2}|$)/i,
  )
  if (!m) return null
  const name = m[1].replace(/\s+/g, ' ').trim()
  // "from 0772..." is a number, not a name; the leading-letter test above already
  // excludes it, but a one-token match like "from X at" is not a name either.
  if (name.length < 3 || !/[A-Za-z]{2}/.test(name)) return null
  return name.toUpperCase()
}

/**
 * MTN transaction ids.
 *
 * They vary by product and by year, so this only claims an id when the message
 * labels it: "Ref", "Transaction ID", "TID", "Financial Transaction Id". A bare
 * long digit run is NOT taken as a reference — that would collide with amounts
 * and with the merchant code, and a wrong reference is a duplicate-credit hole.
 */
export function extractReference(text: string): string | null {
  const labelled = [
    /\b(?:financial\s+transaction\s+id|transaction\s+id|trans(?:action)?\s*id|tid)\s*[:.#-]?\s*([A-Za-z0-9][A-Za-z0-9.]{5,23})/i,
    /\bref(?:erence)?(?:\s*(?:no|number|id))?\s*[:.#-]\s*([A-Za-z0-9][A-Za-z0-9.]{5,23})/i,
  ]
  for (const re of labelled) {
    const m = text.match(re)
    if (m?.[1]) {
      // A reference that is only digits and 8-10 long is more likely a phone
      // number that happened to follow the word "ref" than an id.
      const v = m[1].trim()
      if (/^[0-9]{9,10}$/.test(v)) continue
      return v.replace(/\.+$/, '').toUpperCase()
    }
  }
  return null
}

/**
 * Parse one message.
 *
 * `merchantCode` is passed so it can be excluded from payer candidates. It is
 * not used to decide WHICH amount is the payment: a message contains the amount
 * sent and often the new balance, and picking the wrong one is a factor-of-ten
 * error in either direction.
 *
 * That is why a message with more than one distinct amount is refused rather
 * than guessed at. In practice a merchant confirmation has one; a message with
 * two is either a different message type or two payments, and neither is a thing
 * to auto-credit from.
 */
export function parseMtnSms(text: string, merchantCode?: string): ParsedSms {
  const body = (text || '').replace(/\s+/g, ' ').trim()
  const evidence: string[] = []

  if (!body) {
    return { amountUgx: null, payerPhone: null, payerName: null, reference: null, problem: 'the message was empty', evidence }
  }

  // Money must have arrived. A withdrawal, a reversal, or a balance notice is not
  // a deposit, and crediting one is a gift.
  const inbound =
    /\b(you have received|received|has sent you|sent you|credited|payment received|received payment|payment to|paid to|deposit(?:ed)?)\b/i.test(body) &&
    // The negative list is about MONEY LEAVING or not arriving. "merchant" is not
    // here on purpose: every deposit message contains it.
    !/\b(withdrawn?|reversal|reversed|deducted|debited|failed|declined|not successful|unsuccessful)\b/i.test(body)

  const { values, refused, ignored } = extractAmounts(body, merchantCode)
  const payerName = extractPayerName(body)
  const phones = extractPhones(body, merchantCode)
  const reference = extractReference(body)

  if (refused.length) {
    evidence.push(`refused a decimal amount: ${refused.join(', ')}`)
  }
  if (ignored.length) {
    evidence.push(`not the payment: ${ignored.join(', ')}`)
  }

  if (!inbound) {
    return {
      amountUgx: null,
      payerPhone: null,
      payerName,
      reference,
      problem: 'not a money-received message (withdrawal, reversal or failure)',
      evidence,
    }
  }

  if (values.length === 0) {
    return { amountUgx: null, payerPhone: phones[0] ?? null, payerName, reference, problem: 'no amount could be read', evidence }
  }

  if (values.length > 1) {
    return {
      amountUgx: null,
      payerPhone: phones[0] ?? null,
      payerName,
      reference,
      problem: `more than one amount in the message (${values.join(', ')}) — an admin should read it`,
      evidence,
    }
  }

  const amountUgx = values[0]
  evidence.push(`amount ${amountUgx}`)

  if (phones.length === 0) {
    // No number. For a merchant till that is NORMAL — MTN sends the payer's name
    // instead. A name is a weaker identity, so this is not reported as a problem
    // in itself: the caller decides, and the database refuses to auto-credit it.
    if (payerName) {
      evidence.push(`payer name ${payerName}`)
      return { amountUgx, payerPhone: null, payerName, reference, problem: null, evidence }
    }
    return {
      amountUgx,
      payerPhone: null,
      payerName: null,
      reference,
      problem: 'no payer number or name in the message',
      evidence,
    }
  }

  if (phones.length > 1) {
    // The commonest real cause: the message names the payer AND the recipient.
    // Choosing between them automatically would be a coin toss with a wallet.
    return {
      amountUgx,
      payerPhone: null,
      payerName,
      reference,
      problem: `more than one number in the message (${phones.join(', ')}) — an admin should read it`,
      evidence,
    }
  }

  evidence.push(`payer ${phones[0]}`)

  return { amountUgx, payerPhone: phones[0], payerName, reference, problem: null, evidence }
}
