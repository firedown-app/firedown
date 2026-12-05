// Declarative, per-parser media block-list for the generic catcher.
//
// THE CARDINAL RULE (see CLAUDE.md "Parser vs. generic catcher"): a site that
// has a dedicated parser in the `parser@` extension must be captured BY that
// parser — which emits rich metadata + quality variants — and NOT by this
// generic catcher (`downloader@`), which would emit a second, bare,
// metadata-less entry for the same video (a duplicate) and waste a
// `metadatareader` probe on it.
//
// To enforce that, every parser's emitted media URL (and the segments its
// player fetches for that media) is block-listed here, by host/CDN.
// `validateAndClassify` in requests.js tests this list BEFORE classifying or
// probing a URL and drops a match.
//
// WHY A SEPARATE FILE FROM regex.js. regex.js holds the generic, CDN-agnostic
// junk (telemetry/beacon endpoints, init/numbered HLS-DASH segment fragments).
// Both lists are bundled-only (regex.js's old 6h remote refetch was removed —
// the bundled list is the single source of truth), but they differ in KIND:
// the parser-dedup blocks pair 1:1 with a parser and change when a parser
// changes. Keeping them here, keyed by parser, makes the cardinal rule
// mechanical — adding or changing a parser means adding/adjusting its entry
// HERE, next to nothing else, instead of threading another line into the
// generic junk list.
//
// HOW TO ADD A PARSER: drop a new key below with the host/CDN pattern(s) for the
// media that parser emits. Each value is a JS-regex SOURCE string (the same
// dialect regex.js uses), tested against the full URL. Pick a pattern that
// matches exactly what the parser emits (plus the segments its player fetches),
// but is narrow enough not to swallow unrelated media on a shared CDN.
//
// ONLY FOR SITE-SPECIFIC PARSERS — NOT FOR THE GENERIC PAGE-STATE BRIDGE. A block
// rule belongs here only when SITE-SPECIFIC code emits the media: a dedicated
// per-site `parser@` module or a host-keyed branch of the page-state bridge
// (Bilibili.tv, Mega.nz). Media captured by the bridge's GENERIC, HOST-AGNOSTIC
// player readers (findPlayerMedia / readPlayerMedia / readDomMedia —
// Plyr/JWPlayer/Video.js DOM + player-API, a JSON delegate) must NOT get an
// entry: the bridge reads the source page-world and fires PRE-PLAY, so its rich
// capture lands BEFORE the player's on-play wire fetch and the repository dedups
// the two BY URL — a block would only suppress that play-time capture with no
// parser owning the (often shared / per-video-random) host. The accepted
// trade-off is a rare other-quality duplicate (a manually-picked non-default
// rendition whose URL differs from the bridge's primary); these sites rely on the
// URL dedup ALONE. (Bilibili.tv / Mega keep their entries only because the
// catcher would otherwise emit a HARMFUL capture — an unplayable whole-track .m4s
// video/audio segment, or undecryptable AES-CTR ciphertext — not a benign
// same-URL dup.)
//
// NOTE: TikTok is deliberately ABSENT. Its `webapp-prime` media host is left
// un-blocked on purpose so the generic catcher can grab the cache-served first
// /foryou video the parser structurally cannot see (see the TikTok note in
// CLAUDE.md). Do not add a TikTok media block here.

const PARSER_BLOCKLIST = {
  // Twitter / X — progressive + HLS on video.twimg.com; pscp.tv (Periscope)
  // audio for Spaces / live.
  twitter: [
    'video\\.twimg\\.com.*\\.(mp4|m4s|m3u8)',
    'pscp\\.tv.*\\.aac',
  ],

  // Instagram + Threads — same fbcdn hosts, so one rule covers both.
  instagram: [
    'instagram.*\\.mp4',
  ],

  // Facebook — every file on the video CDN (video.<pop>.fna.fbcdn.net,
  // video-<pop>.xx.fbcdn.net): the progressive renditions the parser emits
  // (playable_url, video_versions, og:video) and the DASH tracks the desktop
  // player streams (a video-only track is a silent file). A played file no
  // reader saw is still captured, by the parser's wire backbone.
  facebook: [
    '^https?:\\/\\/video[.-][^/]*\\.fbcdn\\.net\\/',
  ],

  // Bilibili.tv — the DASH video+audio .m4s baseUrls the page-state bridge emits
  // on the upos/bilivideo bstar CDN (iupxcodeboss path).
  bilibili: [
    'upos-.*(bilivideo\\.com|akamaized\\.net)\\/iupxcodeboss\\/.*\\.m4s',
  ],

  // Niconico — the signed HLS master is emitted from access-rights/hls; block
  // the delivery.domand playlists (master/media .m3u8) and the CMAF media on the
  // asset CDN (per-track init01.cmfv / init01.cmfa + data .cmfv / .cmfa
  // segments) so the catcher doesn't grab the bare master or the init segments
  // as standalone (unplayable) entries.
  niconico: [
    'delivery\\.domand\\.nicovideo\\.jp\\/.*\\.m3u8',
    'asset\\.domand\\.nicovideo\\.jp\\/.*\\.cmf[va]',
  ],

  // Dailymotion — the init segment, the media playlist, and the signed manifest
  // the parser emits (the manifest carries a #fragment, so there's no extension
  // anchor on the path).
  dailymotion: [
    'dmcdn\\.net.*init\\.mp4',
    'dmcdn\\.net.*manifest\\.m3u8',
    // The VOD master and the LIVE one (cdndirector.dailymotion.com/cdn/live/
    // video/<id>.m3u8): the parser emits both, and without the second the
    // catcher and the bridge would capture a live stream twice more as
    // "Dailymotion Video Player".
    'dailymotion\\.com\\/cdn\\/(?:manifest|live)\\/video\\/.*\\.m3u8',
  ],

  // Twitch — the HLS master/media + segments the parser enumerates: ttvnw.net,
  // the live-video.net IVS edges (playlist/playback), and the cloudfront VOD
  // index playlists (index-dvr / index-muted).
  twitch: [
    '(ttvnw\\.net|hls\\.live-video).*\\.(m3u8|ts)',
    'cloudfront\\.hls\\.ttvnw\\.net\\/v1\\/segment.*',
    'twitchcdn.*\\.mp4',
    'cloudfront\\.net\\/.*\\/(index-dvr|index-muted-[^.]+)\\.m3u8',
    '(playlist|playback)\\.live-video\\.net.*\\.m3u8',
  ],

  // Kick — the kick@ parser emits the HLS master (data.source) for VODs, served
  // from the AWS-IVS-backed stream.kick.com CDN (the /ivs/v1/ path). Block the
  // master + media playlists (.m3u8) AND the .ts segments the player fetches from
  // that host: Kick's segments are BARE-NUMBERED (.../720p60/7.ts), so regex.js's
  // generic numbered-fragment rules (which require a seg/segment/chunk/frag
  // prefix) never match them. Without this entry the generic catcher captures
  // every segment, runs a metadatareader probe on each (~5 MB fetched per probe),
  // drops it as raw mpegts (isValidMedia), and — because a dropped capture is
  // never added to the repository — RE-probes the same buffered segments on every
  // player re-fetch, an unbounded probe loop. Scoped to .m3u8/.ts so the
  // thumbnails this host may serve (.jpg) are untouched.
  // static.kick.com/ads/ is Kick's ad FILLER (black_2s.mp4, a 2-second black
  // clip the player runs in an ad slot), not content: captured, it landed
  // under the page's title as a black "video" beside the real live stream.
  // Blocked as a harmful capture, not for dedup.
  // The VOD player plays the recording through an ad-insertion service: a
  // vod_session master and its session-bound playlists on CloudFront
  // (/v1/master|manifest/<hash>/production-kick-vod/…), and the playback
  // answer's `vod` manifest on web.kick.com. The parser emits the recording's
  // own stream.kick.com master; these are the same video.
  // A VOD's caption segments (.vtt) and its seek-bar sprite sheets
  // (media/thumbnails/thumbnail-sheet-N.webp) on stream.kick.com are parts
  // of that recording, not captures.
  kick: [
    'stream\\.kick\\.com\\/.*\\.(m3u8|ts|vtt)',
    'stream\\.kick\\.com\\/.*\\/media\\/thumbnails\\/thumbnail-sheet-',
    'static\\.kick\\.com\\/ads\\/',
    'cloudfront\\.net\\/v1\\/(?:master|manifest|segment)\\/[0-9a-f]+\\/production-kick-vod\\/',
    'kick\\.com\\/api\\/v1\\/stream\\/manifest\\.m3u8',
  ],

  // Rumble — the parser emits the HLS master (watch pages, via embedJS) and the
  // MP4 shorts variants on the rumble.cloud CDN.
  rumble: [
    'rumble\\.com\\/hls-vod\\/.*\\.m3u8',
    'rumble\\.cloud\\/.*\\.mp4',
  ],

  // Mega.nz — the page-state bridge captures folder-link files (the share key is
  // page-world only) and the native MegaStrategy resolves + decrypts them. Block
  // the encrypted-byte download hosts (gfs*.[userstorage.]mega.co.nz) so the
  // generic catcher can't emit a second, bare, AES-CTR-ciphertext entry that no
  // amount of re-fetching could ever decrypt. (Playback is unaffected — the
  // block-list only governs capture, not the page's own requests.)
  mega: [
    'gfs[^/.]*\\.(userstorage\\.)?mega\\.co\\.nz\\/',
  ],

  // Bluesky — the bsky@ parser emits the HLS master
  // (video.bsky.app/watch/<did>/<cid>/playlist.m3u8) read from the AT-Proto
  // app-view JSON. Block the master + child playlists on video.bsky.app and the
  // .ts segments the player fetches from video.cdn.bsky.app, so the generic
  // catcher doesn't grab the bare master (a duplicate) or the child/segment
  // pieces as standalone unplayable entries. Scoped to .m3u8/.ts so the
  // thumbnails these same hosts serve (.jpg) are untouched.
  bsky: [
    'video(?:\\.cdn)?\\.bsky\\.app\\/(?:watch|hls)\\/.*\\.(?:m3u8|ts)',
  ],

  // YouTube — fully owned by the youtube@ parser (VOD = SABR, LIVE = HLS master,
  // both emitted with rich metadata + quality variants). Unlike the shared CDNs
  // above this is a HOST-level block: googlevideo.com is YouTube's EXCLUSIVE media
  // CDN (no unrelated media lives there), so scoping to an extension would only
  // risk missing one of YouTube's many URL shapes. The generic catcher must never
  // emit a googlevideo entry.
  //
  // The load-bearing case is LIVE. VOD is SABR (videoplayback chunks, no manifest
  // URL the catcher classifies as media), so it never tripped. But a live stream
  // plays over HLS, so a clean .m3u8 crosses the wire —
  // manifest.googlevideo.com/.../hls_variant/ (master) and .../hls_playlist/
  // (child) — which the catcher grabbed and emitted as type:"media". That fired a
  // metadatareader probe that opened the live segments on the rr*.googlevideo
  // chunk hosts, every one 403ing on the per-host n-param / live edge, spinning
  // ffmpeg's reload loop until the hls.c patch-0005 bail. This block drops the
  // capture before classify, so no probe. (The youtube@ parser separately emits
  // the master as type:"hls-master" → native enumerates the master text only, no
  // probe — these two together close both probe sources for live.)
  //
  // CAPTIONS: the parser emits every caption track itself (emitYouTubeCaptions,
  // type "timedtext", named after the video with its language), so the
  // player's own caption fetch — youtube.com/api/timedtext, on www. or m. — is
  // parser-owned too. The catcher used to classify that fetch (an
  // application/json body) as a timedtext capture of its own, and its URL never
  // equals the parser's (the player adds its own pot/client params), so every
  // captioned video showed a bare "timedtext" subtitle beside the parser's
  // "English (auto)" one in the Captured sheet.
  youtube: [
    'googlevideo\\.com\\/',
    'youtube\\.com\\/api\\/timedtext',
  ],

  // Google Drive — the Drive parser (parsers/drive.js) reads the Workspace
  // playback API and emits the plain-GET videoplayback URLs on the Drive media
  // hosts (rr*---sn-*.c.drive.google.com). The player itself streams the same
  // host over SABR, but a progressive fallback would put those URLs on the
  // wire, and the catcher would emit a bare, cookie-less copy. Scoped to
  // /videoplayback so nothing else on drive.google.com is touched; the older
  // Drive media host, *.c.docs.google.com, is the parser's too. (The HLS
  // manifest Drive also offers is on googlevideo.com: youtube's rule covers it.)
  drive: [
    '\\.c\\.(?:drive|docs)\\.google\\.com\\/videoplayback',
  ],

  // Telegram (t.me) — the parser reads the post page's <video>/og:video and
  // emits the progressive .mp4 served from Telegram's media CDN
  // (cdn*.cdn-telegram.org and the legacy cdn*.telesco.pe). Block that .mp4 so
  // the generic catcher doesn't grab a second, bare, metadata-less copy when
  // the player fetches the same URL on play. Scoped to /file/*.mp4 so the
  // poster .jpg these same hosts serve (the thumbnail) is untouched.
  telegram: [
    '(cdn-telegram\\.org|telesco\\.pe)\\/file\\/.*\\.mp4',
  ],

  // Telegram WEB APP (web.telegram.org/k & /a) — its media URLs are
  // ServiceWorker-virtual /stream/ paths backed by MTProto bytes decrypted
  // in-page. They are NOT re-fetchable by the native downloader (no SW, no
  // MTProto), so a generic-catcher capture of one is a HARMFUL entry that fails
  // on every download attempt (the /stream/ requests DO cross the wire as 206
  // video/mp4, so without this block the catcher would grab them). Block it to
  // keep those broken entries out of the Captured sheet — same "block a harmful
  // capture" rationale as Mega's undecryptable bytes, not the ordinary
  // cardinal-rule dedup. (An in-page-download button for this surface was tried
  // and removed — see the "Telegram WEB APP" note in CLAUDE.md; the web app is
  // not a supported download surface, this block just prevents broken captures.)
  // Matches /k/stream/, /a/stream/, /z/stream/ and a bare /stream/ on the
  // web(k|z).telegram.org hosts.
  'telegram-web': [
    'web(?:k|z)?\\.telegram\\.org\\/(?:[kaz]\\/)?stream\\/',
  ],

  // News Over Audio (NOA) — the "listen to this article" embed used across many
  // publishers. The parser reads api.newsoveraudio.com's
  // player JSON and emits the signed article narration .mp3 from NOA's audio CDN
  // (audios.newsoveraudio.com). Block that .mp3 so the generic catcher doesn't
  // grab a second, bare, metadata-less copy when the cross-origin embed player
  // fetches the same URL on play (the embed lives in an iframe whose <audio>
  // binding the top-frame metadata responder can't see — so the bare copy would
  // also land untitled).
  newsoveraudio: [
    'audios\\.newsoveraudio\\.com\\/.*\\.mp3',
  ],

  // Videee (videee.com) — the videee@ parser reads the Supabase /rest/v1/videos
  // JSON (each row carries title + thumbnail_url + a direct video_url) and emits
  // the progressive .mp4 served from Cloudflare-fronted media.videee.com, under
  // an owner-UUID path segment. Block that .mp4 so the generic catcher doesn't
  // grab a second, bare, metadata-less copy when the player fetches the same URL
  // on play (which it would otherwise enrich with the SITE og:title/og:image —
  // identical for every clip, the bug this parser fixes). Scoped to the 36-char
  // UUID path + .mp4 so the thumbnails this same host serves
  // (media.videee.com/thumbnails/<owner>/<n>.jpg) are untouched.
  videee: [
    'media\\.videee\\.com\\/[0-9a-f-]{36}\\/[^?#]+\\.mp4',
  ],

  // Spotify — the spotify@ embed parser reads open.spotify.com/embed/*'s
  // __NEXT_DATA__ and emits each track's ~30s non-DRM preview clip from
  // p.scdn.co/mp3-preview/<hash>, titled per track. Block that preview host so
  // the generic catcher doesn't ALSO grab a bare, untitled copy when the widget
  // fetches the same clip on play (the embed is a cross-origin iframe whose
  // <audio> binding the top-frame metadata responder can't see, and its
  // per-track title only exists post-play via MediaSession — so the bare copy
  // would land untitled / under the shared playlist name). Scoped to the
  // mp3-preview path; capture only — the widget's own playback is untouched.
  spotify: [
    'p\\.scdn\\.co\\/mp3-preview\\/',
    // A video podcast's preview, which the parser captures in place of the
    // audio one.
    'smart-preview-clips\\.spotifycdn\\.com\\/previews\\/',
  ],

  // Deezer — the deezer parser (js/parsers/deezer.js) captures full tracks as a
  // synthetic www.deezer.com/track/<SNG_ID> entity that DeezerStrategy resolves
  // to the encrypted CDN stream (e-cdns-proxy-*.dzcdn.net) and Blowfish-decrypts.
  // Block that CDN so the generic catcher doesn't ALSO grab it on play — NOT for
  // dedup but because a bare catcher capture there would save UNDECRYPTABLE
  // ciphertext (the wire only ever serves the Blowfish-striped bytes). Same
  // "block a harmful capture" rationale as Mega/telegram-web, not the usual
  // dup-suppression. The 30s preview lives on a DIFFERENT host
  // (cdns-preview-*.dzcdn.net) and is deliberately NOT blocked — logged-out
  // preview capture stays with the generic catcher.
  deezer: [
    // Matches e-cdns-proxy-*, cdns-proxy-*, and the legacy e-cdn-proxy-* media
    // hosts (the optional "e-" prefix and optional trailing "s" on "cdn").
    '(?:e-)?cdns?-proxy-.*\\.dzcdn\\.net\\/',
  ],

  // Substack — the substack parser (js/parsers/substack.js) reads the reader
  // feed / post JSON and a post page's `_preloads` and emits each podcast
  // episode (api.substack.com/api/v1/audio/upload/<uuid>/src, EXTENSIONLESS)
  // and article voiceover (substack-video.s3.amazonaws.com/…/tts/<uuid>/*.mp3)
  // WITH its title/author/cover pre-play. Block both media shapes so the
  // generic catcher doesn't ALSO grab the played URL — which, being
  // extensionless, it enriched with the PAGE's og:title (on a profile/feed
  // page: the profile name, identical for every episode) and named "src".
  // The parser's own wire backbone (listenerSubstackMedia) still captures
  // these URLs on play for a custom-domain publication the feed/document
  // producers never see. The S3 host also serves VIDEO uploads
  // (`/video_upload/post/<id>/<uuid>/*.mp4`) the parser does not read — those
  // are deliberately NOT blocked and stay with the generic catcher.
  substack: [
    'api\\.substack\\.com\\/api\\/v1\\/audio\\/upload\\/',
    'substack-video\\.s3\\.amazonaws\\.com\\/.*\\/tts\\/.*\\.mp3',
  ],

  // Acast — the acast parser (js/parsers/acast.js) reads the embed player's
  // feeder API JSON (phoenix.prod.ateam.acast.cloud / feeder.acast.com) and
  // emits each episode's `sphinx.acast.com/p/<pub>/s/<show>/e/<ep>/media.mp3`
  // WITH its title/show/cover/duration pre-play. Block that endpoint so the
  // generic catcher doesn't ALSO grab the played copy — which, played from the
  // cross-origin embed iframe, landed untitled. sphinx 302s the player to a
  // stitched (dynamic-ad) copy on another host; requests.js treats a block-
  // listed URL's redirect TARGET as blocked too (`parserOwnedRequests`), so
  // that host needs no rule here. The parser's wire backbone
  // (listenerAcastMedia) still captures every sphinx play, titled from the
  // feeder API, for players that never fetched the feeder JSON.
  acast: [
    'sphinx\\.acast\\.com\\/.*\\/media\\.mp3',
  ],

  // Vimeo — the vimeo parser (js/parsers/vimeo.js) reads the player's config
  // and emits its HLS master, titled, with picture and duration. Block the
  // adaptive layout the player streams from Vimeo's own CDN hosts
  // (vod-adaptive-ak / skyfire .vimeocdn.com): the HLS and DASH playlists,
  // the init segments and the media segments. The catcher captured the
  // master again, and every init segment (`/v2/remux/…/segment.mp4?sid=0`, an
  // 858 B or 762 B moov) as its own blank VIDEO or AUDIO tile. The parser's
  // wire backbone (listenerVimeoMaster)
  // captures the master the player fetches, so a config the parser could not
  // read still lands. The PROGRESSIVE host (vod-progressive-ak) is
  // deliberately not here: sites play Vimeo's direct file links in their own
  // <video>, with no Vimeo player for the parser to read. The parser claims
  // the progressive URLs of every config it reads, per tab, instead.
  vimeo: [
    'vimeocdn\\.com\\/.*\\/v2\\/(?:playlist|remux|range)\\/',
  ],
};

// Flatten every parser's patterns into one compiled RegExp — same approach and
// dialect as regex.js's buildRegex (an alternation of the source strings). Built
// once at module load; the list is bundled (not remote), so it never changes at
// runtime.
function buildParserRegex(map) {
  const all = [];
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    const list = map[keys[i]];
    for (let j = 0; j < list.length; j++) {
      all.push(list[j]);
    }
  }
  if (all.length === 0) return null;
  return new RegExp(all.join('|'));
}

const parserBlockRegex = buildParserRegex(PARSER_BLOCKLIST);

/**
 * True when the URL is a parser-owned media URL the generic catcher must not
 * capture/probe (the cardinal rule). Mirrors regex.js matchInRegex semantics.
 */
function matchInParserBlocklist(string) {
  return parserBlockRegex ? parserBlockRegex.test(string) : false;
}

// The matcher is what lets the page-state bridge's generic readers
// (handlePageStateHls / handlePageStateProgressive in js/parsers/page-state.js)
// skip media a dedicated parser already owns, instead of
// emitting a second, duplicate entry the URL/origin dedup can't collapse.
// (The old globalThis.matchInParserBlocklist bridge for the classic
// parser-background.js was removed when the parsers became ES modules — they
// import this directly now.)
export { PARSER_BLOCKLIST, matchInParserBlocklist };
