
import { Router } from 'express'
import prisma from '../db/prisma.js'
import { authenticate } from '../middleware/auth.js'
import { cacheGet, cacheSet, cacheDel } from '../config/redis.js'
import { generateRecap } from '../controllers/aiController.js'
import { deleteEpub } from '../config/storage.js'

const router = Router()

router.use(authenticate)

// ── Cache helpers ────────────────────────────────────────────────────────────

// Cache failures must not break API requests.
// Assumes cacheGet returns null on a cache miss.
async function readCache(key) {
  try {
    return await cacheGet(key)
  } catch (err) {
    console.error('Redis read failed:', err.message)
    return null
  }
}

async function writeCache(key, value, ttl = 300) {
  try {
    await cacheSet(key, value, ttl)
  } catch (err) {
    console.error('Redis write failed:', err.message)
  }
}

async function deleteCache(key) {
  try {
    await cacheDel(key)
  } catch (err) {
    console.error('Redis delete failed:', err.message)
  }
}

const cacheKeys = {
  books: (userId) => `books:${userId}`,

  progress: (userId, bookId) =>
    `progress:${userId}:${bookId}`,

  highlights: (userId, bookId) =>
    `highlights:${userId}:${bookId}`,

  summaries: (bookId) =>
    `summaries:${bookId}`,

  recap: (userId, bookId, bucket) =>
    `recap:${userId}:${bookId}:${bucket}`,
}


// ── POST /api/books ──────────────────────────────────────────────────────────
// Register book metadata.

router.post('/', async (req, res) => {
  const { bookId, title, author, coverUrl } = req.body
  // Standard Ebooks slug ("author/title[/translator]") for Store books
  const seSlug = typeof req.body.seSlug === 'string' && /^[a-z0-9-]+(\/[a-z0-9-]+){1,3}$/.test(req.body.seSlug)
    ? req.body.seSlug
    : undefined

  if (!bookId || !title) {
    return res.status(400).json({
      error: 'bookId and title required',
    })
  }

  try {
    // Avoid updating a book belonging to another user.
    const existing = await prisma.book.findUnique({
      where: { id: bookId },
      select: { userId: true },
    })

    if (existing && existing.userId !== req.user.id) {
      return res.status(409).json({
        error: 'Book ID already belongs to another user',
      })
    }

    const book = await prisma.book.upsert({
      where: { id: bookId },

      update: {
        title,
        author: author ?? null,
        coverUrl: coverUrl ?? undefined,
        seSlug,
      },

      create: {
        id: bookId,
        userId: req.user.id,
        title,
        author: author ?? null,
        coverUrl: coverUrl ?? null,
        seSlug: seSlug ?? null,
      },
    })

    await deleteCache(cacheKeys.books(req.user.id))

    return res.status(201).json(book)
  } catch (err) {
    console.error('Book registration failed:', err)

    return res.status(500).json({
      error: 'Failed to register book',
    })
  }
})

// ── GET /api/books ───────────────────────────────────────────────────────────
// Return the user's books, sorted by lastReadAt.

router.get('/', async (req, res) => {
  const cacheKey = cacheKeys.books(req.user.id)

  try {
    const cached = await readCache(cacheKey)

    if (cached !== null && cached !== undefined) {
      return res.json(cached)
    }

    const books = await prisma.book.findMany({
      where: {
        userId: req.user.id,
      },

      include: {
        readingProgress: {
          where: { userId: req.user.id },
          take: 1,
        },
      },

      orderBy: [
        { lastReadAt: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
      ],
    })

    const shaped = books.map((book) => ({
      id: book.id,
      title: book.title,
      author: book.author,
      coverUrl: book.coverUrl,
      cloudSynced: book.cloudSynced,
      seSlug: book.seSlug,
      lastReadAt: book.lastReadAt,
      createdAt: book.createdAt,
      percentage: book.readingProgress[0]?.percentage ?? 0,
      cfi: book.readingProgress[0]?.cfi ?? null,
      last_read: book.readingProgress[0]?.updatedAt ?? null,
    }))

    await writeCache(cacheKey, shaped, 120)

    return res.json(shaped)
  } catch (err) {
    console.error('Fetching books failed:', err)

    return res.status(500).json({
      error: 'Failed to fetch books',
    })
  }
})

// ── DELETE /api/books/:bookId ────────────────────────────────────────────────
// Removes the book and everything hanging off it (progress, highlights,
// summaries, shelf entries — via ON DELETE CASCADE; chats keep their history
// with bookId set to NULL) plus the user's cloud copy of the EPUB.
router.delete('/:bookId', async (req, res) => {
  const { bookId } = req.params
  const userId = req.user.id
  try {
    const book = await prisma.book.findFirst({ where: { id: bookId, userId } })
    if (!book) return res.status(404).json({ error: 'Book not found' })

    await prisma.book.delete({ where: { id: bookId } })
    if (book.cloudSynced) await deleteEpub(bookId)   // logs, never throws

    await deleteCache(cacheKeys.books(userId))
    await deleteCache(cacheKeys.progress(userId, bookId))
    return res.json({ deleted: true })
  } catch (err) {
    console.error('Deleting book failed:', err)
    return res.status(500).json({ error: 'Failed to delete book' })
  }
})

// ── GET /api/books/:bookId/progress ──────────────────────────────────────────

router.get('/:bookId/progress', async (req, res) => {
  const { bookId } = req.params
  const userId = req.user.id
  const cacheKey = cacheKeys.progress(userId, bookId)

  try {
    const cached = await readCache(cacheKey)

    if (cached !== null && cached !== undefined) {
      return res.json(cached)
    }

    const progress = await prisma.readingProgress.findUnique({
      where: {
        userId_bookId: { userId, bookId },
      },
    })

    const result = progress ?? null

    await writeCache(cacheKey, result, 300)

    return res.json(result)
  } catch (err) {
    console.error('Fetching progress failed:', err)

    return res.status(500).json({
      error: 'Failed to fetch progress',
    })
  }
})

// ── POST /api/books/:bookId/progress ─────────────────────────────────────────
// Save progress and update library ordering.

router.post('/:bookId/progress', async (req, res) => {
  const { bookId } = req.params
  const userId = req.user.id
  const { cfi, percentage } = req.body

  if (!cfi) {
    return res.status(400).json({ error: 'cfi required' })
  }

  if (
    percentage !== undefined &&
    (!Number.isFinite(percentage) ||
      percentage < 0 ||
      percentage > 100)
  ) {
    return res.status(400).json({
      error: 'percentage must be between 0 and 100',
    })
  }

  try {
    // Confirm ownership before writing progress.
    const book = await prisma.book.findFirst({
      where: { id: bookId, userId },
      select: { id: true },
    })

    if (!book) {
      return res.status(404).json({ error: 'Book not found' })
    }

    const [progress] = await prisma.$transaction([
      prisma.readingProgress.upsert({
        where: {
          userId_bookId: { userId, bookId },
        },

        update: {
          cfi,
          percentage: percentage ?? 0,
        },

        create: {
          userId,
          bookId,
          cfi,
          percentage: percentage ?? 0,
        },
      }),

      prisma.book.updateMany({
        where: { id: bookId, userId },
        data: { lastReadAt: new Date() },
      }),
    ])

    await Promise.all([
      deleteCache(cacheKeys.progress(userId, bookId)),
      deleteCache(cacheKeys.books(userId)),
    ])

    return res.json(progress)
  } catch (err) {
    console.error('Saving progress failed:', err)

    return res.status(500).json({
      error: 'Failed to save progress',
    })
  }
})

// ── GET /api/books/:bookId/highlights ────────────────────────────────────────

router.get('/:bookId/highlights', async (req, res) => {
  const { bookId } = req.params
  const userId = req.user.id
  const cacheKey = cacheKeys.highlights(userId, bookId)

  try {
    const cached = await readCache(cacheKey)

    if (cached !== null && cached !== undefined) {
      return res.json(cached)
    }

    const highlights = await prisma.highlight.findMany({
      where: { userId, bookId },
      orderBy: { createdAt: 'desc' },
    })

    await writeCache(cacheKey, highlights, 300)

    return res.json(highlights)
  } catch (err) {
    console.error('Fetching highlights failed:', err)

    return res.status(500).json({
      error: 'Failed to fetch highlights',
    })
  }
})

// ── POST /api/books/:bookId/highlights ───────────────────────────────────────

router.post('/:bookId/highlights', async (req, res) => {
  const { bookId } = req.params
  const userId = req.user.id
  const { cfi, text, note, color } = req.body

  if (!cfi || !text) {
    return res.status(400).json({
      error: 'cfi and text required',
    })
  }

  try {
    const book = await prisma.book.findFirst({
      where: { id: bookId, userId },
      select: { id: true },
    })

    if (!book) {
      return res.status(404).json({ error: 'Book not found' })
    }

    const highlight = await prisma.highlight.create({
      data: {
        userId,
        bookId,
        cfi,
        text,
        note: note ?? null,
        color: color ?? '#E8A83866',
      },
    })

    await deleteCache(cacheKeys.highlights(userId, bookId))

    return res.status(201).json(highlight)
  } catch (err) {
    console.error('Saving highlight failed:', err)

    return res.status(500).json({
      error: 'Failed to save highlight',
    })
  }
})

// ── DELETE /api/books/:bookId/highlights/:id ──────────────────────────────────

router.delete('/:bookId/highlights/:id', async (req, res) => {
  const { bookId, id } = req.params
  const userId = req.user.id

  try {
    const deleted = await prisma.highlight.deleteMany({
      where: {
        id,
        bookId,
        userId,
      },
    })

    if (deleted.count === 0) {
      return res.status(404).json({
        error: 'Highlight not found',
      })
    }

    await deleteCache(cacheKeys.highlights(userId, bookId))

    return res.json({ success: true })
  } catch (err) {
    console.error('Deleting highlight failed:', err)

    return res.status(500).json({
      error: 'Failed to delete highlight',
    })
  }
})

// ── GET /api/books/:bookId/summaries ─────────────────────────────────────────

router.get('/:bookId/summaries', async (req, res) => {
  const { bookId } = req.params
  const cacheKey = cacheKeys.summaries(bookId)

  try {
    // Preserve the existing shared, book-level summary behavior.
    const cached = await readCache(cacheKey)

    if (cached !== null && cached !== undefined) {
      return res.json(cached)
    }

    const summaries = await prisma.chapterSummary.findMany({
      where: { bookId },
      orderBy: { createdAt: 'asc' },
    })

    await writeCache(cacheKey, summaries, 3600)

    return res.json(summaries)
  } catch (err) {
    console.error('Fetching summaries failed:', err)

    return res.status(500).json({
      error: 'Failed to fetch summaries',
    })
  }
})

// ── POST /api/books/:bookId/summaries ────────────────────────────────────────

router.post('/:bookId/summaries', async (req, res) => {
  const { bookId } = req.params
  const { chapterCfi, summary } = req.body

  if (!chapterCfi || !summary) {
    return res.status(400).json({
      error: 'chapterCfi and summary required',
    })
  }

  try {
    const saved = await prisma.chapterSummary.upsert({
      where: {
        bookId_chapterCfi: { bookId, chapterCfi },
      },

      update: { summary },

      create: {
        bookId,
        chapterCfi,
        summary,
      },
    })

    await deleteCache(cacheKeys.summaries(bookId))

    return res.status(201).json(saved)
  } catch (err) {
    console.error('Saving summary failed:', err)

    return res.status(500).json({
      error: 'Failed to save summary',
    })
  }
})

// ── POST /api/books/:bookId/recap ────────────────────────────────────────────

router.post('/:bookId/recap', async (req, res) => {
  const { bookId } = req.params
  const userId = req.user.id
  const { progress = 0 } = req.body

  if (
    !Number.isFinite(progress) ||
    progress < 0 ||
    progress > 100
  ) {
    return res.status(400).json({
      error: 'Invalid progress',
    })
  }

  try {
    // Authorization must happen before cache lookup.
    const book = await prisma.book.findFirst({
      where: { id: bookId, userId },
      select: { title: true, author: true },
    })

    if (!book) {
      return res.status(404).json({ error: 'Book not found' })
    }

    const bucket = Math.floor(progress / 5) * 5
    const cacheKey = cacheKeys.recap(userId, bookId, bucket)

    const cached = await readCache(cacheKey)

    if (cached !== null && cached !== undefined) {
      return res.json(cached)
    }

    const summaries = await prisma.chapterSummary.findMany({
      where: { bookId },
      orderBy: { createdAt: 'asc' },
      take: 10,
      select: { summary: true },
    })

    const [chapter, overall] = await Promise.all([
      generateRecap(book, summaries, 'chapter', progress),

      summaries.length > 0
        ? generateRecap(book, summaries, 'overall', progress)
        : Promise.resolve(''),
    ])

    const result = { chapter, overall }

    await writeCache(cacheKey, result, 86400)

    return res.json(result)
  } catch (err) {
    console.error('Generating recap failed:', err)

    return res.status(500).json({
      error: 'Failed to generate recap',
    })
  }
})

export default router
