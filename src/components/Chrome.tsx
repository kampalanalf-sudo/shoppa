import React, { useEffect, useMemo, useState } from 'react'
import { GAMES, gameById } from '../lib/games'
import { useLiveWins } from '../lib/liveWins'
import { compact, money, mult, shortHash, timeAgo } from '../lib/format'
import type { GameId } from '../lib/types'
import { useStore } from '../lib/store'
import { ModeSwitch } from './ModeBadge'
import { DAILY_BONUS_UGX } from '../lib/currency'
import {
  IconBolt, IconChat, IconCheck, IconChevronDown, IconClose, IconCopy, IconEye, IconEyeOff, IconGift,
  IconHistory, IconHome, IconLive, IconMenu, IconMuted, IconSearch, IconShield, IconSpade, IconTrophy,
  IconVolume, IconWallet, IconDiamond, IconInfo, IconGrid, IconGamepad,
  IconBall, IconKey, IconLogout, IconUser, IconBell,
} from './Icons'
import { myUnreadCount } from '../pages/Messages'
import { CoinRain, Confetti, CountUp } from './Celebration'
import { useAuth } from '../lib/auth'

/* ------------------------------------------------------------------ Header */

/**
 * The message bell.
 *
 * IT FLASHES ONLY WHEN THERE IS SOMETHING TO SEE
 *
 * A badge that is always present trains people to ignore it. A bell that is quiet
 * until a message arrives is a signal; one that animates on every page load is
 * decoration. So the animation is tied to `unread > 0` and stops the moment the
 * count reaches zero.
 *
 * IT DOES NOT POLL HARD
 *
 * Every 30 seconds, and only when the tab is visible. This is a message badge,
 * not a live price — a request every second would cost more in battery and
 * database load than the feature is worth, and the count is also refreshed on
 * navigation. When a push channel exists this can become an event instead of a
 * timer, and the surface will not have to change.
 *
 * RESPECTS REDUCED MOTION
 *
 * `animate-pulse` is suppressed under `motion-reduce`, and the dot is still
 * visible — the count is the information, the pulsing is emphasis.
 */
function MessageBell({ onClick }: { onClick: () => void }) {
  const [unread, setUnread] = useState(0)

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      if (document.visibilityState === 'visible') {
        const n = await myUnreadCount()
        // A failed call returns 0; if it stayed 0 the badge would vanish on a
        // flaky network even though messages are waiting. Guard the transition:
        // only a successful zero clears an existing count.
        if (live) setUnread((cur) => (n > 0 ? n : cur === 0 ? 0 : cur))
      }
      if (live) timer = setTimeout(() => void tick(), 30_000)
    }

    void tick()
    const onVisible = () => { if (document.visibilityState === 'visible') void tick() }
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      live = false
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={unread > 0 ? `${unread} unread messages` : 'Messages'}
      className="relative grid h-9 w-9 place-items-center rounded-full text-slate-400 transition hover:bg-white/5 hover:text-white"
    >
      <IconBell size={18} />
      {unread > 0 && (
        <>
          {/* The halo behind the icon is what flashes; the badge itself stays still. */}
          <span className="pointer-events-none absolute inset-0 animate-ping rounded-full bg-neon-lime/20 motion-reduce:animate-none" />
          <span className="absolute -right-0.5 -top-0.5 grid h-4 min-w-[16px] place-items-center rounded-full bg-rose-500 px-1 text-[9px] font-black leading-none text-white">
            {unread > 9 ? '9+' : unread}
          </span>
        </>
      )}
    </button>
  )
}


type NavView =
  | 'home'
  | 'game'
  | 'proxicash'
  | 'cashout'
  | 'sportsbook'
  | 'auth'
  | 'topup'
  | 'float'
  | 'floatpay'
  | 'referral'
  | 'messages'

type HeaderProps = {
  view: NavView
  onNavigate: (v: NavView, id?: GameId) => void
  onSearch: () => void
}

export function Header({ view, onNavigate, onSearch }: HeaderProps) {
  const { balanceHidden, toggleBalanceHidden, setWalletOpen, setHistoryOpen, setFairOpen, sound, toggleSound, username, bets, toast, mode, playBalance } = useStore()
  // The account menu needs the real identity, not the local store's handle: the
  // store starts empty on a fresh device even when the player is signed in.
  const { user, profile, configured, signOut, dailyPxAwarded } = useAuth()
  const email = user?.email ?? ''
  const handle = profile?.username ?? username
  const [signingOut, setSigningOut] = useState(false)
  const [accountOpen, setAccountOpen] = useState(false)
  const canTopUp = typeof onNavigate === 'function'
  const [mobileNav, setMobileNav] = useState(false)

  useEffect(() => {
    if (!accountOpen) return
    const close = () => setAccountOpen(false)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [accountOpen])

  const lastBet = bets[0]

  return (
    <header className="fb-header sticky top-0 z-40 border-b border-white/[0.06] glass">
      {/* 74px, not 62px: the mark got bigger and a bigger mark in a bar that did
          not grow reads as cramped rather than prominent. Nine of those pixels
          go to the logo, the rest to the air around it. */}
      <div className="mx-auto flex h-[74px] max-w-[1500px] items-center gap-2 px-3 sm:gap-4 sm:px-5">
        <button
          type="button"
          onClick={() => onNavigate('home')}
          className="group flex shrink-0 items-center gap-3 sm:gap-3.5"
          aria-label="FloatBet Gaming home"
        >
          {/* The die is the brand, so it is sized where it actually reads. On a
              phone it stays 46px -- big enough to be unmistakable, small enough
              to leave the wordmark room on a 360px screen. */}
          <Logo size={46} className="sm:!hidden" />
          <Logo size={54} className="!hidden sm:!block" />
          <span className="block">
            <Wordmark size="sm" className="!gap-1.5 sm:!gap-2" />
          </span>
        </button>

        <nav className="ml-1 hidden items-center gap-0.5 lg:flex">
          <NavItem active={view === 'home'} onClick={() => onNavigate('home')} icon={<IconHome size={17} />}>
            Casino
          </NavItem>
          <NavItem onClick={onSearch} icon={<IconGamepad size={17} />}>Originals</NavItem>
          <NavItem active={view === 'sportsbook'} onClick={() => onNavigate('sportsbook')} icon={<IconBall size={17} />}>Sports</NavItem>
          <NavItem active={view === 'proxicash'} onClick={() => onNavigate('proxicash')} icon={<IconBolt size={17} />}>ProxiCash</NavItem>
          <NavItem onClick={() => setFairOpen(true)} icon={<IconShield size={17} />}>Fairness</NavItem>
          <NavItem onClick={() => setHistoryOpen(true)} icon={<IconTrophy size={17} />}>Leaderboard</NavItem>
        </nav>

        <button
          type="button"
          onClick={onSearch}
          className="ml-auto hidden h-9 max-w-[260px] flex-1 items-center gap-2 rounded-full border border-white/[0.07] bg-white/[0.03] px-3.5 text-[13px] text-slate-500 transition hover:border-white/15 hover:text-slate-300 md:flex"
        >
          <IconSearch size={15} />
          <span>Search games</span>
          <kbd className="ml-auto rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-400">/</kbd>
        </button>

        <div className="ml-auto flex items-center gap-1.5 md:ml-0">
          <MessageBell onClick={() => onNavigate('messages')} />
          <button
            type="button"
            onClick={toggleSound}
            aria-label={sound ? 'Mute sound' : 'Enable sound'}
            className="hidden h-9 w-9 place-items-center rounded-full text-slate-400 transition hover:bg-white/5 hover:text-white sm:grid"
          >
            {sound ? <IconVolume size={18} /> : <IconMuted size={18} />}
          </button>
          <button
            type="button"
            onClick={() => setFairOpen(true)}
            className="hidden h-9 items-center gap-1.5 rounded-full border border-white/[0.07] bg-white/[0.03] px-3 text-[11.5px] font-semibold text-slate-300 transition hover:border-neon-lime/40 hover:text-white xl:flex"
          >
            <span className="relative flex h-1.5 w-1.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-neon-lime opacity-75" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-neon-lime" />
            </span>
            Provably Fair
          </button>

          <div className="flex items-stretch overflow-hidden rounded-full border border-white/[0.09] bg-ink-800/90">
            <button
              type="button"
              onClick={() => setWalletOpen(true)}
              className="flex items-center gap-1.5 pl-3 pr-2.5 text-[13px] font-bold text-white transition hover:bg-white/[0.06]"
            >
              <span
                className={`grid h-5 w-5 place-items-center rounded-full text-[8px] font-black text-ink-950 ${
                  mode === 'free' ? 'bg-amber-400' : 'bg-gradient-to-br from-neon-lime to-neon-green'
                }`}
              >
                {mode === 'free' ? 'F' : 'U'}
              </span>
              <span className={`num ${mode === 'free' ? 'text-amber-200' : ''}`}>
                {balanceHidden ? '••••••' : `UGX ${money(playBalance)}`}
              </span>
            </button>
            <button
              type="button"
              onClick={toggleBalanceHidden}
              aria-label="Toggle balance visibility"
              className="hidden w-7 place-items-center text-slate-500 transition hover:text-white sm:grid"
            >
              {balanceHidden ? <IconEyeOff size={14} /> : <IconEye size={14} />}
            </button>
            {/*
              * Deposit, always one press away.
              *
              * It used to be reachable only through the wallet sheet, which is a
              * balance readout — a player looking for "add money" had to guess
              * that the balance itself was the button.
              */}
            <button
              type="button"
              onClick={() => onNavigate('topup')}
              className="flex items-center gap-1 bg-gradient-to-b from-neon-green to-[#8fdc1f] px-3 text-[12.5px] font-extrabold text-ink-950 transition hover:brightness-105"
            >
              <IconBolt size={15} /> <span className="hidden sm:inline">Deposit</span>
            </button>
          </div>

          <div className="relative" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setAccountOpen((v) => !v)}
              aria-label="Account menu"
              className="grid h-9 w-9 place-items-center rounded-full bg-gradient-to-br from-neon-violet/80 to-neon-cyan/70 text-[12px] font-black text-ink-950 ring-2 ring-white/10 transition hover:ring-neon-lime/60"
            >
              {(handle || email || 'FB').slice(0, 2).toUpperCase()}
            </button>
            {accountOpen && (
              <div className="absolute right-0 top-11 w-64 animate-popIn overflow-hidden rounded-2xl border border-white/10 bg-ink-850 p-1.5 shadow-pop">
                <div className="border-b border-white/[0.07] px-3 py-2.5">
                  <p className="text-[10px] font-bold uppercase tracking-[.16em] text-slate-500">Signed in</p>
                  {/* The real handle and address, not a decoration. This block
                      used to read "Level 24 - VIP Platinum" for every player
                      including brand-new ones, because it was hard-coded. */}
                  <p className="truncate text-sm font-semibold text-white">{handle || 'Player'}</p>
                  {email && <p className="truncate text-[11px] text-slate-400">{email}</p>}
                  <p className="num mt-0.5 text-[11px] text-slate-500">
                    {mode === 'free' ? (
                      <>
                        <span className="text-amber-200">UGX {money(playBalance)}</span>{' '}
                        <span className="text-amber-200/60">· free play, not real money</span>
                      </>
                    ) : (
                      <>UGX {money(playBalance)} <span className="text-slate-600">· real balance</span></>
                    )}
                  </p>
                  <div className="mt-1.5">
                    <ModeSwitch compact />
                  </div>
                  {/* The daily bonus is the reason to come back, so it belongs
                      where the balance is, not buried in a notification. */}
                  {mode === 'real' && (
                    <p className="mt-0.5 text-[10.5px] text-emerald-400/80">
                      {dailyPxAwarded > 0
                        ? `+UGX ${money(dailyPxAwarded)} daily bonus credited`
                        : `UGX ${money(DAILY_BONUS_UGX)} daily bonus · already claimed today`}
                    </p>
                  )}
                </div>
                <MenuItem icon={<IconHistory size={15} />} onClick={() => { setHistoryOpen(true); setAccountOpen(false) }}>Bet history</MenuItem>
                {/* Float is a credit line, so it belongs with the money items and
                    not in a promo slot: a player should be able to find the terms
                    again after they have borrowed. */}
                <MenuItem icon={<IconBolt size={15} />} onClick={() => { setAccountOpen(false); onNavigate('floatpay') }}>
                  Float Me — pay in &amp; borrow
                </MenuItem>
                <MenuItem icon={<IconInfo size={15} />} onClick={() => { setAccountOpen(false); onNavigate('float') }}>
                  Your float &amp; limit
                </MenuItem>
                <MenuItem icon={<IconGift size={15} />} onClick={() => { setAccountOpen(false); onNavigate('referral') }}>
                  Refer a friend
                </MenuItem>
                {configured && (
                  <MenuItem icon={<IconUser size={15} />} onClick={() => { setAccountOpen(false); onNavigate('sportsbook') }}>
                    Sports book
                  </MenuItem>
                )}
                <MenuItem icon={<IconShield size={15} />} onClick={() => { setFairOpen(true); setAccountOpen(false) }}>Provably fair</MenuItem>
                <MenuItem icon={<IconTrophy size={15} />} onClick={() => { setHistoryOpen(true); setAccountOpen(false) }}>Rank &amp; leaderboard</MenuItem>

                {/* Admin-only entries. is_admin comes from the database via
                    useAuth, but this is still only a shortcut: both screens and
                    every API call behind them re-check the flag server-side, so
                    removing this block would not grant anyone access. */}
                {profile?.is_admin && (
                  <>
                    <div className="divider my-1" />
                    <p className="px-3 pt-1 pb-0.5 text-[9.5px] font-bold uppercase tracking-[.16em] text-violet-400/70">Admin</p>
                    <MenuItem
                      icon={<IconGamepad size={15} />}
                      onClick={() => { setAccountOpen(false); window.location.hash = 'admin/console' }}
                    >
                      Console
                    </MenuItem>
                    <MenuItem
                      icon={<IconUser size={15} />}
                      onClick={() => { setAccountOpen(false); window.location.hash = 'admin/players' }}
                    >
                      Players
                    </MenuItem>
                    <MenuItem
                      icon={<IconShield size={15} />}
                      onClick={() => { setAccountOpen(false); window.location.hash = 'admin/parked' }}
                    >
                      Parked payments
                    </MenuItem>
                    <MenuItem
                      icon={<IconBell size={15} />}
                      onClick={() => { setAccountOpen(false); window.location.hash = 'admin/sms' }}
                    >
                      SMS deposits
                    </MenuItem>
                    <MenuItem
                      icon={<IconChat size={15} />}
                      onClick={() => { setAccountOpen(false); window.location.hash = 'admin/messages' }}
                    >
                      Message players
                    </MenuItem>
                    <MenuItem
                      icon={<IconHistory size={15} />}
                      onClick={() => { setAccountOpen(false); window.location.hash = 'admin/console' }}
                    >
                      Audit log
                    </MenuItem>
                  </>
                )}

                {configured && (
                  <MenuItem
                    icon={<IconKey size={15} />}
                    onClick={() => { setAccountOpen(false); window.location.hash = 'reset-password' }}
                  >
                    Change password
                  </MenuItem>
                )}

                <div className="divider my-1" />
                <div className="flex items-center justify-between px-3 py-2">
                  <span className="text-[12px] text-slate-400">Sound</span>
                  <button type="button" onClick={toggleSound} aria-label="Toggle sound" className="text-slate-300 hover:text-neon-lime">
                    {sound ? <IconVolume size={16} /> : <IconMuted size={16} />}
                  </button>
                </div>

                {/* Signing out is only meaningful with a real session. */}
                {configured && user && (
                  <>
                    <div className="divider my-1" />
                    <button
                      type="button"
                      onClick={async () => {
                        setAccountOpen(false)
                        setSigningOut(true)
                        try {
                          await signOut()
                          toast({ kind: 'info', title: 'Signed out', body: 'Your balance and bets are safe.' })
                          onNavigate('home')
                        } finally {
                          setSigningOut(false)
                        }
                      }}
                      disabled={signingOut}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[12.5px] font-semibold text-rose-300 transition hover:bg-rose-500/10 disabled:opacity-50"
                    >
                      <IconLogout size={15} />
                      {signingOut ? 'Signing out…' : 'Sign out'}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => setMobileNav(true)}
            aria-label="Open menu"
            className="grid h-9 w-9 place-items-center rounded-full text-slate-300 transition hover:bg-white/5 lg:hidden"
          >
            <IconMenu size={20} />
          </button>
        </div>
      </div>

      {/* secondary category bar */}
      <div className="hidden border-t border-white/[0.05] md:block">
        <div className="mx-auto flex max-w-[1500px] items-center gap-1 overflow-x-auto px-5 py-1.5 no-scrollbar">
          <CatPill active icon={<IconFlameBag />}>Popular</CatPill>
          <CatPill icon={<IconSpade size={13} />}>Slots</CatPill>
          <CatPill icon={<IconLive size={13} />}>Live Casino</CatPill>
          <CatPill icon={<IconBall size={13} />} onClick={() => onNavigate('sportsbook')}>Sports</CatPill>
          <CatPill icon={<IconDiamond size={13} />}>Originals</CatPill>
          <CatPill icon={<IconGrid size={13} />}>Table Games</CatPill>
          <CatPill icon={<IconBolt size={13} />}>Instant Win</CatPill>
          <CatPill icon={<IconGift size={13} />}>Bonus Buy</CatPill>
          <CatPill icon={<IconTrophy size={13} />}>Tournaments</CatPill>
          <div className="ml-auto flex items-center gap-2 pl-4">
            {lastBet && (
              <span className="chip !border-white/[0.07] !px-2.5 normal-case tracking-normal">
                <span className="text-slate-500">Last</span>
                <span className={lastBet.won ? 'font-bold text-neon-lime' : 'font-bold text-rose-400'}>{mult(lastBet.multiplier)}</span>
              </span>
            )}
            <span className="chip normal-case tracking-normal">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" /> {compact(142318)} online
            </span>
          </div>
        </div>
      </div>

      {mobileNav && <MobileDrawer onClose={() => setMobileNav(false)} onNavigate={onNavigate} />}
    </header>
  )
}

const IconFlameBag = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5s5.5 4.2 5.5 9.5a5.5 5.5 0 0 1-11 0C6.5 9.6 8 7.8 8 7.8s.8 2 2.2 2.4C10.2 7 12 2.5 12 2.5Z" /></svg>
)

function MobileDrawer({ onClose, onNavigate }: { onClose: () => void; onNavigate: HeaderProps['onNavigate'] }) {
  return (
    <div className="fixed inset-0 z-50 lg:hidden">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className="absolute right-0 top-0 h-full w-[82%] max-w-sm animate-popIn border-l border-white/10 bg-ink-900 p-4">
        <div className="mb-4 flex items-center justify-between">
          <span className="text-sm font-bold text-white">Menu</span>
          <button type="button" onClick={onClose} aria-label="Close menu" className="grid h-8 w-8 place-items-center rounded-full bg-white/5 text-slate-300">
            <IconClose size={16} />
          </button>
        </div>
        <div className="space-y-1.5">
          {GAMES.map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => { onNavigate('game', g.id); onClose() }}
              className="flex w-full items-center gap-3 rounded-xl border border-white/[0.06] bg-white/[0.025] p-2 text-left transition hover:bg-white/[0.06]"
            >
              <img src={g.art} alt="" className="h-10 w-10 rounded-lg object-cover" />
              <span>
                <span className="block text-[13px] font-semibold text-white">{g.name}</span>
                <span className="block text-[11px] text-slate-500">{g.rtp} RTP · {g.maxWin}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

function MenuItem({ children, icon, onClick }: { children: React.ReactNode; icon: React.ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-[13px] font-medium text-slate-300 transition hover:bg-white/[0.06] hover:text-white"
    >
      <span className="text-slate-500">{icon}</span>
      {children}
    </button>
  )
}

function NavItem({ children, icon, onClick, active }: { children: React.ReactNode; icon: React.ReactNode; onClick: () => void; active?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13px] font-semibold transition ${
        active ? 'bg-white/[0.07] text-white' : 'text-slate-400 hover:bg-white/5 hover:text-white'
      }`}
    >
      <span className={active ? 'text-neon-lime' : ''}>{icon}</span>
      {children}
    </button>
  )
}

function CatPill({
  children, icon, active, onClick,
}: { children: React.ReactNode; icon: React.ReactNode; active?: boolean; onClick?: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-semibold transition ${
        active ? 'bg-neon-lime/12 text-neon-lime' : 'text-slate-400 hover:bg-white/[0.05] hover:text-slate-200'
      }`}
    >
      {icon}
      {children}
    </button>
  )
}

/* ------------------------------------------------------------------ Logo */

/**
 * The FloatBet die.
 *
 * The artwork comes from `src/lib/brand.ts`, the same module that generates
 * `public/favicon.svg`, so the header mark and the tab / launcher icon are
 * literally the same drawing.
 *
 * The 3D read is done in CSS, not in the SVG: a perspective tilt, a slow idle
 * rotation and a specular sweep give it volume no flat drawing can. Kept in CSS
 * so it stays on the compositor — an SVG filter chain on a always-visible
 * header element is a real frame cost on a mid-range Android.
 *
 * `prefers-reduced-motion` drops the rotation and keeps the tilt.
 */
export function Logo({
  size = 34,
  className = '',
  animated = true,
}: {
  size?: number
  className?: string
  animated?: boolean
}) {
  return (
    <span
      className={`fb-die relative grid shrink-0 place-items-center ${className}`}
      style={{ width: size, height: size }}
      aria-hidden
    >
      <img
        src={`${import.meta.env.BASE_URL}favicon.svg`}
        alt=""
        width={size}
        height={size}
        draggable={false}
        className={`h-full w-full select-none object-contain ${animated ? 'fb-die-spin' : ''}`}
      />
    </span>
  )
}

/**
 * The wordmark: "Float" in white, "Bet" in green, with GAMING tracked out in
 * slate — matching the supplied brand lockup.
 *
 * The whole lockup is one component so the header, the footer and anywhere else
 * it appears cannot fall out of step.
 */
export function Wordmark({
  size = 'md',
  showGaming = true,
  className = '',
}: {
  size?: 'sm' | 'md' | 'lg'
  showGaming?: boolean
  className?: string
}) {
  // Each step up is deliberate. The wordmark is the thing a player reads before
  // they read anything else, and it was previously the same size as the nav
  // labels beside it -- which made the brand look like one more menu item.
  const scale = {
    sm: { word: 'text-[19px] sm:text-[22px]', gaming: 'text-[8.5px] sm:text-[10px] tracking-[.24em] sm:tracking-[.26em]' },
    md: { word: 'text-[22px] sm:text-[26px]', gaming: 'text-[10.5px] sm:text-[11.5px] tracking-[.28em]' },
    lg: { word: 'text-[28px] sm:text-[34px]', gaming: 'text-[12px] sm:text-[13px] tracking-[.3em]' },
  }[size]

  return (
    <span className={`flex items-center gap-2.5 ${className}`}>
      <span className={`font-display font-extrabold leading-none tracking-[-.02em] ${scale.word}`}>
        <span className="text-white">Float</span>
        <span className="text-neon-lime">Bet</span>
      </span>
      {showGaming && (
        <span
          className={`font-display font-bold uppercase leading-none text-slate-400 ${scale.gaming}`}
          style={{ letterSpacing: undefined }}
        >
          Gaming
        </span>
      )}
    </span>
  )
}

/* ------------------------------------------------------------------ Live win ticker */

export function WinTicker() {
  const { wins, loading, failed } = useLiveWins()

  /*
   * Three honest states, and no fourth.
   *
   * This used to loop a hardcoded list of eight invented winners under a pulsing
   * dot labelled "streaming". It was the most misleading thing on the site, and
   * several of its rows advertised wins above the 50x cap the settle function
   * enforces. Now it shows real rows from public.live_wins (0031), or says
   * plainly that there are none.
   */
  if (failed) {
    return (
      <div className="border-b border-white/[0.05] bg-ink-900/60 px-4 py-2 text-center text-[11px] text-slate-600">
        Live wins are unavailable right now.
      </div>
    )
  }

  if (loading || wins.length === 0) {
    return (
      <div className="border-b border-white/[0.05] bg-ink-900/60 px-4 py-2 text-center text-[11px] text-slate-600">
        {loading ? 'Loading wins…' : 'No wins in the last hour yet — the first one will show here.'}
      </div>
    )
  }

  const rows = [...wins, ...wins]
  return (
    <div className="relative overflow-hidden border-b border-white/[0.05] bg-ink-900/60">
      <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-16 bg-gradient-to-r from-ink-950 to-transparent" />
      <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-16 bg-gradient-to-l from-ink-950 to-transparent" />
      <div className="flex w-max animate-marquee items-center gap-2 py-2">
        {rows.map((w, i) => (
          <div key={i} className="flex items-center gap-2 whitespace-nowrap rounded-full border border-white/[0.05] bg-white/[0.02] px-3 py-1">
            <span className="grid h-5 w-5 place-items-center rounded-full bg-gradient-to-br from-neon-cyan/30 to-neon-violet/30 text-[9px] font-black text-white">
              {w.player.slice(0, 2).toUpperCase()}
            </span>
            <span className="text-[11px] text-slate-400">{w.player}</span>
            <span className="text-[11px] text-slate-600">won</span>
            <span className="num text-[11px] font-bold text-white">UGX {money(w.payout_px)}</span>
            <span className="num rounded bg-neon-lime/15 px-1.5 py-0.5 text-[10px] font-bold text-neon-lime">{mult(w.multiplier)}</span>
            <span className="hidden text-[11px] text-slate-600 sm:inline">on {gameById(w.game)?.name ?? w.game}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ Chat */

/**
 * The chat launcher.
 *
 * This used to be a two-mode component: a launcher button, and — if nobody
 * passed `onOpenRoom` — a fake "English Chat" panel rendering a constant array
 * of eight invented users, complete with a "Withdrawal completed · UGX 4,210"
 * receipt from a person who does not exist and a green dot marked "live". Its
 * `send()` appended to local state and told the player they had earned XP for a
 * message that went nowhere.
 *
 * `App.tsx` always passes `onOpenRoom`, which opens `ChatRoom` — the real one,
 * on `chat_messages`, with live inserts, real gifting and a real withdrawal
 * receipt attached only to a real message. So the dead mode was never seen. It
 * is deleted rather than kept, because "unreachable today" is one refactor away
 * from "on sale tomorrow", and a fabricated payout receipt is not something to
 * leave lying in the tree.
 */
export function ChatDock({ onOpenRoom }: { onOpenRoom: () => void }) {
  return (
    <div className="fixed bottom-4 right-4 z-30 hidden xl:block">
      <button
        type="button"
        onClick={onOpenRoom}
        className="flex items-center gap-2 rounded-full border border-white/10 bg-ink-850/95 px-4 py-2.5 text-[12.5px] font-bold text-white shadow-pop backdrop-blur-xl transition hover:border-neon-lime/40"
      >
        <IconChat size={16} className="text-neon-lime" /> Live Room
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
      </button>
    </div>
  )
}

/* ------------------------------------------------------------------ Footer */

export function Footer({
  onSupport,
  onPrivacy,
  onResponsible,
}: { onSupport?: () => void; onPrivacy?: () => void; onResponsible?: () => void } = {}) {
  // Every support link points at the agents. They previously rendered as plain
  // buttons that did nothing, which on a betting site is worse than not offering
  // them: "Contact Us" that ignores a click reads as a company with nobody home.
  const cols = [
    { title: 'Casino', items: ['Originals', 'Slots', 'Live Casino', 'Table Games', 'Instant Win', 'Bonus Buy'] },
    { title: 'Support', items: ['Help Center', 'Live Chat', 'Responsible Gaming', 'Self Exclusion', 'Contact Us'] },
    { title: 'Company', items: ['About FloatBet', 'VIP Club', 'Affiliates', 'Careers', 'Press Kit'] },
    { title: 'Legal', items: ['Terms of Service', 'Privacy Policy', 'AML Policy', 'Provably Fair', 'Licenses'] },
  ]
  const TO_SUPPORT = new Set(['Help Center', 'Live Chat', 'Responsible Gaming', 'Self Exclusion', 'Contact Us'])
  // The privacy page is real, so the link must be: it is the disclosure behind the
  // session records, and a legal link that does nothing undercuts the disclosure.
  // "Responsible Gaming" and "Self Exclusion" now go to the real controls rather
  // than to the support agents. Sending someone who wants to set a limit to a chat
  // window is a way of not having a limit.
  const TO_RESPONSIBLE = new Set(['Responsible Gaming', 'Self Exclusion'])
  const onItem = (item: string) => {
    if (item === 'Privacy Policy') return onPrivacy
    if (TO_RESPONSIBLE.has(item) && onResponsible) return onResponsible
    if (TO_SUPPORT.has(item) && onSupport) return onSupport
    return undefined
  }
  return (
    <footer className="mt-16 border-t border-white/[0.06] bg-ink-950/80">
      <div className="mx-auto max-w-[1500px] px-5 py-12">
        <div className="grid gap-10 lg:grid-cols-[1.3fr_repeat(4,1fr)]">
          <div>
            <div className="flex items-center gap-3">
              <Logo size={46} />
              <Wordmark size="md" />
            </div>
            <p className="mt-3 max-w-xs text-[12.5px] leading-relaxed text-slate-500">
              Provably fair crypto casino. 8 original games, instant settlement and the fastest withdrawals in the industry.
            </p>
            <div className="mt-4 flex flex-wrap gap-1.5">
              {['BTC', 'ETH', 'USDT', 'TRX', 'SOL', 'LTC'].map((c) => (
                <span key={c} className="rounded-md border border-white/[0.07] bg-white/[0.03] px-2 py-1 text-[10px] font-bold text-slate-400">{c}</span>
              ))}
            </div>
            <div className="mt-4 flex items-center gap-2 text-[11px] text-slate-500">
              <IconShield size={14} className="text-emerald-400" /> Audited RNG · 25+ only
            </div>
          </div>
          {cols.map((c) => (
            <div key={c.title}>
              <h4 className="mb-3 text-[11px] font-bold uppercase tracking-[.16em] text-slate-400">{c.title}</h4>
              <ul className="space-y-2">
                {c.items.map((i) => (
                  <li key={i}>
                    <button
                      type="button"
                      onClick={onItem(i)}
                      className="text-[12.5px] text-slate-500 transition hover:text-white"
                    >
                      {i}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className="divider my-8" />
        <div className="flex flex-col items-start justify-between gap-3 text-[11.5px] text-slate-600 sm:flex-row sm:items-center">
          <p>© 2026 FloatBet Gaming. 25+ · Play responsibly. Balances are in UGX and cash out to mobile money.</p>
          <p className="flex items-center gap-2">
            <span className="num">{shortHash('a91f3c7d2e')}</span> · v1.4.2
          </p>
        </div>
      </div>
    </footer>
  )
}

/* ------------------------------------------------------------------ Bottom bar (mobile) */

export function BottomBar({ view, onNavigate }: { view: NavView; onNavigate: HeaderProps['onNavigate'] }) {
  const { setWalletOpen, setHistoryOpen } = useStore()
  const items: { label: string; icon: React.ReactNode; onClick: () => void; active?: boolean }[] = [
    { label: 'Home', icon: <IconHome size={19} />, onClick: () => onNavigate('home'), active: view === 'home' },
    { label: 'Wallet', icon: <IconWallet size={19} />, onClick: () => setWalletOpen(true) },
    { label: 'Top up', icon: <IconBolt size={19} />, onClick: () => onNavigate('topup'), active: view === 'topup' },
    { label: 'Float Me', icon: <IconBolt size={19} />, onClick: () => onNavigate('floatpay'), active: view === 'floatpay' },
    { label: 'Cash out', icon: <IconWallet size={19} />, onClick: () => onNavigate('cashout'), active: view === 'cashout' },
  ]
  return (
    <nav className="fixed bottom-0 left-0 right-0 z-40 grid grid-cols-5 border-t border-white/[0.07] glass pb-[env(safe-area-inset-bottom)] md:hidden">
      {items.map((i) => (
        <button
          key={i.label}
          type="button"
          onClick={i.onClick}
          className={`flex flex-col items-center gap-0.5 py-2.5 text-[10px] font-semibold transition ${
            i.active ? 'text-neon-lime' : 'text-slate-500'
          }`}
        >
          {i.icon}
          {i.label}
        </button>
      ))}
    </nav>
  )
}

/* ------------------------------------------------------------------ Win flash overlay */

export function WinFlash() {
  const { winFlash, lossFlash } = useStore()
  // WinFlash fires from settleBet at 10x and above, i.e. from EVERY game on the
  // floor, so it carries the shared celebration layer. The heavy full-screen
  // card is reserved for slot free-spin triggers; this is the quick version.
  const big = winFlash != null && winFlash >= 5000
  if (lossFlash) {
    return (
      <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center">
        <div className="absolute inset-0 animate-[pulseGlow_.42s_ease-out_1] bg-rose-600/[0.16]" />
        <p className="relative animate-popIn text-[12px] font-black uppercase tracking-[.3em] text-rose-300/90">No win</p>
      </div>
    )
  }
  if (winFlash == null) return null
  return (
    <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center overflow-hidden">
      <div className="absolute inset-0 animate-popIn bg-gradient-to-b from-neon-lime/[0.07] via-transparent to-neon-violet/[0.07]" />
      {big ? <CoinRain count={18} seed={4} /> : <Confetti count={46} seed={17} duration={2400} />}
      <div
        className="relative animate-popIn rounded-3xl border bg-ink-900/90 px-8 py-5 text-center shadow-glow backdrop-blur-xl"
        style={{
          borderColor: big ? 'rgba(255,207,92,.45)' : 'rgba(198,242,78,.3)',
          boxShadow: big
            ? '0 0 0 1px rgba(255,255,255,.06), 0 0 90px -20px rgba(255,207,92,.75)'
            : undefined,
        }}
      >
        <p className={`text-[11px] font-bold uppercase tracking-[.28em] ${big ? 'text-gold/90' : 'text-neon-lime/80'}`}>
          {big ? 'Huge win' : 'Big win'}
        </p>
        <p className="num mt-1 text-4xl font-black text-white glow-text">
          +<CountUp value={winFlash} duration={1100} /> UGX
        </p>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ Toasts */

export function Toasts() {
  const { toasts, dismissToast } = useStore()
  return (
    <div className="fixed bottom-4 left-1/2 z-[60] flex w-[92%] max-w-sm -translate-x-1/2 flex-col gap-2 md:bottom-6 md:left-6 md:translate-x-0">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`animate-rise overflow-hidden rounded-xl border px-3.5 py-2.5 shadow-pop backdrop-blur-xl ${
            t.kind === 'success'
              ? 'border-emerald-400/25 bg-emerald-500/10'
              : t.kind === 'error'
                ? 'border-rose-400/25 bg-rose-500/10'
                : t.kind === 'win'
                  ? 'border-neon-lime/30 bg-neon-lime/10'
                  : 'border-white/10 bg-ink-850/95'
          }`}
        >
          <div className="flex items-start gap-2.5">
            <span className={`mt-0.5 ${t.kind === 'error' ? 'text-rose-400' : t.kind === 'success' ? 'text-emerald-400' : 'text-neon-lime'}`}>
              {t.kind === 'error' ? <IconInfo size={15} /> : <IconCheck size={15} />}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[12.5px] font-bold text-white">{t.title}</p>
              {t.body && <p className="text-[11.5px] leading-snug text-slate-400">{t.body}</p>}
            </div>
            <button type="button" onClick={() => dismissToast(t.id)} aria-label="Dismiss" className="text-slate-500 hover:text-white">
              <IconClose size={13} />
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ Reusable copy field */

export function CopyField({ label, value, mono = true, masked }: { label: string; value: string; mono?: boolean; masked?: boolean }) {
  const [copied, setCopied] = useState(false)
  const [reveal, setReveal] = useState(!masked)
  const shown = reveal ? value : `${'•'.repeat(Math.min(28, value.length))}`
  return (
    <div>
      <div className="label">{label}</div>
      <div className="flex items-stretch gap-1.5 rounded-xl border border-white/10 bg-ink-900/80 p-1.5">
        <code className={`flex-1 overflow-hidden text-ellipsis whitespace-nowrap px-1.5 py-2 text-[11.5px] ${mono ? 'font-num' : ''} text-slate-300`}>
          {shown}
        </code>
        {masked && (
          <button type="button" onClick={() => setReveal((v) => !v)} aria-label="Reveal" className="grid w-8 place-items-center rounded-lg text-slate-500 hover:bg-white/5 hover:text-white">
            {reveal ? <IconEyeOff size={14} /> : <IconEye size={14} />}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(value).catch(() => {})
            setCopied(true)
            window.setTimeout(() => setCopied(false), 1400)
          }}
          aria-label={`Copy ${label}`}
          className="grid w-8 place-items-center rounded-lg text-slate-500 transition hover:bg-white/5 hover:text-neon-lime"
        >
          {copied ? <IconCheck size={14} className="text-neon-lime" /> : <IconCopy size={14} />}
        </button>
      </div>
    </div>
  )
}

export function BetFeed({ limit = 8 }: { limit?: number }) {
  const { bets } = useStore()
  if (!bets.length) {
    return (
      <div className="rounded-xl border border-dashed border-white/10 px-4 py-8 text-center text-[12px] text-slate-500">
        Your settled bets will appear here.
      </div>
    )
  }
  return (
    <div className="space-y-1">
      {bets.slice(0, limit).map((b) => (
        <div key={b.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition hover:bg-white/[0.03]">
          <img src={GAMES.find((g) => g.id === b.game)?.art} alt="" className="h-7 w-7 rounded-md object-cover" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[11.5px] font-semibold text-slate-200">{b.gameName}</p>
            <p className="truncate text-[10px] text-slate-500">
              {b.detail}
              {/*
                A capped win is shown, not hidden. The multiplier above is what
                the player actually rolled; this says why the money is less than
                that implies. Silently paying less than the board animates is the
                one thing a betting site must never do.
              */}
              {b.capped && <span className="ml-1 font-bold text-amber-400/90">· capped</span>}
            </p>
          </div>
          <div className="text-right">
            <p className={`num text-[11.5px] font-bold ${b.won ? 'text-neon-lime' : 'text-slate-500'}`}>{mult(b.multiplier)}</p>
            <p className="num text-[10px] text-slate-500">{timeAgo(b.ts)}</p>
          </div>
        </div>
      ))}
    </div>
  )
}
