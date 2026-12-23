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

When you save a key or another model, reverb first sends the provider one very short request. If the provider refuses the key or does not know the model, nothing is saved and Settings says why. If the test cannot tell (no connection, no credit left), the key is saved with a warning. This test costs far less than a cent and is not in **Monthly Usage**.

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

To change only the model, leave the key field empty: the saved key stays. A different provider needs its own key.

## Drafting Cards

Generated cards never go into a stack before you add them:

1. Open **Add Cards → AI Assist** and paste notes or an article, or name a topic. You can also write what you want: how many cards, for whom, in which language.
2. Select **Draft Cards**. The cards come in one after the other, as the model writes them.
3. Review the drafts. Tap a draft to change it, or leave it out with the X. **Add Cards** saves the rest.

If the notes name a stack (for example, *"Create 10 flashcards for economics in an Economics deck"*), the drafts go to that stack, or to a new one with that name.

After the first draft:

- **Draft More** adds cards from the same notes. The drafts that you have stay, with your changes.
- **Ask for a change** changes all drafts by a request in words, such as "shorter answers" or "translate to German". It can also add, merge, or remove drafts. A removed draft stays in the list, left out, until you add the cards.
- **Redo**, under a draft that you opened, writes that one again in another way.
- **Undo Change** brings back the drafts from before the last change or redo.
- **Start Over** clears the notes and the drafts.

Cards that the stack or the drafts already have are left out. If there is nothing new in the notes, reverb says so. If you choose another stack for the drafts, reverb compares them with that one too: the drafts that it has already are left out, and you can put them back.

### Instructions for One Stack

In **Edit Stack**, **AI Instructions** holds what the model must always do for that stack, such as "answers in Spanish, with one example". The model also sees a few of the stack's newest cards, so that new cards look like them.

### Rewriting a Card You Keep Forgetting

A card that you forgot 8 times is marked as a leech. Often the card is badly written: it asks for several things at once, or its question is vague. With AI on, **Rewrite** asks the model for something better: one clearer card, or up to 4 cards with one fact each. You find it in the message that Study shows, and under the open card on the stack page.

You can change each suggestion, leave it out, or **Try Again** for other ones. Your card stays as it is until you select **Replace**. The first new card then takes its place, with its pictures and its study history, and the others are added to the same stack. All of them start as new cards. This cannot be undone.

If you close the sheet while the model writes, the request stops.

### The Work Runs on the Server

You can leave the page, lock the phone or lose the connection: the model goes on, and the notes and drafts are saved on the server for you alone. A message says when they are ready. Because no request stays open, the time limit of a proxy (Cloudflare ends a request after about 100 seconds) does not matter.

### Limits

- Notes: 50,000 characters for one draft.
- **Cards per Draft** (Settings → AI): 25, up to 100. At most 300 drafts can wait.
- Time: a draft that is not done after 10 minutes is stopped. The cards that were ready stay. A rewrite has 90 seconds.
- 60 requests to the model in an hour for each user, one at a time.
- If the server restarts during a draft, the cards that were ready stay. **Draft More** continues.

## What Is Sent to the Provider

Your notes, your request, the stack's name and AI Instructions, the names of your stacks, and short lines from the cards in the selected stack (up to 10,000 characters, so that they are not repeated) with a few whole cards as examples. For a rewrite: the card, and how often you forgot it. Images and the rest of your study history are never sent.
