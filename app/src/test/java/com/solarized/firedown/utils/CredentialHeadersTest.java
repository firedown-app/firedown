package com.solarized.firedown.utils;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class CredentialHeadersTest {

    private static final String MEDIA =
            "https://rr4---sn-abcdefgh.c.drive.google.com/videoplayback?itag=18&source=webdrive";

    @Test
    public void credentialHeadersAreNamed() {
        assertTrue(CredentialHeaders.isCredential("Cookie"));
        assertTrue(CredentialHeaders.isCredential("cookie"));
        assertTrue(CredentialHeaders.isCredential(" Authorization "));
        assertTrue(CredentialHeaders.isCredential("Proxy-Authorization"));
        assertFalse(CredentialHeaders.isCredential("Referer"));
        assertFalse(CredentialHeaders.isCredential("User-Agent"));
        assertFalse(CredentialHeaders.isCredential(null));
    }

    @Test
    public void aThumbnailOnAnotherHostIsNotTheSameHost() {
        // Drive: the media on *.c.drive.google.com, the thumbnail on lh3.
        assertFalse(CredentialHeaders.sameHost(
                "https://lh3.googleusercontent.com/drive-storage/abc=s640", MEDIA));
        // A sibling subdomain is another host too.
        assertFalse(CredentialHeaders.sameHost("https://drive.google.com/thumb", MEDIA));
    }

    @Test
    public void theMediaItselfIsTheSameHost() {
        assertTrue(CredentialHeaders.sameHost(MEDIA, MEDIA));
        assertTrue(CredentialHeaders.sameHost(
                "https://RR4---sn-abcdefgh.c.drive.google.com/other", MEDIA));
        assertTrue(CredentialHeaders.sameHost("http://cdn.example/a.jpg", "https://cdn.example/a.mp4"));
    }

    @Test
    public void urlsABrowserFetchesKeepTheirOwnHost() {
        // URLs java.net.URI rejects but browsers fetch, with the cookie.
        String underscore = "https://my_bucket.cdn.example/a.jpg";
        String pipe = "https://cdn.example/a.jpg?fit=1|2";
        String braces = "https://cdn.example/a{1}[2].gif?q=a b";
        String idn = "https://bücher.example/cover.jpg";
        for (String u : new String[]{underscore, pipe, braces, idn}) {
            assertTrue(u, CredentialHeaders.sameHost(u, u));
        }
        assertTrue(CredentialHeaders.sameHost(pipe, "https://cdn.example/video.mp4"));
        assertFalse(CredentialHeaders.sameHost(pipe, "https://other.example/a.jpg?fit=1|2"));
    }

    @Test
    public void anythingUnparseableWithholds() {
        assertFalse(CredentialHeaders.sameHost(null, MEDIA));
        assertFalse(CredentialHeaders.sameHost(MEDIA, null));
        assertFalse(CredentialHeaders.sameHost("", ""));
        assertFalse(CredentialHeaders.sameHost("data:image/png;base64,AAAA", "data:image/png;base64,AAAA"));
        assertFalse(CredentialHeaders.sameHost("content://media/1", "content://media/1"));
        assertFalse(CredentialHeaders.sameHost("not a url", "not a url"));
        // A userinfo trick names the host after the @.
        assertFalse(CredentialHeaders.sameHost(
                "https://rr4---sn-abcdefgh.c.drive.google.com@evil.example/x", MEDIA));
    }
}
