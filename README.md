# reverb

**reverb** is an open-source, self-hosted flashcard app built around spaced repetition and AI agents.

Create cards through your preferred AI agent using the Model Context Protocol (MCP). Review them in reverb, study at your own pace, and let the scheduling algorithm determine when you should revisit each card.

reverb is designed to work best with a connected AI agent. You can still create individual cards manually, edit your library and study without one.

## How it works

Ask your agent something like

> Create 20 flashcards about how modern cameras work. Include practical examples and send them to reverb for review.

Your cards appear in **Drafts**, where you can edit, exclude or accept them. Once added to a stack, they become part of your study schedule.

Your agent can also help you study, identify difficult cards, organize stacks and track your progress.

## Features

- **Spaced repetition** — FSRS scheduling, daily study limits and Free Practice.
- **Flashcards** — Front and back, fill-in-the-blank, images and hints.
- **Recall modes** — Flip cards or type your answers.
- **Text to speech** — Listen to cards at normal or slow speed, with the device's voice or an AI voice through OpenRouter. Off by default.
- **Notifications** — Daily reminders, alerts for new drafts and approvals, and a due count on the app icon. Each device chooses its own.
- **Connected agents** — A built-in MCP server with OAuth authorization and configurable permissions.
- **Read-only links** — Show the cards you choose on another device, website or script. Off until you make a link.
- **Drafts and Trash** — Review proposed cards and recover deleted items.
- **History** — See what you and your assistants changed in the last 30 days, and undo it.
- **Learning statistics** — Retention, streaks, activity and review forecasts.
- **Data portability** — JSON and CSV import and export.
- **Self-hosting** — One Docker container, passkey authentication, multiple accounts and automatic backups.

## Documentation

- [Installation and deployment](docs/deployment.md)
- [Connecting an AI agent](docs/mcp.md#connect-an-assistant)
- [Read-only links](docs/read-only-links.md)
- [Passkeys and administration](docs/auth-and-admin.md)
- [Local development](docs/development.md)

## License

Released under the [MIT License](https://github.com/aloglu/reverb/blob/main/LICENSE).
