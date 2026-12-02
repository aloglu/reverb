# Optional AI Generation

AI card drafting is 100% optional. Manual flashcards, spaced repetition, stats, and import/export work completely without any API key. When AI is set to **Disabled**, all AI controls stay hidden.

## Supported Providers

- **OpenRouter**
- **OpenAI**
- **Anthropic**
- **Google Gemini**

All four providers run through one structured-output pipeline so generated cards always follow valid Basic and Cloze (`{{word}}`) formats.

## Key Security

reverb derives a dedicated AES-256-GCM encryption key from `REVERB_SECRET` using HKDF. Both server keys and user keys are encrypted before saving to SQLite and are never sent back to the browser.

## Server Shared Key vs. Bring Your Own Key (BYOK)

- **Server Shared Key (Admin):** Configure one encrypted server key in **Settings → Server Admin**. Toggle shared-key access per member. Each shared-key user has a monthly USD spend limit and a monthly token fallback cap.
- **Bring Your Own Key (BYOK):** Any user can choose **My Own Key (BYOK)** in **Settings → AI Generation** and save their own encrypted provider key.

## Staging Workflow & Smart Deck Detection

Generated cards never bypass your review:
1. Open **Create (`+`) → AI Assist** and paste notes or describe a topic.
2. If you name a deck in your prompt (for example, *"Create 10 flashcards for economics in an Economics deck"*), reverb matches an existing stack case-insensitively or pre-fills **+ New Stack…** with that name.
3. Review the **Staging Queue** to edit, keep, or drop cards before clicking **Keep Cards**.
