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

- **Server Shared Key (Admin):** In **Settings → AI**, set **Key Source** to **Server Shared Key** and save one encrypted server key. Then open a member in **Settings → Members** (**Edit**) and turn on **Server Shared Key**. Each member with access has a **Monthly Spend Limit** in USD and a **Monthly Token Limit** as a fallback. A limit of `0` means no limit.
- **Bring Your Own Key (BYOK):** Any user can choose **My Own Key (BYOK)** in **Settings → AI** and save their own encrypted provider key.

Server Shared Key access is a permission, not a setting change for the member. A member with access can switch between the shared key, their own key, and Disabled at any time, and keeps access. If you turn access off, a member on the shared key goes to Disabled.

## Default Models

If you leave **Model ID** empty, reverb uses a low-cost current model:

| Provider | Default model |
|---|---|
| OpenRouter | `anthropic/claude-haiku-5.5` |
| OpenAI | `gpt-6-luna` |
| Anthropic | `claude-haiku-5-5` |
| Google Gemini | `gemini-3.5-flash-lite` |

## How Spend Is Counted

- **OpenRouter** reports the real cost of each request. reverb records that cost.
- **OpenAI, Anthropic, and Google** do not report a cost. reverb estimates it from the token counts and the list price of the default models. For any other model, reverb uses a high rate ($3 input / $15 output per million tokens), so the estimate is more likely to be too high than too low.
- The **Monthly Token Limit** counts only requests whose cost reverb must estimate. OpenRouter reports the real cost of a finished draft, so the token limit applies to OpenRouter only for failed attempts.
- A request that fails after the model answered (for example, an answer in the wrong format) still counts, because the provider charges for it. **Monthly Usage** shows `est.` when some of the month's spend is an estimate.

## Long Drafts

A draft of many cards can take several minutes. reverb waits up to 10 minutes for the provider, then stops and says so. That is enough for the largest draft (100 cards) with usual models.

A proxy in front of reverb can have a shorter limit of its own. Cloudflare, for example, ends a request that gets no answer for about 100 seconds. If long drafts fail behind a proxy, ask for fewer cards at a time, choose a faster model, or raise the proxy's limit.

To change only the model, leave the key field empty: the saved key stays. A different provider needs its own key.

## Staging Workflow & Smart Deck Detection

Generated cards never bypass your review:
1. Open **Create (`+`) → AI Assist** and paste notes or describe a topic.
2. If you name a deck in your prompt (for example, *"Create 10 flashcards for economics in an Economics deck"*), reverb matches an existing stack case-insensitively or pre-fills **+ New Stack…** with that name.
3. Review the **Staging Queue** to edit, keep, or drop cards before clicking **Keep Cards**.
