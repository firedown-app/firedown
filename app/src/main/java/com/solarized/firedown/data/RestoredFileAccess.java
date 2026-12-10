package com.solarized.firedown.data;

import android.content.Context;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.text.TextUtils;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import com.solarized.firedown.BuildConfig;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.function.BooleanSupplier;

/**
 * Read access to RESTORED download files that this install does NOT own.
 *
 * <p>After a reinstall-with-restore the rows point at public
 * {@code Download/Firedown} files created by the PREVIOUS install. On Android
 * 11+ scoped storage the reinstalled app no longer OWNS them, so a direct
 * {@code File}/{@code FileProvider} open fails with {@code EACCES} — the
 * symptom is restored entries with no thumbnail that play nothing. The SAF
 * restore flow already persisted a tree grant on {@code Download/Firedown}
 * ({@link DownloadBackupMirror#rememberRestoreTree}); this maps an absolute
 * file path to a {@link DocumentsContract} child URI under that grant, which
 * the ContentResolver CAN open (the grant is persisted — no new prompt).
 *
 * <p>Always try the direct file FIRST: everything downloaded by THIS install
 * is owned, opens faster, and needs no grant — the SAF route is the fallback
 * only for the foreign, restored files. So this is a no-cost passthrough on
 * the common path and degrades to "as before" when there is no grant.
 */
public final class RestoredFileAccess {

    private static final String TAG = RestoredFileAccess.class.getSimpleName();

    private RestoredFileAccess() {
        // Static utility.
    }

    /**
     * An openable URI for a download's absolute path: a {@code file://} URI
     * when this install can read the file directly, otherwise the
     * {@code content://} SAF document URI under the persisted restore grant,
     * or {@code null} when neither is available. The {@code content://} form
     * is openable via {@code ContentResolver} and by media3's
     * {@code DefaultDataSource}.
     */
    @Nullable
    public static Uri openableUri(@NonNull Context context, @Nullable String absPath) {
        if (TextUtils.isEmpty(absPath)) {
            return null;
        }
        File file = new File(absPath);
        if (file.canRead()) {
            return Uri.fromFile(file);
        }
        return safDocumentUri(context, absPath);
    }

    /**
     * Open a download's file read-only: the direct file when owned, else the
     * persisted SAF grant. Returns {@code null} when neither works (the caller
     * treats that as a missing file). The caller owns the returned descriptor.
     */
    @Nullable
    public static ParcelFileDescriptor openReadOnly(@NonNull Context context, @Nullable String absPath) {
        if (TextUtils.isEmpty(absPath)) {
            return null;
        }
        File file = new File(absPath);
        if (file.canRead()) {
            try {
                return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
            } catch (Exception e) {
                // Owned-path open failed unexpectedly — fall through to SAF.
            }
        }
        Uri saf = safDocumentUri(context, absPath);
        if (saf == null) {
            return null;
        }
        try {
            return context.getContentResolver().openFileDescriptor(saf, "r");
        } catch (Exception e) {
            if (BuildConfig.DEBUG) {
                Log.d(TAG, "openReadOnly: SAF open failed", e);
            }
            return null;
        }
    }

    /**
     * The byte length of a download's file: {@code File.length()} when owned,
     * else the SAF descriptor's stat size for a foreign-owned restored file,
     * or {@code 0} when neither is available.
     */
    public static long length(@NonNull Context context, @Nullable String absPath) {
        if (TextUtils.isEmpty(absPath)) {
            return 0;
        }
        File file = new File(absPath);
        if (file.canRead()) {
            return file.length();
        }
        try (ParcelFileDescriptor pfd = openReadOnly(context, absPath)) {
            if (pfd != null) {
                long size = pfd.getStatSize();
                return size > 0 ? size : 0;
            }
        } catch (Exception e) {
            if (BuildConfig.DEBUG) {
                Log.d(TAG, "length: failed", e);
            }
        }
        return 0;
    }

    /**
     * Point a {@link MediaMetadataRetriever} at a download's file: by path when
     * this install can read it (unchanged for owned files), else through the
     * restore grant's descriptor. The retriever dups the descriptor, so it is
     * closed here. Throws {@link IllegalArgumentException}, as
     * {@code setDataSource(String)} does, when neither opens.
     */
    public static void setDataSource(@NonNull Context context,
                                     @NonNull MediaMetadataRetriever retriever,
                                     @Nullable String absPath) {
        if (TextUtils.isEmpty(absPath)) {
            throw new IllegalArgumentException("no path");
        }
        if (new File(absPath).canRead()) {
            retriever.setDataSource(absPath);
            return;
        }
        ParcelFileDescriptor pfd = openReadOnly(context, absPath);
        if (pfd == null) {
            throw new IllegalArgumentException("no access to " + absPath);
        }
        try {
            retriever.setDataSource(pfd.getFileDescriptor());
        } finally {
            try {
                pfd.close();
            } catch (IOException ignored) {
                // The retriever holds its own dup.
            }
        }
    }

    /**
     * A path native code can open for a download: the file itself when this
     * install can read it, else a private copy in {@code scratchDir} made
     * through the restore grant (for native readers that take only a path,
     * such as the GIF maker). The caller deletes the copy when it differs from
     * {@code absPath}. Returns {@code null} when neither works, when the copy
     * wouldn't fit, or when {@code cancelled} turns true mid-copy (polled per
     * buffer, so a cancel on a multi-GB file doesn't wait for the whole copy).
     */
    @Nullable
    public static String readablePath(@NonNull Context context, @Nullable String absPath,
                                      @NonNull File scratchDir,
                                      @Nullable BooleanSupplier cancelled) {
        if (TextUtils.isEmpty(absPath)) {
            return null;
        }
        if (new File(absPath).canRead()) {
            return absPath;
        }
        ParcelFileDescriptor pfd = openReadOnly(context, absPath);
        if (pfd == null) {
            return null;
        }
        if (!scratchDir.isDirectory() && !scratchDir.mkdirs()) {
            closeQuietly(pfd);
            return null;
        }
        sweepStaleCopies(scratchDir);
        long size = pfd.getStatSize();
        if (size > 0 && scratchDir.getUsableSpace() < size + COPY_SPACE_MARGIN_BYTES) {
            Log.w(TAG, "readablePath: no room for a " + size + " byte copy");
            closeQuietly(pfd);
            return null;
        }
        // Keep the extension: the native demuxer probes by content, but a
        // matching name costs nothing and helps a format it can't sniff.
        String name = new File(absPath).getName();
        int dot = name.lastIndexOf('.');
        String ext = dot >= 0 ? name.substring(dot) : "";
        File copy = new File(scratchDir, "restored-" + System.nanoTime() + ext);
        try (InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(pfd);
             OutputStream out = new FileOutputStream(copy)) {
            byte[] buffer = new byte[256 * 1024];
            int n;
            while ((n = in.read(buffer)) > 0) {
                if (cancelled != null && cancelled.getAsBoolean()) {
                    out.close();
                    //noinspection ResultOfMethodCallIgnored
                    copy.delete();
                    return null;
                }
                out.write(buffer, 0, n);
            }
            return copy.getAbsolutePath();
        } catch (IOException e) {
            if (BuildConfig.DEBUG) {
                Log.d(TAG, "readablePath: copy failed", e);
            }
            //noinspection ResultOfMethodCallIgnored
            copy.delete();
            return null;
        }
    }

    /**
     * A stream over a download's file, by path when owned, else through the
     * restore grant ({@link #openReadOnly}); {@code null} when neither opens.
     * The caller closes it.
     */
    @Nullable
    public static InputStream openInputStream(@NonNull Context context, @Nullable String absPath) {
        ParcelFileDescriptor pfd = openReadOnly(context, absPath);
        return pfd == null ? null : new ParcelFileDescriptor.AutoCloseInputStream(pfd);
    }

    /**
     * Delete a foreign-owned restored file through the restore grant. True
     * once the document is gone. False when the path isn't under the grant,
     * or the grant is read-only (taken before write was requested), which
     * throws a SecurityException; the caller decides what that means, since
     * only the UI can ask for a write grant.
     */
    public static boolean deleteViaGrant(@NonNull Context context, @Nullable String absPath) {
        Uri saf = safDocumentUri(context, absPath);
        if (saf == null) {
            return false;
        }
        try {
            return DocumentsContract.deleteDocument(context.getContentResolver(), saf);
        } catch (Exception e) {
            if (BuildConfig.DEBUG) {
                Log.d(TAG, "deleteViaGrant: failed for " + absPath, e);
            }
            return false;
        }
    }

    /**
     * Rename a foreign-owned restored file in place through the restore grant.
     * Returns the file's new absolute path, which can differ from
     * {@code newName} (the provider makes the name FAT-safe and unique in the
     * folder, so it never replaces another file), or {@code null} when it
     * couldn't (no grant, a read-only grant, outside the tree).
     */
    @Nullable
    public static String renameViaGrant(@NonNull Context context, @Nullable String absPath,
                                        @NonNull String newName) {
        Uri saf = safDocumentUri(context, absPath);
        if (saf == null) {
            return null;
        }
        try {
            Uri renamed = DocumentsContract.renameDocument(
                    context.getContentResolver(), saf, newName);
            // Null means the provider kept the same document id: nothing moved.
            return renamed == null ? null : pathForDocumentId(DocumentsContract.getDocumentId(renamed));
        } catch (Exception e) {
            if (BuildConfig.DEBUG) {
                Log.d(TAG, "renameViaGrant: failed for " + absPath, e);
            }
            return null;
        }
    }

    /**
     * The absolute path of a primary-storage document id
     * ({@code primary:Download/Firedown/x.mp4}), the inverse of the mapping in
     * {@link #safDocumentUri}, which only maps primary storage either.
     */
    @Nullable
    private static String pathForDocumentId(@Nullable String docId) {
        if (docId == null) {
            return null;
        }
        int colon = docId.indexOf(':');
        File externalRoot = Environment.getExternalStorageDirectory();
        if (colon < 0 || externalRoot == null) {
            return null;
        }
        String relative = docId.substring(colon + 1);
        return TextUtils.isEmpty(relative)
                ? externalRoot.getAbsolutePath()
                : externalRoot.getAbsolutePath() + "/" + relative;
    }

    /** Headroom left free beside a staged copy. */
    private static final long COPY_SPACE_MARGIN_BYTES = 64L * 1024 * 1024;
    /** A staged copy older than this outlived its task (a process kill
     *  skipped the task's own delete); no task reads one for this long. */
    private static final long STALE_COPY_MS = 24L * 60 * 60 * 1000;

    private static void sweepStaleCopies(@NonNull File scratchDir) {
        File[] files = scratchDir.listFiles();
        if (files == null) {
            return;
        }
        long cutoff = System.currentTimeMillis() - STALE_COPY_MS;
        for (File f : files) {
            if (f.isFile() && f.lastModified() < cutoff && !f.delete()) {
                Log.w(TAG, "sweepStaleCopies: could not delete " + f);
            }
        }
    }

    private static void closeQuietly(@NonNull ParcelFileDescriptor pfd) {
        try {
            pfd.close();
        } catch (IOException ignored) {
            // Nothing to do.
        }
    }

    /**
     * Map an absolute path under primary shared storage to a child document
     * URI of the persisted restore tree grant, or {@code null} when there is
     * no grant or the path isn't under it. The externalstorage provider maps a
     * tree doc id like {@code primary:Download/Firedown} to
     * {@code <externalStorageDir>/Download/Firedown}, so the child doc id is
     * the tree's own doc id plus the path tail relative to that directory.
     */
    @Nullable
    public static Uri safDocumentUri(@NonNull Context context, @Nullable String absPath) {
        if (TextUtils.isEmpty(absPath)) {
            return null;
        }
        Uri tree = DownloadBackupMirror.getRestoreTree(context);
        if (tree == null) {
            return null;
        }
        String treeDocId;
        try {
            treeDocId = DocumentsContract.getTreeDocumentId(tree);
        } catch (Exception e) {
            return null;
        }
        int colon = treeDocId.indexOf(':');
        if (colon < 0) {
            return null;
        }
        File externalRoot = Environment.getExternalStorageDirectory();
        if (externalRoot == null) {
            return null;
        }
        // The directory the tree grant denotes, e.g.
        // /storage/emulated/0/Download/Firedown for "primary:Download/Firedown".
        String treeRelative = treeDocId.substring(colon + 1);
        String rootPath = externalRoot.getAbsolutePath();
        String treeDir = TextUtils.isEmpty(treeRelative) ? rootPath : rootPath + "/" + treeRelative;
        String prefix = treeDir + "/";
        if (!absPath.startsWith(prefix)) {
            return null;
        }
        String tail = absPath.substring(prefix.length());
        String childDocId = treeDocId + "/" + tail;
        try {
            return DocumentsContract.buildDocumentUriUsingTree(tree, childDocId);
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * True if {@code absPath} lives under primary shared storage (e.g.
     * {@code /storage/emulated/0/...}). A file there that this install can't
     * delete with {@code File.delete()} is a foreign-owned restored file
     * (Android 11+ scoped storage) — removable only through a SAF tree WRITE
     * grant. App-private vault paths ({@code filesDir}) are never under this
     * root, so they never take the grant path.
     */
    public static boolean isSharedStoragePath(@Nullable String absPath) {
        if (TextUtils.isEmpty(absPath)) {
            return false;
        }
        File externalRoot = Environment.getExternalStorageDirectory();
        if (externalRoot == null) {
            return false;
        }
        return absPath.startsWith(externalRoot.getAbsolutePath() + "/");
    }

    /**
     * True ONLY when a download's file is VERIFIABLY gone: the path sits under
     * the persisted SAF restore grant but the document doesn't exist (the user
     * deleted it). Returns false when the file is present, when there's no
     * grant, or when the path isn't under the grant tree — i.e. whenever we
     * CANNOT prove the file is missing. A foreign file's absence is otherwise
     * untrustworthy (the File API can't see it without the grant — the same
     * caveat the MediaListenerWorker missing-file sweep is built around), so
     * "can't tell" must mean "keep it", never "drop it". Used by the mirror
     * import to avoid resurrecting a row whose file was already deleted.
     */
    public static boolean isRestoredFileMissing(@NonNull Context context, @Nullable String absPath) {
        if (TextUtils.isEmpty(absPath)) {
            return false;
        }
        if (new File(absPath).exists()) {
            return false; // owned and present
        }
        Uri saf = safDocumentUri(context, absPath);
        if (saf == null) {
            return false; // no grant / outside the tree → can't verify
        }
        // Probe existence by OPENING the document, NOT by querying its metadata.
        // ExternalStorageProvider.queryDocument builds a cursor row from the
        // doc-id PATH without confirming the file is on disk, so a deleted file
        // still returns a row (looks present); opening the document forces the
        // provider to touch the real file. A deleted file surfaces as a missing
        // file from the provider — but NOT always as a top-level
        // FileNotFoundException: ExternalStorageProvider verifies the tree-child
        // relationship first and rethrows the FileNotFoundException wrapped in an
        // IllegalArgumentException ("Failed to determine if X is child of Y:
        // java.io.FileNotFoundException: Missing file ..."). So we scan the whole
        // throwable chain/message for that missing-file signal (treat = gone) and
        // keep the row on any OTHER failure (conservative — never drop on a
        // transient/permission error).
        try (ParcelFileDescriptor pfd =
                     context.getContentResolver().openFileDescriptor(saf, "r")) {
            return pfd == null;
        } catch (Exception e) {
            if (indicatesMissingFile(e)) {
                return true; // the document is gone
            }
            if (BuildConfig.DEBUG) {
                Log.d(TAG, "isRestoredFileMissing: inconclusive for " + absPath, e);
            }
            return false;
        }
    }

    /**
     * True if a throwable (anywhere in its cause chain) reports that the backing
     * file is missing. ExternalStorageProvider raises a deleted file either as a
     * {@link FileNotFoundException} or, on the tree-child verification path, as an
     * {@code IllegalArgumentException} that embeds the {@code FileNotFoundException}
     * /{@code "Missing file"} text in its message. Those framework strings are
     * AOSP-internal English constants, so matching them is stable.
     */
    private static boolean indicatesMissingFile(@Nullable Throwable t) {
        for (Throwable c = t; c != null; c = c.getCause()) {
            if (c instanceof FileNotFoundException) {
                return true;
            }
            String message = c.getMessage();
            if (message != null
                    && (message.contains("FileNotFoundException")
                    || message.contains("Missing file"))) {
                return true;
            }
        }
        return false;
    }
}
