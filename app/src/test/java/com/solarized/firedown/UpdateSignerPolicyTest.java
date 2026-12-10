package com.solarized.firedown;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.nio.charset.StandardCharsets;

/**
 * The updater's signer rule (UpdateSignerPolicy), the half of
 * UpdateApkVerifier.verifySignature that needs no PackageManager. The cases
 * are the ones Android decides at install time: an update the platform would
 * install must pass, one it would refuse must not.
 */
public class UpdateSignerPolicyTest {

    private static final byte[] OLD = cert("old-key");
    private static final byte[] NEW = cert("new-key");
    private static final byte[] OTHER = cert("someone-else");
    private static final byte[] SECOND = cert("second-signer");

    private static byte[] cert(String s) {
        return s.getBytes(StandardCharsets.US_ASCII);
    }

    private static byte[][] certs(byte[]... c) {
        return c;
    }

    /** A copy, so a match is by bytes and never by array identity. */
    private static byte[] copy(byte[] c) {
        return c.clone();
    }

    private static boolean single(byte[] installed, byte[] downloaded, byte[]... history) {
        return UpdateSignerPolicy.accepts(certs(installed), false,
                certs(downloaded), history, false);
    }

    @Test
    public void sameKeyIsAccepted() {
        assertTrue(single(OLD, copy(OLD), copy(OLD)));
    }

    @Test
    public void rotatedKeyWhoseLineageHoldsTheInstalledKeyIsAccepted() {
        // The first rotated release, seen on Android 13+: history [old, new].
        assertTrue(single(OLD, NEW, copy(OLD), NEW));
    }

    @Test
    public void laterReleaseAfterTheRotationIsAccepted() {
        // The installed app already runs the new key; the next release keeps
        // the same lineage.
        assertTrue(single(NEW, copy(NEW), copy(OLD), copy(NEW)));
    }

    @Test
    public void unrelatedKeyIsRefused() {
        assertFalse(single(OLD, OTHER, OTHER));
    }

    @Test
    public void lineageThatDoesNotHoldTheInstalledKeyIsRefused() {
        assertFalse(single(OLD, NEW, OTHER, NEW));
    }

    @Test
    public void rollbackToTheKeyRotatedAwayFromIsRefused() {
        // Installed: rotated to new. Download: signed by old alone.
        assertFalse(single(NEW, OLD, OLD));
    }

    @Test
    public void missingHistoryIsRefused() {
        assertFalse(single(OLD, OLD));
        assertFalse(UpdateSignerPolicy.accepts(certs(OLD), false, certs(OLD), null, false));
    }

    @Test
    public void missingOrEmptySignersAreRefused() {
        assertFalse(UpdateSignerPolicy.accepts(null, false, certs(OLD), certs(OLD), false));
        assertFalse(UpdateSignerPolicy.accepts(certs(OLD), false, null, certs(OLD), false));
        assertFalse(UpdateSignerPolicy.accepts(new byte[0][], false, certs(OLD), certs(OLD), false));
        assertFalse(UpdateSignerPolicy.accepts(certs(new byte[0]), false, certs(OLD), certs(OLD), false));
        assertFalse(UpdateSignerPolicy.accepts(certs(OLD), false, certs(OLD), certs((byte[]) null), false));
    }

    @Test
    public void severalSignersMustMatchExactly() {
        assertTrue(UpdateSignerPolicy.accepts(certs(OLD, SECOND), true,
                certs(copy(SECOND), copy(OLD)), null, true));
        assertFalse(UpdateSignerPolicy.accepts(certs(OLD, SECOND), true,
                certs(OLD, OTHER), null, true));
        // A signer dropped is refused: the old check let a download signed by
        // a SUBSET of the installed signers through. One added is refused too.
        assertFalse(UpdateSignerPolicy.accepts(certs(OLD, SECOND, OTHER), true,
                certs(OLD, SECOND), null, true));
        assertFalse(UpdateSignerPolicy.accepts(certs(OLD, SECOND), true,
                certs(OLD, SECOND, OTHER), null, true));
    }

    @Test
    public void switchBetweenOneAndSeveralSignersIsRefused() {
        assertFalse(UpdateSignerPolicy.accepts(certs(OLD), false,
                certs(OLD, SECOND), null, true));
        assertFalse(UpdateSignerPolicy.accepts(certs(OLD, SECOND), true,
                certs(OLD), certs(OLD), false));
    }

    @Test
    public void preRotationDevicesNeedAnExactMatch() {
        // Android 8.0/8.1: the caller passes the v1/v2 signer as the history.
        assertTrue(single(OLD, copy(OLD), copy(OLD)));
        assertFalse(single(OLD, NEW, NEW));
    }
}
