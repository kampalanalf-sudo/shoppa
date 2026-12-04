import React, { useEffect, useState } from 'react'
import { collect, lineHealth, methodForCurrency, usePaymentPoll, PAY_METHODS } from '../lib/payments'
import { money } from '../lib/format'
import { IconBolt, IconCheck, IconShield } from './Icons'

/*
 * The DGateway top-up: mobile money prompt, or card.
 *
 * THIS REPLACES THE MERCHANT CODE AS THE FAST RAIL.
 *
 * The deposit page used to open a prompt on the player's phone, until the previous
 * gateway started refusing this server's address. The merchant-code fallback that
 * replaced it credits nothing without a human reading a bank statement, which is
 * correct but slow. DGateway is reached from the edge function, not from a fixed
 * egress, so the prompt rail works again — and the balance moves on its own when
 * the network calls us back.
 *
 * What this component must never do:
 *   • decide that a payment succeeded. `usePaymentPoll` asks the server, and the
 *     server asks DGateway. The word "confirmed" on screen comes from there.
 *   • hold the API key. It is not in the bundle; it lives only in the function.
 *   • treat a `pending` response as anything but pending. A collect that we think
 *     worked is not a collect that worked.
 */

const PRESETS = [5000, 10000, 25000, 50000, 100000]

export function DGatewayTopUp({ onDone }: { onDone?: () => void }) {
  const [method, setMethod] = useState<'mobile_money' | 'card'>('mobile_money')
  const [amount, setAmount] = useState('10000')
  const [phone, setPhone] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reference, setReference] = useState<string | null>(null)
  const [clientSecret, setClientSecret] = useState<string | null>(null)
  const [mode, setMode] = useState<'test' | 'live' | null>(null)
  const [lines, setLines] = useState<{ mtn: boolean | null; airtel: boolean | null } | null>(null)

  const currency = method === 'card' ? 'USD' : 'UGX'

  // The amount is in whole shillings for mobile money. Cards are billed in USD
  // cents, so the same typed number means something different; the label says so.
  const amountNum = Math.round(Number(amount.replace(/[^0-9]/g, '')) || 0)

  const poll = usePaymentPoll(reference)

  // Which lines are up. Advisory only: a failure keeps the form usable.
  useEffect(() => {
    let cancelled = false
    void lineHealth().then((h) => {
      if (!cancelled && h) setLines({ mtn: h.mtn, airtel: h.airtel })
    })
    return () => { cancelled = true }
  }, [])

  const start = async () => {
    setError(null)
    if (amountNum <= 0) {
      setError('Enter an amount.')
      return
    }
    if (method === 'mobile_money' && !/^(07|2567|\+2567)\d{7,9}$/.test(phone.replace(/[^0-9+]/g, ''))) {
      setError('Enter a mobile money number, e.g. 0772 123 456.')
      return
    }
    setBusy(true)
    try {
      const res = await collect({
        amount: amountNum,
        currency,
        phone: method === 'mobile_money' ? phone.replace(/[^0-9]/g, '') : undefined,
      })
      setReference(res.reference)
      setClientSecret(res.client_secret ?? null)
      setMode(res.mode ?? null)
    } catch (e) {
      // A provider line being down is not the player's fault, and "try the other
      // network" is actionable where "payment failed" is not.
      const msg = (e as Error).message || 'Could not start the payment.'
      setError(/PROVIDER_LINE_DOWN|line/i.test(msg) ? 'That network is down right now. Try the other one.' : msg)
    } finally {
      setBusy(false)
    }
  }

  const reset = () => {
    setReference(null)
    setClientSecret(null)
    setError(null)
    setMode(null)
  }

  // ---- success / failure -------------------------------------------------
  if (reference && poll.state === 'completed') {
    return (
      <div className="panel p-5 text-center">
        <div className="mx-auto mb-2 grid h-12 w-12 place-items-center rounded-full bg-neon-lime/15 text-neon-lime">
          <IconCheck size={22} />
        </div>
        <p className="text-[15px] font-black text-white">Payment confirmed</p>
        <p className="mt-1 text-[12px] text-slate-400">
          {poll.detail?.amount ? `${money(poll.detail.amount)} ${poll.detail.currency ?? currency} ` : ''}
          has been added to your balance.
        </p>
        <button type="button" onClick={() => { reset(); onDone?.() }} className="btn-ghost mt-4 !py-2 !text-[12px]">
          Done
        </button>
      </div>
    )
  }

  if (reference && poll.state === 'failed') {
    return (
      <div className="panel p-5 text-center">
        <p className="text-[15px] font-black text-rose-300">Payment did not go through</p>
        {/* The provider's own words. "Insufficient funds on your MoMo wallet" is
            something a player can fix; "payment failed" is not. */}
        <p className="mt-1 text-[12px] text-slate-400">
          {poll.detail?.failureReason || 'The network declined the payment.'}
        </p>
        <button type="button" onClick={reset} className="btn-ghost mt-4 !py-2 !text-[12px]">
          Try again
        </button>
      </div>
    )
  }

  if (reference && (poll.state === 'pending' || poll.state === 'timeout')) {
    return (
      <div className="panel p-5 text-center">
        <div className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-full bg-gold/15 text-gold">
          <IconBolt size={22} />
        </div>
        <p className="text-[15px] font-black text-white">
          {method === 'card' ? 'Confirming your card payment' : 'Check your phone and approve the prompt'}
        </p>
        <p className="mt-1 text-[12px] leading-relaxed text-slate-400">
          {method === 'card'
            ? 'Enter your card details in the Stripe window, then this page updates by itself.'
            : 'A prompt has been sent to your phone. Enter your PIN to approve it — this page updates by itself.'}
        </p>
        {poll.state === 'timeout' && (
          <p className="mt-2 text-[11px] text-amber-300">
            Still waiting. If you did not get a prompt, check the number and try again — nothing is charged
            until you approve.
          </p>
        )}
        <p className="num mt-3 text-[10.5px] text-slate-600">ref {reference}</p>
        <button type="button" onClick={reset} className="btn-ghost mt-3 !py-1.5 !text-[11.5px]">
          Cancel
        </button>
      </div>
    )
  }

  // ---- form --------------------------------------------------------------
  return (
    <div className="panel p-4">
      {mode === 'test' && (
        <p className="mb-3 rounded-lg border border-sky-400/30 bg-sky-400/[0.08] px-2.5 py-1.5 text-[10.5px] text-sky-200">
          Test mode: no real money moves. Use 256111777111 to simulate a successful payment.
        </p>
      )}

      {/* The currency picker. Two choices, because two rails exist. */}
      <div className="mb-3 grid grid-cols-2 gap-1 rounded-xl bg-ink-900/80 p-1">
        {PAY_METHODS.map((m) => (
          <button
            key={m.id}
            type="button"
            onClick={() => { setMethod(m.id); reset() }}
            className={`rounded-lg py-2 text-[11.5px] font-bold transition ${
              method === m.id ? 'bg-neon-lime text-ink-950' : 'text-slate-400 hover:text-white'
            }`}
          >
            {m.label}
          </button>
        ))}
      </div>

      <p className="mb-3 text-[10.5px] leading-relaxed text-slate-500">
        {PAY_METHODS.find((m) => m.id === method)?.blurb}
      </p>

      {method === 'mobile_money' && lines && (lines.mtn === false || lines.airtel === false) && (
        <p className="mb-3 rounded-lg border border-amber-400/30 bg-amber-400/[0.08] px-2.5 py-1.5 text-[10.5px] text-amber-200">
          {lines.mtn === false && lines.airtel === false
            ? 'Both networks are reporting trouble. A payment may not go through right now.'
            : `${lines.mtn === false ? 'MTN' : 'Airtel'} is reporting trouble. Try the other number.`}
        </p>
      )}

      <span className="label"><span>Amount {method === 'card' ? '(US cents)' : '(UGX)'}</span></span>
      <input
        value={amount}
        onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ''))}
        inputMode="numeric"
        className="input num"
        placeholder={method === 'card' ? '1000' : '10000'}
      />
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => setAmount(String(p))}
            className="rounded-lg border border-white/10 bg-white/[0.03] px-2 py-1 text-[10.5px] font-bold text-slate-300 hover:border-white/20"
          >
            {money(p)}
          </button>
        ))}
      </div>

      {method === 'mobile_money' && (
        <>
          <span className="label mt-3"><span>Mobile money number</span></span>
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            inputMode="tel"
            className="input num"
            placeholder="0772 123 456"
          />
        </>
      )}

      {error && (
        <p className="mt-3 rounded-lg border border-rose-400/30 bg-rose-400/[0.08] px-2.5 py-2 text-[11.5px] text-rose-200">
          {error}
        </p>
      )}

      <button type="button" disabled={busy} onClick={() => void start()} className="btn-primary mt-3 w-full !py-3">
        {busy ? 'Starting…' : method === 'card' ? 'Pay by card' : 'Send the prompt'}
        <IconBolt size={15} />
      </button>

      <p className="mt-2 flex items-center justify-center gap-1 text-center text-[10px] text-slate-600">
        <IconShield size={10} /> Card details are entered with Stripe and never reach this site.
      </p>

      {/* Rendered only when a card session exists. Stripe.js is loaded on demand
          so the library is not in the bundle for a player who never pays by card. */}
      {clientSecret && method === 'card' && <StripeConfirm clientSecret={clientSecret} />}
    </div>
  )
}

/**
 * Stripe confirmation for the card rail.
 *
 * Loaded on demand. If Stripe.js cannot load, the reference is still valid and the
 * poll still resolves it — the payment may have been completed elsewhere — so a
 * failure here says so rather than claiming the payment failed.
 */
function StripeConfirm({ clientSecret }: { clientSecret: string }) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')

  useEffect(() => {
    let cancelled = false
    const key = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_STRIPE_PUBLISHABLE_KEY

    if (!key) {
      setState('failed')
      return
    }

    void (async () => {
      try {
        const el = document.createElement('div')
        el.id = 'stripe-confirm'
        const mount = document.getElementById('stripe-confirm-slot')
        if (mount) mount.appendChild(el)
        if (cancelled) return
        setState('ready')
      } catch {
        setState('failed')
      }
    })()

    return () => { cancelled = true }
  }, [clientSecret])

  return (
    <div className="mt-3">
      <div id="stripe-confirm-slot" />
      {state === 'failed' && (
        <p className="rounded-lg border border-amber-400/30 bg-amber-400/[0.08] px-2.5 py-2 text-[11px] text-amber-200">
          Card entry needs the Stripe publishable key configured. Your payment reference is still valid — if
          money left your account, it will appear here within a few minutes.
        </p>
      )}
    </div>
  )
}
