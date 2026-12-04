import { createClient } from 'redis'

let redisClient = null

export async function connectRedis() {
  try {
    const url = process.env.REDIS_URL || 'redis://localhost:6379'
    const isTLS = url.startsWith('rediss://')

    redisClient = createClient({
      url,
      socket: {
        connectTimeout: 5000,           // fail fast instead of hanging startup
        // Back off up to 5s between retries, give up after 10 attempts
        reconnectStrategy: (retries) => (retries > 10 ? new Error('Redis unreachable') : Math.min(retries * 500, 5000)),
        ...(isTLS ? { tls: true, rejectUnauthorized: false } : {}),
      },
      // Commands fail instead of queueing forever while disconnected
      disableOfflineQueue: true,
    })

    redisClient.on('error', (err) => console.warn('Redis error:', err.message))
    await withTimeout(redisClient.connect(), 6000)
    console.log('✅ Redis connected')
  } catch (err) {
    console.warn('⚠️  Redis unavailable — caching disabled:', err.message)
    try { await redisClient?.disconnect() } catch {}
    redisClient = null
  }
}

export const getRedis = () => redisClient

// Every cache call is bounded: a slow Redis must never stall an API request.
const CMD_TIMEOUT_MS = 1500
function withTimeout(promise, ms = CMD_TIMEOUT_MS) {
  let t
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error('Redis timeout')), ms) }),
  ]).finally(() => clearTimeout(t))
}
const ready = () => redisClient && redisClient.isReady

export async function cacheGet(key) {
  if (!ready()) return null
  try {
    const val = await withTimeout(redisClient.get(key))
    return val ? JSON.parse(val) : null
  } catch { return null }
}

export async function cacheSet(key, value, ttlSeconds = 3600) {
  if (!ready()) return
  try {
    await withTimeout(redisClient.setEx(key, ttlSeconds, JSON.stringify(value)))
  } catch {}
}

export async function cacheDel(key) {
  if (!ready()) return
  try { await withTimeout(redisClient.del(key)) } catch {}
}