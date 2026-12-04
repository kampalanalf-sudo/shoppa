import { useEffect, useState } from 'react'
import { supabase } from './supabase'
import type { LiveWin } from './games'

/**
 * The real win ticker.
 *
 * `public.live_wins` (0031) is a public view over settled rounds: the last hour's
 * wins, biggest first, with masked handles. Before this hook existed both the
 * header and the home page rendered a hardcoded array of invented players and
 * amounts under a pulsing dot labelled "streaming". That array is gone.
 *
 * The states are deliberately distinguishable, because they mean different
 * things to someone deciding whether to trust the page:
 *
 *   loading  — we asked and do not know yet
 *   ready    — here are the wins, possibly zero of them
 *   error    — we could not find out, and the UI should say so rather than
 *              quietly render nothing as though nobody ever wins
 */
export type LiveWinsState = {
  wins: LiveWin[]
  loading: boolean
  failed: boolean
}

const POLL_MS = 60_000

export function useLiveWins(): LiveWinsState {
  const [wins, setWins] = useState<LiveWin[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!supabase) {
      setLoading(false)
      setFailed(true)
      return
    }

    let alive = true
    const load = async () => {
      const { data, error } = await supabase!
        .from('live_wins')
        .select('payout_px, multiplier, game, settled_at, player')
        .limit(12)
      if (!alive) return
      if (error) {
        setFailed(true)
      } else {
        setWins((data ?? []) as LiveWin[])
        setFailed(false)
      }
      setLoading(false)
    }

    void load()
    // The window is an hour wide and wins are sporadic, so a minute is plenty:
    // a faster poll would spend requests to show the same row.
    const timer = setInterval(() => void load(), POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])

  return { wins, loading, failed }
}
