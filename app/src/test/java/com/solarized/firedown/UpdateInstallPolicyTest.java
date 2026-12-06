package com.solarized.firedown;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;

/** The install path's decisions (UpdateInstallPolicy). */
public class UpdateInstallPolicyTest {

    @Test
    public void beforeAndroid12AndroidAlwaysAsks() {
        assertTrue(UpdateInstallPolicy.confirmationExpected(26, true));
        assertTrue(UpdateInstallPolicy.confirmationExpected(29, true));
        assertTrue(UpdateInstallPolicy.confirmationExpected(30, true));
        assertTrue(UpdateInstallPolicy.confirmationExpected(30, false));
    }

    @Test
    public void fromAndroid12ItAsksOnlyWithoutInstallUnknownApps() {
        assertTrue(UpdateInstallPolicy.confirmationExpected(31, false));
        assertTrue(UpdateInstallPolicy.confirmationExpected(36, false));
        assertFalse(UpdateInstallPolicy.confirmationExpected(31, true));
        assertFalse(UpdateInstallPolicy.confirmationExpected(36, true));
    }

    @Test
    public void abandonedSessionsRoundTrip() {
        String s = UpdateInstallPolicy.encodeSessions(Arrays.asList(1234567, 42, 987654321));
        assertEquals("1234567,42,987654321", s);
        assertTrue(UpdateInstallPolicy.isAbandoned(s, 1234567));
        assertTrue(UpdateInstallPolicy.isAbandoned(s, 42));
        assertTrue(UpdateInstallPolicy.isAbandoned(s, 987654321));
    }

    @Test
    public void theCurrentSessionIsNotAbandoned() {
        String s = UpdateInstallPolicy.encodeSessions(Arrays.asList(1234567, 42));
        // A prefix or a substring of an abandoned id is another session.
        assertFalse(UpdateInstallPolicy.isAbandoned(s, 123456));
        assertFalse(UpdateInstallPolicy.isAbandoned(s, 4));
        assertFalse(UpdateInstallPolicy.isAbandoned(s, 2));
        assertFalse(UpdateInstallPolicy.isAbandoned(s, 7654321));
        assertFalse(UpdateInstallPolicy.isAbandoned(s, 555));
    }

    @Test
    public void nothingAbandonedIgnoresNothing() {
        assertEquals("", UpdateInstallPolicy.encodeSessions(Collections.emptyList()));
        assertEquals("", UpdateInstallPolicy.encodeSessions(null));
        assertFalse(UpdateInstallPolicy.isAbandoned("", 42));
        assertFalse(UpdateInstallPolicy.isAbandoned(null, 42));
        // A callback without a session id (-1) is never taken for a stale one.
        assertFalse(UpdateInstallPolicy.isAbandoned("42", -1));
        assertFalse(UpdateInstallPolicy.isAbandoned("-1,42", -1));
        assertFalse(UpdateInstallPolicy.isAbandoned("garbage,,", 42));
        assertTrue(UpdateInstallPolicy.isAbandoned("garbage,42", 42));
    }
}
