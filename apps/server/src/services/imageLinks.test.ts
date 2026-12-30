import test from 'node:test';
import dns from 'node:dns/promises';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { imageLink, loadImages, type OpenImage } from './imageLinks.js';
import { PrivateAddress, publicAddresses } from './publicAddress.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFgAI/ScL6OwAAAABJRU5ErkJggg==', 'base64');
type Fake = { status?: number; type?: string; to?: string; body?: Buffer; chunks?: number; length?: number; hang?: boolean };
/** A small web, with no network. */
function web(pages: Record<string, Fake>) {
  const seen: string[] = [];
  let open = 0;
  const most = { open: 0 };
  const get: OpenImage = async (url, signal) => {
    seen.push(url.href);
    most.open = Math.max(most.open, ++open);
    const page = pages[url.href];
    if (!page) throw new Error('connection refused');
    return {
      status: page.status ?? (page.to ? 302 : 200),
      headers: { 'content-type': page.type ?? 'image/png', location: page.to, 'content-length': page.length === undefined ? undefined : String(page.length) },
      body: (async function* () {
        if (page.hang) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        for (let i = 0; i < (page.chunks ?? 1); i++) yield page.body ?? PNG;
      })(),
      close: () => void open--,
    };
  };
  return { get, seen, most, open: () => open };
}

test('only plain https links to websites are image links', () => {
  assert.equal(imageLink('https://Example.com/a b.png#part'), 'https://example.com/a%20b.png');
  for (const bad of ['http://example.com/a.png', 'ftp://example.com/a.png', 'data:image/png;base64,AAAA', 'file:///etc/passwd', 'https://me:pw@example.com/a.png', 'https://example.com:8443/a.png', 'a.png', ''])
    assert.equal(imageLink(bad), null, bad);
});

test('an address on this server or its network is never opened', async () => {
  const signal = AbortSignal.timeout(5000);
  for (const host of ['127.0.0.1', 'localhost', '10.0.0.5', '192.168.1.1', '172.16.0.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])
    await assert.rejects(publicAddresses(host, signal), PrivateAddress, host);
  assert.equal((await publicAddresses('1.1.1.1', signal))[0].address, '1.1.1.1');
  // The real download, with no fake.
  const links = ['https://127.0.0.1/a.png', 'https://[::1]/a.png', 'https://2130706433/a.png', 'https://localhost/a.png'].map((l) => imageLink(l)!);
  const loaded = await loadImages(links);
  for (const link of links) assert.equal(typeof loaded.get(link), 'string', link);
  assert.equal(loaded.get(links[0]), 'This address is not on the public internet.');
  assert.equal(loaded.get(links[1]), 'This address is not on the public internet.');
  assert.equal(loaded.get(links[2]), 'This address is not on the public internet.', 'an address written as one number');
});

test('each link gives its image or its own reason, and one bad link does not stop the others', async () => {
  const site = 'https://a.example/';
  const { get, seen, most, open } = web({
    [site + 'ok']: {},
    [site + 'moved']: { to: '/ok' },
    [site + 'loop']: { to: '/loop' },
    [site + 'inside']: { to: 'http://192.168.1.1/x.png' },
    [site + 'page']: { type: 'text/html; charset=utf-8' },
    [site + 'svg']: { type: 'image/svg+xml' },
    [site + 'gone']: { status: 404 },
    [site + 'closed']: { status: 403 },
    [site + 'busy']: { status: 429 },
    [site + 'text']: { type: 'image/png', body: Buffer.from('this is only a text file') },
    [site + 'says-large']: { length: 6 * 1024 * 1024 },
    [site + 'is-large']: { body: Buffer.alloc(1024 * 1024), chunks: 6 },
  });
  const names = ['ok', 'moved', 'loop', 'inside', 'page', 'svg', 'gone', 'closed', 'busy', 'text', 'says-large', 'is-large', 'nobody', 'ok'];
  const loaded = await loadImages(names.map((n) => site + n), undefined, get);
  const said = (name: string) => loaded.get(site + name);
  assert.deepEqual(said('ok'), PNG);
  assert.deepEqual(said('moved'), PNG);
  for (const [name, words] of Object.entries({
    loop: /never reaches/,
    inside: /does not open/,
    page: /web page/,
    svg: /PNG version/,
    gone: /nothing at this address \(404\)/,
    closed: /refused the download \(403\)/,
    busy: /429/,
    text: /not a PNG/,
    'says-large': /larger than 5 MB/,
    'is-large': /larger than 5 MB/,
    nobody: /download failed/,
  }))
    assert.match(String(said(name)), words, name);
  assert.equal(seen.filter((u) => u === site + 'ok').length, 2, 'the same link downloads once (and once as a redirect)');
  assert.ok(!seen.some((u) => u.includes('192.168')));
  assert.ok(most.open <= 5);
  assert.equal(open() <= 1, true, 'every connection closes');
});

test('a stopped request stops the downloads, and large images together have a limit', async () => {
  const slow = web({ 'https://a.example/slow': { hang: true } });
  const stop = new AbortController();
  const waiting = loadImages(['https://a.example/slow'], stop.signal, slow.get);
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(waiting);

  const four = Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024)]);
  const pages = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['https://a.example/' + i, { body: four }]));
  const loaded = await loadImages(Object.keys(pages), undefined, web(pages).get);
  const good = [...loaded.values()].filter((v) => typeof v !== 'string').length;
  assert.ok(good >= 8 && good < 11, String(good));
  assert.ok([...loaded.values()].some((v) => typeof v === 'string' && /too large together/.test(v)));
});

test('a private redirect or one private DNS answer stops the download', async (t) => {
  const publicSite = 'https://public.example/a.png';
  const mixed = 'https://mixed.example/a.png';
  const outside = { address: '1.1.1.1', family: 4 };
  const inside = { address: '192.168.1.1', family: 4 };
  const lookup = t.mock.method(dns, 'lookup', async (host: string) =>
    host === 'public.example' ? [outside] : host === 'mixed.example' ? [outside, inside] : [inside]);
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    syncBuiltinESMExports();
  });
  const opened: string[] = [];
  t.mock.method(https, 'get', (url: URL, _options: object, answer: (res: object) => void) => {
    opened.push(url.href);
    answer({ statusCode: 302, headers: { location: 'https://192.168.1.1/secret' }, destroy() {} });
    return new EventEmitter();
  });
  const result = await loadImages([publicSite, mixed]);
  assert.deepEqual(opened, [publicSite]);
  for (const url of [publicSite, mixed]) assert.equal(result.get(url), 'This address is not on the public internet.');
});
