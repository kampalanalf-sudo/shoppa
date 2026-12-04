// src/components/StoreClaim.tsx
//
// Pay through the DGateway store link, then claim it.
//
// WHY THIS EXISTS
//
// The API rail posts a USSD prompt straight to the player's phone and credits the
// balance the moment DGateway confirms. The store link is a hosted page for humans:
// it takes a name and a card or mobile-money number, and it reports nothing back to
// this app. We never made an API call, so there is no callback — the payment is
// invisible to our webhook.
//
// So the player pays on that page and comes back with a reference, and this screen
// is where they hand it over.
//
// WHAT THIS SCREEN MUST NEVER DO
//
//   * Take the amount on trust. The amount is fixed here, before the player leaves
//     for the store, and the server refuses the claim if the provider settled
//     anything else. A UGX 1 payment cannot become a UGX 5,000 top-up.
//   * Credit a wallet that is not the signed-in player's. The server resolves the
//     wallet from the order's owner, not from the request.
//   * Show "Loading…" while the player waits on a prompt. The store page handles
//     its own prompts; here the only real wait is the claim itself, which is one
//     request and is quick.
import { useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api'
import { sfx } from '../lib/sound'
import { money } from '../lib/format'

type Props = {
  /** The store link the operator created in the DGateway console. */
  link: string
  /** Called after a successful credit so the wallet can refresh. */
  onCredited: () => void
}

const PRESETS = [5000, 10_000, 20_000, 50_000, 100_000]
const MIN = 500
const MAX = 5_000_000

type ClaimResponse = {
  ok?: boolean
  credited?: boolean
  replay?: boolean
  balance?: number | null
  message?: string
  error?: string
  code?: string
  status?: string
  paid?: number
  expected?: number
}

export function StoreClaim({ link, onCredited }: Props) {
  const [amount, setAmount] = useState(10_000)
  const [reference, setReference] = useState('')
  const [stage, setStage] = useState<'choose' | 'paid' | 'done'>('choose')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [credited, setCredited] = useState<number | null>(null)

  /*
   * A stable order id for this attempt.
   *
   * It travels with the claim so the amount is fixed server-side against a row
   * that already exists. Re-rolling it on every render would let a player pick a
   * fresh amount midway through; it is derived from the amount they chose and the
   * moment they chose it, so changing the amount genuinely starts a new order.
   */
  const [orderSeed, setOrderSeed] = useState(() => Date.now().toString(36).toUpperCase())
  const orderId = useMemo(() => `STORE-${orderSeed}`, [orderSeed])

  useEffect(() => {
    // Changing the amount is a new order. It cannot be changed after paying.
    setOrderSeed(Date.now().toString(36).toUpperCase())
    setStage('choose')
    setCredited(null)
    setNote(null)
  }, [amount])

  const openStore = () => {
    setError(null)
    if (!Number.isInteger(amount) || amount < MIN || amount > MAX) {
      setError(`Enter a whole amount between ${money(MIN)} and ${money(MAX)} UGX.`)
      return
    }
    sfx.click()
    // A new tab: the store page is a full checkout and must not replace the casino.
    window.open(link, '_blank', 'noopener,noreferrer')
    setStage('paid')
  }

  const claim = async () => {
    setError(null)
    setNote(null)
    const ref = reference.trim()
    if (ref.length < 4) {
      setError('Paste the reference from your receipt. It looks like dgw_… or a long code.')
      return
    }
    setBusy(true)
    try {
      const res = await api<ClaimResponse>('/api/claim-store', {
        method: 'POST',
        body: { reference: ref, orderId, amount, currency: 'UGX' },
      })

      if (res.credited || res.replay) {
        sfx.bigwin()
        setCredited(res.credited ? (res.paid ?? amount) : null)
        setStage('done')
        setNote(res.message ?? 'Added to your balance.')
        onCredited()
        return
      }

      if (res.status === 'pending') {
        setNote(res.message ?? 'That payment has not landed yet. Wait a minute and try again.')
        return
      }

      setError(res.error ?? 'Could not credit that payment.')
    } catch (e) {
      /*
       * A refusal that names the amount is the one worth surfacing exactly: the
       * player paid, the money is real, and it is the wrong size for this order.
       * Telling them "something went wrong" would send the money to a support queue
       * with no context.
       */
      setError((e as Error).message || 'Could not credit that payment. Try again in a moment.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2.5">
        <p className="text-[12.5px] font-semibold text-white">Pay by card or mobile money</p>
        <p className="mt-0.5 text-[10.5px] leading-relaxed text-slate-400">
          Opens DGateway's secure page in a new tab. Pay any amount you like there, then
          come back here and paste the reference from your receipt.
        </p>
      </div>

      {/* ------------------------------------------------------- amount --- */}
      {stage === 'choose' && (
        <div>
          <p className="label">Amount you intend to pay (UGX)</p>
          <div className="mb-1.5 grid grid-cols-5 gap-1">
            {PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => { setAmount(p); sfx.click() }}
                className={`num rounded-lg border py-1.5 text-[10.5px] font-bold transition ${
                  amount === p
                    ? 'border-neon-lime bg-neon-lime/15 text-neon-lime'
                    : 'border-white/10 bg-white/[0.02] text-slate-400'
                }`}
              >
                {money(p)}
              </button>
            ))}
          </div>
          <input
            className="input num mt-1 w-full"
            inputMode="numeric"
            value={amount}
            onChange={(e) => setAmount(Math.max(0, Math.floor(Number(e.target.value.replace(/\D/g, '')) || 0)))}
          />
          {/*
            Stated plainly, because it is the rule the server enforces: the figure
            below must match what actually settles or nothing is credited.
          */}
          <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
            Pay <span className="num font-bold text-slate-300">exactly {money(amount)} UGX</span> on the
            store page. A payment for any other amount will not be credited automatically.
          </p>
          <button
            type="button"
            onClick={openStore}
            className="btn-primary mt-2 w-full !py-2.5"
          >
            Open the payment page
          </button>
        </div>
      )}

      {/* ------------------------------------------------------ reference --- */}
      {(stage === 'paid' || stage === 'choose') && (
        <div className={stage === 'choose' ? 'opacity-60' : ''}>
          <p className="label">Reference from your receipt</p>
          <input
            className="input w-full font-mono text-[12px]"
            placeholder="dgw_…"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            disabled={stage === 'choose'}
          />
          <button
            type="button"
            onClick={claim}
            disabled={busy || stage === 'choose'}
            className="btn-primary mt-2 w-full !py-2.5 disabled:opacity-50"
          >
            {busy ? 'Checking with DGateway…' : 'I have paid — credit my balance'}
          </button>
          <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
            We ask DGateway what actually settled before anything is credited. If the
            payment is still pending, wait a minute and press the button again — nothing
            is lost, and a paid reference can only be credited once.
          </p>
        </div>
      )}

      {/* ---------------------------------------------------------- done --- */}
      {stage === 'done' && (
        <div className="rounded-lg border border-neon-lime/30 bg-neon-lime/[0.07] px-3 py-2.5">
          <p className="text-[12.5px] font-bold text-neon-lime">
            {credited ? `${money(credited)} UGX added to your balance` : 'Already credited'}
          </p>
          <p className="mt-0.5 text-[10.5px] text-slate-400">{note}</p>
        </div>
      )}

      {note && stage !== 'done' && (
        <p className="rounded-lg border border-amber-400/30 bg-amber-400/[0.07] px-3 py-2 text-[11px] text-amber-200">
          {note}
        </p>
      )}
      {error && (
        <p className="rounded-lg border border-rose-500/30 bg-rose-500/[0.07] px-3 py-2 text-[11px] text-rose-200">
          {error}
        </p>
      )}
    </div>
  )
}
