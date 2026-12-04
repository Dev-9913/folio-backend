import express from 'express'
import multer  from 'multer'
import { uploadEpub, getSignedUrl } from '../config/storage.js'
import { authenticate } from '../middleware/auth.js'
import { cacheDel } from '../config/redis.js'
import prisma from '../db/prisma.js'

const router  = express.Router()
// Store file in memory as buffer — no disk writes on server
const upload  = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } })

// Book IDs are 16 chars: hex for new per-user IDs, [a-z0-9_] for old store IDs.
// Rejecting anything else keeps odd values out of the storage object path.
const BOOK_ID_RE = /^[A-Za-z0-9_]{1,16}$/

// POST /api/storage/upload/:bookId — upload EPUB to Supabase Storage
// Only the book's owner may upload; a book that doesn't exist yet is created
// for the caller. Without this check any user could overwrite another user's
// file or flip their cloudSynced flag.
router.post('/upload/:bookId', authenticate, upload.single('epub'), async (req, res) => {
  try {
    const { bookId } = req.params
    if (!BOOK_ID_RE.test(bookId)) return res.status(400).json({ error: 'Invalid bookId' })
    if (!req.file) return res.status(400).json({ error: 'No file provided' })

    const existing = await prisma.book.findUnique({
      where:  { id: bookId },
      select: { userId: true },
    })
    if (existing && existing.userId !== req.user.id) {
      return res.status(403).json({ error: 'Book belongs to another user' })
    }

    // EPUBs are ZIP files — reject anything else. The client's mime type is
    // not trusted (Android pickers often send application/octet-stream, which
    // the bucket refuses), so the file is always stored as application/epub+zip.
    if (req.file.buffer.length < 4 || req.file.buffer[0] !== 0x50 || req.file.buffer[1] !== 0x4b) {
      return res.status(400).json({ error: 'File is not a valid EPUB' })
    }
    await uploadEpub(bookId, req.file.buffer, 'application/epub+zip')

    if (existing) {
      await prisma.book.update({ where: { id: bookId }, data: { cloudSynced: true } })
    } else {
      await prisma.book.create({
        data: {
          id:          bookId,
          userId:      req.user.id,
          title:       req.body.title  || 'Unknown',
          author:      req.body.author || 'Unknown',
          cloudSynced: true,
        },
      })
    }

    // GET /api/books caches the list (with cloudSynced) — drop it so other
    // devices see the book as downloadable straight away.
    await cacheDel(`books:${req.user.id}`)

    res.json({ success: true, bookId })
  } catch (err) {
    console.error('Upload error:', err.message)
    res.status(500).json({ error: 'Upload failed' })
  }
})

// GET /api/storage/download-url/:bookId — signed download URL (owner only)
router.get('/download-url/:bookId', authenticate, async (req, res) => {
  try {
    const { bookId } = req.params
    if (!BOOK_ID_RE.test(bookId)) return res.status(400).json({ error: 'Invalid bookId' })

    const book = await prisma.book.findFirst({
      where:  { id: bookId, userId: req.user.id },
      select: { cloudSynced: true },
    })
    if (!book) return res.status(404).json({ error: 'Book not found' })
    if (!book.cloudSynced) return res.status(404).json({ error: 'Book not uploaded' })

    const signedUrl = await getSignedUrl(bookId)
    res.json({ url: signedUrl })
  } catch (err) {
    console.error('Download URL error:', err.message)
    res.status(500).json({ error: 'Could not create download URL' })
  }
})

export default router
