import { useCallback, useEffect, useState } from 'react'
import { StoreProvider, useStore } from './lib/store'
import { AuthProvider, useAuth } from './lib/auth'
import { setSoundEnabled } from './lib/sound'
import { Header, Footer, BottomBar, ChatDock, Toasts, WinFlash } from './components/Chrome'
import { InstallPrompt } from './components/InstallPrompt'
import { FreePlayBadge, ModeSwitch } from './components/ModeBadge'
import { StudioIdent } from './components/StudioIdent'
import { SearchModal, WalletModal, FairModal, HistoryModal } from './components/Modals'
import { Home } from './pages/Home'
import { ProxiCash } from './pages/ProxiCash'
import { Auth } from './pages/Auth'
import { Onboarding } from './pages/Onboarding'
import { SetPassword } from './pages/SetPassword'
import { Sportsbook } from './pages/Sportsbook'
import { Cashout } from './pages/Cashout'
import { ChatRoom } from './components/ChatRoom'
import { Deposit } from './pages/Deposit'
import { Float } from './pages/Float'
import { FloatMe } from './pages/FloatMe'
import { FloatPay } from './pages/FloatPay'
import { Referral } from './pages/Referral'
import { TopUpSuccess } from './pages/TopUpSuccess'
import { AdminParked } from './pages/AdminParked'
import { AdminDeposits } from './pages/AdminDeposits'
import { AdminSms } from './pages/AdminSms'
import { AdminMessages } from './pages/AdminMessages'
import { AdminPlayers } from './pages/AdminPlayers'
import { Support } from './pages/Support'
import { SupportBubble } from './components/SupportBubble'
import { AdminConsole } from './pages/AdminConsole'
import { BonniClyve } from './games/BonniClyve'
import { EngineSlot } from './games/EngineSlot'
import { Craters } from './games/Craters'
import { CHAPE, BLUE_MOUNTAIN } from './lib/slots/games'
import { BAZAAR, BODA } from './lib/slots/games2'
import { Plinko } from './games/Plinko'
import { Crash } from './games/Crash'
import { Mines } from './games/Mines'
import { Dice } from './games/Dice'
import { Limbo } from './games/Limbo'
import { Wheel } from './games/Wheel'
import { Tower } from './games/Tower'
import { Roulette } from './games/Roulette'
import { Messages } from './pages/Messages'
import { LoginMessages } from './components/LoginMessages'
import { Privacy } from './pages/Privacy'
import { Responsible } from './pages/Responsible'
import type { GameId } from './lib/types'

type View =
  | { name: 'home' }
  | { name: 'game'; id: GameId }
  | { name: 'proxicash' }
  | { name: 'cashout' }
  | { name: 'messages' }
  | { name: 'auth' }
  | { name: 'set-password' }
  | { name: 'sportsbook' }
  | { name: 'support' }
  | { name: 'privacy' }
  | { name: 'responsible' }
  | { name: 'deposit' }
  | { name: 'float' }
  | { name: 'floatpay' }
  | { name: 'float-me'; code: string }
  | { name: 'referral' }
  | { name: 'topup-success'; reference: string | null; sessionId: string | null }
  | { name: 'admin-parked' }
  | { name: 'admin-deposits' }
  | { name: 'admin-sms' }
  | { name: 'admin-messages' }
  | { name: 'admin-players' }
  | { name: 'admin-console' }

function Shell() {
  const { sound, setFairOpen, setWalletOpen, hydrated, mode: playMode } = useStore()
  const { configured, ready, user, needsOnboarding } = useAuth()
  const [onboarded, setOnboarded] = useState(false)
  const [view, setView] = useState<View>({ name: 'home' })
  const [search, setSearch] = useState(false)
  const [roomOpen, setRoomOpen] = useState(false)
  // The deposit screen is a page, not a modal. A modal cannot be linked to, and
  // a "Float Me" link has to open the sponsor's deposit page directly.
  const openDeposit = useCallback(() => {
    setView({ name: 'deposit' })
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    try { window.history.replaceState(null, '', '#deposit') } catch { /* noop */ }
  }, [])

  const openReferral = useCallback(() => {
    setView({ name: 'referral' })
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    try { window.history.replaceState(null, '', '#referral') } catch { /* noop */ }
  }, [])

  const openFloat = useCallback(() => {
    setView({ name: 'float' })
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    try { window.history.replaceState(null, '', '#float') } catch { /* noop */ }
  }, [])

  /**
   * "Float Me" — the pay-from-a-phone screen.
   *
   * This is a separate view from `float` on purpose. The `float` view is the
   * credit product: your limit, the terms, the instalments. This one is the
   * funding step, which needs a phone number and a live prompt, and mixing a
   * text input and a running countdown into the terms screen hides both.
   *
   * Its own hash so a player who reloads on a slow connection comes back to the
   * payment they were making rather than to the games.
   */
  const openFloatPay = useCallback(() => {
    setView({ name: 'floatpay' })
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    try { window.history.replaceState(null, '', '#float-me') } catch { /* noop */ }
  }, [])

  useEffect(() => setSoundEnabled(sound), [sound])

  const openGame = useCallback((id: GameId) => {
    setView({ name: 'game', id })
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
  }, [])

  const goHome = useCallback(() => {
    setView({ name: 'home' })
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    // Clear the hash too, or a back-then-refresh sends you straight back to the
    // view you just left.
    try {
      if (window.location.hash) {
        window.history.replaceState(null, '', window.location.pathname)
      }
    } catch { /* noop */ }
  }, [])

  // URL hash routing so games are shareable/refreshable
  useEffect(() => {
    const apply = () => {
      // Supabase appends its recovery params (`#reset-password&access_token=…`
      // or `#reset-password?code=…`) to whatever redirect hash it was given, so
      // split on both separators before matching, and strip a trailing slash.
      const raw = window.location.hash.replace(/^#/, '')
      const h = raw.split(/[?&]/)[0].replace(/\/$/, '')
      if (h === 'proxicash') { setView({ name: 'proxicash' }); return }
      if (h === 'cashout') { setView({ name: 'cashout' }); return }
      if (h === 'messages') { setView({ name: 'messages' }); return }
      // Deposit: the number is the account's own, so this needs a session.
      if (h === 'deposit' || h === 'topup') { setView({ name: 'deposit' }); return }
      if (h === 'float' || h === 'credit') { setView({ name: 'float' }); return }
      if (h === 'referral' || h === 'invite') { setView({ name: 'referral' }); return }
      /*
       * A shared invite link: `#join?code=ABC123`.
       *
       * It goes to SIGN-UP, not to the referral page — the person holding the link
       * does not have an account yet, which is the whole point. The code stays in
       * the URL so the form can pre-fill it (src/pages/Auth.tsx reads the hash),
       * and it is still there after a reload.
       */
      if (h === 'join' || h === 'signup') { setView({ name: 'auth' }); return }
      /*
       * "Float Me": the PUBLIC sponsor page.
       *
       * It must render before the signed-in guard below, because the person who
       * pays for a friend's deposit usually has no account. The code is in the
       * query string, so the link can be opened cold from WhatsApp.
       */
      /*
       * Two different things have both been called "Float Me", and the hash has
       * to pick the right one:
       *
       *   #float-me?code=ABCD1234   the SPONSOR page — someone else paying for
       *                             this player's deposit, usually with no
       *                             account. Only meaningful with a code.
       *   #float-me                the PLAYER's own payment page — key in a
       *                             number, get the prompt, watch the clock.
       *
       * A link without a code is almost always a player who typed the hash or
       * followed the tab, so it goes to the payment page. Requiring an account
       * for the sponsor route would be the wrong way round, so the code decides.
       */
      if (h === 'float-me') {
        const qs = new URLSearchParams(raw.split('?')[1] || '')
        const code = qs.get('code') || ''
        if (code) setView({ name: 'float-me', code })
        else setView({ name: 'floatpay' })
        return
      }
      // Sports needs an account: a slip is attached to a wallet.
      if (h === 'sports' || h === 'sportsbook') { setView({ name: 'sportsbook' }); return }
      if (h === 'support' || h === 'help' || h === 'care') { setView({ name: 'support' }); return }
      if (h === 'auth') { setView({ name: 'auth' }); return }
      // Recovery link landing. Supabase sends the browser back here with a
      // session already established; without this route the reset link was a
      // dead end that dropped the player on the home page with a stale hash.
      if (h === 'reset-password') { setView({ name: 'set-password' }); return }
      if (h === 'verified') { setView({ name: 'auth' }); return }
      if (h === 'admin/parked') { setView({ name: 'admin-parked' }); return }
      if (h === 'admin/deposits') { setView({ name: 'admin-deposits' }); return }
      if (h === 'admin/sms') { setView({ name: 'admin-sms' }); return }
      if (h === 'admin/messages') { setView({ name: 'admin-messages' }); return }
      if (h === 'admin/players') { setView({ name: 'admin-players' }); return }
      // 'admin' lands on the console: health first, because the most common
      // question an operator has is 'is anything broken right now'.
      if (h === 'admin' || h === 'admin/console') { setView({ name: 'admin-console' }); return }
      if (h.startsWith('topup-success')) {
        const qs = new URLSearchParams(raw.split('?')[1] || '')
        // Two different rails land here. A mobile-money collect carries a
        // transaction `reference`; a hosted checkout carries a `session` id that
        // has to be resolved before the page can say anything about payment.
        setView({
          name: 'topup-success',
          reference: qs.get('reference'),
          sessionId: qs.get('session'),
        })
        return
      }
      if (h && h !== 'home') {
        const known = ['bonni', 'plinko', 'crash', 'mines', 'dice', 'limbo', 'wheel', 'tower', 'roulette', 'chape', 'bluemountain', 'bazaar', 'boda']
        if (known.includes(h)) setView({ name: 'game', id: h as GameId })
      } else setView({ name: 'home' })
    }
    apply()
    window.addEventListener('hashchange', apply)
    return () => window.removeEventListener('hashchange', apply)
  }, [])

  const play = (id: GameId) => {
    openGame(id)
    try { window.history.replaceState(null, '', `#${id}`) } catch { /* noop */ }
  }

  const openCashout = useCallback(() => {
    setView({ name: 'cashout' })
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    try { window.history.replaceState(null, '', '#cashout') } catch { /* noop */ }
  }, [])

  // Sports is a view, not a game, so it needs its own opener. The hash matters:
  // without it a refresh dropped you back on the home page instead of reloading
  // the board you were looking at.
  const openSportsbook = useCallback(() => {
    setView({ name: 'sportsbook' })
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    try { window.history.replaceState(null, '', '#sports') } catch { /* noop */ }
  }, [])

  /**
   * Take the player to support.
   *
   * One definition, because this is reached from the floating button, the footer
   * link and anything else that wants it. Drifting copies of "go to support" is
   * how the Sports link ended up dead.
   *
   * It MUST live here, with the other hooks. The first attempt at this sat just
   * above the JSX, below four early returns for the loading, signed-out and
   * onboarding paths — so the signed-in page called 17 hooks and the signed-out
   * page 16. React throws "Rendered more hooks than during the previous render"
   * the moment a player signs in, and the page goes blank.
   */
  const openSupport = useCallback(() => {
    setView({ name: 'support' })
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [])

  const openProxiCash = useCallback(() => {
    setView({ name: 'proxicash' })
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    try { window.history.replaceState(null, '', '#proxicash') } catch { /* noop */ }
  }, [])

  const home = () => {
    goHome()
    try { window.history.replaceState(null, '', '#home') } catch { /* noop */ }
  }

  // global search hotkey "/"
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return
      if (e.key === '/') { e.preventDefault(); setSearch(true) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (!hydrated) {
    return (
      <div className="grid min-h-screen place-items-center">
        <div className="flex flex-col items-center gap-3">
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-neon-lime/25 border-t-neon-lime" />
          <p className="text-[11px] font-bold uppercase tracking-[.24em] text-slate-500">Loading FloatBet</p>
        </div>
      </div>
    )
  }

  // With a backend configured, an account is required: the wallet, chat and
  // cashout all belong to a user. Without one the app runs local-only.
  if (configured) {
    if (!ready) {
      return (
        <div className="grid min-h-screen place-items-center">
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-neon-lime/25 border-t-neon-lime" />
        </div>
      )
    }
    if (!user) {
      // The sponsor page is the one screen that must work without an account.
      if (view.name === 'float-me') {
        return (
          <>
            <FloatMe code={view.code} onHome={home} />
            <Toasts />
          </>
        )
      }
      // The player's own payment page needs a wallet to credit.
      if (view.name === 'floatpay') {
        setView({ name: 'auth' })
      }
      return (
        <>
          <Header view="home" onNavigate={() => {}} onSearch={() => {}} />
          <Auth />
          <Toasts />
        </>
      )
    }
    if (needsOnboarding && !onboarded) {
      return (
        <>
          <Header view="home" onNavigate={() => {}} onSearch={() => {}} />
          <Onboarding onDone={() => setOnboarded(true)} />
          <Toasts />
        </>
      )
    }
  }

  const current = view.name === 'game' ? view.id : null
  const isProxiCash = view.name === 'proxicash'
  const shared = { onBack: home, onFair: () => setFairOpen(true) }

  return (
    <div className="min-h-screen">
      <Header
        view={view.name === 'game' ? 'game' : view.name === 'proxicash' ? 'proxicash' : view.name === 'sportsbook' ? 'sportsbook' : 'home'}
        onNavigate={(v, id) =>
          v === 'game' && id
            ? play(id)
            : v === 'sportsbook'
              // Without this branch every Sports link — the nav item, the
              // account menu entry, the category pill and the mobile tab — fell
              // through to home(), so "Sports" looked like a dead button.
              ? openSportsbook()
              : v === 'proxicash'
                ? openProxiCash()
                : v === 'cashout'
                  ? openCashout()
                  : v === 'topup'
                    ? openDeposit()
                    // Both Float entries have to be here. Without them the tab
                    // and the account-menu item fell through to home(), which is
                    // precisely the dead-link bug this chain exists to prevent.
                    : v === 'floatpay'
                      ? openFloatPay()
                      : v === 'float'
                        ? openFloat()
                        : v === 'referral'
                          ? openReferral()
                          : home()
        }
        onSearch={() => setSearch(true)}
      />

      {/* Free play is announced as a full-width strip above the page, not just
          a chip on the balance: a player who opens a game directly has to be
          told the money is fake before they stake anything. */}
      {playMode === 'free' && <FreePlayBadge variant="bar" />}

      <main>
        {current === 'bonni' && <BonniClyve {...shared} />}
        {current === 'chape' && <EngineSlot config={CHAPE} id="chape" {...shared} />}
        {current === 'bluemountain' && <EngineSlot config={BLUE_MOUNTAIN} id="bluemountain" {...shared} />}
        {current === 'bazaar' && <EngineSlot config={BAZAAR} id="bazaar" {...shared} />}
        {current === 'boda' && <EngineSlot config={BODA} id="boda" {...shared} />}
        {/* 4x3 with a real round: crates add spins and raise a multiplier,
            which is round state the generic engine does not model. */}
        {current === 'craters' && <Craters id="craters" {...shared} />}
        {current === 'plinko' && <Plinko {...shared} />}
        {current === 'crash' && <Crash {...shared} />}
        {current === 'mines' && <Mines {...shared} />}
        {current === 'dice' && <Dice {...shared} />}
        {current === 'limbo' && <Limbo {...shared} />}
        {current === 'wheel' && <Wheel {...shared} />}
        {current === 'tower' && <Tower {...shared} />}
        {current === 'roulette' && <Roulette {...shared} />}
        {isProxiCash && <ProxiCash onBack={home} />}
        {view.name === 'cashout' && <Cashout onBack={home} />}
        {view.name === 'messages' && <Messages onBack={home} />}
        {view.name === 'deposit' && <Deposit onBack={home} onOpenFloat={openFloat} />}
        {view.name === 'float' && <Float onBack={home} onDeposit={openDeposit} onPay={openFloatPay} />}
        {view.name === 'floatpay' && <FloatPay onBack={home} onDeposit={openFloat} />}
        {view.name === 'float-me' && <FloatMe code={view.code} onHome={home} />}
        {view.name === 'referral' && <Referral onBack={home} />}
        {view.name === 'auth' && <Auth onDone={home} />}
        {view.name === 'set-password' && <SetPassword onDone={home} />}
        {view.name === 'sportsbook' && <Sportsbook onBack={home} />}
        {view.name === 'support' && <Support onHome={home} onSignIn={() => setView({ name: 'auth' })} />}
        {view.name === 'privacy' && <Privacy onBack={home} />}
        {view.name === 'responsible' && <Responsible onBack={home} />}
        {/* Placeholder kept so the grid does not shift while loading. */}
        {view.name === 'admin-parked' && <AdminParked onHome={home} />}
        {view.name === 'admin-deposits' && <AdminDeposits onHome={home} />}
        {view.name === 'admin-sms' && <AdminSms onHome={home} />}
        {view.name === 'admin-messages' && <AdminMessages onHome={home} />}
        {view.name === 'admin-players' && <AdminPlayers onHome={home} />}
        {view.name === 'admin-console' && <AdminConsole onHome={home} />}
        {view.name === 'topup-success' && (
          <TopUpSuccess
            reference={view.reference}
            sessionId={view.sessionId}
            onHome={home}
            onTopUpAgain={() => { home(); openDeposit() }}
          />
        )}
        {!current && !isProxiCash && view.name !== 'sportsbook' && view.name !== 'support' && view.name !== 'privacy' && view.name !== 'responsible'
          && view.name !== 'deposit' && view.name !== 'float' && view.name !== 'floatpay' && view.name !== 'float-me'
          && view.name !== 'referral' && <Home onPlay={play} onSearch={() => setSearch(true)} onFair={() => setFairOpen(true)} onProxiCash={openProxiCash} onSports={openSportsbook} />}
      </main>

      {/* On every page a player can reach, including sign-in: someone who
          cannot get into their account is exactly the person who needs help,
          and requiring a login to ask for one is a closed loop. Only the two
          screens that ARE support, and the admin console, hide it. */}
      <SupportBubble
        hidden={view.name === 'support' || view.name === 'admin-console' || view.name === 'admin-players' || view.name === 'admin-parked' || view.name === 'admin-deposits' || view.name === 'admin-sms' || view.name === 'admin-messages'}
        onOpen={() => openSupport()}
      />

      <Footer
        onSupport={() => openSupport()}
        onPrivacy={() => setView({ name: 'privacy' })}
        onResponsible={() => setView({ name: 'responsible' })}
      />
      <div className="h-16 md:hidden" />
      <BottomBar
        view={view.name === 'game' ? 'game' : view.name === 'proxicash' ? 'proxicash' : view.name === 'sportsbook' ? 'sportsbook' : 'home'}
        onNavigate={(v, id) =>
          v === 'game' && id
            ? play(id)
            : v === 'sportsbook'
              // Without this branch every Sports link — the nav item, the
              // account menu entry, the category pill and the mobile tab — fell
              // through to home(), so "Sports" looked like a dead button.
              ? openSportsbook()
              : v === 'proxicash'
                ? openProxiCash()
                : v === 'cashout'
                  ? openCashout()
                  : v === 'topup'
                    ? openDeposit()
                    : v === 'floatpay'
                      ? openFloatPay()
                      : v === 'float'
                        ? openFloat()
                        : home()
        }
      />
      <ChatDock onOpenRoom={() => setRoomOpen(true)} />
      {roomOpen && <ChatRoom onClose={() => setRoomOpen(false)} />}
      {/*
        The login greeting. Sits above everything except toasts, and shows only
        when something is unread — see the note at the top of the component for
        why this is not a message centre.
      */}
      <LoginMessages onOpenAll={() => setView({ name: 'messages' })} />
      <WinFlash />
      <InstallPrompt />
      <Toasts />
      <WalletModal />
      <FairModal />
      <HistoryModal />
      <SearchModal open={search} onClose={() => setSearch(false)} onPick={(id) => play(id as GameId)} />

      {/* mobile sticky wallet CTA. Hidden while a game is open: every game
          renders its own action bar there, and this button used to sit on top
          of the bet/Spin controls. */}
      {view.name !== 'game' && view.name !== 'proxicash' && (
        <button
          type="button"
          onClick={() => setWalletOpen(true)}
          className="fixed bottom-20 right-4 z-30 grid h-12 w-12 place-items-center rounded-full bg-gradient-to-br from-neon-lime to-neon-green text-ink-950 shadow-glow md:hidden"
          aria-label="Open wallet"
        >
          <span className="text-[9px] font-black leading-none">UGX</span>
        </button>
      )}
    </div>
  )
}

export default function App() {
  return (
    <AuthProvider>
      <StoreProvider>
        {/* Studio ident sits ABOVE the shell, not inside the boot branch:
            hydration finishes in a few ms, so mounting it there would unmount
            it before it had animated. Here it covers the whole boot — the
            landing page and a game opened by hash URL alike. */}
        <StudioIdent />
        <Shell />
      </StoreProvider>
    </AuthProvider>
  )
}
