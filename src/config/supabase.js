import { createClient } from '@supabase/supabase-js'
import ws from 'ws'

// Server-side client. Uses the service-role key so Storage access doesn't
// depend on public (anon) bucket policies. This key bypasses Row Level
// Security — it must only ever live in the backend's environment, never in
// the app. Falls back to the anon key so local setups keep working until the
// new variable is added.
// New-style secret key (sb_secret_…) or the legacy service_role JWT — either works
const serviceKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
if (!serviceKey) {
  console.warn('⚠️  SUPABASE_SECRET_KEY not set — falling back to the anon key for Storage')
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  serviceKey || process.env.SUPABASE_ANON_KEY,
  {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: ws },
  }
)

export default supabase
