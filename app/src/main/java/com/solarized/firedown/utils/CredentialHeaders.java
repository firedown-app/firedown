package com.solarized.firedown.utils;

import androidx.annotation.Nullable;

import java.util.Locale;

import okhttp3.HttpUrl;

/**
 * Which stored request headers carry a credential, and where they may go.
 *
 * <p>A capture's headers ({@code fileHeaders}) are the ones its MEDIA needs: a
 * parser attaches the tab's cookies for the media host when a download needs
 * the session (a Google Drive file that is not shared publicly, a Niconico
 * stream). Other requests made for the same capture reuse that header set,
 * the thumbnail above all, and a thumbnail usually lives on another host
 * (Drive's on lh3.googleusercontent.com). A credential goes only to the host
 * it was read for: the Cookie of {@code rr4---sn-….c.drive.google.com} is the
 * Google account session and must not reach any other host.
 */
public final class CredentialHeaders {

    private CredentialHeaders() {
    }

    /** {@code Cookie}, {@code Authorization} or {@code Proxy-Authorization}, any case. */
    public static boolean isCredential(@Nullable String name) {
        if (name == null) {
            return false;
        }
        String n = name.trim().toLowerCase(Locale.ROOT);
        return n.equals("cookie") || n.equals("authorization") || n.equals("proxy-authorization");
    }

    /**
     * True when both are http(s) URLs on the same host (case-insensitive).
     * Parsed the lenient way a browser does ({@link HttpUrl}: an underscore
     * host, a {@code |} or a space in the query, an IDN), so a URL the
     * browser fetched with its cookie keeps it. Anything unparseable is NOT
     * the same host, so a credential is withheld.
     */
    public static boolean sameHost(@Nullable String a, @Nullable String b) {
        String ha = host(a);
        String hb = host(b);
        return ha != null && ha.equals(hb);
    }

    @Nullable
    private static String host(@Nullable String url) {
        if (url == null || url.isEmpty()) {
            return null;
        }
        HttpUrl parsed = HttpUrl.parse(url);   // http(s) only; null otherwise
        if (parsed == null) {
            return null;
        }
        String host = parsed.host();
        return host.isEmpty() ? null : host.toLowerCase(Locale.ROOT);
    }
}
