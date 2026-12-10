package com.solarized.firedown;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.util.Log;

import com.solarized.firedown.utils.BuildUtils;

import org.apache.commons.codec.digest.DigestUtils;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;

/**
 * Integrity checks for a downloaded update APK, shared by the download path.
 *
 * Both checks run AFTER DownloadManager reports the file complete (in
 * UpdateDownloadReceiver), on a background thread — they read the whole file
 * from disk. The SHA-256 anchors trust to the status.json manifest; the
 * signature check anchors trust to the device, so a tampered/mirrored APK
 * with a matching manifest digest still can't slip through. (The OS installer
 * would reject a signature mismatch at install time anyway, but checking here
 * means we never even post an install prompt for one.)
 */
public final class UpdateApkVerifier {

    private static final String TAG = UpdateApkVerifier.class.getName();

    private UpdateApkVerifier() {}

    /** True iff the file's SHA-256 matches the hex digest from the manifest. */
    public static boolean verifySha256(File apk, String expectedHex) {
        if (expectedHex == null || expectedHex.isEmpty()) {
            return false;
        }
        try (FileInputStream fis = new FileInputStream(apk)) {
            String localSha = DigestUtils.sha256Hex(fis);
            return localSha.equalsIgnoreCase(expectedHex);
        } catch (IOException e) {
            Log.e(TAG, "SHA-256 read failed", e);
            return false;
        }
    }

    /**
     * True iff Android would accept the downloaded APK as an update of the
     * installed app: the same signer(s), or a signer that rotated from the
     * installed one with APK Signature Scheme v3 (the rule is
     * {@link UpdateSignerPolicy#accepts}). Trust stays anchored to the
     * installed app's own certificate; nothing is pinned.
     */
    public static boolean verifySignature(Context context, File apk) {
        try {
            PackageManager pm = context.getPackageManager();
            String installedPackage = context.getPackageName();

            if (BuildUtils.hasAndroidP()) {
                PackageInfo dl = pm.getPackageArchiveInfo(apk.getAbsolutePath(),
                        PackageManager.GET_SIGNING_CERTIFICATES);
                PackageInfo cur = pm.getPackageInfo(installedPackage,
                        PackageManager.GET_SIGNING_CERTIFICATES);
                if (dl == null || dl.signingInfo == null || cur == null || cur.signingInfo == null) {
                    return false;
                }
                SigningInfo dlInfo = dl.signingInfo;
                SigningInfo curInfo = cur.signingInfo;
                // getApkContentsSigners() is the current signer set (one
                // signer: the rotated-to key); getSigningCertificateHistory()
                // adds the lineage behind it and is null with several signers.
                return UpdateSignerPolicy.accepts(
                        toBytes(curInfo.getApkContentsSigners()), curInfo.hasMultipleSigners(),
                        toBytes(dlInfo.getApkContentsSigners()),
                        dlInfo.hasMultipleSigners() ? null : toBytes(dlInfo.getSigningCertificateHistory()),
                        dlInfo.hasMultipleSigners());
            }

            // Android 8.0/8.1: no key rotation, the v1/v2 signers are all
            // there is. They stand for the history too, so the rule is an
            // exact match.
            @SuppressWarnings("deprecation")
            PackageInfo dl = pm.getPackageArchiveInfo(apk.getAbsolutePath(),
                    PackageManager.GET_SIGNATURES);
            @SuppressWarnings("deprecation")
            PackageInfo cur = pm.getPackageInfo(installedPackage,
                    PackageManager.GET_SIGNATURES);
            if (dl == null || cur == null) {
                return false;
            }
            byte[][] downloaded = toBytes(dl.signatures);
            byte[][] installed = toBytes(cur.signatures);
            boolean dlMultiple = downloaded != null && downloaded.length > 1;
            boolean curMultiple = installed != null && installed.length > 1;
            return UpdateSignerPolicy.accepts(installed, curMultiple,
                    downloaded, downloaded, dlMultiple);
        } catch (Exception e) {
            Log.e(TAG, "Signature verification failed", e);
            return false;
        }
    }

    private static byte[][] toBytes(Signature[] signatures) {
        if (signatures == null) {
            return null;
        }
        byte[][] out = new byte[signatures.length][];
        for (int i = 0; i < signatures.length; i++) {
            out[i] = signatures[i] == null ? null : signatures[i].toByteArray();
        }
        return out;
    }
}
