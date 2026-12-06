package com.solarized.firedown;

import androidx.annotation.Nullable;

import java.util.List;

/**
 * Decisions of the install path that need no phone. Pure Java, so they run in
 * a plain JVM test ({@code UpdateInstallPolicyTest}, in the update harness).
 */
public final class UpdateInstallPolicy {

    private UpdateInstallPolicy() {}

    /** Android 12: the first release where an app can update itself silently. */
    static final int SDK_SILENT_SELF_UPDATE = 31;

    /**
     * Whether Android will show its own "Do you want to update this app?"
     * dialog for the update. Before Android 12 it always does. From Android
     * 12 the installer asks for a silent update
     * ({@code USER_ACTION_NOT_REQUIRED}), which Android grants an app updating
     * itself only once the user has let it "Install unknown apps"
     * ({@code canRequestPackageInstalls}); the first self-update of an install
     * another app put on the phone, or one where that permission was taken
     * back, still shows the dialog.
     *
     * <p>Read when the "Tap to update" notification is posted: when the
     * dialog is coming, the tap opens the app (the update sheet) instead of
     * installing from the background, because a dialog Android cannot open
     * from the background turned into a second notification that looked
     * exactly like the first one, so the tap seemed to do nothing. A wrong
     * guess the other way still works: the dialog's notification follows.
     */
    public static boolean confirmationExpected(int sdkInt, boolean canRequestInstalls) {
        return sdkInt < SDK_SILENT_SELF_UPDATE || !canRequestInstalls;
    }

    /**
     * The installer sessions an install abandoned before creating its own,
     * as stored (comma-separated ids). Abandoning a committed session makes
     * Android answer it with {@code STATUS_FAILURE_ABORTED}, a broadcast that
     * arrives while the new install runs; {@link #isAbandoned} tells the
     * receiver to ignore it instead of reporting "Update failed".
     */
    public static String encodeSessions(@Nullable List<Integer> sessionIds) {
        if (sessionIds == null || sessionIds.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (Integer id : sessionIds) {
            if (id == null) {
                continue;
            }
            if (sb.length() > 0) {
                sb.append(',');
            }
            sb.append(id.intValue());
        }
        return sb.toString();
    }

    /** {@code sessionId} is one the current install abandoned ({@link #encodeSessions}). */
    public static boolean isAbandoned(@Nullable String encoded, int sessionId) {
        if (encoded == null || encoded.isEmpty() || sessionId < 0) {
            return false;
        }
        for (String part : encoded.split(",")) {
            try {
                if (Integer.parseInt(part.trim()) == sessionId) {
                    return true;
                }
            } catch (NumberFormatException ignored) {
                // An unreadable entry names no session.
            }
        }
        return false;
    }
}
