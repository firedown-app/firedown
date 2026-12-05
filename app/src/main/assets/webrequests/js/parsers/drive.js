// Google Drive video parser.
import { log, tryParseJson, filterResponseText, resolveTabId, cookieQueryForTab, sendVariants } from './common.js';

// ============================================================================
// Google Drive — the Workspace video playback API
// ============================================================================
//
// A Drive video (drive.google.com/file/d/<id>/view, and the same file shown
// inside Docs, Slides or Gmail) plays in Google's "house brand" player, the
// YouTube embed player loaded from youtube.googleapis.com/embed/. Before it
// plays, the Drive page asks one API for the streams:
//
//   GET https://content-workspacevideo-pa.googleapis.com/v1/drive/media/<id>/playback
//       ?auditContext=forDisplay&key=…   (XHR, Origin drive.google.com, the
//                                         user's Google cookies)
//   { "mediaStreamingData": {
//       "formatStreamingData": {
//         "progressiveTranscodes": [ { "itag": 18, "url": "https://rr4---sn-….c.drive.google.com/videoplayback?…",
//                                      "transcodeMetadata": { "mimeType": "video/mp4", "width": 480, "height": 360, … } } ],
//         "adaptiveTranscodes":    [ { "itag": 134, "url": …, "transcodeMetadata": { "mimeType": "video/mp4", "height": 360,
//                                      "contentLength": "15679411", … } },
//                                    { "itag": 140, "url": …, "transcodeMetadata": { "mimeType": "audio/mp4", … } } ] },
//       "serializedHouseBrandPlayerResponse": "{\"streamingData\":{\"formats\":[…],\"adaptiveFormats\":[…],
//                                               \"serverAbrStreamingUrl\":\"…c.drive.google.com/videoplayback?…\"}…}",
//       "hlsManifestUrl": "https://manifest.googlevideo.com/api/manifest/hls_variant/…/source/webdrive/…" },
//     "mediaMetadata": { "title": "<file name>.mp4", "duration": "497.496s" },
//     "thumbnails": [ { "url": "https://lh3.googleusercontent.com/drive-storage/…=s640", "width": 640, … }, … ] }
//
// WHY A PARSER. The player streams with SABR (the serverAbrStreamingUrl above:
// POSTed protobuf chunks, the same protocol as YouTube VOD), so no media URL
// ever crosses the wire for the generic catcher to classify, and the HLS
// manifest lives on googlevideo.com, which is youtube@'s and block-listed.
// Before this parser a Drive video was never captured. The plain-GET URLs
// are all in this one response, so it is read passively, byte-exact.
//
// PRIVATE FILES. A file not shared with "anyone with the link" plays only for
// a signed-in user who has access, and its videoplayback URLs are tied to that
// session. The emit therefore carries the tab's own cookies for the media host
// (the jar the tab browses with, so a private tab's session, never the
// regular one's), the way the browser itself would send them, and the
// download works whether or not the owner shared the file publicly. Every
// emitted URL must be on a Drive media host (DRIVE_MEDIA_RE), so the cookies
// can't be sent anywhere else by the emit itself; the native side keeps them
// off the thumbnail, which lives on lh3.googleusercontent.com
// (GlideHelper.buildGlideUrl sends credentials only to the media's own host).
//
// QUALITIES. Progressive transcodes (one file, audio in it) come first: a
// plain GET, nothing to mux. An adaptive video track joins only at a height no
// progressive one covers, paired with the best audio track (muxed at download).
// At one height H.264 / AAC win (the output is .mp4), then bitrate. The
// progressive transcode's contentLength is not trusted (156 KB for an 8-minute
// file in the HAR, where bitrate × duration gives ~24 MB), so it is not sent.
//
// DEDUP. Origin = the file's own Drive URL, so a re-fetch of the API (expiry,
// a second view) collapses on sendVariants' origin dedup, and the same file
// open in two tabs is two captures. The media host is block-listed for the
// generic catcher (parser-blocklist.js `drive`).

// The file id: Drive ids are base64url-ish, 25+ chars (33 today).
const DRIVE_PLAYBACK_RE =
    /^https:\/\/content-workspacevideo-pa\.googleapis\.com\/v1\/drive\/media\/([A-Za-z0-9_-]{10,})\/playback(?:[?#]|$)/;

const DRIVE_REFERER = "https://drive.google.com/";

// The Drive media hosts (rr4---sn-….c.drive.google.com; the older
// ….c.docs.google.com). Every emitted URL must be one: the tab's Google
// cookies ride the emit, so a URL anywhere else would carry them there.
const DRIVE_MEDIA_RE = /^https:\/\/[a-z0-9-]+\.c\.(?:drive|docs)\.google\.com\/videoplayback\?/i;

// "497.496s" → 497496 ms; anything else → 0.
function durationMs(s) {
    const m = typeof s === "string" ? s.match(/^(\d+(?:\.\d+)?)s$/) : null;
    return m ? Math.round(parseFloat(m[1]) * 1000) : 0;
}

// A Drive title is the file NAME. The app adds its own extension, so a
// trailing media extension would be doubled ("clip.mp4.mp4").
function cleanTitle(s) {
    if (typeof s !== "string") return "";
    return s.replace(/\.(?:mp4|m4v|mov|mkv|webm|avi|wmv|flv|3gp|mpe?g|ts)$/i, "").trim();
}

function num(v) {
    const n = typeof v === "string" ? parseInt(v, 10) : v;
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function isHttpUrl(u) {
    return typeof u === "string" && /^https:\/\//i.test(u);
}

function isDriveMedia(u) {
    return typeof u === "string" && DRIVE_MEDIA_RE.test(u);
}

// "720p", "1080p60" → 720 / 1080, for a track that states no height.
function heightOf(t, label) {
    if (t.height) return t.height;
    const m = typeof label === "string" ? label.match(/^(\d{3,4})p/) : null;
    return m ? parseInt(m[1], 10) : 0;
}

// One track of either source, as { url, itag, mime, width, height, size,
// bitrate, videoCodec, audioCodec }.
function fromTranscode(t) {
    const m = t?.transcodeMetadata || {};
    return {
        url: t?.url, itag: t?.itag, mime: m.mimeType || "",
        width: num(m.width), height: num(m.height),
        size: num(m.contentLength), bitrate: num(m.maxContainerBitrate),
        videoCodec: m.videoCodecString || "", audioCodec: m.audioCodecString || "",
    };
}

// The same tracks from the YouTube-style player response (the fallback when
// formatStreamingData is missing): mimeType carries `; codecs="…"`.
function fromPlayerFormat(f) {
    const mime = typeof f?.mimeType === "string" ? f.mimeType : "";
    const codecs = (mime.match(/codecs="([^"]+)"/) || [])[1] || "";
    const parts = codecs.split(/,\s*/).filter(Boolean);
    const isAudio = mime.startsWith("audio/");
    return {
        url: f?.url, itag: f?.itag, mime: mime.split(";")[0].trim(),
        width: num(f?.width), height: heightOf({ height: num(f?.height) }, f?.qualityLabel),
        size: num(f?.contentLength), bitrate: num(f?.bitrate),
        videoCodec: isAudio ? "" : (parts.find(c => !/^mp4a|^opus|^vorbis|^ac-3|^ec-3/.test(c)) || ""),
        audioCodec: isAudio ? (parts[0] || "") : (parts.find(c => /^mp4a|^opus|^vorbis|^ac-3|^ec-3/.test(c)) || ""),
    };
}

// { progressive: [...], videos: [...], audios: [...] } from one response:
// formatStreamingData first, the serialized player response when that yields
// no usable track (missing, empty, or URLs off the media hosts).
function collectDriveTracks(json) {
    const msd = json?.mediaStreamingData || {};
    const split = (progressive, adaptive) => ({
        progressive: progressive.filter(t => isDriveMedia(t.url) && t.mime.startsWith("video/")),
        videos: adaptive.filter(t => isDriveMedia(t.url) && t.mime.startsWith("video/")),
        audios: adaptive.filter(t => isDriveMedia(t.url) && t.mime.startsWith("audio/")),
    });
    const usable = (r) => r.progressive.length > 0 || r.videos.length > 0;
    const fsd = msd.formatStreamingData || {};
    const fromFsd = split(
        (Array.isArray(fsd.progressiveTranscodes) ? fsd.progressiveTranscodes : []).map(fromTranscode),
        (Array.isArray(fsd.adaptiveTranscodes) ? fsd.adaptiveTranscodes : []).map(fromTranscode));
    if (usable(fromFsd) || typeof msd.serializedHouseBrandPlayerResponse !== "string") return fromFsd;
    const sd = tryParseJson(msd.serializedHouseBrandPlayerResponse)?.streamingData || {};
    const fromPlayer = split(
        (Array.isArray(sd.formats) ? sd.formats : []).map(fromPlayerFormat),
        (Array.isArray(sd.adaptiveFormats) ? sd.adaptiveFormats : []).map(fromPlayerFormat));
    return usable(fromPlayer) ? fromPlayer : fromFsd;
}

// The output is an .mp4: an H.264 / AAC track muxes into it as is. Among
// tracks of one height prefer that family, then the higher bitrate.
const isAvc = (t) => /^avc1/i.test(t.videoCodec) || (!t.videoCodec && /mp4/i.test(t.mime));
const isAac = (t) => /^mp4a/i.test(t.audioCodec) || (!t.audioCodec && /mp4/i.test(t.mime));
const byPreference = (pref) => (a, b) => (pref(b) - pref(a)) || (b.bitrate - a.bitrate) || (b.size - a.size);

function buildDriveVariants({ progressive, videos, audios }) {
    const variants = [];
    const heights = new Set();
    // A track that states no height is its own row (never "already covered").
    const seen = (t) => t.height ? heights.has(t.height) : false;
    for (const t of progressive.slice().sort(byPreference(isAvc))) {
        if (seen(t)) continue;
        if (t.height) heights.add(t.height);
        const v = { url: t.url, width: t.width, height: t.height };
        if (t.bitrate) v.bitrate = t.bitrate;
        if (t.videoCodec) v.videoCodec = t.videoCodec;
        if (t.audioCodec) v.audioCodec = t.audioCodec;
        variants.push(v);
    }
    const audio = audios.slice().sort(byPreference(isAac))[0];
    for (const t of videos.slice().sort(byPreference(isAvc))) {
        if (seen(t)) continue;
        if (t.height) heights.add(t.height);
        const v = { url: t.url, width: t.width, height: t.height };
        if (audio) v.audioUrl = audio.url;
        if (t.size && (!audio || audio.size)) v.size = t.size + (audio ? audio.size : 0);
        const bitrate = t.bitrate + (audio ? audio.bitrate : 0);
        if (bitrate) v.bitrate = bitrate;
        if (t.videoCodec) v.videoCodec = t.videoCodec;
        if (audio?.audioCodec) v.audioCodec = audio.audioCodec;
        variants.push(v);
    }
    return variants;
}

function pickThumbnail(thumbnails) {
    if (!Array.isArray(thumbnails)) return undefined;
    const usable = thumbnails.filter(t => isHttpUrl(t?.url) && !t.url.includes("{"));
    // ~640 px is the sheet's tile; else the first usable.
    const best = usable.find(t => t.width >= 480 && t.width <= 1280) || usable[0];
    return best ? best.url : undefined;
}

// The response may come back base64 when Google deems the body executable
// (the request asks for that with X-Goog-Encode-Response-If-Executable).
function parseDriveBody(body) {
    // Google's anti-XSSI prefix, if it is ever sent on this API.
    if (typeof body === "string") body = body.replace(/^\)\]\}'[^\n]*\n?/, "");
    const json = tryParseJson(body);
    if (json) return json;
    const s = typeof body === "string" ? body.trim() : "";
    if (!s || !/^[A-Za-z0-9+/=\s_-]+$/.test(s)) return null;
    try {
        const bin = atob(s.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/"));
        const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
        return tryParseJson(new TextDecoder().decode(bytes));
    } catch (_) {
        return null;
    }
}

async function driveRequestHeaders(details, mediaUrl) {
    const headers = [{ name: "Referer", value: DRIVE_REFERER }];
    try {
        // The capturing tab's jar: a private tab's session, not the regular one.
        const tabId = await resolveTabId(details);
        const cookies = await browser.cookies.getAll(await cookieQueryForTab(tabId, { url: mediaUrl }));
        if (cookies && cookies.length) {
            headers.push({ name: "Cookie", value: cookies.map(c => `${c.name}=${c.value}`).join("; ") });
        }
    } catch (e) {
        log("DRIVE", "cookie read failed", { error: e?.message });
    }
    return headers;
}

async function processDriveResponse(details, fileId, json) {
    const variants = buildDriveVariants(collectDriveTracks(json));
    log("DRIVE", `playback parsed: ${variants.length} variant(s)`, { id: fileId });
    if (variants.length === 0) return;
    const meta = json.mediaMetadata || {};
    const name = cleanTitle(meta.title) || "Google Drive video";
    await sendVariants(details, {
        variants,
        origin: `https://drive.google.com/file/d/${fileId}/view`,
        name,
        description: "Google Drive",
        img: pickThumbnail(json.thumbnails),
        duration: durationMs(meta.duration),
        requestHeaders: await driveRequestHeaders(details, variants[0].url),
    });
}

function listenerDrivePlayback(details) {
    if (details.method && details.method !== "GET") return {};   // the CORS preflight
    const m = details.url.match(DRIVE_PLAYBACK_RE);
    if (!m) return {};
    const fileId = m[1];
    const ok = filterResponseText(details, (body) => {
        if (!body) return;
        const json = parseDriveBody(body);
        if (!json) { log("DRIVE", "playback not JSON", { id: fileId }); return; }
        processDriveResponse(details, fileId, json).catch((e) => log("DRIVE", "process failed", e?.message));
    });
    if (!ok) log("DRIVE", "filter unavailable", { id: fileId });
    return {};
}

// No `types` filter (see bluesky.js: an XHR-only filter can silently never
// fire); the path keeps it to this one endpoint.
browser.webRequest.onBeforeRequest.addListener(
    listenerDrivePlayback,
    { urls: ["*://content-workspacevideo-pa.googleapis.com/v1/drive/media/*"] },
    ["blocking"]
);

export { collectDriveTracks, buildDriveVariants, parseDriveBody, cleanTitle, durationMs };
