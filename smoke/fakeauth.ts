// smoke/fakeauth.ts — a stand-in backend that reports a signed-IN player.
//
// This exists because the bluntest bug of this project shipped through an
// untested state. Every smoke test rendered the app signed out; a hook was
// added below the signed-out early return; React threw "Rendered more hooks
// than during the previous render" the moment a real player signed in, and the
// live site went blank. Nothing in the suite ever rendered the signed-in tree.
//
// The module is wired in by aliasing `src/lib/supabase` in vite.fakeauth.config,
// so the app code under test is completely unmodified.

const USER_ID = 'u-signed-in'

/** Auth change subscribers, so a test can drive a real sign-in transition. */
const authListeners: ((event: string, session: unknown) => void)[] = []

/** Fire a genuine SIGNED_IN, the same way Supabase does after a login. */
export function fireSignIn() {
  const session = { access_token: 'test-token', user: { id: USER_ID, email: 'player@example.com' } }
  authListeners.forEach((cb) => cb('SIGNED_IN', session))
}

export function fireSignOut() {
  authListeners.forEach((cb) => cb('SIGNED_OUT', null))
}

/**
 * The own mobile-money number.
 *
 * A REAL one, because the deposit page refuses to charge a number it cannot
 * parse and locks the field once the profile has one. With `phone: null` the
 * page would (correctly) show its "add your number" box instead of the locked
 * line, and the route assertion would be measuring the wrong screen.
 */
const PHONE = '256758443666'

const SESSION = { access_token: 'test-token', user: { id: USER_ID, email: 'player@example.com' } }

// A profile good enough that the app does NOT divert to onboarding: it needs
// age_confirmed, a real username, and one that does not start with "player".
const ROWS: Record<string, unknown> = {
  profiles: {
    id: USER_ID,
    username: 'kampalanalf',
    display_name: 'Kampalanalf',
    avatar_url: null,
    phone: PHONE,
    phone_verified: true,
    age_confirmed: true,
    suspended: false,
    is_admin: false,
  },
  wallets: {
    user_id: USER_ID,
    balance_px: 125_000,
    wagered_px: 0,
    won_px: 0,
    cashed_out_px: 0,
    gifted_out_px: 0,
    gifted_in_px: 0,
  },
}

/**
 * A chainable query builder. Supabase's API is thenable at every stage, so this
 * has to resolve whether it is awaited directly or after .maybeSingle().
 *
 * Every filter method returns `q`, so any chain the app writes resolves to the
 * table's rows. Listing the filters out one by one was a mistake: the first
 * version omitted `.gt`, and the sportsbook rendered "Couldn't load the board /
 * supabase.from(...).select(...).in(...).gt is not a function" — the app
 * reporting a broken fake rather than a broken page, which is exactly what its
 * error handling is supposed to do.
 */
const CHAIN = [
  'select', 'eq', 'neq', 'in', 'or', 'and', 'not', 'order', 'limit', 'range',
  'gte', 'gt', 'lte', 'lt', 'is', 'ilike', 'like', 'match', 'filter', 'contains',
  'containedBy', 'overlaps', 'textSearch', 'returns',
]

function builder(table: string) {
  const result = { data: ROWS[table] ?? null, error: null }
  const q: any = {}
  for (const m of CHAIN) q[m] = () => q
  q.maybeSingle = async () => result
  q.single = async () => result
  q.csv = async () => ({ data: '', error: null })
  q.insert = async () => ({ data: null, error: null })
  q.upsert = async () => ({ data: null, error: null })
  q.update = () => q
  q.delete = () => q
  q.then = (resolve: any) => resolve({ data: [], error: null })
  return q
}

const noopChannel = () => {
  const ch: any = { on: () => ch, subscribe: () => ch, unsubscribe: async () => ({}) }
  return ch
}

export const supabase: any = {
  auth: {
    getSession: async () => ({ data: { session: SESSION } }),
    getUser: async () => ({ data: { user: SESSION.user }, error: null }),
    onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
      authListeners.push(cb)
      return { data: { subscription: { unsubscribe() {} } } }
    },
    signInWithPassword: async () => ({ error: null }),
    signUp: async () => ({ error: null }),
    signInWithOAuth: async () => ({ error: null }),
    signOut: async () => ({ error: null }),
    resetPasswordForEmail: async () => ({ error: null }),
    updateUser: async () => ({ error: null }),
    setSession: async () => ({ error: null }),
    exchangeCodeForSession: async () => ({ error: null }),
    verifyOtp: async () => ({ error: null }),
    resend: async () => ({ error: null }),
  },
  from: (table: string) => builder(table),
  /**
   * The app calls four RPCs that do not exist server-side in a signed-out test:
   * claim_daily_px, and the Float/deposit pair. Answer by name so the Float
   * screen renders its real "no float yet" state instead of an error.
   */
  rpc: async (fn: string) => {
    if (fn === 'float_state') {
      return {
        data: {
          open: false,
          balance: 125_000,
          offer: { eligible: true, limit: 5000, instalments: 3, window_hours: 24, levy_rate: 0.06 },
        },
        error: null,
      }
    }
    // The player's own sign-in history, city-level only — the same shape
    // `my_session_log` returns, so the support screen renders its real card.
    if (fn === 'my_session_log') {
      return {
        data: {
          entries: [
            { event: 'sign_in', at: new Date().toISOString(), place: 'Kampala', country: 'UG' },
          ],
          total: 1,
          distinct_countries: 1,
        },
        error: null,
      }
    }
    // The deposit screen's two new calls. Without these the fall-through below
    // returns the number 15000, the page treats it as "no details yet" and the
    // merchant code never paints — which is why the signed-in render check for
    // this route started failing the moment the rail changed.
    if (fn === 'merchant_pay_details') {
      return {
        data: {
          enabled: true,
          code: '19183723',
          account_name: 'FloatBet',
          network: 'MTN',
          min_ugx: 1000,
          max_ugx: 5_000_000,
        },
        error: null,
      }
    }
    if (fn === 'my_merchant_deposit') return { data: { live: false }, error: null }
    return { data: 15000, error: null }
  },
  channel: noopChannel,
  removeChannel: () => {},
  storage: {
    from: () => ({
      upload: async () => ({ data: null, error: null }),
      getPublicUrl: () => ({ data: { publicUrl: '' } }),
    }),
  },
}

/**
 * Edge-function calls during a signed-out render: the session recorder is the
 * only caller, and it must be a no-op here. It is installed by the auth provider
 * on sign-in, which a signed-out test never fires.
 */
export const callFunction = async () => ({ recorded: true })

export const isBackendConfigured = true
export const onChatMessage = () => () => {}
export const onSupportMessage = () => () => {}
export const onIncomingGift = () => () => {}
export type SupportMessageRow = Record<string, unknown>
export type ChatRow = Record<string, unknown>
export type GiftRow = Record<string, unknown>
