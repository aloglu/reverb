# reverb — Project Guidelines & Settled Decisions

## Overview
**reverb** is a self-hosted, open-source, general-purpose flashcard and spaced repetition (SRS) web app (PWA) that works with the user's own AI agent through an optional MCP server.
- **Primary UX:** Mobile-priority PWA (designed for quick daily micro-breaks) without treating desktop as an afterthought.
- **Audience:** Shaped by the author's taste and priorities, while staying intuitive and clean for anyone self-hosting from GitHub.
- **Current Phase:** v1 production app is implemented and packaged in Docker, with ongoing polish and feature iterations.

---

## Architecture & Deployment
- **Packaging:** Single Docker container built via GitHub Actions, serving both frontend and API from **one internal HTTP port**.
- **Hosting & Security:**
  - Tunnel- and reverse-proxy-friendly (Cloudflare Tunnel, Caddy, Nginx, Traefik, Tailscale Serve). Must not require users to open ports.
  - Require an explicit `APP_URL` env var (defaulting to `http://localhost:3000` in dev) as the single source of truth for WebAuthn `rpID` and `origin`, while still respecting `X-Forwarded-*` headers for client IPs and secure cookies.
  - Require a `REVERB_SECRET` env var (never written to `/data`), deriving separate subkeys via HKDF for session signing and AES-256-GCM encryption of stored secrets (the text to speech key, push subscriptions and the addresses of read-only links).
- **Stack:** Unified TypeScript
  - **Frontend:** React, Vite, Tailwind CSS, PWA manifest/service worker (online-first with local retry queue for failed review submissions on flaky mobile connections).
  - **Backend:** Hono (Node.js) serving API + static frontend bundle.
  - **Database:** SQLite (WAL mode) with Drizzle ORM and versioned schema migrations, persisted with uploaded card media in a single mounted Docker volume (`/data`).
  - **One change at a time:** All members share one SQLite connection, and every other statement waits while a transaction is open. So never wait for something slow inside a transaction: no request to another server, no AI model, no push service. Do the slow work first, then open a short transaction and check again that nothing changed (for MCP tools: `Operation.load`).
  - **Core Libraries:** `ts-fsrs` (FSRS scheduling), `@simplewebauthn` (Passkeys), `@modelcontextprotocol/server` (MCP), `web-push` (notifications), Zod (validation).

---

## Settled Product Requirements (v1)

### Learning & Cards
- **General-purpose:** Not restricted to language learning; stacks can cover any topic.
- **Card types:** Basic (Front/Back) and Cloze (`{{word}}` syntax with an editor "Hide word" helper). Extensible schema with `hint`, optional front/back images, and `suspended` status.
- **Study modes:**
  - FSRS-scheduled daily review (default) + Free Practice mode (does not alter SRS state).
  - Flip-and-rate recall (default) + optional **Typed recall** mode (normalized case/punctuation with visual character diff; user always picks final FSRS rating).
  - Optional **Show Next Interval** toggle in Settings (`in 1m`, `in 12h`, `in 3d`, `in 8d`).
- **Editing:** Full-screen **Create** view for one card at a time, a slide-up edit sheet during review with the Manual card editor, cards changed in place in their rows in Stack Index (as in Drafts), both saving on their own, and clean batch editing in Stack Index (multi-select, move with undo, suspend, delete).
- **Stats:** Learning stats view backed by an append-only `review_logs` table (retention rate, daily reviews/streak, 7-day forecast, card maturity breakdown, 4-week activity heatmap, and per-stack health). Users can clear their own history in Settings under Account; cards keep their schedule, and today's limits stay used.
- **History:** **Settings → History and Trash** shows the last 30 days of changes by the member and by assistants, one line each, grouped by day. A line opens to what changed (before and after); its Undo key stays on the line, never in what opens. Autosaved edits of one card and cards added one after another join into one line. Ratings are one line for each study session, made from `review_logs`. New routes and tools that change the library must record it (`services/history.ts`), in the same transaction.
- **Text to speech:** Opt-in per-user preference (off by default) in **Settings → Text to Speech** adding a **Listen** key to the study header beside Undo and Hint, three equal keys that go pale when they have nothing to do (tap for normal speed, hold 350 ms for 1/4 speed). On phones and tablets it can be dragged to either edge, and Undo and Hint open up over its place. Reads only the visible plain text (Cloze front hides blanks; Markdown stripped). Works with each device's built-in voice by default, or with an admin-configured OpenRouter key and speech model (encrypted at rest, never returned to browsers, no server-side audio storage); each person picks their own voice (with a sample), and the app keeps the newest 300 recordings on the device per card/side/text/model/voice (removed at sign-out), falling back to the device voice for one tap if AI fails or times out.
- **Read-only links:** Optional, for every member. A secret address (`/api/feed/<code>`) gives the chosen stacks and cards as JSON to a device, website or script: no sign-in, no changes, no owner name or review history. There is no public profile and no ready-made web page. Each member manages their links in **Settings → Connections**. The answers are for other people's code: add fields, never rename or remove them. A link never falls back to other stacks, and a restored backup has its links switched off.
- **Data portability:** JSON and CSV import/export per stack behind a clean adapter boundary. reverb has its own data formats and design; it does not import or export Anki packages, and its design does not follow Anki.

### Multi-User & Auth
- **Passkey-only (WebAuthn):** No usernames/passwords and no SMTP/email requirement. HTTPS (or `localhost`) is a documented prerequisite.
- **Instance Admin:** First-run setup creates the admin. It asks for a setup code that is printed in the server log, so only the person who runs the server can claim it. Admin onboards members via one-time invite links and can generate one-time recovery links for locked-out users.
- **Admin recovery:** Container CLI command to mint a one-time admin recovery link if locked out.

### AI Agents (MCP)
- **100% optional:** Manual flashcards and SRS must work completely without an agent. The admin turns the MCP server on.
- **No AI model inside reverb:** An agent that the user connects makes the cards. There is no AI chat or card generation in the app. (The earlier in-app AI drafting was removed in 0.4.0.)
- **Permissions:** Each user chooses `Off`, `Ask` or `Allow` for each kind of action. `Ask` waits for the user's approval in reverb or in the agent's own form. Permissions are the only control: a tool has no mode of its own that asks again.
- **Drafts first:** Cards from an agent go to **Drafts** (keep, edit, or leave out) before they join a stack. **Add cards directly** is off by default.
- **Stack names:** A new batch needs an existing stack or a name for a new one. The agent uses the name the user gave, asks if an existing stack fits, and otherwise picks a short, relevant name. The stack is made only when its cards are added.
- **Images from the web:** An agent sends links with `add_images`, in a step after the cards, so drafts never wait for approval of the images. reverb downloads each image once, keeps its own copy and never shows an image from another site. It opens only public `https` addresses. The approval shows the whole links.
- **Trash:** Deleted cards, stacks and batches can be restored for a set number of days.
- **Notifications:** Opt-in for each device: study reminder, new drafts, approvals, and the app icon badge. A notification never contains card text.

---

## Design Principles (Settled)
- **Modern tactile skeuomorphism:** Resemblance without literal imitation (e.g., stacked cards with flush tilting `due`/`done` tags on the back-most card, zero-blur tactile key buttons with a crisp `2px`/`3px` physical edge, and neutral rating keycaps with colored legends).
- **Themes & Sound:** Token-based theme system supporting Light, Dark, and System modes across 26 built-in themes, paired with optional tactile sounds, off by default (Paper, Chime, Droplet, Mechanical, or Wood). **Prism** is the default: a bright, quiet page, a black key, and the app icon's six colors on small things only. The others have one color each: **Carmine** (red), **Sienna** (orange), **Ochre** (yellow), **Viridian** (green), **Teal**, **Indigo** (blue), **Mauve** (purple), **Rose** (pink) and **Ash** (neutral). Each desk has a slight gradient. These ten are the **Solid** themes. The sixteen **Glow** themes (`styles/glow.css`) have one soft light behind the card that fades with no visible band, ring or edge, and a card and keys in the colors of that light: Aegean, Arctic, Aurora, Ayshe, Dusk, Ember, Firefly, Honey, Lagoon, Lamplight, Midnight, Moonlight, Orchid, Pride, Sunset and Trans. People choose one in **Settings → Theme**, a popup with filters by mood (Calm, Dreamy, Fresh, Neutral, Warm) that also change with a sideways swipe, by touch or trackpad. Groups, filters and themes run from A to Z. Never put a dark hard shadow or outline around a key or a card: an edge stays close in tone to the key, and the lip of a filled key is paler than the key.
- **App icon:** "Echo", a card that repeats with a longer gap each time, in the six rainbow colors on warm paper (`#F4EBDA`). The same mark, without the background, stands beside the name.
- **Zero AI-UI clichés:** Avoid hover-floating cards, subtle blurry elevation shadows on buttons, colored one-sided borders, redundant filler subtitles/descriptions, badge clutter, and sparkle-branded "AI Studio" screens.
- **Card clarity:** Keep study cards serene and spacious—spread stack metadata, edit controls, and hints cleanly onto the surrounding page rather than cramming them onto the card face.
- **Purposeful motion:** Smooth, responsive spring choreography and tactile micro-interactions (stack right-side fan, sliding toggles, 3D lift-and-flip arc, swipe physics) that spark joy without slowing reviews down.
- **Clean separation:** Dedicated **Settings** page for preferences, passkeys, connections, the text to speech key, and server admin controls—never mixed into the card creation/drafting view. Long lists (saved backups, assistants, history, passkeys, members) open in a popup. Something that is hard to take back asks in a popup with Cancel and a red key (`Warning.tsx`), never inline in the row. Dropdowns share one width, and number and time fields are as wide as their longest value.
- **Intuitiveness everywhere:** Prioritize clarity across UI, installation, and documentation.
