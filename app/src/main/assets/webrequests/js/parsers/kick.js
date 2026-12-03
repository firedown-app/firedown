// Kick parser — split verbatim out of the former parser-background.js.
import { log, tryParseJson, decodeHtmlEntities, markOwnRequest, isOwnRequest, alreadySent, emitHlsMasterOrSingle, enumerateMasterNative, readFilteredBody, readFilteredJson, cacheTabUrl, resolveTabId, ensureTabId, registerSpaHandler, tabClaims, tabOfDetails } from './common.js';

// ============================================================================
// Kick
// ============================================================================

// Per-tab burst claims (page, SPA tick and the browser's own API call name
// the same channel within seconds); keyed by tab so a second tab captures too.
function kickClaims(details) {
    return tabClaims(tabOfDetails(details), "kick", 10_000, 64);
}

/**
 * Extract slug from Kick URLs.
 * Matches: kick.com/{streamer}, kick.com/{streamer}/clips/{clipId},
 *          kick.com/video/{videoId}
 */
function parseKickUrl(url) {
    // Clip: kick.com/{streamer}/clips/{clipId} or kick.com/clips/{clipId}
    let m = url.match(/kick\.com\/(?:([A-Za-z0-9_-]+)\/)?clips?\/([\w-]+)/);
    if (m) return { type: "clip", streamer: m[1] || null, clipId: m[2] };

    // VOD: kick.com/video/{uuid} or kick.com/{streamer}/videos/{uuid}
    m = url.match(/kick\.com\/(?:([A-Za-z0-9_-]+)\/)?videos?\/([\w-]+)/);
    if (m) return { type: "video", streamer: m[1] || null, videoId: m[2] };

    // Channel page: kick.com/{streamer} (not api, not static paths)
    // Must not have further path segments (avoid matching /streamer/videos etc)
    m = url.match(/kick\.com\/([A-Za-z0-9_][A-Za-z0-9_-]{0,24})(?:[?#]|$)/);
    if (m && !["api", "video", "videos", "clips", "categories", "search", "settings", "following", "stream",
               "browse", "terms", "privacy", "about", "help", "contact", "dmca", "community-guidelines",
               "responsible-gambling", "dashboard", "auth", "login", "signup", "invite"].includes(m[1].toLowerCase())) {
        return { type: "channel", streamer: m[1] };
    }

    return null;
}

/**
 * Pick best thumbnail from Kick's responsive thumbnail string.
 */
function pickKickThumbnail(thumbnail) {
    if (!thumbnail) return null;
    if (typeof thumbnail === "string") {
        // If it's a URL already
        if (thumbnail.startsWith("http")) return thumbnail;
        return null;
    }
    // Responsive srcset string — pick the largest
    const srcset = thumbnail.responsive || thumbnail.url || thumbnail.src;
    if (typeof srcset === "string" && srcset.includes("http")) {
        const urls = srcset.match(/https?:\/\/[^\s,]+/g);
        return urls ? urls[0] : null;
    }
    return null;
}

/**
 * The live channel's preview frame, the one Kick's own channel cards load:
 * web.kick.com/api/v1/channels/<channel id>/thumbnail.jpeg. Keyed by the
 * channel's `id`; its `user_id` answers 404. The API's livestream.thumbnail
 * (stream.kick.com/thumbnails/livestream/<id>/thumb0/video_thumbnail/thumb0.jpg)
 * answers S3 AccessDenied to every request: on the device, and from curl with
 * a bare GET, a browser User-Agent, a Referer and a full image header set
 * alike (2026-10-18). So it stays only as the fallback for a body with no id.
 */
function kickChannelThumbnail(channelId) {
    if (!Number.isInteger(channelId) || channelId <= 0) return null;
    return `https://web.kick.com/api/v1/channels/${channelId}/thumbnail.jpeg`;
}

async function fetchKickChannel(details, streamer) {
    const key = `kick-channel-${streamer}`;
    if (!kickClaims(details).claim(key)) return;

    await ensureTabId(details);
    log("KICK", `Fetching channel`, { streamer });

    try {
        const apiUrl = `https://kick.com/api/v2/channels/${streamer}`;
        // Marked, so listenerKickApiComplete below doesn't take our own fetch
        // for the page's and re-fetch + re-process the channel a second time.
        markOwnRequest(apiUrl);
        const resp = await fetch(apiUrl, {
            credentials: "include",
            headers: { "Accept": "application/json" }
        });
        log("KICK", `API response`, { status: resp.status });
        if (!resp.ok) return;

        const data = tryParseJson(await resp.text());
        if (!data) { log("KICK", `Not valid JSON`); return; }

        processKickChannelData(details, data);
    } catch (e) {
        log("KICK", `Channel fetch error`, e.message);
    }
}

async function fetchKickClip(details, clipId) {
    const key = `kick-clip-${clipId}`;
    if (!kickClaims(details).claim(key)) return;

    await ensureTabId(details);
    log("KICK", `Fetching clip`, { clipId });

    try {
        const apiUrl = `https://kick.com/api/v2/clips/${clipId}`;
        markOwnRequest(apiUrl);
        const resp = await fetch(apiUrl, {
            headers: { "Accept": "application/json" }
        });
        if (!resp.ok) return;

        const data = tryParseJson(await resp.text());
        const clip = data?.clip || data;
        if (!clip) return;

        const videoUrl = clip.video_url || clip.clip_url;
        if (!videoUrl) { log("KICK", `No video URL in clip`); return; }

        const origin = `https://kick.com/clips/${clipId}`;
        const tabId = await resolveTabId(details);
        if (alreadySent(origin, tabId)) return;

        const name = clip.channel?.username || clip.creator?.username || "Kick Clip";
        const title = clip.title || "";
        const img = clip.thumbnail_url || pickKickThumbnail(clip.thumbnail) || null;
        const duration = Math.round((clip.duration || 0) * 1000);

        // Enumerate the HLS master into quality variants (no ffprobe); falls back
        // to the single URL if it isn't a parseable master.
        await emitHlsMasterOrSingle(details, { url: videoUrl, origin, tabId, name, title, img, duration });
        log("KICK", `Sent clip`, { clipId, name });
    } catch (e) {
        log("KICK", `Clip error`, e.message);
    }
}

// ----------------------------------------------------------------------------
// VODs (kick.com/<channel>/videos/<uuid>)
//
// The player no longer asks kick.com/api/v1/video/<uuid> (what this parser
// used to fetch): it POSTs web.kick.com/api/v1/stream/<uuid>/playback, then
// asks a vod_session that hands it an ad-insertion master on CloudFront
// (/v1/master/<hash>/production-kick-vod/…, session-bound playlists). The
// recording itself is a plain IVS master on stream.kick.com, which the page
// DECLARES: og:video and the JSON-LD VideoObject's contentUrl, beside the
// title, the channel (the VideoObject's creator), the duration and og:image.
// Two producers, one emit:
//   - the document (a page load): those declarations, read from the
//     main_frame response;
//   - the player's playback answer (an in-app navigation, no document): the
//     title, channel and duration from video_session, and the master from
//     playback_url.thumbnail — the recording's stream.kick.com prefix, the
//     same one og:video names (`<prefix>/media/thumbnails/…` vs
//     `<prefix>/media/hls/master.m3u8`).
// Both emit under the page's origin and claim (tab, video), so a page load
// emits once. The ad-insertion masters are block-listed (`kick`), so the
// catcher adds no bare copy.
// ----------------------------------------------------------------------------

const KICK_VOD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KICK_STREAM_MASTER_RE = /^https:\/\/stream\.kick\.com\/[^?#]+\/media\/hls\/master\.m3u8$/;

// The page a VOD lives on. Kick's own form is /<channel>/videos/<uuid>; the
// short /video/<uuid> only when the channel is unknown.
function kickVodOrigin(slug, videoId) {
    if (slug && /^[A-Za-z0-9_-]{1,25}$/.test(slug)) return `https://kick.com/${slug.toLowerCase()}/videos/${videoId}`;
    return `https://kick.com/video/${videoId}`;
}

function kickVodPoster(videoId) {
    return `https://web.kick.com/api/v1/videos/${videoId}/thumbnail.jpeg`;
}

// ISO 8601 duration (PT7H32M31S) → ms; 0 when unreadable.
function isoDurationMs(value) {
    const m = typeof value === "string" && value.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/);
    if (!m) return 0;
    const s = (Number(m[1] || 0) * 86400) + (Number(m[2] || 0) * 3600) + (Number(m[3] || 0) * 60) + Number(m[4] || 0);
    return Math.round(s * 1000);
}

function metaContent(html, prop) {
    const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop.replace(/[.:]/g, "\\$&")}["'][^>]*>`, "i");
    const tag = html.match(re)?.[0];
    const content = tag?.match(/content=(?:"([^"]*)"|'([^']*)')/i)?.slice(1).find((v) => v != null);
    return content ? decodeHtmlEntities(content) : null;
}

// The VideoObject of the page's JSON-LD (in an @graph or alone), and the
// name of its creator (a Person node referenced by @id).
function kickVideoObject(html) {
    const blocks = html.match(/<script[^>]*application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) || [];
    for (const block of blocks) {
        const json = tryParseJson(block.replace(/^<script[^>]*>/i, "").replace(/<\/script>$/i, ""));
        const nodes = Array.isArray(json?.["@graph"]) ? json["@graph"] : (json ? [json] : []);
        const video = nodes.find((n) => n && n["@type"] === "VideoObject");
        if (!video) continue;
        const creatorRef = video.creator?.["@id"];
        const creator = typeof video.creator?.name === "string" ? video.creator.name
            : nodes.find((n) => n && creatorRef && n["@id"] === creatorRef)?.name;
        return { video, creator: typeof creator === "string" ? creator : null };
    }
    return null;
}

// What a VOD page's document declares, or null when it names no master.
function parseKickVodDocument(html, pageUrl) {
    const ld = kickVideoObject(html);
    const master = [ld?.video?.contentUrl, metaContent(html, "og:video")]
        .find((u) => typeof u === "string" && KICK_STREAM_MASTER_RE.test(u));
    if (!master) return null;
    const parsed = parseKickUrl(ld?.video?.url || metaContent(html, "og:url") || pageUrl) || parseKickUrl(pageUrl);
    if (!parsed || parsed.type !== "video" || !KICK_VOD_ID_RE.test(parsed.videoId)) return null;
    const thumbs = ld?.video?.thumbnailUrl;
    const img = (Array.isArray(thumbs) ? thumbs[0] : thumbs) || metaContent(html, "og:image") || kickVodPoster(parsed.videoId);
    return {
        videoId: parsed.videoId,
        origin: kickVodOrigin(parsed.streamer, parsed.videoId),
        master,
        title: (typeof ld?.video?.name === "string" && ld.video.name) || metaContent(html, "og:title") || "",
        channel: ld?.creator || null,
        img: typeof img === "string" ? img : null,
        duration: isoDurationMs(ld?.video?.duration),
    };
}

// What the player's playback answer says about a VOD, or null when it is not
// one (a live channel's answer) or names no recording. `urlPath` is the
// request's own video_session.url_path ("<channel>/videos/<uuid>").
function parseKickPlayback(data, videoId, urlPath) {
    const session = data?.video_session;
    if (!session || session.video_stream_status !== "vod") return null;
    if (session.video_id && session.video_id !== videoId) return null;
    const thumb = data?.playback_url?.thumbnail;
    const prefix = typeof thumb === "string" && thumb.match(/^(https:\/\/stream\.kick\.com\/[^?#]+)\/media\/thumbnails\//)?.[1];
    if (!prefix) return null;
    const path = typeof urlPath === "string" && urlPath.match(/^([A-Za-z0-9_-]{1,25})\/videos\/([0-9a-f-]{36})$/i);
    const slug = path && path[2].toLowerCase() === videoId.toLowerCase() ? path[1] : null;
    const seconds = Number(session.video_duration);
    return {
        videoId,
        origin: kickVodOrigin(slug, videoId),
        master: `${prefix}/media/hls/master.m3u8`,
        title: typeof session.video_title === "string" ? session.video_title : "",
        channel: typeof session.video_series === "string" && session.video_series ? session.video_series : null,
        img: kickVodPoster(videoId),
        duration: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0,
    };
}

// One emit per (tab, video) whichever producer reads first, and none when
// the player asks again (a seek, a quality change) while the page is open.
function kickVodClaims(details) {
    return tabClaims(tabOfDetails(details), "kick-vod", 10 * 60_000, 64);
}

function emitKickVod(details, vod, via) {
    if (!kickVodClaims(details).claim(vod.videoId)) return;
    log("KICK", `Sent VOD`, { via, videoId: vod.videoId, title: vod.title.slice(0, 50) });
    enumerateMasterNative(details, {
        url: vod.master,
        origin: vod.origin,
        name: vod.title || (vod.channel ? `${vod.channel} VOD` : "Kick VOD"),
        description: vod.channel || "",
        img: vod.img,
        duration: vod.duration,
        // What the player sends stream.kick.com for the segments (no cookie).
        requestHeaders: [{ name: "Referer", value: "https://kick.com/" }, { name: "Origin", value: "https://kick.com" }],
    });
}

// The page load of a VOD: read the document the browser is given.
function listenerKickVodDocument(details) {
    if (details.type !== "main_frame") return;
    const parsed = parseKickUrl(details.url);
    if (!parsed || parsed.type !== "video") return;
    readFilteredBody(details, "KICK", "vod document", (html) => {
        const vod = parseKickVodDocument(html, details.url);
        if (!vod) { log("KICK", `VOD document names no master`, { url: details.url.slice(0, 90) }); return; }
        emitKickVod(details, vod, "document");
    });
}

function requestBodyText(details) {
    const raw = details.requestBody?.raw;
    if (!Array.isArray(raw)) return null;
    try {
        return raw.map((part) => (part?.bytes ? new TextDecoder().decode(part.bytes) : "")).join("");
    } catch (e) {
        return null;
    }
}

// An in-app navigation to a VOD: the player's own playback answer.
function listenerKickPlayback(details) {
    if (details.method && details.method !== "POST") return;
    const id = details.url.match(/\/api\/v1\/stream\/([0-9a-f-]{36})\/playback(?:[?#]|$)/i)?.[1];
    if (!id || !KICK_VOD_ID_RE.test(id)) return;
    let urlPath = tryParseJson(requestBodyText(details) || "")?.video_session?.url_path;
    if (typeof urlPath !== "string") {
        // No request body: the page the request came from, when it is the video's.
        const page = parseKickUrl(details.documentUrl || details.originUrl || "");
        if (page?.type === "video" && page.streamer && page.videoId === id) urlPath = `${page.streamer}/videos/${id}`;
    }
    readFilteredJson(details, "KICK", "playback", (data) => {
        const vod = parseKickPlayback(data, id, urlPath);
        if (!vod) return;
        emitKickVod(details, vod, "playback");
    });
}

// An in-app navigation before play: the player asks its playback answer only
// when it starts (autoplay_behaviour "click"), so the SPA handler waits a
// moment and, when neither producer emitted, asks the older VOD API, which
// the player no longer calls but which carried the same master as `source`.
// Its answer is used only when it names a stream.kick.com master.
const KICK_VOD_FALLBACK_MS = 2500;

function scheduleKickVodFallback(details, parsed) {
    const tab = tabOfDetails(details);
    if (!tabClaims(tab, "kick-vod-fallback", 60_000, 64).claim(parsed.videoId)) return;
    setTimeout(() => {
        if (kickVodClaims(details).has(parsed.videoId)) return;
        fetchKickVodApi(details, parsed).catch((e) => log("KICK", `VOD API error`, e.message));
    }, KICK_VOD_FALLBACK_MS);
}

async function fetchKickVodApi(details, parsed) {
    const apiUrl = `https://kick.com/api/v1/video/${parsed.videoId}`;
    markOwnRequest(apiUrl);
    const resp = await fetch(apiUrl, { headers: { "Accept": "application/json" }, signal: AbortSignal.timeout(10_000) });
    log("KICK", `VOD API`, { status: resp.status });
    if (!resp.ok) return;
    const data = tryParseJson(await resp.text());
    const master = data?.source || data?.livestream?.source;
    if (typeof master !== "string" || !KICK_STREAM_MASTER_RE.test(master)) return;
    const duration = Number(data.livestream?.duration);
    emitKickVod(details, {
        videoId: parsed.videoId,
        origin: kickVodOrigin(parsed.streamer || data.livestream?.channel?.slug, parsed.videoId),
        master,
        title: data.livestream?.session_title || "",
        channel: data.livestream?.channel?.user?.username || null,
        img: kickVodPoster(parsed.videoId),
        // Milliseconds, as this parser always passed the old API's value.
        duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
    }, "api");
}

export { parseKickVodDocument, parseKickPlayback, isoDurationMs };

function listenerKickPage(details) {
    log("KICK", `Page request intercepted`, { url: details.url, type: details.type, tabId: details.tabId });
    if (details.type !== "main_frame") return;
    const parsed = parseKickUrl(details.url);
    log("KICK", `URL parsed`, parsed || "no match");
    if (!parsed) return;

    if (details.tabId >= 0) cacheTabUrl(details.url, details.tabId);

    if (parsed.type === "channel") {
        fetchKickChannel(details, parsed.streamer);
    } else if (parsed.type === "clip" && parsed.clipId) {
        fetchKickClip(details, parsed.clipId);
    }
    // A VOD page is read from its document (listenerKickVodDocument).
}

// Intercept Kick API responses — use onCompleted to re-fetch with cookies after browser succeeds
function listenerKickApiComplete(details) {
    // A player outside the channel page (the home page's featured stream)
    // asks only for its stream URL; the channel lookup names and titles it.
    // Tested before isOwnRequest: the own-request marks match by prefix, and
    // our pending /channels/<slug> mark would swallow the page's
    // /channels/<slug>/playback-url.
    const playback = details.url.match(/\/api\/v2\/channels\/([A-Za-z0-9_-]+)\/playback-url\/?(?:\?|$)/);
    if (playback) {
        if (details.statusCode === 200) fetchKickChannel(details, playback[1]);
        return;
    }
    if (isOwnRequest(details.url)) return;   // fetchKickChannel's own request
    // Only process the channel endpoint itself
    const channelMatch = details.url.match(/\/api\/v2\/channels\/([A-Za-z0-9_-]+)\/?(?:\?|$)/);
    if (!channelMatch) return;

    const streamer = channelMatch[1];
    log("KICK", `Browser API call completed`, { streamer, status: details.statusCode });

    if (details.statusCode !== 200) return;

    // Re-fetch with credentials to get the JSON (browser already cleared Cloudflare)
    const key = `kick-api-${streamer}`;
    if (!kickClaims(details).claim(key)) return;

    (async () => {
        try {
            const resp = await fetch(details.url, {
                credentials: "include",
                headers: { "Accept": "application/json" }
            });
            if (!resp.ok) { log("KICK", `Re-fetch failed`, { status: resp.status }); return; }

            const data = tryParseJson(await resp.text());
            if (!data) return;

            processKickChannelData(details, data);
        } catch (e) {
            log("KICK", `Re-fetch error`, e.message);
        }
    })();
}

function processKickChannelData(details, data) {
    const playbackUrl = data.playback_url;
    const livestream = data.livestream || data.recent_livestream;
    const slug = data.slug || data.user?.username;

    log("KICK", `Channel data`, {
        slug,
        username: data.user?.username,
        hasPlaybackUrl: !!playbackUrl,
        isLive: livestream?.is_live || false
    });

    if (!playbackUrl) {
        log("KICK", `Channel offline`, { slug });
        return;
    }

    const origin = `https://kick.com/${slug}`;

    const title = livestream?.session_title || data.user?.username || slug;
    const img = kickChannelThumbnail(data.id) || pickKickThumbnail(livestream?.thumbnail)
        || data.user?.profilepic || data.user?.profile_pic || null;
    const name = data.user?.username || slug;
    const category = livestream?.categories?.[0]?.name || "";

    // The live playback_url is an HLS master — enumerate it via M3U8Parser
    // (no ffprobe), same as Kick VODs/clips; a type:"media" emit would send it
    // to the metadatareader probe.
    // emitHlsMasterOrSingle / enumerateMasterNative own the origin dedup, so
    // don't pre-mark here.
    emitHlsMasterOrSingle(details, {
        url: playbackUrl,
        origin,
        tabId: details.tabId >= 0 ? details.tabId : -1,
        name,
        title: category ? `${title} — ${category}` : title,
        img
    });
    log("KICK", `Sent live stream`, { slug, name, title: title.slice(0, 50) });
}

browser.webRequest.onBeforeRequest.addListener(
    listenerKickPage,
    { urls: ["*://kick.com/*", "*://www.kick.com/*", "*://m.kick.com/*"], types: ["main_frame"] },
    []
);

// Blocking only to open the response filters; both return synchronously.
browser.webRequest.onBeforeRequest.addListener(
    listenerKickVodDocument,
    { urls: ["*://kick.com/*", "*://www.kick.com/*", "*://m.kick.com/*"], types: ["main_frame"] },
    ["blocking"]
);

browser.webRequest.onBeforeRequest.addListener(
    listenerKickPlayback,
    { urls: ["*://web.kick.com/api/v1/stream/*", "*://kick.com/api/v1/stream/*"], types: ["xmlhttprequest"] },
    ["blocking", "requestBody"]
);

browser.webRequest.onCompleted.addListener(
    listenerKickApiComplete,
    { urls: ["*://kick.com/api/v2/channels/*", "*://www.kick.com/api/v2/channels/*", "*://web.kick.com/api/v2/channels/*"], types: ["xmlhttprequest"] }
);


function checkAndProcessKickUrl(url, tabId) {
    if (!url || !url.includes("kick.com")) return;
    const parsed = parseKickUrl(url);
    if (!parsed) return;

    log("KICK", `Tab URL detected`, { url: url.slice(0, 80), parsed });
    const details = { tabId, url, _resolvedTabId: tabId, requestId: `tab-${tabId}-${Date.now()}` };

    if (parsed.type === "channel") {
        fetchKickChannel(details, parsed.streamer);
    } else if (parsed.type === "clip" && parsed.clipId) {
        fetchKickClip(details, parsed.clipId);
    } else if (parsed.type === "video" && KICK_VOD_ID_RE.test(parsed.videoId || "")) {
        // A VOD reached in-app is read from the player's playback answer;
        // before play, the deferred fallback.
        scheduleKickVodFallback(details, parsed);
    }
}

// Tab-URL / SPA-navigation trigger (was the hardcoded call in tabs.onUpdated).
registerSpaHandler(checkAndProcessKickUrl);
