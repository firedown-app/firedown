import * as RegexMap from './regex.js';
import * as ParserBlock from './parser-blocklist.js';
import { handleCookieRequest } from './cookies.js';
import { MetaCache } from './bounded.js';
import { tabState, peekTabState, allTabStates, tabClaims } from './tab-state.js';
import { isBlockedRequest, countBlocked, setActiveTab } from './blocked-stats.js';

// Configuration
const MAX_PENDING_REQUESTS = 1024;
const REQUEST_TIMEOUT_MS = 30000;
const TAB_ORIGIN_CACHE_MS = 5000;
const HEAD_PROBE_TIMEOUT_MS = 5000;

// Pulled from BuildConfig.DEBUG via native message on startup —
// release builds get DEBUG=false automatically and short-circuit
// argument evaluation in dlog() across all 100+ call sites.
let DEBUG = false;
browser.runtime.sendNativeMessage("browser", { kind: "get-debug-flag" })
    .then(r => { DEBUG = r === true; })
    .catch(() => {});

// ---------------------------------------------------------------------------
// Per-request record — ONE lifecycle for every fact about a request chain
// ---------------------------------------------------------------------------
// webRequest hands one decision's inputs across several events: the headers
// at onSendHeaders, the status at onHeadersReceived (twice — onResponseStarted
// repeats it), a body verdict from a filter armed at onBeforeRequest, and a
// redirect's target under the SAME requestId. Those facts used to live in
// four maps (pending requests, parser-owned ids, emitted ids, VTT verdicts),
// each with its own key, cap, TTL and removal path — and the bugs were each a
// map missing one of those. Now one RequestRecord per chain:
//   sent        the onSendHeaders snapshot (headers, frame, document, mode)
//   parserOwned the chain's block-listed redirect hop → its target is
//               parser-owned too (reject:parser-block-redirect)
//   emittedUrl  the URL this chain already emitted (one emit per response
//               although two listeners see it)
//   vttVerdict  the .vtt body reader's promise ('text' | 'sprite' | 'unknown')
//   hopFrom     the URL the chain's first redirect hop answered for: its
//               target is the same file (reject:redirect-of-captured)
// created by whichever event comes first, deleted at the chain's end
// (onCompleted / onErrorOccurred) and on the tab closing, and bounded by the
// store: a TTL at lookup (REQUEST_TIMEOUT_MS) plus a hard FIFO cap — the
// synthetic content-script ids nothing completes age out there.
const requestRecords = new MetaCache(MAX_PENDING_REQUESTS, REQUEST_TIMEOUT_MS); // requestId -> RequestRecord

function recordFor(requestId, seed) {
  let rec = requestRecords.get(requestId);
  if (!rec) {
    rec = { requestId, tabId: (seed && typeof seed.tabId === 'number') ? seed.tabId : -1,
      sent: null, parserOwned: false, emittedUrl: null, vttVerdict: null, decided: null, hopFrom: null };
    requestRecords.set(requestId, rec);
  }
  return rec;
}

// Exported for scripts/webrequests-smoke.mjs — the lifetime checks read the
// record directly.
export function __requestRecord(requestId) { return requestRecords.get(requestId); }
export function __requestRecordCount() { return requestRecords.size; }

const originTabCache = new Map();   // origin → { tabId, timestamp }: SW-request → tab resolution (not per-tab state)
let lastActiveTabId = -1;

// Pre-compiled regex patterns
const PATTERNS = {
  rtveCdn: /^https?:\/\/[^/]*rtve[^/]*\.mpd/,
  subtitle: /^https?:\/\/[^/]+\/[^?#]*\.(?:vtt|srt)(?:[?#]|$)/i,
  html: /^https?:\/\/[^/]+\/[^?#]*\.(?:html?|aspx|css|js)(?:[?#]|$)/i,
  image: /^https?:\/\/[^/]+\/[^?#]*\.(?:gif|webp|png|jpe?g|avif|bmp|tiff?|apng|heic|heif)(?:[?#]|$)/i,
  media: /^https?:\/\/[^/]+\/[^?#]*\.(?:mp[34]|flv|avi|3gp|m4v|aac|mpe?g|wmv|mkv|mpd|m3u8?|webm|wav|midi|weba|opus|flac|m4a)(?:[?#]|$)/i,
  ts: /^https?:\/\/[^/]+\/[^?#]*\.ts(?:[?#]|$)/i,
  svg: /^https?:\/\/[^/]+\/[^?#]*\.svg(?:[?#]|$)/i,
  // CMAF fragment used by fMP4 HLS / DASH. Always a fragment of a master
  // playlist — never standalone media — so probing one in isolation
  // gets ffmpeg's mov demuxer to bail with 'trun track id unknown, no
  // tfhd was found' (the moov box lives in the init.mp4 sibling). Drop
  // these at classify-time so we don't fan out N concurrent probes to
  // the origin and trip its HTTP/2 stream limits, taking the real
  // playlist download down with PROTOCOL_ERROR resets.
  m4sSegment: /^https?:\/\/[^/]+\/[^?#]*\.m4s(?:[?#]|$)/i,
};

const MEDIA_CONTENT_TYPES = [
  'vnd.apple.mpegurl',
  'video/vnd.mpeg.dash.mpd',
  'x-mpegurl',
  'm3u',
  'mpegurl',
  'dash+xml',
  'ogg',
  'x-mpeg',
  'mpeg',
];

// ---------------------------------------------------------------------------
// Diagnostic helpers
// ---------------------------------------------------------------------------

function isInteresting(url, type) {
  if (!url) return false;
  if (type === 'stylesheet' || type === 'font' || type === 'script') return false;
  if (type === 'websocket') return false;
  if (PATTERNS.image.test(url)) return true;
  if (PATTERNS.media.test(url)) return true;
  if (PATTERNS.svg.test(url)) return true;
  if (PATTERNS.ts.test(url)) return true;
  if (PATTERNS.subtitle.test(url)) return true;
  if (type === 'image' || type === 'imageset' || type === 'media') return true;
  return false;
}

function dlog(tag, url, ...rest) {
  if (!DEBUG) return;
  console.log(`[req] ${tag}`, url, ...rest);
}

// ---------------------------------------------------------------------------
// Request-header cache — in the TAB's state
// Stores request headers from onSendHeaders, keyed by URL within the tab that
// made the request, so a content-script-reported image (which has no request
// of its own) is enriched with the headers the page's own fetch of it used.
// Per tab by construction: a tab has one browsing mode, so the entry can never
// serve another mode's capture (keyed by URL alone, a private tab's Cookie
// used to reach a regular tab's same-URL capture for 10 minutes), and it goes
// with the tab. The extension's own HEAD probe (tabId -1 on the wire) is
// filed under the tab that asked for it (probeTargets).
// ---------------------------------------------------------------------------

// url → tabId for a HEAD probe in flight; the probe's onSendHeaders carries
// no tab of its own.
const probeTargets = new MetaCache(256, 30_000);

function cacheHeaders(tabId, url, requestHeaders, fromExtensionContext = false) {
  if (!url || !requestHeaders || !requestHeaders.length) return;
  const cache = tabState(tabId).headers;
  // Prefer page-context headers over probe-context headers: if we already
  // have a page-context entry, don't overwrite with probe headers.
  const existing = cache.get(url);
  if (existing && !existing.fromExtensionContext && fromExtensionContext) return;
  cache.set(url, { headers: requestHeaders, fromExtensionContext });
}

// Headers that carry a session: a probe entry (our own background fetch — the
// DEFAULT jar) never hands them to a private tab's capture.
const CREDENTIAL_HEADERS = new Set(['cookie', 'authorization']);

function getCachedHeaders(tabId, url) {
  const state = peekTabState(tabId);
  if (!state) return null;
  const entry = state.headers.get(url);
  if (!entry) return null;
  if (!entry.fromExtensionContext || !state.incognito) return entry;
  return { ...entry, headers: entry.headers.filter((h) => !CREDENTIAL_HEADERS.has(h.name.toLowerCase())) };
}

// Headers that reflect the requesting context (extension vs page) and must
// be rewritten when serving probe-sourced cached headers to a page consumer.
const CONTEXT_SENSITIVE_HEADERS = new Set([
  'origin',
  'referer',
  'host',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
]);

function sanitizeHeadersForPage(headers, pageUrl) {
  if (!headers || !headers.length) return headers;
  const filtered = headers.filter(
    (h) => !CONTEXT_SENSITIVE_HEADERS.has(h.name.toLowerCase())
  );
  if (pageUrl) {
    filtered.push({ name: 'Referer', value: pageUrl });
    try {
      filtered.push({ name: 'Origin', value: new URL(pageUrl).origin });
    } catch {
      // pageUrl was malformed — skip Origin
    }
  }
  return filtered;
}

// ---------------------------------------------------------------------------
// Tab tracking
// ---------------------------------------------------------------------------

browser.tabs.onRemoved.addListener((tabId) => {
  browser.runtime.sendNativeMessage('browser', {
    listener: 'onRemoved',
    id: tabId,
  });
  for (const [requestId, rec] of requestRecords) {
    if (rec.tabId === tabId) requestRecords.delete(requestId);
  }
  for (const [origin, entry] of originTabCache) {
    if (entry.tabId === tabId) {
      originTabCache.delete(origin);
    }
  }
  // Everything else about the tab (headers, HLS children, player claims,
  // captions, scrape dedup, snapshot gate, parser decisions) is its TabState,
  // which tab-state.js drops on this same event.
});

browser.tabs.onActivated.addListener((activeInfo) => {
  lastActiveTabId = activeInfo.tabId;
  setActiveTab(activeInfo.tabId);
  browser.runtime.sendNativeMessage('browser', {
    listener: 'onActivated',
    id: activeInfo.tabId,
    previousId: activeInfo.previousTabId,
    windows: activeInfo.windowId,
  });
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    for (const [origin, entry] of originTabCache) {
      if (entry.tabId === tabId) {
        originTabCache.delete(origin);
      }
    }
    // A tab opened+focused by window.open / target=_blank (an embedded player's
    // "open in new tab") fires NO tabs.onActivated: that event only fires on a
    // user tab SWITCH. This navigation is its first observable event, so promote
    // it here. Otherwise Java's mTabId stays on the previous tab while the capture
    // lands under the new tab's real id, and BrowserDownloadViewModel.filter
    // (strict tabId equality) drops it from the Captured sheet.
    syncActiveTab();
  }
});

// Resolve the genuinely-active tab (the source of truth — not the event's
// tabId, which may be a BACKGROUND tab navigating) and, when it actually
// changed, emit the same synthetic 'onActivated' the bootstrap below uses so
// Java updates mTabId. Idempotent: no message when the active tab is unchanged,
// so a background tab can never steal the foreground id.
function syncActiveTab() {
  browser.tabs.query({ active: true, currentWindow: true })
    .then((tabs) => {
      if (!tabs[0] || tabs[0].id === lastActiveTabId) return;
      const previousId = lastActiveTabId;
      lastActiveTabId = tabs[0].id;
      setActiveTab(tabs[0].id);
      browser.runtime.sendNativeMessage('browser', {
        listener: 'onActivated',
        id: tabs[0].id,
        previousId,
        windows: tabs[0].windowId,
      });
    })
    .catch(() => {});
}

browser.tabs.query({ active: true, currentWindow: true })
  .then((tabs) => {
    if (!tabs[0]) return;
    lastActiveTabId = tabs[0].id;
    setActiveTab(tabs[0].id);
    // Bootstrap Java's GeckoRuntimeHelper.mTabId at extension load.
    // Java only updates mTabId from this native "onActivated" message,
    // and Gecko's onActivated event fires only on tab switches — never
    // on cold-start session restore. Without this synthetic message,
    // mTabId stays at DEFAULT_TAB_ID (10001) until the user manually
    // switches tabs, while captured content lands with the real Gecko
    // tabId. BrowserDownloadViewModel.filter compares the two for
    // strict equality and silently drops everything on the mismatch.
    browser.runtime.sendNativeMessage('browser', {
      listener: 'onActivated',
      id: tabs[0].id,
      previousId: -1,
      windows: tabs[0].windowId,
    });
  })
  .catch(() => {});

// ---------------------------------------------------------------------------
// onSendHeaders → the record's request snapshot
// ---------------------------------------------------------------------------

function addPendingRequest(data) {
  const rec = recordFor(data.requestId, data);
  rec.tabId = data.tabId;
  rec.sent = { ...data, timestamp: Date.now() };

  if (typeof data.tabId === 'number' && data.tabId >= 0 && typeof data.incognito === 'boolean') {
    tabState(data.tabId).incognito = data.incognito;
  }

  // Cache headers by URL, in the tab's state, for later content-script
  // enrichment. Entries from extension-context requests (our HEAD probe) are
  // tagged so consumers sanitize Origin/Referer/Sec-Fetch-* before forwarding,
  // and filed under the tab that asked for the probe.
  if (data.requestHeaders && /^https?:/i.test(data.url)) {
    const fromExt =
      (data.documentUrl && data.documentUrl.startsWith('moz-extension://')) ||
      (data.originUrl && data.originUrl.startsWith('moz-extension://'));
    const owner = fromExt ? (probeTargets.get(data.url) ?? -1) : data.tabId;
    cacheHeaders(owner, data.url, data.requestHeaders, fromExt);
  }
}

// One emit per response. processResponse is registered on BOTH
// onHeadersReceived and onResponseStarted (belt and braces for an event one
// of them misses), so every capturable response reached the emit path TWICE:
// both copies ran the tab + metadata round trips and both sent a native
// message — two GeckoInspectTasks per capture, and on a pool of two or more
// threads both passed the pre-probe contains() check and probed the origin
// twice; only addValue's isPresent stopped a duplicate row. The chain's
// record remembers the URL it emitted (a redirect TARGET under the same id
// differs from the rejected hop's URL, so it still emits); claimed
// synchronously after classification and before the first await.
function claimEmit(data) {
  const rec = recordFor(data.requestId, data);
  if (rec.emittedUrl === data.url) return false;
  rec.emittedUrl = data.url;
  return true;
}

function cleanupStaleEntries() {
  const now = Date.now();
  for (const [origin, entry] of originTabCache) {
    if (now - entry.timestamp > TAB_ORIGIN_CACHE_MS) {
      originTabCache.delete(origin);
    }
  }
}

setInterval(cleanupStaleEntries, REQUEST_TIMEOUT_MS);

// ---------------------------------------------------------------------------
// Tab resolution for service-worker-originated requests
// ---------------------------------------------------------------------------

async function resolveTabId(data) {
  if (data.tabId >= 0) return data.tabId;

  const refUrl = data.documentUrl || data.originUrl;
  if (!refUrl || !refUrl.startsWith('http')) {
    return lastActiveTabId;
  }

  let refOrigin;
  try {
    refOrigin = new URL(refUrl).origin;
  } catch {
    return lastActiveTabId;
  }

  const cached = originTabCache.get(refOrigin);
  if (cached && Date.now() - cached.timestamp < TAB_ORIGIN_CACHE_MS) {
    return cached.tabId;
  }

  let resolvedTabId = lastActiveTabId;

  try {
    const tabs = await browser.tabs.query({});
    const candidates = tabs.filter((t) => {
      if (!t.url) return false;
      try {
        return new URL(t.url).origin === refOrigin;
      } catch {
        return false;
      }
    });

    if (candidates.length === 1) {
      resolvedTabId = candidates[0].id;
    } else if (candidates.length > 1) {
      const active = candidates.find((t) => t.active);
      if (active) {
        resolvedTabId = active.id;
      } else {
        candidates.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
        resolvedTabId = candidates[0].id;
      }
    }
  } catch (e) {
    // fall through
  }

  originTabCache.set(refOrigin, {
    tabId: resolvedTabId,
    timestamp: Date.now(),
  });

  return resolvedTabId;
}

// ---------------------------------------------------------------------------
// Header / classification helpers
// ---------------------------------------------------------------------------

function getHeader(headers, name) {
  const lowerName = name.toLowerCase();
  const header = headers?.find((h) => h.name.toLowerCase() === lowerName);
  return header?.value ?? null;
}

// The whole file's size in bytes, read off the response a capture came from,
// or 0 when the response can't say. The Captured sheet shows it beside the
// resolution, so a wrong number is worse than none:
//   - a 206 names the total after the slash of Content-Range (the player's
//     Range request is usually `bytes=0-`, sometimes a later window); `*` is
//     unknown;
//   - a 200 gives Content-Length, unless the body is compressed (the bytes on
//     the wire are not the file's);
//   - an HLS/DASH manifest's length is the PLAYLIST's, never the video's
//     (Java clears it again if the probe finds a manifest the type and URL
//     didn't name).
function responseTotalBytes(data) {
  const headers = data?.responseHeaders;
  if (!Array.isArray(headers)) return 0;
  const type = (getHeader(headers, 'content-type') || '').toLowerCase();
  if (type.includes('mpegurl') || type.includes('dash+xml')) return 0;
  if (/\.(?:m3u8?|mpd)(?:[?#]|$)/i.test(data.url || '')) return 0;
  if (data.statusCode === 206) {
    const range = getHeader(headers, 'content-range') || '';
    const total = range.match(/\/\s*(\d+)\s*$/);
    return total ? Number(total[1]) || 0 : 0;
  }
  if (data.statusCode !== 200) return 0;
  const encoding = (getHeader(headers, 'content-encoding') || '').toLowerCase().trim();
  if (encoding && encoding !== 'identity') return 0;
  const length = Number(getHeader(headers, 'content-length'));
  return Number.isFinite(length) && length > 0 ? length : 0;
}

export { responseTotalBytes };

function getTypeFromUrl(url) {
  if (PATTERNS.svg.test(url)) return 'svg';
  if (PATTERNS.ts.test(url)) return 'ts';
  if (PATTERNS.media.test(url)) return 'media';
  if (PATTERNS.image.test(url)) return 'image';
  if (PATTERNS.subtitle.test(url)) return 'subtitle';
  return null;
}

// True for a standalone AUDIO file URL (…/notification.mp3, …/ding.wav). On a
// generic page these are usually incidental (a UI sound, a notification ding,
// background music), and enriched with the page's og:title such a sound would
// be named after the page. So the title override is gated for standalone
// audio: adopted ONLY when the page presents the URL as main content
// (content-script audioRole === 'content': a declared AudioObject/og:audio or
// an <audio>/<video> bound to it; see the emit site), else the sound keeps
// its filename. Video, HLS/DASH manifests and tokenized/extensionless URLs are
// always enriched (urlIsStandaloneAudio is false for them).
const AUDIO_FILE_RE = /^https?:\/\/[^/]+\/[^?#]*\.(?:mp3|m4a|aac|wav|weba|opus|flac|oga|midi?)(?:[?#]|$)/i;
function urlIsStandaloneAudio(url) {
  return AUDIO_FILE_RE.test(url);
}

function isMediaContentType(contentType) {
  return MEDIA_CONTENT_TYPES.some((type) => contentType.includes(type));
}

// True when an <img>-loaded request (webRequest type 'image'/'imageset') looks
// like a telemetry beacon rather than a real image: a *definitively* non-image
// content-type (json / text/html / text/plain) AND no image/svg extension to
// vouch for it. This is the source of the manual telemetry exclusions in
// regex.js — pixel/beacon endpoints fired via <img> are captured on type alone
// (classifyByUrl's `data.type === 'image'` fallback) and then needlessly probed.
//
// Deliberately scoped to the image family ONLY: real media (m3u8/mpd/…) is
// loaded as type 'media' by a <video>/<audio> element, never via <img>, so this
// can't drop a stream with a disguised MIME (text/*, octet-stream). Ambiguous
// content-types (octet-stream / binary / missing) are NOT treated as beacons —
// some CDNs serve genuine images that way (and the content-script DOM scrape
// backs those up regardless).
function isNonImageBeacon(url, headers) {
  if (PATTERNS.image.test(url) || PATTERNS.svg.test(url)) return false;
  const ct = getHeader(headers, 'content-type');
  if (!ct) return false;
  const lower = ct.toLowerCase();
  if (lower.includes('image')) return false;
  return lower.includes('application/json')
      || lower.includes('text/html')
      || lower.includes('text/plain');
}

// ---------------------------------------------------------------------------
// Redirect ownership — a parser-owned URL's redirect TARGET is parser-owned too.
//
// The parser block-list is matched against a response's URL, but a media
// endpoint that REDIRECTS answers twice under one requestId: the 3xx hop
// (block-listed, and never emitted anyway — see the redirect gate in
// processResponse) and then the target on a host no block rule names, which
// the catcher would capture as a bare duplicate of the parser's titled entry
// (a podcast parser's media URL that 302s to a stitched ad copy; an
// extensionless upload URL that redirects to object storage). So the
// requestId of a block-listed REDIRECT HOP is remembered, and every later
// response under it is rejected like the URL it came from. Content-script
// reports carry synthetic `cs-…` ids that can never collide with one.
//
// Lifetime — three bounds, each covering what the others can't:
//   - only a 3xx hop is marked. A block-listed 200 (nearly every hit) has no
//     later response under its requestId; marking it would fill the map with
//     entries nothing looks up, and their FIFO churn could evict a live chain;
//   - the chain's end removes it: onCompleted / onErrorOccurred fire once per
//     chain, after every response of the target was classified;
//   - cleanupStaleEntries sweeps anything older than the TTL, and the size cap
//     holds between sweeps. (The mark is a field on the chain's RequestRecord
//     and shares its lifetime.)
// ---------------------------------------------------------------------------

function markParserOwnedRequest(data) {
  if (data.requestId == null) return;
  recordFor(data.requestId, data).parserOwned = true;
}

function isParserOwnedRequest(requestId) {
  if (requestId == null) return false;
  const rec = requestRecords.get(requestId);
  return !!(rec && rec.parserOwned);
}

// A JSON content type: application/json, text/json, or any `+json` type
// (application/problem+json, application/ld+json…). Parameters are ignored.
function isJsonType(contentType) {
  const ct = (contentType || '').toLowerCase().split(';')[0].trim();
  return ct === 'application/json' || ct === 'text/json' || /^[a-z0-9.+-]+\/[a-z0-9.+-]*\+json$/.test(ct);
}

// A response that is a PAGE or DATA where the request asked for media or was
// a document. Returns the refusal reason, or null.
//   - media:html — a `media` request whose URL names no file type, answered
//     with HTML, XHTML or JSON. A <video> whose src was emptied resolves to the
//     page's own address, so its "media" response is the page; a player's
//     media request answered with a JSON error is the same case. Only without
//     a file ending: a misconfigured server can label a real .mp4 text/html.
//     text/plain is not refused: playlists without an extension come that way.
//   - document:html — a tab's or frame's document answered as HTML, XHTML or
//     JSON. A page whose address looks like a media file (`/wiki/File:x.webm`,
//     a share page at `…/clip.MP4`) is a page, and saving it saves HTML. Any
//     other document type stays: a media file opened as the tab's own document
//     (video/*, audio/*, a playlist) is still listed.
// A redirect hop is left alone: its body is usually a "302 Found" HTML stub,
// and decideCapture must still see it as a hop (noteRedirectHop), or the
// target loses every rule keyed on the hop (redirect-of-captured, absorbed,
// the hop → target filing). A 4xx is judged like a 200: a player's error page
// or JSON error is not a file.
// The manifest body-sniff (xhr/other only) never reaches this: a playlist
// served as text/html is proven by its bytes and skips the classifier.
function pageAnswerRefusal(data) {
  const { url, type, responseHeaders } = data;
  if (isRedirectStatus(data.statusCode)) return null;
  if (type === 'media' && !getTypeFromUrl(url)) {
    const ct = (getHeader(responseHeaders, 'content-type') || '').toLowerCase();
    if (/text\/html|application\/xhtml/.test(ct) || isJsonType(ct)) return 'media:html';
  }
  if (type === 'main_frame' || type === 'sub_frame') {
    const ct = (getHeader(responseHeaders, 'content-type') || '').toLowerCase();
    if (/text\/html|application\/xhtml\+xml/.test(ct) || isJsonType(ct)) return 'document:html';
  }
  return null;
}

// The catcher's admission test. Returns null when the response is admitted
// (data.type / data.url normalised for the emit), else the reason it is
// refused: 'media:html' / 'document:html' (pageAnswerRefusal), 'classify' for
// every other refusal.
function validateAndClassify(data) {
  const { url, type, responseHeaders } = data;
  const interesting = isInteresting(url, type);

  if (!url || !/^https?:/i.test(url)) {
    if (interesting) dlog('reject:non-http', url);
    return 'classify';
  }

  if (type === 'websocket' || type === 'web_manifest') {
    if (interesting) dlog('reject:ws-manifest', url);
    return 'classify';
  }

  if (RegexMap.matchInRegex(url)) {
    if (interesting) dlog('reject:regex-block', url);
    return 'classify';
  }

  // Parser-dedup (the cardinal rule): a site with a dedicated parser is captured
  // — with metadata + variants — by the parser@ extension, so the generic
  // catcher must not also probe/capture its media. These host/CDN blocks are
  // kept declarative and per-parser in parser-blocklist.js, separate from the
  // remote-managed generic junk above. See CLAUDE.md "Parser vs. generic catcher".
  if (ParserBlock.matchInParserBlocklist(url)) {
    if (isRedirectStatus(data.statusCode)) markParserOwnedRequest(data);
    if (interesting) dlog('reject:parser-block', url);
    return 'classify';
  }
  // The REDIRECT TARGET of a parser-owned URL is that same parser-owned media
  // (see parserOwnedRequests) — under a host the block-list need not know.
  if (isParserOwnedRequest(data.requestId)) {
    if (interesting) dlog('reject:parser-block-redirect', url);
    return 'classify';
  }

  const pageAnswer = pageAnswerRefusal(data);
  if (pageAnswer) {
    if (interesting) dlog(`reject:${pageAnswer}`, url, 'type=', type, 'content-type=', getHeader(responseHeaders, 'content-type'));
    return pageAnswer;
  }

  if (type === 'media' || type === 'imageset' || type === 'image') {
    // Drop <img>-loaded telemetry beacons (non-image content-type, no image
    // extension) before they reach native + a wasted metadatareader probe.
    // Image family only — the 'media' type is left untrusted-by-content-type so
    // disguised streams (m3u8/mpd served as text/*, octet-stream) still pass.
    if ((type === 'image' || type === 'imageset') && isNonImageBeacon(url, responseHeaders)) {
      if (interesting) dlog('reject:image-beacon', url, 'content-type=', getHeader(responseHeaders, 'content-type'));
      return 'classify';
    }
    const ok = classifyByUrl(data);
    if (interesting && !ok) dlog('reject:classifyByUrl(media/image)', url, 'type=', type);
    return ok ? null : 'classify';
  }

  if (type === 'xmlhttprequest') {
    const ok = classifyXhr(data, responseHeaders);
    if (interesting && !ok) {
      const ct = getHeader(responseHeaders, 'content-type');
      dlog('reject:classifyXhr', url, 'content-type=', ct);
    }
    return ok ? null : 'classify';
  }

  const ok = classifyByUrl(data);
  if (interesting && !ok) dlog('reject:classifyByUrl(fallback)', url, 'type=', type);
  return ok ? null : 'classify';
}

function classifyByUrl(data) {
  const { url } = data;

  if (PATTERNS.rtveCdn.test(url)) {
    data.url = url.replace('_drm', '');
    data.type = 'media';
    return true;
  }

  const detectedType = getTypeFromUrl(url);
  if (detectedType) {
    data.type = detectedType;
    return true;
  }

  // Extensionless URL: trust the webRequest load type. 'imageset' is what
  // Firefox reports for <img srcset>/<picture> loads, the image family
  // validateAndClassify admits to this branch; without it an EXTENSIONLESS
  // srcset image (an image CDN's `…=w426` URL) fell through both tests.
  // Normalized to 'image' so the downstream (JS media-enrichment gates + Java's
  // getUrlGeckoType) sees the one canonical image type.
  if (data.type === 'imageset') {
    data.type = 'image';
    return true;
  }

  if (data.type === 'media' || data.type === 'image') {
    return true;
  }

  return false;
}

// Exported for scripts/webrequests-smoke.mjs — the classify decision table is
// pure (mutates only its `data` argument), so the smoke drives it directly.
export { classifyByUrl, snapshotRefererFor };

function classifyXhr(data, headers) {
  const contentType = getHeader(headers, 'content-type');

  if (!contentType) {
    return classifyByUrl(data);
  }

  const lowerCT = contentType.toLowerCase();

  if (lowerCT.includes('application/vnd.yt-ump')) {
    return false;
  }

  if (lowerCT.includes('image')) {
    data.type = PATTERNS.svg.test(data.url) ? 'svg' : 'image';
    return true;
  }

  if (isMediaContentType(lowerCT)) {
    if (PATTERNS.rtveCdn.test(data.url)) {
      data.url = data.url.replace('_drm', '');
    }
    data.type = 'media';
    return true;
  }

  if (lowerCT.includes('video') || lowerCT.includes('audio')) {
    // CMAF .m4s fragments come back as video/mp4 — drop them, the parent
    // m3u8 / mpd already covers the stream.
    if (PATTERNS.m4sSegment.test(data.url)) {
      return false;
    }
    data.type = PATTERNS.ts.test(data.url) ? 'ts' : 'media';
    return true;
  }

  if (lowerCT.includes('text/html') || lowerCT.includes('text/plain')) {
    const noSniff = getHeader(headers, 'x-content-type-options');
    if (noSniff?.toLowerCase().includes('nosniff')) {
      return false;
    }
    if (PATTERNS.html.test(data.url)) {
      return false;
    }
    return classifyByUrl(data);
  }

  if (lowerCT.includes('octet-stream') || lowerCT.includes('binary')) {
    return classifyByUrl(data);
  }

  // JSON is never a capture.
  if (lowerCT.includes('application/json')) {
    return false;
  }

  return classifyByUrl(data);
}

// ---------------------------------------------------------------------------
// Response processing — a SYNCHRONOUS decision, then an async emit
//
// decideCapture() is the whole accept/reject table and runs with NO await:
// extension-context drop → classify → redirect hop → HLS child of a read
// master → player-claimed URL → the sub-frame player-claim gate → the
// dual-listener emit claim. Everything that can race (the two listener copies
// of one response, a claim landing while a report is parked, a tab closing
// mid-flight) is decided before the first await, and the decision is a VALUE
// — { action: 'reject', reason } or { action: 'emit', hold } — the smoke
// asserts on directly (`decide:`). A decision to emit CLAIMS the chain
// (RequestRecord.emittedUrl); that is its one side effect beyond the
// classifier's normalisation of data.type/data.url, by contract: the second
// listener's copy must find the claim taken with no await in between.
//
// emitCapture() then does the slow part — the bounded player-claim wait, the
// .vtt body verdict, tab resolution, the frame's metadata query, the Referer
// backfill, the native send — and never re-decides; its only late exits are
// the two that need a round trip to know (a claim that landed during the
// hold, a tab gone mid-flight).
// ---------------------------------------------------------------------------

function decideCapture(data, listenerName, skipClassify = false) {
  const reject = (reason) => ({ action: 'reject', reason });

  // EARLY DIAGNOSTIC: log every interesting URL the listener sees, before
  // any filtering. If this never fires, listeners aren't being called.
  if (DEBUG && isInteresting(data.url, data.type)) {
    console.log(
      '[req] listener-saw',
      data.url,
      `[${listenerName}] tabId=${data.tabId} type=${data.type} doc=${data.documentUrl} orig=${data.originUrl}`
    );
  }

  // Drop events whose document/origin is the extension itself.
  // These come from our own HEAD probe (background page fetch). The probe
  // exists only to populate the tab's header cache via onSendHeaders; its
  // response events must not be forwarded to native, otherwise Java sees
  // duplicate captures with originUrl=moz-extension://...
  // Synthetic content-script messages are exempt because they explicitly
  // set documentUrl and originUrl to tab.url (real https://).
  const docExt = data.documentUrl && data.documentUrl.startsWith('moz-extension://');
  const orgExt = data.originUrl && data.originUrl.startsWith('moz-extension://');
  if (docExt || orgExt) {
    if (DEBUG) {
      // Log every drop, not just "interesting" URLs, so we can see whether
      // page subresources are being collateral damage.
      console.log(
        '[req] drop:ext-context',
        data.url,
        `listener=${listenerName} type=${data.type} tabId=${data.tabId}`,
        `doc=${data.documentUrl}`,
        `orig=${data.originUrl}`
      );
    }
    return reject('ext-context');
  }

  // A playlist fetched with Low-Latency HLS directives is the bare playlist
  // (stripHlsDirectives): the master's child list names it that way, and a
  // delta update cannot be downloaded.
  data.url = stripHlsDirectives(data.url);

  const interesting = isInteresting(data.url, data.type);

  if (interesting) {
    dlog('enter', data.url, `[${listenerName}] tabId=${data.tabId} type=${data.type}`);
  }

  // skipClassify: the manifest body-sniff (below) already proved this is a
  // playable HLS/DASH manifest from its bytes (#EXTM3U / <MPD>), so the
  // header/extension classifier — which correctly rejects it (no media
  // extension, lied-about text/html mime) — must be bypassed for it. data.type
  // is set to 'media' by the caller, so it rides the normal media-capture path.
  if (!skipClassify) {
    const refusal = validateAndClassify(data);
    if (refusal) return reject(refusal);
  }

  // A REDIRECT is not a response to capture. webRequest fires
  // onHeadersReceived for the 3xx hop AND again (same requestId) for the
  // target — the capture belongs to the target's response. Emitting the hop
  // captured a URL whose body nobody served (a player's thumbnail-sprite .vtt
  // answering 301 became a phantom subtitle; a 302 poster an image). Only the
  // redirect statuses are rejected: a 304 is folded into the cached 200 by
  // Gecko, and a 4xx media answer can still be a real stream behind a
  // Range-only endpoint.
  if (isRedirectStatus(data.statusCode)) {
    noteRedirectHop(data);
    if (interesting) dlog('reject:redirect', data.url, `status=${data.statusCode}`);
    return reject('redirect');
  }

  // A redirect TARGET whose hop URL was captured already is that capture's
  // file under another address: a player asks for the URL the page lists (which
  // the content script reported with its card's name) and is sent to a signed
  // copy on another host, which would be captured again with the page's title.
  const hop = data.type === 'media' ? hopOf(data.requestId) : null;
  if (hop && catcherCaptured(data.tabId, [hop])) {
    noteCaptured(data);
    noteAbsorbed(data, hop);
    if (interesting) dlog('reject:redirect-of-captured', data.url, `hop=${hop}`);
    return reject('redirect-of-captured');
  }
  // The same when the hop is a file the page-state bridge folded into its
  // clip: a player fetching one of its own sources is sent to a signed copy.
  if (hop && isPlayerClaimedUrl(data.tabId, hop)) {
    noteAbsorbed(data, hop);
    if (interesting) dlog('reject:player-claimed-url', data.url, `hop=${hop}`);
    return reject('player-claimed-url');
  }
  // A later request straight for such a target (the player's next range of
  // the copy it was sent to, under a request of its own) is that file again.
  if (data.type === 'media' && !hop) {
    const absorbedHop = peekTabState(data.tabId)?.absorbed.get(urlKey(data.url));
    if (absorbedHop) {
      if (interesting) dlog('reject:redirect-target-of-captured', data.url, `hop=${absorbedHop}`);
      return reject('redirect-target-of-captured');
    }
  }
  // ...and the other way round: a report of a hop whose target was sent is
  // the target again; it goes out under the target's URL, so the native side
  // keeps one row and takes the report's name for it.
  if (data.type === 'media' && listenerName === 'contentScript') {
    const target = peekTabState(data.tabId)?.redirects.get(urlKey(data.url));
    if (target && catcherCaptured(data.tabId, [target])) {
      if (interesting) dlog('redirect-hop-reported', data.url, `target=${target}`);
      data.url = target;
    }
  }

  // An HLS MEDIA playlist listed by a master we already read is the master's
  // rendition, not a second video: the master capture enumerates every quality,
  // so emitting the child too duplicates the entry, once per quality the player
  // switched to and again per re-fetch on a CDN that signs child URLs per
  // master fetch (the master URL itself is stable and dedups by URL). The same
  // holds for an INIT SEGMENT a media playlist names in #EXT-X-MAP: a few
  // hundred bytes of moov, never a clip. See the tab's hlsChildren (TabState).
  if (data.type === 'media' && isHlsChildOfSeenMaster(data)) {
    if (interesting) dlog('reject:hls-child-of-master', data.url);
    return reject('hls-child-of-master');
  }

  // A rendition the page-state bridge already folded into its one entity for
  // this clip (see claimPlayerMedia): the wire fetching it on play, or the
  // content script scraping it off the embed's og:video, is that clip again.
  if (data.type === 'media' && isPlayerClaimedUrl(data.tabId, data.url)) {
    if (interesting) dlog('reject:player-claimed-url', data.url);
    return reject('player-claimed-url');
  }

  // A content-script VIDEO report from a SUB-frame a player claimed is the
  // frame's own clip under another URL — rejected here when the claim is
  // already in; HELD (emitCapture's bounded wait, see waitForPlayerClaim)
  // when it is not, since the bridge may still be about to claim. Standalone
  // audio is left alone: a player frame's declared og:audio is not the video
  // the player holds.
  let hold = false;
  if (listenerName === 'contentScript' && data.type === 'media' && data.frameId > 0 && data.frameUrl
      && !urlIsStandaloneAudio(data.url)) {
    if (isPlayerClaimedFrame(data.tabId, data.frameUrl)) {
      if (interesting) dlog('reject:player-claimed-frame', data.url, `frame=${data.frameUrl}`);
      return reject('player-claimed-frame');
    }
    hold = true;
  }

  // The second listener's copy of a response already on its way: the chain's
  // RequestRecord claims the emit, synchronously, LAST — a rejected response
  // never claims, so nothing a later event could still want is consumed.
  if (!claimEmit(data)) {
    if (interesting) dlog('reject:already-emitted', data.url, `listener=${listenerName}`);
    return reject('already-emitted');
  }

  // A held report is noted once its hold is over (emitCapture): it may still
  // be dropped for a player's claim.
  if (!hold) noteCaptured(data);
  return { action: 'emit', hold, interesting };
}

// The media URLs the catcher decided to send, per tab: a bridge post of the
// SAME clip a moment later is then dropped (catcherCaptured, parsers/
// page-state.js). The wire sees a player's master the moment it is fetched
// and the bridge reads the player ~150 ms later; each would pass the native
// side's check before the other landed (a probe takes seconds). The bridge's
// claim covers the opposite order.
function noteCaptured(data) {
  if (data.type !== 'media' && data.type !== 'object') return;
  if (typeof data.url !== 'string' || !/^https?:/i.test(data.url)) return;
  const state = tabState(data.tabId);
  state.captured.add(urlKey(data.url));
  const hop = hopOf(data.requestId);
  if (hop && hop !== urlKey(data.url)) state.redirects.set(hop, urlKey(data.url));
}

// A redirect target that is a captured or claimed hop's file under another
// address: a request of its own for it later is rejected too.
function noteAbsorbed(data, hop) {
  if (typeof data.url !== 'string' || !/^https?:/i.test(data.url)) return;
  const target = urlKey(data.url);
  if (target !== hop) tabState(data.tabId).absorbed.set(target, hop);
}

// The chain's first redirect hop, remembered on its record (webRequest gives
// a redirect's target the hop's requestId). Content-script reports carry
// synthetic ids no redirect ever has.
function noteRedirectHop(data) {
  if (data.requestId == null || String(data.requestId).startsWith('cs-')) return;
  if (typeof data.url !== 'string' || !/^https?:/i.test(data.url)) return;
  const rec = recordFor(data.requestId, data);
  if (!rec.hopFrom) rec.hopFrom = urlKey(data.url);
}

function hopOf(requestId) {
  if (requestId == null) return null;
  return requestRecords.get(requestId)?.hopFrom || null;
}

// The headers the tab's own request for `url` carried (the catcher's cache;
// a probe's are rewritten for the page as the catcher's emit does), with a
// Referer when they have none; [] when nothing was cached. For a second
// message about a URL the catcher sent (page-state.js nameCatcherCopy): if it
// reaches the native side before the catcher's copy is listed, it is probed
// with what the catcher's copy carries.
export function capturedRequestHeaders(tabId, url, pageUrl) {
  const cached = getCachedHeaders(tabId, url);
  if (!cached) return [];
  const headers = cached.fromExtensionContext ? sanitizeHeadersForPage(cached.headers, pageUrl) : cached.headers;
  if (pageUrl && !headers.some((h) => h.name.toLowerCase() === 'referer')) {
    return headers.concat([{ name: 'Referer', value: pageUrl }]);
  }
  return headers;
}

// A clip the page named only once it played (content-script.js
// unnamedClips: a slideshow's caption follows the slide shown, a player is
// labelled "Video player" until it loads its clip). A capture of it this tab
// already sent — by the catcher, under its redirect target too, or by the
// page-state bridge — goes to the native side again with the name: the
// repository refuses the copy and gives its name to a listing that has only
// the page's title or no name (fillPageNameLocked). A URL this tab never
// captured is the scan's to report. Once per (tab, URL, name).
const CLIP_NAMED_TTL_MS = 10 * 60 * 1000;
const CLIP_NAMED_MAX = 256;
export function nameCapturedClip(tab, msg) {
  const url = typeof msg.url === 'string' ? urlKey(msg.url) : '';
  if (!/^https?:/i.test(url) || typeof tab.id !== 'number' || tab.id < 0) return;
  const named = clipMetaOf(msg.meta);
  if (!named || !named.name) return;
  // The URL the native side listed: the one reported, unless the catcher sent
  // its redirect target in its place.
  const target = catcherCaptured(tab.id, [url]) ? url : (peekTabState(tab.id)?.redirects.get(url) || url);
  if (!catcherCaptured(tab.id, [target]) && !isPlayerClaimedUrl(tab.id, target)) return;
  const name = String(named.name).replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!name || !tabClaims(tab.id, 'clip-named', CLIP_NAMED_TTL_MS, CLIP_NAMED_MAX).claim(target + '\n' + name)) return;
  const message = { type: 'media', url: target, origin: tab.url, tabId: tab.id, name, listener: 'contentScript' };
  if (typeof named.img === 'string' && /^https?:\/\//i.test(named.img)) message.img = named.img;
  if (typeof tab.incognito === 'boolean') message.incognito = tab.incognito;
  const headers = capturedRequestHeaders(tab.id, target, tab.url);
  if (headers.length) message.requestHeaders = headers;
  if (DEBUG) dlog('clip-named', target, `name=${JSON.stringify(name.slice(0, 60))}`);
  try {
    browser.runtime.sendNativeMessage('browser', message);
  } catch (e) {
    if (DEBUG) console.warn('[req] sendNativeMessage failed:', e?.message);
  }
}

// The copies the catcher sent of these URLs: a URL itself (or the same file
// under a refined query), or the redirect target it sent in the URL's place.
export function catcherCopiesOf(tabId, urls) {
  const out = [];
  const state = peekTabState(tabId);
  for (const u of (Array.isArray(urls) ? urls : [])) {
    if (typeof u !== 'string') continue;
    const key = urlKey(u);
    const copy = capturedKeyOf(tabId, key) || capturedKeyOf(tabId, state?.redirects.get(key) || '');
    if (copy && !out.includes(copy)) out.push(copy);
  }
  return out;
}

export function catcherCaptured(tabId, urls) {
  for (const u of (Array.isArray(urls) ? urls : [])) {
    if (typeof u === 'string' && capturedKeyOf(tabId, urlKey(u))) return true;
  }
  return false;
}

// The URL the catcher sent for this file: the key itself, or the same file
// under a refined query (a player that appended a parameter to its <audio>'s
// src before the content script read it, while its state holds the bare one).
function capturedKeyOf(tabId, key) {
  if (!key) return '';
  const states = [(typeof tabId === 'number' && tabId >= 0) ? peekTabState(tabId) : null, peekTabState(-1)]
    .filter(Boolean);
  for (const s of states) if (s.captured.has(key)) return key;
  const q = key.indexOf('?');
  if (q < 0) return '';
  const base = key.slice(0, q + 1);
  for (const s of states) {
    for (const captured of s.captured.keys()) {
      if (captured.startsWith(base) && sameFileQueryRefined(captured, key)) return captured;
    }
  }
  return '';
}

// The metadata query's deadline, and how much longer a capture whose frame
// missed it waits for the same answer (emitCapture).
const META_QUERY_MS = 300;
let metaLateMs = 2500;

// Ask the content script of one frame what the page says about a media URL
// (get-page-metadata). A frame that has not answered by the deadline is busy,
// not silent: a clip fetched while the page still parses and runs scripts is
// answered later, and a capture sent at the deadline is named by its URL. So
// the late answer is waited for, a bounded while; only a query that missed
// the deadline pays it. Resolves the answer, or null when none came; rejects
// when the frame has no content script to ask.
export async function askFrameMeta(tabId, frameId, mediaUrl) {
  let rejection = null;
  const query = browser.tabs.sendMessage(tabId, { kind: 'get-page-metadata', mediaUrl }, { frameId })
    .catch((e) => { rejection = e; return undefined; });
  const within = (ms) => Promise.race([query, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
  let meta = await within(META_QUERY_MS);
  if (meta === null) meta = await within(metaLateMs);
  if (rejection) throw rejection;
  return meta;
}

// What an answer says about ONE clip: its name and picture when the frame
// named the clip itself (a declaration of its URL, its player, the clip
// playing, its card, its poster's words), else null — the page's own title
// and image are no better than what the asker already has.
export function clipMetaOf(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const own = meta.audioLdName || meta.videoLdMatchName || meta.playerTitle || meta.mediaSessionTitle
    || meta.cardTitle || meta.posterTitle;
  if (!own) return null;
  const name = pickCaptureMeta(meta).name;
  const img = meta.posterlessClip ? (meta.videoLdMatchThumbnail || '')
    : (meta.videoLdMatchThumbnail || meta.poster || meta.cardImage || '');
  return { name, img };
}

async function emitCapture(data, listenerName, decision) {
  const { interesting } = decision;

  if (decision.hold) {
    if (interesting) dlog('hold:player-claim', data.url, `frame=${data.frameUrl}`);
    await waitForPlayerClaim(data.tabId, data.frameUrl);
    if (isPlayerClaimedFrame(data.tabId, data.frameUrl) || isPlayerClaimedUrl(data.tabId, data.url)) {
      if (interesting) dlog('reject:player-claimed-frame', data.url, `frame=${data.frameUrl}`);
      return;
    }
    noteCaptured(data);
  }

  let pending = requestRecords.get(data.requestId)?.sent || null;
  if (!pending) {
    if (interesting) dlog('synth-pending', data.url, `requestId=${data.requestId}`);
    let headers = data.requestHeaders;
    if (!headers || !headers.length) {
      const cached = getCachedHeaders(data.tabId, data.url);
      if (cached) {
        headers = cached.fromExtensionContext
          ? sanitizeHeadersForPage(cached.headers, data.documentUrl || data.originUrl)
          : cached.headers;
      }
    }
    pending = {
      requestId: data.requestId,
      tabId: data.tabId,
      url: data.url,
      method: data.method || 'GET',
      frameId: data.frameId,
      parentFrameId: data.parentFrameId,
      documentUrl: data.documentUrl,
      originUrl: data.originUrl,
      requestHeaders: headers || [],
      timestamp: Date.now(),
    };
  } else if (!pending.requestHeaders || !pending.requestHeaders.length) {
    // Existing pending entry but it lacks headers — try the tab's header cache
    const cached = getCachedHeaders(data.tabId, data.url);
    if (cached) {
      pending.requestHeaders = cached.fromExtensionContext
        ? sanitizeHeadersForPage(cached.headers, data.documentUrl || data.originUrl)
        : cached.headers;
    }
  }

  // A .vtt is emitted only once its body says it is TEXT. Players ship
  // thumbnail sprites as WebVTT too (JW Player "strips", Video.js / Plyr
  // storyboards: every cue is `<sheet>.jpg#xywh=…`), and by extension alone
  // those are subtitles. The onBeforeRequest arm below reads the body and
  // answers here; a body it could not read (cached, non-2xx) answers
  // 'unknown' and the capture proceeds as before.
  if (data.type === 'subtitle') {
    const verdict = await vttVerdictFor(data.requestId);
    if (verdict === 'sprite') {
      if (interesting) dlog('reject:vtt-sprite', data.url);
      return;
    }
  }

  const tabId = await resolveTabId(data);

  let incognito = false;
  if (tabId >= 0) {
    try {
      const tab = await browser.tabs.get(tabId);
      incognito = tab?.incognito || false;
    } catch (e) {
      // The tab closed while an await above was pending (a VTT verdict, a
      // player-claim wait, the metadata query). Java has already run its
      // onRemoved trim for this tab; a capture arriving now would create an
      // entity under a dead tabId that no later trim ever visits.
      if (interesting) dlog('drop:tab-gone', data.url, `tabId=${tabId}`);
      return;
    }
  }

  const message = {
    ...pending,
    tabId,
    url: data.url,
    originUrl: data.originUrl,
    type: data.type,
    listener: listenerName,
    incognito,
  };

  delete message.timestamp;

  // For media types, ask the page's content script for its live title +
  // meta description so the native side can build a descriptive filename
  // instead of the URL slug. We only do this for "media" (audio/video
  // elements) and "object" (some streaming players use <object> tags) —
  // images get their alt-text / URL slug, scripts/styles/etc. are not
  // user-saveable. The query is fire-and-forget with a short timeout;
  // if the content script isn't there yet or the page blocks messaging,
  // the message just goes without the enriched fields.
  if ((data.type === 'media' || data.type === 'object') && tabId >= 0) {
    try {
      // Target the FRAME that owns the media (data.frameId), not a broadcast, so
      // an embedded player in an iframe answers for ITS OWN audio — its
      // mediaSession (now-playing title + artwork), its <audio> binding, its og.
      // That gives each clip its own title/thumbnail instead of one shared page
      // card, and lets audioRole see an element bound inside the iframe. frameId
      // is the real webRequest frame on the wire path and 0 on the synthetic
      // content-script path (so this targets the top frame there, as before).
      const frameId = (typeof data.frameId === 'number') ? data.frameId : 0;
      // A DOM-reported URL carries its metadata already: the query would be
      // answered on the page's main thread, which during page load can miss the
      // 300 ms race.
      const reported = (data.reportedMeta && data.reportedMeta.kind !== 'image') ? data.reportedMeta : null;
      const asked = Date.now();
      let meta = reported;
      if (!meta) meta = await askFrameMeta(tabId, frameId, data.url);
      // Which way the query ended, per capture: a hash-titled clip means no
      // usable answer came back, and this line says whether the frame answered
      // (and with what), timed out, or answered nothing at all.
      if (interesting) {
        if (meta) {
          const p = pickCaptureMeta(meta);
          dlog(reported ? 'meta:reported' : 'meta:answered', data.url, `frameId=${frameId} ms=${Date.now() - asked}`
            + ` name=${JSON.stringify(p.name.slice(0, 60))} card=${JSON.stringify((meta.cardTitle || '').slice(0, 60))}`
            + ` player=${JSON.stringify((meta.playerTitle || '').slice(0, 60))}`
            + ` img=${p.img ? 'yes' : 'no'} frameUrl=${meta.url || ''}`);
        } else {
          dlog('meta:none', data.url, `frameId=${frameId} ms=${Date.now() - asked} reply=${meta === null ? 'timeout' : String(meta)}`);
        }
      }
      // The example file of an unfilled player template (its title slot still
      // "[…]"): no clip of the page.
      if (meta && meta.templateClip) {
        if (interesting) dlog('reject:template-clip', data.url);
        return;
      }
      if (meta) {
        // A standalone audio file is enriched with the page metadata ONLY when the
        // page presents it as main content (audioRole 'content'); otherwise it is an
        // incidental sound and keeps its URL filename (see AUDIO_FILE_RE). The query
        // targets the media's OWN frame, so an embedded player's <audio> binding (or
        // its mediaSession) is seen there.
        const incidentalAudio = urlIsStandaloneAudio(data.url) && meta.audioRole !== 'content';
        if (!incidentalAudio) {
          // Ranking (most specific source first) and its history: pickCaptureMeta.
          const picked = pickCaptureMeta(meta);
          let name = picked.name;
          // A SUB-frame embed whose every title is its upload filename takes
          // the host page's caption for it (see frameCaptions); a real title
          // is never replaced, and a top-frame capture never consults this.
          if (frameId > 0) {
            name = withFrameCaption(tabId, data.frameUrl || data.documentUrl, name, data.url, !clipMetaOf(meta));
          }
          if (name && !message.name) message.name = name;
          // Only the page's title: a later copy that names the clip itself
          // renames this one natively (BrowserDownloadRepository).
          if (name && message.name === name && name === picked.name && !clipMetaOf(meta)) message.pageTitled = true;
          if (picked.description && !message.description) message.description = picked.description;
          if (picked.img && !message.img) message.img = picked.img;
        }
      }
    } catch (e) {
      // Content script not loaded (file://, about:, restricted) — fine, skip.
      if (interesting) dlog('meta:rejected', data.url, e?.message || String(e));
    }
  }

  // An IMAGE is named by the element the content script reported it from
  // (its alt, its figure's caption, the card it sits in: buildImageMetadata in
  // content-script.js). A wire capture of an image asks nothing: a page holds
  // dozens to hundreds of pictures, a query each would be a round trip on the
  // page's main thread per picture, and the scan reports the same URL with
  // its name a moment later; the repository gives that name to the wire's
  // copy (BrowserDownloadRepository.adoptPageName).
  if ((data.type === 'image' || data.type === 'svg') && data.reportedMeta && data.reportedMeta.kind === 'image') {
    const picked = pickImageMeta(data.reportedMeta);
    if (picked.name && !message.name) message.name = picked.name;
    if (picked.description && !message.description) message.description = picked.description;
    if (interesting) dlog('meta:image', data.url, `name=${JSON.stringify(picked.name.slice(0, 60))}`);
  }

  // Backfill a Referer for media downloads that lack one. Some CDNs serve
  // exactly the first ~1 MiB then cut the connection when the request has no
  // Referer, and the cross-site <video> fetch we captured usually had its
  // Referer stripped by the page's referrer-policy. Use the page URL, the value
  // sanitizeHeadersForPage injects for cached headers. Only when absent.
  if ((data.type === 'media' || data.type === 'object') && Array.isArray(message.requestHeaders)) {
    const pageUrl = data.documentUrl || data.originUrl;
    const hasReferer = message.requestHeaders.some((h) => h.name.toLowerCase() === 'referer');
    if (pageUrl && !hasReferer) {
      message.requestHeaders = message.requestHeaders.concat([{ name: 'Referer', value: pageUrl }]);
      dlog('referer-backfill', data.url, `referer=${pageUrl}`);
    }
  }

  // The file's size, when the response states it (see responseTotalBytes).
  // Java reads `size` into the capture's length.
  if (data.type === 'media' || data.type === 'image') {
    const size = data.probedSize || responseTotalBytes(data);
    if (size > 0) message.size = size;
  }

  if (interesting) {
    const hdrCount = (message.requestHeaders || []).length;
    dlog('forward', data.url, `tabId=${tabId} type=${data.type} headers=${hdrCount} listener=${listenerName}`);
  }

  try {
    browser.runtime.sendNativeMessage('browser', message);
  } catch (e) {
    if (DEBUG) console.warn('[req] sendNativeMessage failed:', e?.message);
  }
}

function processResponse(data, listenerName, skipClassify = false) {
  const decision = decideCapture(data, listenerName, skipClassify);
  if (decision.action !== 'emit') return undefined;
  return emitCapture(data, listenerName, decision);
}

// Exported for scripts/webrequests-smoke.mjs (`decide:`): the decision table
// is driven directly and asserted to be synchronous.
export { decideCapture };

// ---------------------------------------------------------------------------
// webRequest listeners
// ---------------------------------------------------------------------------

browser.webRequest.onSendHeaders.addListener(
  (data) => {
    if (DEBUG && isInteresting(data.url, data.type)) {
      dlog('onSendHeaders', data.url, `tabId=${data.tabId} type=${data.type}`);
    }
    harvestAmbientHeaders(data.requestHeaders);
    addPendingRequest(data);
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders']
);

// ---------------------------------------------------------------------------
// Ambient browser headers (cross-extension)
//
// Accept-Language and User-Agent are browser-GLOBAL — identical on every request
// Gecko makes — so any request we observe yields the EXACT strings the browser
// sends. The parser@ extension's page-world HLS capture (parser/page-state-bridge)
// must look like a real browser to the stream CDN's anti-bot, but it can't read
// these itself (its webRequest is host-scoped, and a content script can't read
// request headers), and RECONSTRUCTING Accept-Language is exactly what once cost
// a 403 (a missing ";q=0.9"). This catcher already sees every request on
// <all_urls>, so it harvests the real values and hands them to parser@ on
// request — no reconstruction, no widened permissions.
// ---------------------------------------------------------------------------

let ambientAcceptLanguage = null;
let ambientUserAgent = null;

function harvestAmbientHeaders(requestHeaders) {
  if (!requestHeaders) return;
  for (const h of requestHeaders) {
    const n = h.name.toLowerCase();
    if (n === 'accept-language') { if (h.value) ambientAcceptLanguage = h.value; }
    else if (n === 'user-agent') { if (h.value) ambientUserAgent = h.value; }
  }
}

// Direct intra-extension access to the harvested ambient headers. The parser
// background modules (js/parsers/) live in THIS extension's background page,
// so they import and read the values synchronously. (The old cross-extension
// get-ambient-headers onMessageExternal round-trip from the standalone
// parser@ extension was removed with the merge — runtime.sendMessage to one's
// own id goes to onMessage, never onMessageExternal, so that listener could
// never fire again; the interim globalThis.__getAmbientHeaders bridge went
// with the parsers' module conversion.) A getter (not a snapshot) so callers
// always see the latest values harvested from the wire.
export function getAmbientHeaders() {
  return {
    acceptLanguage: ambientAcceptLanguage,
    userAgent: ambientUserAgent
  };
}

// ---------------------------------------------------------------------------
// The TWO response listeners — onHeadersReceived decides, onResponseStarted
// is the belt, and the record remembers the decision.
//
// onHeadersReceived is the primary: in Firefox it is backed by the
// http-on-examine-response / -cached-response / -merged-response observers,
// so it fires for network AND cache-served responses with the headers the
// classifier needs. onResponseStarted (the channel's onStartRequest) fires
// for the same responses a moment later, and plausibly for responses that
// skipped the examine notification (a ServiceWorker-synthesized channel did
// before the geckoview 0006 patch). Whether any response still reaches
// onResponseStarted alone has never been measured, so the pair stays, at one
// Map lookup per response: the chain's RequestRecord remembers the decision
// onHeadersReceived took for a URL (`decided`), and onResponseStarted for the
// SAME response returns on it. Keyed by URL too, because a redirect chain is
// two responses under one requestId.
//
// The rule for dropping onResponseStarted: on a debug build, browse the
// CaptureLiveTest sites plus a ServiceWorker-heavy one and grep for
// `diag:response-started-only` lines whose URL then reaches
// `forward … listener=onResponseStarted`. None → it goes; any → it stays.
// The counters (__listenerStats) are the smoke's view of the same thing.
// ---------------------------------------------------------------------------

const listenerStats = { headersReceived: 0, responseStarted: 0, responseStartedSkipped: 0, responseStartedOnly: 0 };
export function __listenerStats() { return { ...listenerStats }; }

browser.webRequest.onHeadersReceived.addListener(
  (data) => {
    listenerStats.headersReceived++;
    const decision = decideCapture(data, 'onHeadersReceived');
    recordFor(data.requestId, data).decided = { url: data.url, action: decision.action, reason: decision.reason ?? null };
    if (decision.action === 'emit') emitCapture(data, 'onHeadersReceived', decision);
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

browser.webRequest.onResponseStarted.addListener(
  (data) => {
    listenerStats.responseStarted++;
    const rec = requestRecords.get(data.requestId);
    if (rec && rec.decided && rec.decided.url === stripHlsDirectives(data.url)) {
      // The same response, already decided (and emitted, if it was going to
      // be) — nothing to redo.
      listenerStats.responseStartedSkipped++;
      return;
    }
    listenerStats.responseStartedOnly++;
    if (isInteresting(data.url, data.type)) {
      dlog('diag:response-started-only', data.url, `type=${data.type} status=${data.statusCode} fromCache=${data.fromCache} tabId=${data.tabId}`);
    }
    processResponse(data, 'onResponseStarted');
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

browser.webRequest.onCompleted.addListener(
  (data) => {
    requestRecords.delete(data.requestId);
  },
  { urls: ['<all_urls>'] }
);

// A page request a BLOCKER refused: an ad blocker's cancel (an extension's
// webRequest cancel surfaces as NS_ERROR_ABORT — a page or navigation abort is
// NS_BINDING_ABORTED and does not match) or Gecko's own content blocking (the
// URL classifier's *_URI errors: tracking protection, Safe Browsing). The page
// scan must not request such a URL again — see the images-detected handler —
// and blocked-stats.js counts it for the shield sheet and Settings.

browser.webRequest.onErrorOccurred.addListener(
  (data) => {
    if (DEBUG && isInteresting(data.url, data.type)) {
      dlog('onErrorOccurred', data.url, `error=${data.error}`);
    }
    requestRecords.delete(data.requestId);
    // Our own HEAD probes run with no tab (-1), so a probe that failed or
    // timed out is never mistaken for a blocked page request.
    if (isBlockedRequest(data)) {
      tabState(data.tabId).blocked.add(data.url);
      countBlocked(data);
    }
  },
  { urls: ['<all_urls>'] }
);

// ---------------------------------------------------------------------------
// Obfuscated-manifest body sniff (filterResponseData)
//
// HLS/DASH in GeckoView always play through hls.js / dash.js over MSE — those
// fetch the manifest and parse its BODY (#EXTM3U / <MPD>), ignoring the HTTP
// Content-Type entirely. So a site can serve a real playlist at an extensionless
// URL with a bogus `text/html` mime and it still plays, while the header/
// extension classifier (validateAndClassify) correctly drops it — a capture
// miss. This peeks the first bytes of exactly those rejected-but-suspect
// responses for the manifest magic and, on a hit, emits a normal media capture
// (download is muxed by ffmpeg; HttpDownloadStrategy's #EXTM3U/<MPD> content
// backstop covers it even if it lands on the raw path).
//
// Cost-bounded on purpose (per design): it only ARMS a filter for the narrow
// candidate set below (and skips a body a Content-Length declares too big to be
// a playlist). It INSPECTS at most SNIFF_MAX_BYTES, but stays a transparent
// write-through for the WHOLE body — every chunk is written straight back,
// byte-exact, and it NEVER disconnect()s mid-stream. That is deliberate: a
// disconnect() over a ServiceWorker-*synthesized* response (the stream the
// firedown-geckoview 0006 patch exposes) has no confirmation it resumes the
// remainder cleanly, so rather than risk truncating the page's own fetch we just
// stop reading after the first KB and let the rest flow through, then close() at
// onstop — the same proven pattern as the parser's filterResponseText. Most
// responses fail the candidate gate without ever touching a filter.
// ---------------------------------------------------------------------------

const SNIFF_MAX_BYTES = 1024;
// A real playlist is small; never arm on a response that DECLARES a body far
// larger than any manifest, so we don't write-through a big text/html /
// octet-stream body just to read its first KB. (Chunked / unknown-length still
// arms — those are usually small, and the inspection itself is capped anyway.)
const SNIFF_MAX_DECLARED_BYTES = 4 * 1024 * 1024;

// Debug-only running tally so an on-device logcat (`adb logcat -s GeckoConsole:*`,
// grep `manifest-sniff`) shows how often the filter arms and its hit/miss split.
// All of it is gated on DEBUG — release builds increment nothing and log nothing.
const sniffStats = { armed: 0, hls: 0, dash: 0, miss: 0, unavailable: 0 };
function logSniff(tag, url, verdict) {
  if (!DEBUG) return;
  dlog(
    `manifest-sniff:${tag}`,
    url,
    `verdict=${verdict} armed=${sniffStats.armed} hls=${sniffStats.hls} `
      + `dash=${sniffStats.dash} miss=${sniffStats.miss} unavail=${sniffStats.unavailable}`
  );
}

// The only shape an obfuscated manifest can take: a GET the classifier rejects,
// fetched by a JS player (xhr/fetch → 'xmlhttprequest'/'other'), with no media
// extension and a non-media, manifest-plausible content-type. Media/image/json
// content-types and media-extension URLs are already captured (or are data) on
// the normal path and must never be re-sniffed here.
function isManifestSniffCandidate(data) {
  if (data.method && data.method !== 'GET') return false;
  if (data.type !== 'xmlhttprequest' && data.type !== 'other') return false;
  if (getTypeFromUrl(data.url)) return false;            // real media extension → normal path
  if (RegexMap.matchInRegex(data.url)) return false;     // generic junk / blocked
  if (ParserBlock.matchInParserBlocklist(data.url)) return false; // parser-owned media
  if (isParserOwnedRequest(data.requestId)) return false;          // …or its redirect target
  const declaredLen = parseInt(getHeader(data.responseHeaders, 'content-length') || '', 10);
  if (Number.isFinite(declaredLen) && declaredLen > SNIFF_MAX_DECLARED_BYTES) return false;
  const ct = (getHeader(data.responseHeaders, 'content-type') || '').toLowerCase();
  if (ct.includes('text/html')) {
    // A server asserting nosniff on text/html means "this really is HTML" — the
    // classifier hard-rejects it too; don't bother sniffing.
    const noSniff = getHeader(data.responseHeaders, 'x-content-type-options');
    if (noSniff && noSniff.toLowerCase().includes('nosniff')) return false;
    return true;
  }
  // Empty / generic mimes an obfuscator hides a playlist behind. (text/plain is
  // also the honest mime some CDNs serve playlists with, yet the URL carried no
  // extension so classifyByUrl still dropped it.)
  return !ct
    || ct.includes('text/plain')
    || ct.includes('octet-stream')
    || ct.includes('application/binary');
}

// First-bytes verdict: 'hls' | 'dash' | 'no' | 'more'. HLS playlists MUST begin
// with #EXTM3U (after an optional BOM/whitespace); DASH MPDs carry a <MPD root
// (after an optional <?xml …?> prolog). Anything starting with another char
// (JSON '{'/'[', an HTML text node, a letter) is decided 'no' immediately.
function decideManifest(text) {
  const t = text.replace(/^\uFEFF/, '').replace(/^\s+/, '');
  if (!t) return 'more';
  if (t[0] === '#') {
    if (t.length < 7) return 'more';
    return t.startsWith('#EXTM3U') ? 'hls' : 'no';
  }
  if (t[0] === '<') {
    if (/<MPD[\s>]/.test(t)) return 'dash';
    return text.length >= SNIFF_MAX_BYTES ? 'no' : 'more'; // else still scanning past the prolog
  }
  return 'no';
}

browser.webRequest.onHeadersReceived.addListener(
  (data) => {
    if (isHlsPlaylistResponse(data)) {
      armHlsMasterReader(data);
      return; // a real playlist never needs the obfuscated-manifest sniff
    }
    if (!isManifestSniffCandidate(data)) return;
    let filter;
    try {
      filter = browser.webRequest.filterResponseData(data.requestId);
    } catch (e) {
      // Not interceptable (e.g. cached / non-2xx) — leave the stream alone.
      if (DEBUG) { sniffStats.unavailable++; logSniff('unavailable', data.url, 'n/a'); }
      return;
    }
    if (DEBUG) sniffStats.armed++;
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let acc = '';
    let done = false;

    const finish = (kind) => {
      if (done) return;
      done = true;
      // Deliberately NO filter.disconnect() — see the header comment. We've
      // decided from the first <=1KB; the filter stays attached as a transparent
      // write-through to onstop/close so a (possibly SW-synthesized) response is
      // never truncated. Subsequent chunks are passed on unread.
      if (DEBUG) {
        if (kind === 'hls') sniffStats.hls++;
        else if (kind === 'dash') sniffStats.dash++;
        else sniffStats.miss++;
        logSniff(kind === 'hls' || kind === 'dash' ? 'hit' : 'miss', data.url, kind);
      }
      if (kind === 'hls' || kind === 'dash') {
        // Force the media classification we just proved by content, then ride
        // the normal emit path (header recovery, tab/meta, native dedup).
        processResponse({ ...data, type: 'media' }, 'manifestSniff', true);
      }
    };

    filter.ondata = (event) => {
      filter.write(event.data); // byte-exact pass-through, every chunk, to the end
      if (done) return;         // already decided — keep passing through, unread
      try {
        // Decode only enough bytes to reach the cap — never turn a large first
        // chunk into a large string. `acc` is therefore provably <=
        // SNIFF_MAX_BYTES; the full chunk was already written through above. We
        // only ever decode a truncated slice on the chunk that fills the cap,
        // after which `done` is set, so the stream decoder is never resumed past
        // a slice boundary.
        const view = new Uint8Array(event.data);
        const need = SNIFF_MAX_BYTES - acc.length;
        const slice = view.length > need ? view.subarray(0, need) : view;
        acc += decoder.decode(slice, { stream: true });
        const verdict = decideManifest(acc);
        if (verdict !== 'more') finish(verdict);
        else if (acc.length >= SNIFF_MAX_BYTES) finish('no');
      } catch (e) {
        // An inspection error must never stall the (already-written) pass-through
        // — just stop sniffing this response and let it stream to completion.
        done = true;
        if (DEBUG) dlog('manifest-sniff:err', data.url, e && e.message);
      }
    };
    filter.onstop = () => {
      // Short body that never tripped the cap — decide on what we have, then end
      // the (fully written-through) stream.
      if (!done) finish(decideManifest(acc));
      try { filter.close(); } catch (e) { /* nothing more to flush */ }
    };
    filter.onerror = () => { try { filter.close(); } catch (e) {} };
  },
  // Exactly the types isHlsPlaylistResponse / isManifestSniffCandidate accept.
  // This listener is BLOCKING, so every response it is registered for waits
  // for the background page's event loop; registered for every type it held
  // every image, script, stylesheet and document behind it.
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'other', 'media'] },
  ['responseHeaders', 'blocking']
);

// ---------------------------------------------------------------------------
// HLS master → child-playlist suppression (write-through body read)
//
// An HLS master's body names its renditions' MEDIA playlists. The player then
// fetches one of them (and another on every ABR switch), and each of those is
// a `.m3u8` the classifier admits — so a single video produced a master
// capture PLUS one capture per rendition fetched, PLUS one more per re-fetch
// where the CDN signs child URLs per master fetch. The master capture already
// enumerates every quality (Java probes the master), so a child listed by a
// master this tab read is dropped in processResponse. The master URL itself is
// the stable identity the repository dedups on. Every playlist body is read
// the same way for the init segment its #EXT-X-MAP names: on an fMP4 stream
// that moov is served as video/mp4 under a name no URL rule can know
// (`segment.mp4?sid=0`), and it is never a clip.
//
// Read from the wire, byte-exact write-through like every other body read
// here; keyed per tab (a child seen in another tab whose master body this tab
// never read keeps the old behaviour — captured, not lost). Bounded: a master
// body over HLS_MASTER_MAX_BYTES is passed through unread, the child set is a
// FIFO of HLS_CHILD_MAX entries. Never disconnects mid-stream (the SW-synthesized
// response rule from the manifest sniff above).
// ---------------------------------------------------------------------------

const HLS_MASTER_MAX_BYTES = 1024 * 1024;

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

// A URL as the catcher keys it: no fragment, and no explicit default port
// on its host. The wire never carries one (a request URL is normalised
// before it is sent), but a URL read from page state can (a player config
// that spells its master with ":443"), and keyed as written the two were two
// files: the bridge's post of a stream the wire had just sent was not the
// catcher's copy, and the wire's fetch of a stream the bridge had claimed
// was not the claimed clip.
const DEFAULT_PORT_RE = /^(https?):\/\/([^/?#]+):(443|80)(?=[/?#]|$)/i;
export function dropDefaultPort(url) {
  const m = DEFAULT_PORT_RE.exec(url);
  if (!m) return url;
  const https = m[1].toLowerCase() === 'https';
  if (https ? m[3] !== '443' : m[3] !== '80') return url;
  return `${m[1]}://${m[2]}${url.slice(m[0].length)}`;
}
// Low-Latency HLS request directives (_HLS_msn, _HLS_part, _HLS_skip,
// _HLS_push, _HLS_report): query parameters a player ADDS to a media
// playlist's URL to ask for a blocking reload or a delta update. They are
// requests, not the playlist's address: the master lists the bare URL, and
// a delta (_HLS_skip=YES) leaves out the older segments behind EXT-X-SKIP,
// which FFmpeg does not read (it waits forever for segments it thinks it
// has). Every capture is taken without them.
export function stripHlsDirectives(url) {
  if (typeof url !== 'string' || url.indexOf('_HLS_') < 0) return url;
  const q = url.indexOf('?');
  if (q < 0) return url;
  const h = url.indexOf('#', q);
  const end = h < 0 ? url.length : h;
  const kept = url.slice(q + 1, end).split('&').filter((p) => p && !p.startsWith('_HLS_'));
  return url.slice(0, q) + (kept.length ? '?' + kept.join('&') : '') + url.slice(end);
}

function urlKey(url) {
  const i = url.indexOf('#');
  return dropDefaultPort(i < 0 ? url : url.slice(0, i));
}

function isHlsPlaylistResponse(data) {
  if (data.method && data.method !== 'GET') return false;
  if (data.type !== 'xmlhttprequest' && data.type !== 'other' && data.type !== 'media') return false;
  if (isRedirectStatus(data.statusCode)) return false;
  const ct = (getHeader(data.responseHeaders, 'content-type') || '').toLowerCase();
  const byUrl = /^https?:\/\/[^/]+\/[^?#]*\.m3u8?(?:[?#]|$)/i.test(data.url);
  if (!byUrl && !ct.includes('mpegurl') && !ct.includes('m3u')) return false;
  const declaredLen = parseInt(getHeader(data.responseHeaders, 'content-length') || '', 10);
  if (Number.isFinite(declaredLen) && declaredLen > HLS_MASTER_MAX_BYTES) return false;
  return true;
}

// Every playlist URI a master names: the STREAM-INF rendition lines, plus the
// URI="…" of EXT-X-MEDIA (alternate audio/subtitle renditions the player also
// fetches as media playlists) and EXT-X-I-FRAME-STREAM-INF. Resolved against
// the master URL. Returns [] for a media playlist (no STREAM-INF).
function parseHlsMasterChildren(text, masterUrl) {
  if (!text || !text.includes('#EXT-X-STREAM-INF')) return [];
  const out = [];
  const add = (uri) => {
    if (!uri) return;
    try {
      out.push(urlKey(new URL(uri.trim(), masterUrl).href));
    } catch (e) {
      // unresolvable URI — skip
    }
  };
  const lines = text.split(/\r?\n/);
  let pendingStreamInf = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        pendingStreamInf = true;
      } else if (line.startsWith('#EXT-X-MEDIA:') || line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
        const m = /URI="([^"]+)"/.exec(line);
        if (m) add(m[1]);
      }
      continue;
    }
    if (pendingStreamInf) {
      add(line);
      pendingStreamInf = false;
    }
  }
  return out;
}

// The init segment a playlist names in #EXT-X-MAP:URI="…" (fMP4/CMAF HLS),
// resolved against the playlist URL. A media playlist carries one, or one
// per discontinuity; a master never does.
function parseHlsInitSegments(text, playlistUrl) {
  if (!text || !text.includes('#EXT-X-MAP')) return [];
  const out = [];
  const re = /^#EXT-X-MAP:.*?\bURI="([^"]+)"/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    try {
      out.push(urlKey(new URL(m[1].trim(), playlistUrl).href));
    } catch (e) {
      // unresolvable URI — skip
    }
  }
  return out;
}

function rememberHlsChildren(children, tabId, master) {
  const set = tabState(tabId).hlsChildren;
  for (const child of children) set.set(child, master);
}

// Per-tab: a master body read in tab A says nothing about tab B (whose master
// may have come from cache, unread — then its children are all it has). The
// unknown tab is a wildcard on either side: a master read without a tab
// covers every tab's children, and a child fetched without a tab is checked
// against every tab's masters.
function isHlsChildOfSeenMaster(data) {
  const url = urlKey(data.url);
  if (typeof data.tabId === 'number' && data.tabId >= 0) {
    return !!(peekTabState(data.tabId)?.hlsChildren.has(url) || peekTabState(-1)?.hlsChildren.has(url));
  }
  for (const s of allTabStates()) if (s.hlsChildren.has(url)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Player-CLAIMED media — the page-state bridge tells the generic catcher which
// frame's clip it already emitted, so the catcher's other two sources don't
// emit the SAME clip again. A player embed can declare one clip several ways
// at once: the player's resolved master (the bridge's read), and the embed
// document's `og:video` / `twitter:player:stream` files, which the passive
// scrape reports as more videos. The repository dedups by URL only. Two
// claims, both keyed on the emitting FRAME's document URL (sender.url, the
// bridge's `origin`):
//   - the group's URLS (every rendition the player holds, incl. the ones the
//     bridge folded into the one entity) — a wire or scrape capture of any of
//     them is that clip again;
//   - the FRAME itself: a content-script VIDEO report from a claimed SUB-frame
//     is the frame's own clip under a URL the bridge never saw. Top-frame
//     reports are exempt (an article holds many clips, a player embed one).
// Ordering is not guaranteed (the scrape runs at DOMContentLoaded, the player
// sets up after its script and playlist load), so a sub-frame video report
// from a frame with no claim yet WAITS up to PLAYER_CLAIM_GRACE_MS for one,
// resolved the instant a claim lands, forwarded when none comes. The grace
// spans the bridge's last retry pass (t4000 after document_start).
// ---------------------------------------------------------------------------

let playerClaimGraceMs = 4000;

const frameKey = (frameUrl) => urlKey(String(frameUrl || ''));

// Called by the page-state handlers (parsers/page-state.js) for every group
// they emit: the frame that emitted it + every URL the group holds. All of it
// lives in the emitting tab's TabState (the unknown tab for a sender with
// none), bounded there and gone with the tab.
export function claimPlayerMedia(tabId, frameUrl, urls) {
  const state = tabState(tabId);
  const fkey = frameKey(frameUrl);
  if (frameUrl) state.claimedFrames.add(fkey);
  for (const u of (Array.isArray(urls) ? urls : [])) {
    if (typeof u === 'string' && /^https?:/i.test(u)) state.claimedUrls.add(urlKey(u));
  }
  if (DEBUG) dlog('player-claim', frameUrl, `tabId=${state.tabId} urls=${Array.isArray(urls) ? urls.length : 0}`);
  const waiters = state.claimWaiters.get(fkey);
  if (waiters) {
    state.claimWaiters.delete(fkey);
    for (const resolve of waiters) resolve(true);
  }
}

// -1 = tab unknown on either side → trust the URL match (the hlsChildren
// rule): a claim recorded without a tab covers every tab, a request without a
// tab is checked against every tab's claims.
function isPlayerClaimedUrl(tabId, url) {
  const key = urlKey(String(url || ''));
  const states = (typeof tabId === 'number' && tabId >= 0)
    ? [peekTabState(tabId), peekTabState(-1)].filter(Boolean)
    : Array.from(allTabStates());
  for (const s of states) if (s.claimedUrls.has(key)) return true;
  // The same file under a refined query: a player that appends a parameter to
  // its <audio>'s src after the content script read it.
  const q = key.indexOf('?');
  if (q < 0) return false;
  const base = key.slice(0, q + 1);
  for (const s of states) {
    for (const claimed of s.claimedUrls.keys()) {
      if (claimed.startsWith(base) && sameFileQueryRefined(claimed, key)) return true;
    }
  }
  return false;
}

// Two URLs of one file: same origin and path, and the parameters of one are
// all in the other with the same values. Both must carry a query: a bare
// path is a page that a query can pick an item of.
export function sameFileQueryRefined(a, b) {
  let x;
  let y;
  try {
    x = new URL(a);
    y = new URL(b);
  } catch (_) {
    return false;
  }
  if (x.origin !== y.origin || x.pathname !== y.pathname) return false;
  const px = Array.from(x.searchParams);
  const py = Array.from(y.searchParams);
  if (!px.length || !py.length) return false;
  const [small, big] = px.length <= py.length ? [px, y.searchParams] : [py, x.searchParams];
  for (const [k, v] of small) {
    if (big.getAll(k).indexOf(v) < 0) return false;
  }
  return true;
}

function isPlayerClaimedFrame(tabId, frameUrl) {
  if (!frameUrl) return false;
  return !!peekTabState(tabId)?.claimedFrames.has(frameKey(frameUrl));
}

// Resolves true when a claim for this frame lands within the grace, false on
// timeout (or the tab closing). Waiters are keyed exactly like the claims, so
// a claim for another frame never wakes them.
function waitForPlayerClaim(tabId, frameUrl) {
  const state = tabState(tabId);
  const fkey = frameKey(frameUrl);
  return new Promise((resolve) => {
    let timer = null;
    const done = (v) => {
      clearTimeout(timer);
      const list = state.claimWaiters.get(fkey);
      if (list) {
        const i = list.indexOf(done);
        if (i >= 0) list.splice(i, 1);
        if (list.length === 0) state.claimWaiters.delete(fkey);
      }
      resolve(v);
    };
    (state.claimWaiters.get(fkey) ?? state.claimWaiters.set(fkey, []).get(fkey)).push(done);
    timer = setTimeout(() => done(false), playerClaimGraceMs);
  });
}

// ---------------------------------------------------------------------------
// Host-page CAPTION for an embed whose own title is a filename. A hosted
// player embed can title its document with the UPLOAD filename (<title>,
// og:title and its playlist title all `6aaaf5204d3859992c30a380.mp4`) while
// the clip's description sits in the HOST page, in the paragraph before the
// <figure> the iframe is in. The iframe is cross-origin, so only the TOP
// frame's content script can read it. It reports every http(s) iframe's
// caption (the tab's frameCaptions, keyed by iframe src), and the ONE
// consumer rule is narrow: a caption REPLACES a title only when the frame's
// own title is FILENAME-LIKE (isFilenameLikeTitle). A real title always
// wins; a top-frame capture never consults this.
// ---------------------------------------------------------------------------


// The capture's name / description / thumbnail from a get-page-metadata
// answer (content-script.js), most specific source first. Pure, so the smoke
// pins the ranking.
//   name → audioLd > videoLd(by-url) > player's name > mediaSession
//          > card label > videoLd(page) > og:video:title > og:title
//          > twitter:title > title
//   description → audioLd > videoLd(by-url) > videoLd(page) > meta description
//          > og:description > twitter:description > mediaSession artist
//   img → videoLd(by-url) > poster > card image > videoLd(page) > audioLd
//          > mediaSession artwork > og:image
// videoLdMatch* is a VideoObject whose contentUrl IS the captured URL, and
// mediaSessionTitle is the player's NOW-PLAYING item read from the media's own
// frame; both outrank the page-level fields, which would otherwise stamp every
// clip on the page with one title. playerTitle is the name the page's player
// gives the captured URL on a MULTI-video page (findPagePlayer: Brightcove's
// mediainfo.name), matched by URL like videoLdMatch*. cardTitle is the label
// of the clip's card on a multi-clip page (cardTitleFor in the content
// script: the bound element's own aria-label, else a labelled link/button or
// a heading sharing its card) — clip-specific, so it too ranks above the
// page-level chain. posterTitle is the clip's poster file name read as words
// ("perro-robot-que-ayuda-agricultores_68.jpg"), the last per-clip name
// before the page's own. On a page of several videos the content script
// sends mediaSessionTitle only for the element that is playing: the session
// describes ONE clip. cardImage is the card's picture for an <audio> in such
// a card, which has neither a poster nor a frame to decode.
// The thumbnail is stored as the entity's thumbnail (JsonHelper "img" →
// setFileThumbnail) and GlideHelper loads it instead of decoding a frame from
// the media. posterlessClip means the captured URL is a <video> with no poster
// of its own on a page holding several videos: there the page-level images
// (og:image, the page VideoObject) are one picture for every clip, so they
// are skipped and img stays empty unless a source names THIS clip; an empty
// img makes the native side decode the clip's own frame.
// The metadata a content-script report attached to one of its URLs, or null.
// Only a plain object is taken; the report is our own content script's, but
// its values were read off the page.
export function reportedMetaFor(msg, url) {
  const all = msg && msg.meta;
  if (!all || typeof all !== 'object') return null;
  const m = Object.prototype.hasOwnProperty.call(all, url) ? all[url] : null;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  return m;
}

export function pickCaptureMeta(meta) {
  const name = meta.audioLdName || meta.videoLdMatchName || meta.playerTitle
    || meta.mediaSessionTitle || meta.cardTitle || meta.posterTitle || meta.videoLdName
    || meta.ogVideoTitle || meta.ogTitle || meta.twitterTitle || meta.title || '';
  const description = meta.audioLdDescription || meta.videoLdMatchDescription || meta.jsonDescription
    || meta.videoLdDescription || meta.description || meta.ogDescription
    || meta.twitterDescription || meta.mediaSessionArtist || '';
  const img = meta.posterlessClip
    ? (meta.videoLdMatchThumbnail || '')
    : (meta.videoLdMatchThumbnail || meta.poster || meta.cardImage || meta.videoLdThumbnail
      || meta.audioLdThumbnail || meta.mediaSessionArtwork || meta.ogImage || '');
  return { name, description, img };
}

// The name and description a content-script report gives an image. The
// report was built from page text, so it is bounded and checked again here:
// a name that is a file name or a URL is no name.
const IMAGE_NAME_MAX = 150;
const IMAGE_DESCRIPTION_MAX = 1000;
export function pickImageMeta(meta) {
  const str = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  let name = str(meta && meta.name, IMAGE_NAME_MAX);
  if (/^https?:\/\//i.test(name) || /\.(?:jpe?g|png|gif|webp|avif|svg|bmp|tiff?|heic)$/i.test(name)) name = '';
  let description = str(meta && meta.description, IMAGE_DESCRIPTION_MAX);
  if (!name || description === name) description = '';
  return { name, description };
}

export function isFilenameLikeTitle(t) {
  if (typeof t !== 'string') return true;
  const s = t.trim();
  if (!s) return true;
  if (/\.(?:mp4|m4v|mov|webm|mkv|avi|m3u8|mpd|ts|mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(s)) return true;
  if (/\s/.test(s)) return false;
  return s.length >= 12 && (s.match(/\d/g) || []).length >= 3;
}

// A page-controlled batch is bounded too (one message can name any number of
// iframes); the per-tab cache then caps the total.
const FRAME_CAPTIONS_PER_REPORT = 100;

function rememberFrameCaptions(tabId, items) {
  const captions = tabState(tabId).frameCaptions;
  let n = 0;
  for (const it of (Array.isArray(items) ? items.slice(0, FRAME_CAPTIONS_PER_REPORT) : [])) {
    if (!it || typeof it.src !== 'string' || typeof it.title !== 'string') continue;
    const title = it.title.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!title || !/^https?:/i.test(it.src)) continue;
    captions.set(urlKey(it.src), title);
    n++;
  }
  if (DEBUG && n) dlog('frame-captions', `tabId=${tabId} stored=${n}`);
}

function frameCaptionFor(tabId, frameUrl) {
  if (typeof frameUrl !== 'string' || !frameUrl) return '';
  const captions = peekTabState(tabId)?.frameCaptions;
  if (!captions) return '';
  const url = urlKey(frameUrl);
  let title = captions.get(url);
  if (title === undefined) {
    // The iframe's src and its document URL can differ by a query the embed
    // appended to itself; match on the path as the fallback.
    const q = url.indexOf('?');
    if (q > 0) title = captions.get(url.slice(0, q));
  }
  return title || '';
}

// The one consumer rule: the caption replaces a FILENAME-LIKE title only.
// pageTitled: the title is only the frame's page's (it names no clip). A
// frame that is a player for a file handed in its own URL (…/?src=<mp4>)
// has a page title that is the wrapper's, whatever file it plays.
export function withFrameCaption(tabId, frameUrl, title, mediaUrl, pageTitled) {
  if (!isFilenameLikeTitle(title) && !(pageTitled && frameHandedFile(frameUrl, mediaUrl))) return title;
  const cap = frameCaptionFor(tabId, frameUrl);
  if (!cap) return title;
  if (DEBUG) dlog('frame-caption', `"${String(title || '').slice(0, 40)}" -> "${cap.slice(0, 60)}"`, `frame=${frameUrl}`);
  return cap;
}

function frameHandedFile(frameUrl, mediaUrl) {
  if (typeof mediaUrl !== 'string' || !mediaUrl) return false;
  let frame;
  let media;
  try {
    frame = new URL(frameUrl);
    media = new URL(mediaUrl);
  } catch (_) {
    return false;
  }
  for (const v of frame.searchParams.values()) {
    try {
      const u = new URL(v);
      if (u.origin === media.origin && u.pathname === media.pathname) return true;
    } catch (_) {}
  }
  return false;
}

// Test hook (scripts/webrequests-smoke.mjs) — the real grace is seconds.
export function __setPlayerClaimGraceMs(ms) {
  playerClaimGraceMs = ms;
}

// Test hook (scripts/webrequests-smoke.mjs) — the real wait is seconds.
export function __setMetaLateMs(ms) {
  metaLateMs = ms;
}

function armHlsMasterReader(data) {
  let filter;
  try {
    filter = browser.webRequest.filterResponseData(data.requestId);
  } catch (e) {
    return; // cached / not interceptable — children then capture as before
  }
  const chunks = [];
  let total = 0;
  let overflow = false;
  filter.ondata = (event) => {
    filter.write(event.data); // byte-exact pass-through, every chunk
    if (overflow) return;
    total += event.data.byteLength;
    if (total > HLS_MASTER_MAX_BYTES) {
      overflow = true; // a media playlist this big is no master; stop collecting
      chunks.length = 0;
      return;
    }
    chunks.push(new Uint8Array(event.data));
  };
  filter.onstop = () => {
    try { filter.close(); } catch (e) { /* nothing more to flush */ }
    if (overflow || chunks.length === 0) return;
    try {
      const buf = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
      const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
      const children = parseHlsMasterChildren(text, data.url).concat(parseHlsInitSegments(text, data.url));
      if (children.length) {
        rememberHlsChildren(children, typeof data.tabId === 'number' ? data.tabId : -1, data.url);
        if (DEBUG) dlog('hls-master', data.url, `children=${children.length} tab=${data.tabId}`);
      }
    } catch (e) {
      if (DEBUG) dlog('hls-master:err', data.url, e && e.message);
    }
  };
  filter.onerror = () => { try { filter.close(); } catch (e) {} };
}

// ---------------------------------------------------------------------------
// WebVTT thumbnail-sprite detection (deferred subtitle verdict)
//
// The `.vtt` a player fetches for its seek-bar previews is a WebVTT file whose
// cues are IMAGE references (`sprite.jpg#xywh=0,0,120,68`), never text — and
// by URL it is indistinguishable from captions. Read the body (bounded,
// write-through) from a blocking onBeforeRequest and hand processResponse a
// verdict it awaits before emitting: 'sprite' drops the capture, 'text' and
// 'unknown' (unreadable body — cached / redirect / error) keep it. Without
// this every JW Player / Video.js / Plyr clip wore a "CC 1" badge for a
// caption track that was a sprite sheet.
// ---------------------------------------------------------------------------

const VTT_SNIFF_MAX_BYTES = 64 * 1024;
const VTT_VERDICT_TIMEOUT_MS = 5000;
const VTT_URL_RE = /^https?:\/\/[^/]+\/[^?#]*\.vtt(?:[?#]|$)/i;

// 'sprite' when a cue payload is an image reference, 'text' once a cue payload
// is anything else, 'more' while only headers/timings have been seen.
function decideVtt(text) {
  const lines = text.split(/\r?\n/);
  let inCue = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { inCue = false; continue; }
    if (line.includes('-->')) { inCue = true; continue; }
    if (!inCue) continue; // WEBVTT header, NOTE/STYLE blocks, cue identifiers
    if (/#xywh=/i.test(line) || /^\S+\.(?:jpe?g|png|webp|gif|avif)(?:[?#]\S*)?$/i.test(line)) {
      return 'sprite';
    }
    return 'text';
  }
  return 'more';
}

async function vttVerdictFor(requestId) {
  const pending = requestRecords.get(requestId)?.vttVerdict;
  if (!pending) return 'unknown';
  try {
    return await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve('unknown'), VTT_VERDICT_TIMEOUT_MS)),
    ]);
  } catch (e) {
    return 'unknown';
  }
}

browser.webRequest.onBeforeRequest.addListener(
  (data) => {
    if (!VTT_URL_RE.test(data.url)) return;
    if (data.method && data.method !== 'GET') return;
    let filter;
    try {
      filter = browser.webRequest.filterResponseData(data.requestId);
    } catch (e) {
      return; // not interceptable → processResponse sees 'unknown' and emits as before
    }
    let resolve;
    const verdict = new Promise((r) => { resolve = r; });
    // On the chain's record: consumed by this request's own processResponse,
    // gone with the record at the chain's end. A .vtt that redirects to a
    // .vtt re-arms under the same requestId and simply replaces it.
    recordFor(data.requestId, data).vttVerdict = verdict;
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let acc = '';
    let done = false;
    const finish = (kind) => {
      if (done) return;
      done = true;
      resolve(kind === 'more' ? 'unknown' : kind);
      if (DEBUG) dlog('vtt-sniff', data.url, `verdict=${kind}`);
    };
    filter.ondata = (event) => {
      filter.write(event.data); // byte-exact pass-through, every chunk
      if (done) return;
      try {
        const view = new Uint8Array(event.data);
        const need = VTT_SNIFF_MAX_BYTES - acc.length;
        const slice = view.length > need ? view.subarray(0, need) : view;
        acc += decoder.decode(slice, { stream: true });
        const v = decideVtt(acc);
        if (v !== 'more') finish(v);
        else if (acc.length >= VTT_SNIFF_MAX_BYTES) finish('unknown');
      } catch (e) {
        finish('unknown');
      }
    };
    filter.onstop = () => {
      if (!done) finish(decideVtt(acc));
      try { filter.close(); } catch (e) { /* nothing more to flush */ }
    };
    filter.onerror = () => {
      finish('unknown');
      try { filter.close(); } catch (e) {}
    };
  },
  // A URL pattern, not <all_urls>: this is a blocking onBeforeRequest, and it
  // used to hold EVERY request in the browser for a regex test that rejected
  // all but the .vtt ones. VTT_URL_RE still decides (the glob is broader).
  { urls: ['*://*/*.vtt*'] },
  ['blocking']
);

export { parseHlsMasterChildren, parseHlsInitSegments, decideVtt, isRedirectStatus };

// ---------------------------------------------------------------------------
// Native port
// ---------------------------------------------------------------------------

// The page in a picture-in-picture window: the fullscreen video and nothing
// over it. Gecko's own rule for the window (html.css, under the chrome-only
// -moz-in-android-pip-mode) lays every <video> over the window at the highest
// z-index, but that z-index only counts inside the video's stacking context:
// a player that keeps its video in a wrapper with a z-index of its own and
// its controls in a sibling above it keeps the controls painted over the
// picture, where nothing ever hides them. Java says when the tab enters and
// leaves the window (BrowserFragment.applyPipMode); while it is there every
// element of a fullscreen subtree holding a <video> that is neither a video
// nor holds one is hidden, with every pseudo-element in it. A user-origin
// sheet, so a page's own !important loses. Nothing changes for a fullscreen
// element with no <video> in its light DOM.
export const PIP_LAYOUT_CSS = ':fullscreen:has(video) :not(video):not(:has(video)),'
  + ' :fullscreen:has(video)::before, :fullscreen:has(video)::after,'
  + ' :fullscreen:has(video) *::before, :fullscreen:has(video) *::after'
  + ' { visibility: hidden !important; }';

const PIP_LAYOUT_DETAILS = { code: PIP_LAYOUT_CSS, allFrames: true, matchAboutBlank: true, cssOrigin: 'user' };
let pipLayoutTab = -1;
let pipLayoutChain = Promise.resolve();

// Calls run in order, each after the last one's insert or removal settled.
// Sent on entry and exit only: a document that replaces the fullscreen one is
// not fullscreen and cannot become so in the window, so it has nothing to
// hide, and a remove-then-insert would flash the controls.
export function setPipLayout(on, tabId) {
  pipLayoutChain = pipLayoutChain.then(() => applyPipLayout(on, tabId));
  return pipLayoutChain;
}

async function removePipLayout(tabId) {
  try {
    await browser.tabs.removeCSS(tabId, PIP_LAYOUT_DETAILS);
    return true;
  } catch (e) {
    if (DEBUG) console.warn('[req] pip layout removal failed:', tabId, e?.message);
    return false;
  }
}

async function insertPipLayout(tabId) {
  try {
    await browser.tabs.insertCSS(tabId, PIP_LAYOUT_DETAILS);
    if (DEBUG) console.log('[req] pip layout on tab', tabId);
    return true;
  } catch (e) {
    if (DEBUG) console.warn('[req] pip layout failed:', tabId, e?.message);
    return false;
  }
}

async function applyPipLayout(on, tabId) {
  const validTab = typeof tabId === 'number' && tabId >= 0;
  if (on && validTab && tabId === pipLayoutTab) {
    return;
  }
  if (pipLayoutTab >= 0) {
    if (await removePipLayout(pipLayoutTab)) {
      pipLayoutTab = -1;
    }
  } else if (!on && validTab) {
    // A sheet this page lost track of (the background restarted): an "off"
    // still takes it off the tab named, or the expanded video keeps no
    // controls. Removing a sheet that is not there does nothing.
    await removePipLayout(tabId);
  }
  if (!on) {
    return;
  }
  // The tab id Java holds can lag (before the extension's first report, a
  // tab a page just opened): the tab this file saw activated last is the one
  // in the window. Not a tabs.query for the active tab: the hidden sessions
  // (the token page, the share engine) are active tabs too. A removal that
  // failed above is forgotten here when the sheet lands elsewhere; it fails
  // because its tab is gone.
  if (validTab && await insertPipLayout(tabId)) {
    pipLayoutTab = tabId;
    return;
  }
  const active = lastActiveTabId;
  if (active >= 0 && active !== tabId && await insertPipLayout(active)) {
    pipLayoutTab = active;
  }
}

const nativePort = browser.runtime.connectNative('browser');

nativePort.onMessage.addListener(async (msg) => {
  if (msg.type === 'getCookiesForUrl') {
    const result = await handleCookieRequest(msg);
    if (result) {
      nativePort.postMessage(result);
    }
  } else if (msg.type === 'pip-layout') {
    await setPipLayout(msg.on === true, msg.tabId);
  } else if (msg.type === 'capture-snapshot') {
    // The popup's "Save snapshot" row → GeckoRuntimeHelper.captureSnapshot()
    // arrives here. The serializer lives in the snapshot.js CONTENT script
    // (only it can read the page DOM), so relay the trigger to the foreground
    // tab. Java sends its tracked active tab id (mTabId); fall back to an
    // active-tab query if it's unknown (-1). snapshot.js runs in EVERY frame
    // (it serializes child iframes from inside them), so the trigger is
    // addressed to frameId 0 — the top frame owns the archive and pulls the
    // children in itself; a fan-out to all frames would start one archive
    // per iframe.
    try {
      let tabId = typeof msg.tabId === 'number' ? msg.tabId : -1;
      if (tabId < 0) {
        const tabs = await browser.tabs.query({ active: true, lastFocusedWindow: true });
        if (tabs && tabs[0]) tabId = tabs[0].id;
      }
      if (tabId >= 0) {
        armSnapshotCapture(tabId);
        browser.tabs.sendMessage(tabId, { kind: 'snapshot-capture' }, { frameId: 0 })
          .catch((e) => { if (DEBUG) console.warn('[req] snapshot trigger undelivered:', e?.message); });
      }
    } catch (e) {
      if (DEBUG) console.warn('[req] snapshot trigger failed:', e?.message);
    }
  }
});

// ---------------------------------------------------------------------------
// Content script messages
// Catches images loaded from service-worker cache (invisible to webRequest)
// ---------------------------------------------------------------------------

// Per-resource ceiling for the snapshot archiver's privileged fetch — a
// single absurd resource (a 100 MB font/video) must not be inlined. The
// content-script side enforces the count + total-size budget; this is the
// per-item backstop.
const SNAPSHOT_MAX_RESOURCE_BYTES = 12 * 1024 * 1024;

// Encode a Blob as a data: URI without buffering a giant base64 string by hand
// — FileReader.readAsDataURL does it natively.
function blobToDataUri(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Privileged fetch for the snapshot archiver (see snapshot.js header). Reads a
// sub-resource cross-origin (background has <all_urls>, so no CORS) and returns
// it as a data: URI, or as text for CSS (as:'text'). Credentialed + cache-first
// so an already-loaded resource is served from the HTTP cache, not re-pulled.
// The Referer the snapshot fetch must carry, keyed by URL, consumed by the
// blocking onBeforeSendHeaders listener below. An extension-page fetch sends
// no page Referer of its own (its client is moz-extension://), and the
// `referrer` fetch option is dropped for a cross-origin value — so the header
// is set on the wire instead, exactly as the page's own request carried it:
// the full URL same-origin, origin-only cross-origin (Gecko's
// strict-origin-when-cross-origin default). Without it a signed CDN that ALSO
// gates on Referer 403s, the resource stays an absolute URL, and the
// archive's content is blank in the network-blocked viewer.
// url -> { referer, count }: two frames of one capture (each with its own
// resource cache) can fetch the same font or sheet concurrently, and the first
// to finish must not strip the entry from under the second.
const snapshotReferers = new Map();

function holdSnapshotReferer(url, referer) {
  const e = snapshotReferers.get(url);
  if (e) e.count++;
  else snapshotReferers.set(url, { referer, count: 1 });
}

function releaseSnapshotReferer(url) {
  const e = snapshotReferers.get(url);
  if (!e) return;
  if (--e.count <= 0) snapshotReferers.delete(url);
}

// Live captures by tab. Armed when the popup trigger is relayed into the tab,
// cleared when the top frame reports done (or by the TTL backstop / the tab
// closing). This is the trust anchor for the snapshot messages: a page can
// post the frame-request envelope to any iframe it embeds at any time, and
// without the gate it could make a cross-origin child serialize its DOM and
// have this background fetch the child's sub-resources with credentials, on
// demand. With it, a child only serializes while the user's own capture is
// running in that tab, and the archive travels child → background → parent
// CONTENT SCRIPT (never window.postMessage to the parent window, which the
// parent PAGE's scripts also receive).
const SNAPSHOT_CAPTURE_TTL_MS = 5 * 60 * 1000;

function armSnapshotCapture(tabId) {
  const state = tabState(tabId);
  if (state.snapshot) clearTimeout(state.snapshot.timer);
  const entry = { at: Date.now(), timer: 0 };
  entry.timer = setTimeout(() => {
    if (state.snapshot === entry) state.snapshot = null;
  }, SNAPSHOT_CAPTURE_TTL_MS);
  state.snapshot = entry;
}

function disarmSnapshotCapture(tabId) {
  const state = peekTabState(tabId);
  if (!state || !state.snapshot) return;
  clearTimeout(state.snapshot.timer);
  state.snapshot = null;
}

function isSnapshotCapturing(sender) {
  return !!(sender && sender.tab && peekTabState(sender.tab.id)?.snapshot);
}

export function __snapshotCaptureCount() {
  let n = 0;
  for (const s of allTabStates()) if (s.snapshot) n++;
  return n;
}

// A child frame's ack / archive, forwarded to its PARENT frame's content
// script only. The sender's frameId is trusted (set by the browser), its
// parent is resolved through webNavigation, and the parent content script
// correlates by the request id it minted.
async function relaySnapshotFrame(msg, sender) {
  if (!isSnapshotCapturing(sender) || typeof sender.frameId !== 'number' || sender.frameId <= 0) return;
  if (typeof msg.rid !== 'string' || (msg.phase !== 'ack' && msg.phase !== 'reply')) return;
  try {
    const frame = await browser.webNavigation.getFrame({ tabId: sender.tab.id, frameId: sender.frameId });
    if (!frame || typeof frame.parentFrameId !== 'number' || frame.parentFrameId < 0) return;
    const out = { kind: 'snapshot-frame-result', rid: msg.rid, phase: msg.phase };
    if (msg.phase === 'reply') out.html = typeof msg.html === 'string' ? msg.html : null;
    await browser.tabs.sendMessage(sender.tab.id, out, { frameId: frame.parentFrameId });
  } catch (e) {
    if (DEBUG) console.warn('[req] snapshot frame relay failed:', e?.message);
  }
}

function snapshotRefererFor(resourceUrl, pageUrl) {
  if (!pageUrl || !/^https?:/i.test(pageUrl)) return null;
  try {
    const page = new URL(pageUrl);
    const res = new URL(resourceUrl);
    if (page.origin === res.origin) {
      page.hash = '';
      return page.href;
    }
    return page.origin + '/';
  } catch {
    return null;
  }
}

browser.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (snapshotReferers.size === 0) return {};
    const referer = snapshotReferers.get(details.url)?.referer;
    if (!referer) return {};
    // Only the extension's own fetch — a page request for the same URL keeps
    // its own headers.
    if (!(details.originUrl || '').startsWith('moz-extension://')) return {};
    const headers = (details.requestHeaders || []).filter(
      (h) => h.name.toLowerCase() !== 'referer'
    );
    headers.push({ name: 'Referer', value: referer });
    return { requestHeaders: headers };
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest'] },
  ['blocking', 'requestHeaders']
);

// Per-fetch ceiling. The body is read THROUGH the cap and under a timeout:
// it used to be resp.text() / resp.blob() with the size checked afterwards
// and no AbortController, so a <video>/<audio> currentSrc of a 1 GB file was
// buffered whole in this page before the 12 MB check rejected it, and a live
// stream (<audio src=…/live.mp3>, an MJPEG <img>) never resolved at all —
// memory grew until the background page died, taking every capture with it,
// and the top frame's `capturing` flag stayed set so later saves on that
// page were silently ignored.
const SNAPSHOT_FETCH_TIMEOUT_MS = 20_000;

// Read a response body into one Uint8Array, aborting past maxBytes (null).
async function readBodyCapped(resp, maxBytes, controller) {
  if (!resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (_) { /* already closed */ }
      controller.abort();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

async function handleSnapshotFetch(msg, sender) {
  // Only a tab with a live capture may use the privileged fetch (see the
  // tab's snapshot gate, armSnapshotCapture).
  if (!isSnapshotCapturing(sender)) return { ok: false };
  if (typeof msg.url !== 'string' || !/^https?:/i.test(msg.url)) return { ok: false };
  const referer = snapshotRefererFor(msg.url, msg.referrer);
  if (referer) holdSnapshotReferer(msg.url, referer);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SNAPSHOT_FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(msg.url, { credentials: 'include', cache: 'force-cache', signal: controller.signal });
    if (!resp.ok) return { ok: false };
    const declared = parseInt(resp.headers.get('content-length') || '', 10);
    if (Number.isFinite(declared) && declared > SNAPSHOT_MAX_RESOURCE_BYTES) {
      controller.abort();
      return { ok: false, tooBig: true };
    }
    const ctype = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    // Backstop for an extensionless/tokenized manifest the URL regex can't see:
    // refuse to inline an HLS/DASH/Smooth playlist by MIME. Baking a manifest
    // into a data: URI crashes the reopened snapshot's HLS player (see
    // snapshot.js inlineUrl). Leaving the original URL is safe.
    if (/mpegurl|dash\+xml|f4m|vnd\.ms-sstr/i.test(ctype)) {
      controller.abort();
      return { ok: false };
    }
    const bytes = await readBodyCapped(resp, SNAPSHOT_MAX_RESOURCE_BYTES, controller);
    if (!bytes) return { ok: false, tooBig: true };
    if (msg.as === 'text') {
      return { ok: true, text: new TextDecoder('utf-8').decode(bytes) };
    }
    const dataUri = await blobToDataUri(new Blob([bytes], { type: ctype || 'application/octet-stream' }));
    return { ok: true, dataUri };
  } catch (e) {
    if (DEBUG) console.warn('[req] snapshot-fetch failed:', msg?.url, e?.message);
    return { ok: false };
  } finally {
    clearTimeout(timer);
    if (referer) releaseSnapshotReferer(msg.url);
  }
}

browser.runtime.onMessage.addListener(async (msg, sender) => {
  // snapshot.js asks us to fetch a sub-resource it can't read itself: a
  // content-script fetch is CORS-bound, but this background page holds
  // <all_urls>, so its fetch reads cross-origin bytes directly. Returning the
  // promise makes this listener the responder (the parser router is
  // fire-and-forget and won't answer). See snapshot.js header.
  if (msg?.kind === 'snapshot-fetch') {
    return handleSnapshotFetch(msg, sender);
  }
  // A child frame asking whether it may serialize for a parent's request.
  if (msg?.kind === 'snapshot-frame-allowed') {
    return isSnapshotCapturing(sender);
  }
  // A child frame's ack / archive → its parent frame's content script.
  if (msg?.kind === 'snapshot-frame-relay') {
    relaySnapshotFrame(msg, sender);
    return;
  }
  // The top frame finished (saved or failed): the capture is over.
  if (msg?.kind === 'snapshot-done') {
    if (sender.tab && (sender.frameId === 0 || sender.frameId == null)) disarmSnapshotCapture(sender.tab.id);
    return;
  }

  if (msg?.kind === 'clip-named') {
    if (sender.tab) nameCapturedClip(sender.tab, msg);
    return;
  }

  if (msg?.kind === 'frame-captions') {
    if (sender.tab && (sender.frameId === 0 || sender.frameId == null)) {
      rememberFrameCaptions(sender.tab.id, msg.items);
    }
    return;
  }

  if (msg?.kind !== 'images-detected') return;
  if (!Array.isArray(msg.urls)) return;

  const tab = sender.tab;
  if (!tab) return;

  for (const url of msg.urls) {
    if (!url || !/^https?:/i.test(url)) continue;

    // The page asked for this URL and a blocker refused it (uBlock, or Gecko's
    // tracking protection — see BLOCKED_REQUEST_ERROR_RE). It is still in the
    // DOM, so the scrape reports it, but requesting it now would undo the
    // block: the HEAD probe below runs in extension context, which Firefox
    // hides from every other extension's webRequest, so uBlock can't stop it —
    // and the native capture probe would fetch it a second time (a telemetry
    // beacon refused with NS_ERROR_ABORT, HEAD-probed with the user's cookies and
    // forwarded as an "image"). Not claimed in `scraped`, so a later report is
    // judged again.
    // Residuals: a blocked URL the page hasn't requested YET (a lazy pixel
    // below the fold — no error exists to see) and uBlock's redirect-to-a-
    // neutered-resource ($redirect filters, which fire no error) still probe.
    if (tabState(tab.id).blocked.has(url)) {
      if (DEBUG) dlog('cs-skip:blocked', url);
      continue;
    }

    // Once per (tab, url): the tab's FIFO-bounded scrape dedup.
    if (!tabState(tab.id).scraped.claim(url)) continue;
    if (typeof tab.incognito === 'boolean') tabState(tab.id).incognito = tab.incognito;

    // Parser-owned media is rejected by processResponse whatever the probe finds,
    // so don't send it: a HEAD to a media endpoint is a request the host may
    // count, for a capture that can never happen.
    if (ParserBlock.matchInParserBlocklist(url)) {
      if (DEBUG) dlog('cs-skip:parser-block', url);
      continue;
    }

    // Try to recover headers from a previous webRequest pass in THIS tab
    // (see the header cache above)
    let cached = getCachedHeaders(tab.id, url);

    // If we don't have them, do a HEAD probe to populate the cache via
    // onSendHeaders. The browser attaches normal cookies/UA. The probe runs
    // in extension context so its cached entry is tagged
    // fromExtensionContext=true, and we sanitize Origin/Referer/Sec-Fetch-*
    // before forwarding.
    let probedSize = 0;
    if (!cached) {
      if (DEBUG) dlog('cs-head-probe', url);
      probeTargets.set(url, tab.id);   // the probe's onSendHeaders files under this tab
      try {
        // Bounded: the probes run one URL at a time inside this loop, so a
        // single stalled host used to hold every later URL of the batch (and
        // the content script's sendMessage promise) for Necko's whole
        // response timeout.
        const resp = await fetch(url, {
          method: 'HEAD',
          credentials: 'include',
          cache: 'no-store',
          referrer: tab.url,
          signal: AbortSignal.timeout(HEAD_PROBE_TIMEOUT_MS),
        });
        // The probe's answer states the file's size too; same rules as a
        // wire capture's response (a HEAD after redirects is a 200).
        probedSize = responseTotalBytes({
          url,
          statusCode: resp.status,
          responseHeaders: ['content-type', 'content-length', 'content-encoding']
            .filter((name) => resp.headers.has(name))
            .map((name) => ({ name, value: resp.headers.get(name) })),
        });
        cached = getCachedHeaders(tab.id, url);
      } catch (e) {
        if (DEBUG) dlog('cs-head-failed', url, e?.message);
      }
    }

    let requestHeaders = null;
    if (cached) {
      requestHeaders = cached.fromExtensionContext
        ? sanitizeHeadersForPage(cached.headers, tab.url)
        : cached.headers;
    }

    // Belt-and-braces: if we ended up with non-sanitized page-context headers
    // that happen to lack Referer (some same-origin requests), backfill it.
    if (requestHeaders && tab.url) {
      const hasReferer = requestHeaders.some(
        (h) => h.name.toLowerCase() === 'referer'
      );
      if (!hasReferer) {
        requestHeaders = [
          ...requestHeaders,
          { name: 'Referer', value: tab.url },
        ];
      }
    }

    const reportedMeta = reportedMetaFor(msg, url);
    const synthetic = {
      requestId: 'cs-' + tab.id + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      url,
      tabId: tab.id,
      // A URL a <video>/<audio> plays is media whatever its extension (the
      // content script built clip metadata for it, not a picture's).
      type: reportedMeta && reportedMeta.kind !== 'image' ? 'media' : 'image',
      method: 'GET',
      // The FRAME the element lives in, not 0: the scrape runs in every frame
      // (all_frames) and the metadata query is frame-targeted, so a hardcoded
      // top-frame id sent a clip inside a cross-origin iframe to the TOP page's
      // responder — which can't see the iframe's <video>/poster/og and answered
      // with the top page's card. sender.frameId is the scrape's own frame.
      frameId: (typeof sender.frameId === 'number') ? sender.frameId : 0,
      // The scrape's own frame DOCUMENT url — the key the page-state bridge's
      // player claim is filed under (its `origin` is the same location.href).
      frameUrl: (typeof sender.url === 'string') ? sender.url : '',
      parentFrameId: -1,
      documentUrl: tab.url,
      originUrl: tab.url,
      incognito: !!tab.incognito,
      requestHeaders: requestHeaders || [],
      responseHeaders: [],
      // The element's metadata, built by the content script when it reported
      // the URL (flush() in content-script.js); emitCapture uses it in place
      // of the get-page-metadata round trip.
      reportedMeta,
      // The HEAD probe's Content-Length (0 when no probe ran or it named none).
      probedSize,
    };

    if (DEBUG) {
      const hc = requestHeaders ? requestHeaders.length : 0;
      dlog('cs-image', url, `tabId=${tab.id} headers=${hc}`);
    }
    processResponse(synthetic, 'contentScript');
  }
});