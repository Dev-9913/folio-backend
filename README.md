# Folio API

The backend for [Folio](https://github.com/Dev-9913/folio-app), an AI reading
companion for Android. Node 20, Express, Prisma; deployed on Render (Docker).

This repo holds only the backend. The app and full source are in
[folio-app](https://github.com/Dev-9913/folio-app).

## Stack

| Part | Tech |
|---|---|
| Server | Express 4, helmet, rate limiting, morgan |
| Auth | Clerk (`@clerk/express`); users are created on their first call |
| Database | Supabase Postgres via Prisma 5 (migrations in `prisma/`) |
| File storage | Supabase Storage (backups of imported EPUBs) |
| Cache | Upstash Redis (AI answers, lists); every call has a timeout |
| AI | Google Gemini; images from Cloudflare Workers AI with a Hugging Face fallback |
| Store | Standard Ebooks catalog, scraped with cheerio |
| Payments | Razorpay (server-side orders + signature verification, test mode) |

## Routes

All routes are under `/api` and need a Clerk session, except the public Store
catalog routes, `/` and `/health`.

| Area | Routes |
|---|---|
| Users | `POST /users/sync` · `GET /users/me` |
| Books | `GET/POST /books` · `DELETE /books/:id` · `GET/POST /books/:id/progress` · highlights, summaries, recap |
| Shelves | `GET/POST /shelves` · `PATCH/DELETE /shelves/:id` · add / remove book |
| Highlights | `GET /highlights` · `GET /highlights/count` |
| Chats | `GET/POST /chats` · `GET/POST /chats/:id/messages` · `DELETE /chats/:id` |
| AI | `POST /ai/query` (explain / summarize / define) · `POST /ai/imagine` |
| Storage | `POST /storage/upload/:bookId` · `GET /storage/download-url/:bookId` |
| Store | `GET /store/featured` · `GET /store/books` · `GET /store/books/:slug` · `GET /store/subjects` · purchases |

## Running locally

```bash
cp .env.example .env        # fill in the keys
npm install
npm run db:migrate          # prisma migrate deploy
npm run dev                 # http://localhost:3001
```

Or with Docker: `docker build -t folio-api . && docker run --env-file .env -p 3001:3001 folio-api`.
The container runs `prisma migrate deploy` on start.

## Deploying (Render)

- Web service built from the `Dockerfile`.
- Set every variable from `.env.example` in Render's environment settings.
- Storage uses `SUPABASE_SECRET_KEY`; without it the server logs a warning
  at startup and falls back to the anon key.
