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
// download works whether or not the owner shared the file publicly.
//
// QUALITIES. Progressive transcodes (one file, audio in it) come first: a
// plain GET, nothing to mux. An adaptive video track joins only at a height no
// progressive one covers, paired with the best audio track (muxed at download).
//
// DEDUP. Origin = the file's own Drive URL, so a re-fetch of the API (expiry,
// a second view) collapses on sendVariants' origin dedup, and the same file
// open in two tabs is two captures. The media host is block-listed for the
// generic catcher (parser-blocklist.js `drive`).

// The file id: Drive ids are base64url-ish, 25+ chars (33 today).
const DRIVE_PLAYBACK_RE =
    /^https:\/\/content-workspacevideo-pa\.googleapis\.com\/v1\/drive\/media\/([A-Za-z0-9_-]{10,})\/playback(?:[?#]|$)/;

const DRIVE_REFERER = "https://drive.google.com/";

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
        width: num(f?.width), height: num(f?.height),
        size: num(f?.contentLength), bitrate: num(f?.bitrate),
        videoCodec: isAudio ? "" : (parts.find(c => !/^mp4a|^opus|^vorbis|^ac-3|^ec-3/.test(c)) || ""),
        audioCodec: isAudio ? (parts[0] || "") : (parts.find(c => /^mp4a|^opus|^vorbis|^ac-3|^ec-3/.test(c)) || ""),
    };
}

// { progressive: [...], videos: [...], audios: [...] } from one response.
function collectDriveTracks(json) {
    const msd = json?.mediaStreamingData || {};
    const fsd = msd.formatStreamingData;
    let progressive = [];
    let adaptive = [];
    if (fsd && (Array.isArray(fsd.progressiveTranscodes) || Array.isArray(fsd.adaptiveTranscodes))) {
        progressive = (fsd.progressiveTranscodes || []).map(fromTranscode);
        adaptive = (fsd.adaptiveTranscodes || []).map(fromTranscode);
    } else if (typeof msd.serializedHouseBrandPlayerResponse === "string") {
        const sd = tryParseJson(msd.serializedHouseBrandPlayerResponse)?.streamingData || {};
        progressive = (sd.formats || []).map(fromPlayerFormat);
        adaptive = (sd.adaptiveFormats || []).map(fromPlayerFormat);
    }
    const ok = (t) => isHttpUrl(t.url);
    return {
        progressive: progressive.filter(t => ok(t) && t.mime.startsWith("video/")),
        videos: adaptive.filter(t => ok(t) && t.mime.startsWith("video/")),
        audios: adaptive.filter(t => ok(t) && t.mime.startsWith("audio/")),
    };
}

function buildDriveVariants({ progressive, videos, audios }) {
    const variants = [];
    const heights = new Set();
    for (const t of progressive) {
        if (heights.has(t.height)) continue;
        heights.add(t.height);
        const v = { url: t.url, width: t.width, height: t.height };
        if (t.bitrate) v.bitrate = t.bitrate;
        if (t.videoCodec) v.videoCodec = t.videoCodec;
        if (t.audioCodec) v.audioCodec = t.audioCodec;
        variants.push(v);
    }
    // Best audio: the highest bitrate, else the largest file.
    const audio = audios.slice().sort((a, b) => (b.bitrate - a.bitrate) || (b.size - a.size))[0];
    for (const t of videos) {
        if (heights.has(t.height)) continue;
        heights.add(t.height);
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
