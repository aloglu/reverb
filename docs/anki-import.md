# Import from Anki

reverb imports Anki packages with their schedules and review history. Your cards keep their due dates, and FSRS continues from the memory state that Anki had.

## Import a Package

1. In Anki, select **File → Export**.
2. Select **Anki Deck Package (.apkg)** or **Anki Collection Package (.colpkg)**.
3. To keep your schedule, select **Include scheduling information**. To keep images, select **Include media**.
4. In reverb, open **Settings → Data → Import Anki Package** and choose the file.

reverb then shows a report. The report gives what it imported and what it changed.

reverb reads packages from current Anki versions and packages exported with **Support older Anki versions**. Tests use packages made by Anki 26.9.5 itself. reverb was not tested with packages from Anki 2.0.

## What Comes Over

| In Anki | In reverb |
| --- | --- |
| Deck | Stack. A subdeck gets the full path as its name, for example `Languages › Spanish`. |
| Deck options preset | Preset with the same name, daily limits, desired retention, maximum interval and FSRS settings. |
| Per-deck "This deck" limits | The stack's own limits. |
| Note with several cards (for example, Basic and reversed, or c1 and c2 in a cloze) | One reverb card for each Anki card, each with its own schedule. |
| Cloze deletions | Cloze cards. A cloze hint (`{{c1::Ottawa::city}}`) becomes the card hint. |
| Schedule | Due date, stability and difficulty. These are the same as in Anki, so your intervals do not change. |
| Collection that uses SM-2 (FSRS off) | reverb calculates the FSRS memory state from your review history, as Anki does when you turn FSRS on. |
| Review history | Past reviews, for the stats screen. |
| Tags | Kept with each card. reverb has no tag screen yet. |
| Suspended cards | Suspended. |
| First image on each side | The card's front or back image (PNG, JPEG, WebP or GIF, up to 5 MB). |

## What Changes

reverb cards are plain text with one image on each side. The import report counts each item below.

- **Formatting** such as bold, colors and tables becomes plain text. Line breaks and list items are kept.
- **Sounds** are removed. reverb cannot play audio.
- **Second and later images** on one side are removed.
- **Image Occlusion** cards are skipped.
- **"Type in the answer"** cards become normal cards. To type your answers, choose **Typed Recall** on the study screen.
- **Buried** cards can be studied at once. **Flags** are removed.
- **Learning steps** come from reverb, not from the Anki preset. A card in learning continues with reverb's steps.
- **Deck-level desired retention** and **"Today only"** limits are not imported. The preset values are used.
- **Cards in a filtered deck** go back to their home deck.

## Import Again

reverb remembers each Anki card it imported. If you import the same package again, it skips those cards and adds only new ones. It does not change cards that it imported before.

## FSRS Settings from Anki

A preset from Anki keeps Anki's FSRS settings, so your intervals stay the same as in Anki. **Settings → Study** shows **FSRS Settings: From Anki** for such a preset. Select **Use Defaults** to change to reverb's default FSRS settings. This cannot be undone.

## Large Packages

reverb accepts packages up to 1024 MB. Change this limit with `IMPORT_MAX_MB`. A proxy in front of reverb can have a lower limit. For example, Cloudflare allows 100 MB on its Free plan. See [Large Uploads](deployment.md#large-uploads-anki-packages).

- Each user can run one import at a time, and the server runs at most two at a time.
- The server needs free disk space of about three times the file size. If it does not have it, it refuses the file.
- reverb saves the cards in parts of 500. Other users can study between the parts. While reverb reads the package, other requests wait: about half a second for 30,000 cards.
- If an import fails, reverb removes everything that the import saved. If the server stops during an import, some cards can stay. Import the same package again: reverb adds only the missing cards.
