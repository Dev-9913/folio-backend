import { GoogleGenAI } from '@google/genai'
import { cacheGet, cacheSet } from '../config/redis.js'

let ai = null
function getAI() {
  if (!ai && process.env.GEMINI_API_KEY) {
    ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  }
  return ai
}

async function generateText(prompt, { maxTokens = 1024, temperature = 0.7 } = {}) {
  const client = getAI()
  if (!client) return null
  const response = await client.models.generateContent({
    model:    'gemini-3.5-flash-lite',
    contents: prompt, 
    // Gemini 3.x configures thinking with thinkingLevel (thinkingBudget is the
    // old 2.x knob). 3.5 Flash-Lite already defaults to "minimal", so nothing
    // is set. temperature is currently ignored by 3.x models but still accepted.
    config:   {
      maxOutputTokens: maxTokens,
      temperature,
    },
  })
  return response.text
}

// ── Explain / Summarize / Define ──────────────────────────────────────────────
export async function handleQuery({ text, bookId, cfi, action, progress }) {
  const cacheKey = `ai:${bookId}:${action}:${hashStr(text)}`
  const cached   = await cacheGet(cacheKey)
  if (cached) return cached

  const systemCtx = `You are a literary AI assistant. The reader is ${Math.round(progress || 0)}% through the book. Be clear and complete — always finish your sentences and thoughts. Never reveal future plot events. Plain text only, no markdown.`

  let response = null
  try {
    response = await generateText(
      `${systemCtx}\n\n${buildPrompt(action, text)}`,
      { maxTokens: 1500, temperature: 0.7 }
    )
  } catch (err) {
    console.error('Gemini query error:', err.message)
  }

  // Only cache real answers — a cached fallback would keep serving the canned
  // text for 2 hours after Gemini recovers.
  if (!response) return { response: mockResponse(action), fallback: true }

  const result = { response }
  await cacheSet(cacheKey, result, 7200)
  return result
}

// ── Chat ──────────────────────────────────────────────────────────────────────
export async function handleChat({ message, history, bookId, bookTitle, progress }) {
  const client = getAI()
  if (!client) return { content: mockChatResponse() }
  try {
    const systemCtx = `You are an AI literary companion for "${bookTitle || 'this book'}". The reader is ${Math.round(progress || 0)}% through. Answer helpfully and insightfully. Always complete your thoughts — never cut off mid-sentence. Never spoil future events. Plain text only, no markdown.`
    const historyText = history.map(m => `${m.role === 'user' ? 'Reader' : 'Assistant'}: ${m.content}`).join('\n')
    const fullPrompt  = `${systemCtx}\n\n${historyText ? `Previous conversation:\n${historyText}\n\n` : ''}Reader: ${message}\nAssistant:`
    const text = await generateText(fullPrompt, { maxTokens: 2000, temperature: 0.75 })
    if (!text) throw new Error('empty')
    return { content: text.trim() }
  } catch (err) {
    console.error('Gemini chat error:', err.message)
    return { content: mockChatResponse() }
  }
}

// ── Imagine — context-aware prompt + 3-layer image generation fallback ────────
// ── Imagine — context-aware prompt + Concurrent Image Racing & Parallel Execution ──
export async function handleImagine({ text, bookId, bookTitle, progress }) {
  const cacheKey = `imagine:${bookId}:${hashStr(text)}`
  const cached   = await cacheGet(cacheKey)
  if (cached) return cached

  const client = getAI()
  const pct    = Math.round(progress || 0)

  // 1. Generate the enriched image prompt first
  let imagePrompt = `Cinematic fantasy illustration of a scene from "${bookTitle || 'a novel'}": ${text.slice(0, 200)}, painterly, highly detailed, dramatic lighting`

  try {
    if (client) {
      const enriched = await generateText(
        `You are an expert at writing photorealistic image generation prompts for literary scenes.\n\n` +
        `Book: "${bookTitle || 'Unknown'}"\n` +
        `Reader is ${pct}% through the book.\n\n` +
        `Excerpt:\n"${text.slice(0, 600)}"\n\n` +
        `Using your knowledge of this book AND the excerpt above, write a single image generation prompt (80-120 words) that:\n` +
        `1. Names and physically describes every character present — exact skin tone, hair color, eye color, face structure, build, and precise clothing. Include distinctive features.\n` +
        `2. Describes specific setting — architecture, landscape, weather, lighting, time of day, colors.\n` +
        `3. Captures exact action and emotional tension.\n` +
        `4. Ends with ONLY these style keywords: photorealistic, cinematic photography, 85mm lens, shallow depth of field, cinematic lighting, film grain, 8K resolution, hyperrealistic, shot on Sony A7R, RAW photo\n\n` +
        `CRITICAL RULES:\n` +
        `- Never use words like: illustration, painting, artwork, drawn, render, fantasy art, anime, cartoon, digital art, concept art\n` +
        `- Output only the prompt text, no preamble, no quotes around it`,
        { maxTokens: 400, temperature: 0.6 }
      )
      if (enriched) imagePrompt = enriched.trim()
      console.log('[Imagine] Generated prompt:\n' + imagePrompt + '\n')
    }
  } catch (err) {
    console.warn('[Imagine] Prompt generation failed:', err.message)
  }

  // Helper: convert raw image blob response → base64 data URL
  async function blobResponseToBase64(response) {
    const contentType = response.headers.get('content-type') || 'image/jpeg'
    if (contentType.includes('application/json')) {
      const body = await response.text()
      throw new Error(`Expected image, got JSON: ${body.slice(0, 200)}`)
    }
    const arrayBuffer = await response.arrayBuffer()
    if (arrayBuffer.byteLength < 1000) {
      throw new Error(`Response too small: ${arrayBuffer.byteLength} bytes`)
    }
    const base64 = Buffer.from(arrayBuffer).toString('base64')
    return `data:${contentType.split(';')[0]};base64,${base64}`
  }

  // Helper to fetch from an image API with a clean timeout
  async function fetchModel(url, key, payload, timeoutMs = 20000, modelName = 'Model') {
    console.log(`[Imagine] Trying ${modelName}...`)
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`${modelName} failed (${res.status}): ${await res.text()}`)
    const base64 = await blobResponseToBase64(res)
    console.log(`[Imagine] ${modelName} success!`)
    return base64
  }

  // 2. Image generation — providers tried in order, first success wins.
  // Both have free quotas that renew daily:
  //   • Cloudflare Workers AI — 10k neurons/day (~170 FLUX.1-schnell images)
  //   • HF ZeroGPU Space     — 5 GPU-min/day on a free account
  // (The HF *Inference API* is not used: FLUX.1-schnell was removed from
  // hf-inference and SD3-medium there needs paid credits.)
  async function getWinningImage() {
    const providers = []
    if (process.env.CF_IMAGE_URL && process.env.CF_IMAGE_KEY) {
      providers.push({
        name: 'Cloudflare FLUX.1-schnell',
        run:  () => fetchModel(process.env.CF_IMAGE_URL, process.env.CF_IMAGE_KEY, { prompt: imagePrompt }, 30000, 'Cloudflare FLUX.1-schnell'),
      })
    }
    if (process.env.HF_TOKEN) {
      providers.push({
        name: 'HF ZeroGPU FLUX.1-schnell',
        run:  () => zeroGpuImage(imagePrompt, process.env.HF_TOKEN),
      })
    }

    for (const p of providers) {
      try {
        return await p.run()
      } catch (err) {
        console.warn(`[Imagine] ${p.name} error:`, err.message)
      }
    }
    return null
  }

  // 3. Define the Scene Description Task
  async function getDescription() {
    try {
      if (client) {
        return await generateText(
          `In 2-3 vivid sentences, describe what this scene looks like visually — ` +
          `the characters, setting, lighting, and mood. Write as if describing a painting. ` +
          `Scene from "${bookTitle || 'the book'}" (${pct}% through):\n"${text.slice(0, 300)}"`,
          { maxTokens: 150, temperature: 0.75 }
        )
      }
    } catch {}
    return `${text.slice(0, 150)}…`
  }

  // 4. EXECUTE IN PARALLEL: Image Race + Text Description run at the same time!
  const [imageUrl, description] = await Promise.all([
    getWinningImage(),
    getDescription()
  ])

  const result = {
    imageUrl,
    imagePrompt,
    description,
    placeholder: !imageUrl,
  }
  
  await cacheSet(cacheKey, result, imageUrl ? 86400 : 300)
  return result
}

// ── Recap ─────────────────────────────────────────────────────────────────────
export async function generateRecap(book, summaries, type, progress) {
  const client = getAI()
  if (!client) return mockRecap(type, book?.title)

  const pct     = Math.round(progress || 0)
  const context = summaries.map(s => s.summary).join('\n\n')
  let prompt

  if (summaries.length === 0) {
    prompt = type === 'chapter'
      ? `The reader is ${pct}% through "${book?.title}" by ${book?.author || 'the author'}. Write a complete 2-3 sentence recap of what typically happens in the first ${pct}% of this book. Do not spoil events past ${pct}%. Finish every sentence completely. Plain text only.`
      : `Give a complete "story so far" description for "${book?.title}" by ${book?.author || 'the author'} for a reader who is ${pct}% through. Write 3-4 full sentences. Do not spoil events past ${pct}%. Plain text only.`
  } else {
    prompt = type === 'chapter'
      ? `Based on these chapter notes from "${book?.title}", write a complete 2-3 sentence recap of the most recent events. Reader is at ${pct}%. Finish every sentence.\n\n${context}`
      : `Based on these chapter notes from "${book?.title}", write a complete 3-4 sentence "story so far" summary for a reader at ${pct}%. Finish every sentence.\n\n${context}`
  }

  try {
    const text = await generateText(prompt, { maxTokens: 600, temperature: 0.6 })
    if (text) return text.trim()
  } catch (err) {
    console.error('Gemini recap error:', err.message)
  }
  return mockRecap(type, book?.title)
}

// ── HF ZeroGPU Space (Gradio API) ─────────────────────────────────────────────
// Calls the official FLUX.1-schnell Space. Two steps: POST the job → get an
// event id → GET the event stream until "complete", which carries a file URL.
// The Bearer token makes the run count against the account's daily ZeroGPU
// quota (5 min free) instead of the shared anonymous one.
const ZEROGPU_HOST = 'https://black-forest-labs-flux-1-schnell.hf.space'

async function zeroGpuImage(prompt, token, timeoutMs = 60000) {
  console.log('[Imagine] Trying HF ZeroGPU FLUX.1-schnell...')
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
  const signal  = AbortSignal.timeout(timeoutMs)

  // [prompt, seed, randomize_seed, width, height, num_inference_steps]
  const start = await fetch(`${ZEROGPU_HOST}/gradio_api/call/infer`, {
    method: 'POST', headers, signal,
    body: JSON.stringify({ data: [prompt.slice(0, 2000), 0, true, 1024, 1024, 4] }),
  })
  if (!start.ok) throw new Error(`ZeroGPU start failed (${start.status}): ${(await start.text()).slice(0, 200)}`)
  const { event_id } = await start.json()

  const stream = await (await fetch(`${ZEROGPU_HOST}/gradio_api/call/infer/${event_id}`, { headers, signal })).text()
  if (!/event:\s*complete/.test(stream)) {
    // Quota exhaustion / queue errors arrive as "event: error"
    throw new Error(`ZeroGPU failed: ${stream.trim().split('\n').slice(-1)[0].slice(0, 200)}`)
  }
  const fileUrl = stream.match(/"url":\s*"([^"]+)"/)?.[1]
  if (!fileUrl) throw new Error('ZeroGPU returned no image URL')

  const img = await fetch(fileUrl, { signal })
  if (!img.ok) throw new Error(`ZeroGPU image fetch failed (${img.status})`)
  const buf = Buffer.from(await img.arrayBuffer())
  if (buf.length < 1000) throw new Error(`ZeroGPU image too small: ${buf.length} bytes`)
  const type = (img.headers.get('content-type') || 'image/webp').split(';')[0]
  console.log('[Imagine] HF ZeroGPU FLUX.1-schnell success!')
  return `data:${type};base64,${buf.toString('base64')}`
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function buildPrompt(action, text) {
  const ex = text.slice(0, 600)
  switch (action) {
    case 'explain':   return `Explain this passage clearly and completely:\n\n"${ex}"`
    case 'summarize': return `Summarize the key points of this passage. Complete every sentence:\n\n"${ex}"`
    case 'define':    return `Clarify difficult terms and allusions in this passage completely:\n\n"${ex}"`
    default:          return `Provide context and insights about this passage:\n\n"${ex}"`
  }
}

function mockResponse(action) {
  switch (action) {
    case 'explain':   return 'This passage explores themes of identity and transformation using vivid imagery to convey the character\'s inner state.'
    case 'summarize': return 'This passage marks a pivotal shift. The protagonist faces an implicit choice that will resonate through subsequent chapters.'
    case 'define':    return 'The language draws on literary allusions that add authenticity and reinforce the work\'s central themes.'
    default:          return 'This passage rewards close reading. The subtext suggests tension between what is stated and what is felt beneath the surface.'
  }
}
function mockChatResponse() {
  return 'AI service temporarily unavailable. Please check your GEMINI_API_KEY and try again.'
}
function mockRecap(type, title) {
  return type === 'chapter'
    ? 'In the most recent section, the protagonist faces a critical decision that tests their resolve and shapes the path forward.'
    : `So far in "${title || 'the book'}", the protagonist navigates a series of challenges that fundamentally shape their character and relationships.`
}
function hashStr(str) {
  let h = 0
  for (let i = 0; i < Math.min(str.length, 200); i++) { h = ((h << 5) - h) + str.charCodeAt(i); h |= 0 }
  return Math.abs(h).toString(36)
}
