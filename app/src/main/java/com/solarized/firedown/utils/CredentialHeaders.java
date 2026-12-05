package com.solarized.firedown.utils;

import androidx.annotation.Nullable;

import java.net.URI;
import java.util.Locale;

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
     * Anything unparseable is NOT the same host, so a credential is withheld.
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
        try {
            URI uri = new URI(url);
            String scheme = uri.getScheme();
            if (scheme == null) {
                return null;
            }
            scheme = scheme.toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) {
                return null;
            }
            String host = uri.getHost();
            return host == null || host.isEmpty() ? null : host.toLowerCase(Locale.ROOT);
        } catch (Exception e) {
            return null;
        }
    }
}
