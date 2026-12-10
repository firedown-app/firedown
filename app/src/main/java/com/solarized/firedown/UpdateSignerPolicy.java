package com.solarized.firedown;

import java.util.Arrays;

/**
 * Whether a downloaded update APK's signers may replace the installed app's:
 * the rule {@link UpdateApkVerifier#verifySignature} applies, kept free of
 * Android types so it runs under plain JUnit. Every certificate is its DER
 * bytes ({@code Signature.toByteArray()}).
 *
 * It mirrors what the platform enforces at install time, for same-key updates
 * and rotations with the default lineage capabilities. Two known gaps, both
 * harmless: Android also accepts a rollback to an ancestor key the lineage
 * grants ROLLBACK (refused here), and it requires the ancestor to keep the
 * INSTALLED_DATA capability, which the app cannot read (Signature's flags are
 * hidden) - so never rotate with {@code --set-installed-data false}, or the
 * updater would prompt for an install Android then fails.
 *
 * <ul>
 *   <li><b>One signer (with APK Signature Scheme v3 key rotation).</b> The
 *       update is accepted when the installed app's CURRENT signer appears in
 *       the download's signing-certificate history (its proof-of-rotation
 *       lineage plus its own signer). A rotated APK's history is
 *       [old, new]; the installed app's current signer is old: accepted. The
 *       check used to run the other way (every certificate of the download had
 *       to be the installed app's), which refused the first rotated release
 *       on Android 13+ (API 28+ if the rotation targets it) although Android
 *       would install it. A download signed
 *       only by a key the installed app rotated AWAY from (history [old]
 *       against a current signer of new) is refused, as Android refuses it
 *       unless the lineage grants rollback.</li>
 *   <li><b>Several signers</b> (no rotation is possible): the two sets must be
 *       equal, as the platform requires. A switch between one signer and
 *       several is refused.</li>
 *   <li><b>Android 8.0/8.1</b> know no rotation: the caller passes the v1/v2
 *       signers as both the current set and the history, so the rule reduces
 *       to an exact match there.</li>
 * </ul>
 *
 * Trust stays anchored to the app already on the phone: nothing is pinned or
 * hardcoded, so a key rotation needs no new constant here.
 */
public final class UpdateSignerPolicy {

    private UpdateSignerPolicy() {}

    /**
     * @param installedSigners   the installed app's current signer(s)
     *                           ({@code getApkContentsSigners()})
     * @param installedMultiple  the installed app has several signers
     * @param downloadedSigners  the download's current signer(s)
     * @param downloadedHistory  the download's signing-certificate history
     *                           ({@code getSigningCertificateHistory()}); for a
     *                           download with several signers, ignored
     * @param downloadedMultiple the download has several signers
     */
    public static boolean accepts(byte[][] installedSigners, boolean installedMultiple,
                                  byte[][] downloadedSigners, byte[][] downloadedHistory,
                                  boolean downloadedMultiple) {
        if (isEmpty(installedSigners) || isEmpty(downloadedSigners)) {
            return false;
        }
        if (installedMultiple != downloadedMultiple) {
            return false;
        }
        if (installedMultiple) {
            return sameSet(installedSigners, downloadedSigners);
        }
        if (installedSigners.length != 1 || downloadedSigners.length != 1) {
            return false;
        }
        if (isEmpty(downloadedHistory)) {
            return false;
        }
        // The platform built the history from the APK's verified lineage, so
        // its order is not relied on here: membership is the rule. (Android
        // also checks the ancestor's INSTALLED_DATA capability; see above.)
        return contains(downloadedHistory, installedSigners[0]);
    }

    private static boolean isEmpty(byte[][] certs) {
        if (certs == null || certs.length == 0) {
            return true;
        }
        for (byte[] c : certs) {
            if (c == null || c.length == 0) {
                return true;
            }
        }
        return false;
    }

    private static boolean contains(byte[][] certs, byte[] cert) {
        for (byte[] c : certs) {
            if (Arrays.equals(c, cert)) {
                return true;
            }
        }
        return false;
    }

    private static boolean sameSet(byte[][] a, byte[][] b) {
        for (byte[] x : a) {
            if (!contains(b, x)) {
                return false;
            }
        }
        for (byte[] y : b) {
            if (!contains(a, y)) {
                return false;
            }
        }
        return true;
    }
}
