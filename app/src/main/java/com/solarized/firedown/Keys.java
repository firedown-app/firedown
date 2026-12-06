package com.solarized.firedown;

public class Keys {

    public static final String DOWNLOAD_REQUEST = "com.solarized.firedown.DOWNLOAD_REQUEST";
    public static final String DOWNLOAD_REQUEST_LIST = "com.solarized.firedown.DOWNLOAD_REQUEST_LIST";
    public static final String DOWNLOAD_REQUEST_TOKEN = "com.solarized.firedown.DOWNLOAD_REQUEST_TOKEN";
    public static final String MEDIA_POSITION = "com.solarized.firedown.MEDIA_POSITION";
    public static final String MEDIA_DURATION = "com.solarized.firedown.MEDIA_DURATION";
    public static final String MEDIA_RATE = "com.solarized.firedown.MEDIA_RATE";
    public static final String SHARE_URL = "com.solarized.firedown.SHARE_URL";
    public static final String EDIT = "com.solarized.firedown.EDIT";
    public static final String TITLE = "com.solarized.firedown.TITLE";
    /** An installed add-on's Gecko id (the Add-ons screens). */
    public static final String ADDON_ID = "com.solarized.firedown.keys.ADDON_ID";

    public static final String IS_INCOGNITO = "com.solarized.firedown.IS_INCOGNTO";
    public static final String OPEN_INCOGNITO = "com.solarized.firedown.OPEN_INCOGNTO";

    /**
     * On a SEND that SearchIntentActivity forwards for text selected inside
     * Firedown itself: not a link from another app, so the "open links from
     * other apps in a private tab" setting leaves it alone.
     */
    public static final String FROM_FIREDOWN = "com.solarized.firedown.FROM_FIREDOWN";
    public static final String ITEM_BOOKMARK = "com.solarized.firedown.ITEM_BOOKMARK";
    public static final String ITEM_URL = "com.solarized.firedown.ITEM_URL";
    public static final String ITEM_ID = "com.solarized.firedown.ITEM_ID";
    /** The tab a context menu was opened on (its entity id), so the dialog
     *  reads the element back from THAT tab, not whichever is current. */
    public static final String TAB_ID = "com.solarized.firedown.TAB_ID";
    public static final String ITEM_IS_HOME = "com.solarized.firedown.ITEM_IS_HOME";
    public static final String ITEM_POSITION = "com.solarized.firedown.ITEM_POSITION";
    /** The download sheet's row is "Cancel backup" rather than "Back up to…"
     *  while this file's backup is enqueued or running (the Downloads list's
     *  in-flight state, handed over at open so the sheet needs no work query). */
    public static final String BACKUP_IN_FLIGHT = "com.solarized.firedown.BACKUP_IN_FLIGHT";
    public static final String ITEM_CONTAINS = "com.solarized.firedown.ITEM_CONTAINS";
    public static final String ITEM_LIST_ID = "com.solarized.firedown.ITEM_LIST_ID";
    /** A list too big for Binder, held in-process; see manager/ItemLists. */
    public static final String ITEM_LIST_TOKEN = "com.solarized.firedown.ITEM_LIST_TOKEN";
    public static final String INTENT_ACTION = "com.solarized.firedown.INTENT_ACTION";
    public static final String UPDATE_META = "com.solarized.firedown.UDPATE_META";
    public static final String UPDATE_NAME = "com.solarized.firedown.UPDATE_NAME";
    // The installer sessions the current install abandoned (UpdateInstaller,
    // UpdateInstallPolicy.encodeSessions): their STATUS_FAILURE_ABORTED
    // answers are ignored, not reported as a failed update.
    public static final String UPDATE_ABANDONED_SESSIONS = "com.solarized.firedown.UPDATE_ABANDONED_SESSIONS";
    // DownloadManager hand-off: the worker enqueues the APK download and
    // records the enqueue id + the metadata UpdateDownloadReceiver needs to
    // verify the finished file (the broadcast only carries the download id).
    public static final String UPDATE_DOWNLOAD_ID = "com.solarized.firedown.UPDATE_DOWNLOAD_ID";
    public static final String UPDATE_DOWNLOAD_SHA = "com.solarized.firedown.UPDATE_DOWNLOAD_SHA";
    public static final String UPDATE_DOWNLOAD_NAME = "com.solarized.firedown.UPDATE_DOWNLOAD_NAME";
    public static final String UPDATE_DOWNLOAD_VERSION_CODE = "com.solarized.firedown.UPDATE_DOWNLOAD_VERSION_CODE";
    // The mirror candidate list + the index currently being tried, so a failed
    // download can fail over to the next mirror without waiting for the next
    // check (covers the Cloudflare/LaLiga-blocked-host case).
    // Read only to carry over a download a build before UpdatePlan recorded.
    public static final String UPDATE_DOWNLOAD_URLS = "com.solarized.firedown.UPDATE_DOWNLOAD_URLS";
    public static final String UPDATE_DOWNLOAD_URL_INDEX = "com.solarized.firedown.UPDATE_DOWNLOAD_URL_INDEX";
    // The whole download plan (patch → compressed APK → APK, each with its
    // mirrors) and the position being tried, as UpdatePlan JSON.
    public static final String UPDATE_DOWNLOAD_PLAN = "com.solarized.firedown.UPDATE_DOWNLOAD_PLAN";
    // When UpdateFinalizeWorker started rebuilding/verifying the finished
    // download: while it is recent, a new check must not remove that download.
    public static final String UPDATE_DOWNLOAD_FINALIZING_AT = "com.solarized.firedown.UPDATE_DOWNLOAD_FINALIZING_AT";
    // A direct download (UpdateDirectDownload, when the Download Manager
    // can't take it): the id it finished as, and its runs in a row that
    // downloaded nothing. Both belong to the recorded download and go with it.
    public static final String UPDATE_DIRECT_DONE = "com.solarized.firedown.UPDATE_DIRECT_DONE";
    public static final String UPDATE_DIRECT_STALLS = "com.solarized.firedown.UPDATE_DIRECT_STALLS";
    // The version whose patch / .xz failed to rebuild the expected APK, so the
    // next round goes straight to the next step for that version.
    public static final String UPDATE_PATCH_FAILED_VERSION = "com.solarized.firedown.UPDATE_PATCH_FAILED_VERSION";
    public static final String UPDATE_XZ_FAILED_VERSION = "com.solarized.firedown.UPDATE_XZ_FAILED_VERSION";
    // "<versionCode>:<kind>" of a patch / .xz whose rebuild failed on this
    // device (storage, an unreadable file), and how many times in a row.
    public static final String UPDATE_DEVICE_FAILED_STEP = "com.solarized.firedown.UPDATE_DEVICE_FAILED_STEP";
    public static final String UPDATE_DEVICE_FAILED_COUNT = "com.solarized.firedown.UPDATE_DEVICE_FAILED_COUNT";
    // The installed APK's SHA-256 (picks the patch), cached under the APK's
    // path + size + install time so it is hashed once per installed build.
    public static final String UPDATE_INSTALLED_SHA = "com.solarized.firedown.UPDATE_INSTALLED_SHA";
    public static final String UPDATE_INSTALLED_SHA_KEY = "com.solarized.firedown.UPDATE_INSTALLED_SHA_KEY";
    // The "ready" record: an APK that has PASSED SHA-256 + signature verification
    // and is safe to offer for install (notification + in-app sheet). Distinct
    // from the download record above so the install shortcut never trusts an
    // unverified file (e.g. one whose completion broadcast was missed).
    public static final String UPDATE_READY = "com.solarized.firedown.UPDATE_READY";
    public static final String UPDATE_READY_VERSION_CODE = "com.solarized.firedown.UPDATE_READY_VERSION_CODE";
    public static final String UPDATE_READY_NAME = "com.solarized.firedown.UPDATE_READY_NAME";
    // When status.json was first seen naming a version OLDER than the ready
    // APK (the release was pulled). The ready APK is dropped only when a later
    // check still says so, a day on, so a stale copy of status.json (a CDN
    // edge, a mirror deploying minutes behind) never deletes a good update.
    public static final String UPDATE_PULLED_SEEN_AT = "com.solarized.firedown.UPDATE_PULLED_SEEN_AT";
    // Per-version SNOOZE bookkeeping for the in-app update sheet: which version
    // the snooze belongs to, the wall-clock time the sheet may show again, and
    // how many times it has been dismissed for that version (the last dismissal
    // parks `until` at Long.MAX_VALUE, i.e. permanent). A newer version resets
    // all three, since the stored version no longer matches.
    //
    // These REPLACE the old UPDATE_PROMPT_DISMISSED_VERSION, which was a plain
    // "suppress forever" flag — new keys because the semantics changed, so an
    // install mid-cycle falls to the new default rather than inheriting a
    // permanent suppression under a rule that no longer means that.
    public static final String UPDATE_PROMPT_SNOOZE_VERSION = "com.solarized.firedown.UPDATE_PROMPT_SNOOZE_VERSION";
    public static final String UPDATE_PROMPT_SNOOZE_UNTIL = "com.solarized.firedown.UPDATE_PROMPT_SNOOZE_UNTIL";
    public static final String UPDATE_PROMPT_SNOOZE_COUNT = "com.solarized.firedown.UPDATE_PROMPT_SNOOZE_COUNT";
    // Exponential-backoff bookkeeping for a failing download: the version, how
    // many full (all-mirrors) rounds have failed so far (the backoff exponent),
    // and the earliest wall-clock time the next retry may run. The app NEVER
    // gives up — the delay just grows (15m, 30m, 1h, 2h, 4h … capped at 6h) so a
    // failing download keeps retrying without hammering. A newer version or a
    // success resets all three.
    public static final String UPDATE_FAILED_VERSION_CODE = "com.solarized.firedown.UPDATE_FAILED_VERSION_CODE";
    public static final String UPDATE_FAILED_COUNT = "com.solarized.firedown.UPDATE_FAILED_COUNT";
    public static final String UPDATE_NEXT_RETRY_AT = "com.solarized.firedown.UPDATE_NEXT_RETRY_AT";
    // Changelog for a version (from status.json), remembered by the worker at
    // check time so the in-app sheet can show it later — the sheet has no access
    // to the manifest at display time. Single slot, matched by versionCode.
    public static final String UPDATE_CHANGELOG_VERSION_CODE = "com.solarized.firedown.UPDATE_CHANGELOG_VERSION_CODE";
    public static final String UPDATE_CHANGELOG_TEXT = "com.solarized.firedown.UPDATE_CHANGELOG_TEXT";
    public static final String UPDATE_CHANGELOG_NAME = "com.solarized.firedown.UPDATE_CHANGELOG_NAME";
    // The notes of the version being downloaded or ready to install, kept when
    // a newer status.json replaces the slot above (its sheet would otherwise
    // show none).
    public static final String UPDATE_CHANGELOG_KEPT_VERSION_CODE = "com.solarized.firedown.UPDATE_CHANGELOG_KEPT_VERSION_CODE";
    public static final String UPDATE_CHANGELOG_KEPT_TEXT = "com.solarized.firedown.UPDATE_CHANGELOG_KEPT_TEXT";

    public static final String GIF_START_MS = "com.solarized.firedown.GIF_START_MS";
    public static final String GIF_END_MS = "com.solarized.firedown.GIF_END_MS";
    public static final String GIF_FPS = "com.solarized.firedown.GIF_FPS";
    public static final String GIF_WIDTH = "com.solarized.firedown.GIF_WIDTH";

    public static final String FRAME_POSITION_MS = "com.solarized.firedown.FRAME_POSITION_MS";

    /** A favicon (data: URI or URL) carried beside {@link #SHARE_URL} + {@link #TITLE}. */
    public static final String ICON = "com.solarized.firedown.ICON";

}
