/**
 * A name for a new passkey: the browser and the system that added it, for
 * example "Firefox on Linux". The member can rename it in Settings. Without a
 * known browser or system, the name is "Passkey".
 */
export function deviceName(userAgent: string | undefined | null, touchPoints = 0): string {
  const ua = userAgent ?? '';
  // Safari on an iPad (iPadOS 13 and later) says it is a Mac. A browser can
  // tell by touch: a Mac has no touch screen.
  const touchMac = touchPoints > 1 && /Macintosh/.test(ua);
  const browser =
    /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS\/|Chromium\//.test(ua) ? 'Chrome'
    : /Version\/[\d.]+.*Safari\//.test(ua) ? 'Safari'
    : null;
  const system =
    /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) || touchMac ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Linux/.test(ua) ? 'Linux'
    : null;
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system ?? 'Passkey';
}
