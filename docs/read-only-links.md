# Read-only links

A read-only link gives your cards to a device, a website or a script. For example: an old e-reader on the wall, a home dashboard or a widget. It can read the cards that you choose. It cannot change anything.

The answers are data (JSON), not a web page. You decide how they look.

## Make a link

1. Open **Settings → Connections → Read-only Links** and choose **New Link**.
2. Give it a name, for example the device that will use it.
3. Choose **All Stacks** or only some stacks. **All Stacks** includes stacks that you add later.
4. Choose **Create Link**, then **Copy**.

Every member can have up to 20 links. Use one link for each device, so that you can stop one and keep the others.

- **Access** switches a link off at once. Switching it on saves the name and stacks in the form. The address stays the same.
- **Replace** makes a new address. The old one stops working at once.
- **Delete Link** cannot be undone.

## Keep the address secret

The address is the only key. Anyone who has it can read the cards of that link and see which are due. Nobody has to sign in.

- Do not put the address on a public page. If you did, use **Replace**.
- A web server or proxy in front of reverb can keep addresses in its log.
- A link never shows your name, your review history, suspended cards, drafts or stacks that you did not choose.
- If your account is recovered with a recovery link, all its read-only links are deleted.

If a proxy in front of reverb asks for a sign-in (for example Cloudflare Access), let `/api/feed/` pass without it. Otherwise a device gets the sign-in page and not your cards.

## Read the stacks

```sh
curl https://reverb.example.com/api/feed/YOUR-CODE
```

```json
{
  "due": 11,
  "stacks": [
    { "id": "stk_1", "name": "Vocabulary", "cards": 240, "due": 8 },
    { "id": "stk_2", "name": "Birds", "cards": 32, "due": 5 }
  ]
}
```

The first `due` is the number on Today. The daily limits for all stacks together can make it smaller than the sum of the stacks.

## Read the cards

```sh
curl "https://reverb.example.com/api/feed/YOUR-CODE/cards?show=all&every=30m"
```

| Option | What it does |
| --- | --- |
| `show=due` | The cards to study now, in study order. This is the default. |
| `show=studied` | The cards that you answered today and that do not come back today, newest first. |
| `show=all` | All cards. |
| `stack=ID` | Only one stack. Take the `id` from the list of stacks. |
| `every=30m` | One card that changes every 30 minutes. Use a number with `m`, `h` or `d`. All cards come once before one comes again. |
| `limit=5` | How many cards, from 1 to 500. The default is 100, or 1 with `every`. |
| `offset=100` | Skip this many cards, to read a long list in parts. It does nothing with `every`. |

```json
{
  "total": 240,
  "cards": [
    {
      "id": "crd_1",
      "stackId": "stk_1",
      "stack": "Vocabulary",
      "type": "cloze",
      "front": "The {{robin}} sings",
      "back": "It is *small*",
      "hint": "",
      "frontText": "The ____ sings",
      "backText": "The robin sings\nIt is small",
      "frontImage": null,
      "backImage": "https://reverb.example.com/api/feed/YOUR-CODE/media/med_1",
      "due": true
    }
  ]
}
```

- `total` is the number of cards that match, before `limit`.
- `type` is `basic` or `cloze`.
- `front`, `back` and `hint` are as you wrote them, with Markdown and `{{hidden words}}`.
- `frontText` and `backText` are plain text. The front hides the hidden words.
- `frontImage` and `backImage` are full addresses, or `null`. They work without a sign-in too.

A new version of reverb can add fields. It does not rename or remove the fields on this page.

### Show one card on a page

A browser on any website can read the link:

```html
<h1 id="front"></h1>
<p id="back"></p>
<script>
  async function show() {
    const answer = await fetch('https://reverb.example.com/api/feed/YOUR-CODE/cards?show=all&every=30m');
    const [card] = (await answer.json()).cards;
    if (!card) return;
    document.getElementById('front').textContent = card.frontText;
    document.getElementById('back').textContent = card.backText;
  }
  show();
  setInterval(show, 60000);
</script>
```

Everyone who can open this page can also read the address in it.

## Answers

A browser checks the link again before it reuses saved data or images. Switching off a link cannot erase copies that someone already saved.

| Status | Meaning |
| --- | --- |
| `200` | The data. |
| `304` | Nothing changed. You get this when you send the last `ETag` back as `If-None-Match`. |
| `400` | An option is wrong. `error` says which one. |
| `404` | The address is wrong, old or switched off, or the link does not have this stack or image. |
| `429` | Too many requests: more than 600 in one minute from one network address. Wait for the seconds in `Retry-After`. |

## Trash, backups and moves

- A stack in Trash leaves its links. When you restore it, it is in them again.
- If the last stack of a link is gone, the link shows no cards. It never shows other stacks instead.
- A backup includes the links. After a restore they are all off, so that an old address does not open again without you. Switch on the ones that you still use. Their addresses stay the same if `REVERB_SECRET` is the same. With another secret, choose **Make New Address**.
