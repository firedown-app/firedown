package com.solarized.firedown;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import android.text.TextUtils;

import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import com.solarized.firedown.phone.LauncherActivity;
import com.solarized.firedown.phone.SettingsActivity;
import com.solarized.firedown.utils.BuildUtils;
import com.solarized.firedown.utils.NotificationID;

public class UpdateNotification {

    public static void showNotificationFailed(Context context){
        NotificationManagerCompat mNotificationManager = NotificationManagerCompat.from(context);
        // Opens the app like its icon: as it was left, closing no screen.
        Intent intent = LauncherActivity.openAppIntent(context);
        PendingIntent contentIntent = PendingIntent.getActivity(context, NotificationID.APK_UPDATE_FAILED_INSTALL,
                intent, BuildUtils.hasAndroidS() ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT : PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder mBuilder = new NotificationCompat.Builder(context, App.UPDATES_NOTIFICATION_ID);
        mBuilder.setSmallIcon(R.drawable.ic_firedown_notification);
        mBuilder.setOnlyAlertOnce(true);
        mBuilder.setAutoCancel(true);
        mBuilder.setWhen(System.currentTimeMillis());
        mBuilder.setContentTitle(context.getText(R.string.update_failed_general_title));
        mBuilder.setContentText(context.getText(R.string.update_failed_general_body));
        mBuilder.setContentIntent(contentIntent);
        mBuilder.setOngoing(false);
        if (ActivityCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        mNotificationManager.cancel(NotificationID.APK_UPDATE_PROMPT_INSTALL);
        mNotificationManager.notify(NotificationID.APK_UPDATE_FAILED_INSTALL, mBuilder.build());
    }

    public static void showNotificationSuccess(Context context, String updateName){
        String contentTitle = context.getString(R.string.update_auto_update_success_title);
        String contentText = TextUtils.isEmpty(updateName) ? context.getString(R.string.update_auto_update_success_default_body) :
                context.getString(R.string.update_auto_update_success_body, updateName);
        NotificationManagerCompat mNotificationManager = NotificationManagerCompat.from(context);
        // Opens the app like its icon: as it was left, closing no screen.
        Intent intent = LauncherActivity.openAppIntent(context);
        PendingIntent contentIntent = PendingIntent.getActivity(context, NotificationID.APK_UPDATE_SUCCESSFUL_INSTALL,
                intent, BuildUtils.hasAndroidS() ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT : PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder mBuilder = new NotificationCompat.Builder(context, App.UPDATES_NOTIFICATION_ID);
        mBuilder.setSmallIcon(R.drawable.ic_firedown_notification);
        mBuilder.setOnlyAlertOnce(true);
        mBuilder.setAutoCancel(true);
        mBuilder.setWhen(System.currentTimeMillis());
        mBuilder.setContentTitle(contentTitle);
        mBuilder.setContentText(contentText);
        mBuilder.setContentIntent(contentIntent);
        mBuilder.setOngoing(false);
        if (ActivityCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        mNotificationManager.cancel(NotificationID.APK_UPDATE_PROMPT_INSTALL);
        mNotificationManager.notify(NotificationID.APK_UPDATE_SUCCESSFUL_INSTALL, mBuilder.build());
    }


    /**
     * The install the user started from the "Tap to update" notification, shown
     * on that same notification (same id), so nothing new stacks in the shade
     * and the failed / updated notifications replace it. {@code percent} is the
     * copy into Android's installer; -1 once Android has it ("Installing…").
     * Silent and ongoing; posted at most twice a second by the caller.
     */
    public static void showInstallProgress(Context context, int percent) {
        if (ActivityCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        NotificationManagerCompat.from(context).notify(NotificationID.APK_UPDATE_PROMPT_INSTALL,
                buildInstallProgress(context, percent));
    }

    /**
     * The progress notification itself, also the foreground notice of
     * {@link UpdateInstallWorker} where the system needs one (same id, so the
     * progress posts replace it).
     */
    public static Notification buildInstallProgress(Context context, int percent) {
        boolean installing = percent < 0;
        NotificationCompat.Builder mBuilder = new NotificationCompat.Builder(context, App.UPDATES_NOTIFICATION_ID);
        mBuilder.setSmallIcon(R.drawable.ic_firedown_notification);
        mBuilder.setOnlyAlertOnce(true);
        mBuilder.setSilent(true);
        mBuilder.setOngoing(true);
        mBuilder.setAutoCancel(false);
        mBuilder.setShowWhen(false);
        mBuilder.setCategory(NotificationCompat.CATEGORY_PROGRESS);
        mBuilder.setContentTitle(context.getText(R.string.update_prompt_install_title));
        mBuilder.setContentText(context.getText(installing
                ? R.string.update_install_installing : R.string.update_install_preparing));
        mBuilder.setProgress(100, installing ? 0 : percent, installing);
        return mBuilder.build();
    }

    /**
     * Android needs the user to confirm the update (any update before Android
     * 12; from 12 on, while Firedown may not "Install unknown apps") and
     * Firedown, in the background, could not open that dialog: a notification
     * whose tap opens it. Removed by the install's outcome. Rare since "Tap to
     * update" opens the sheet whenever the dialog is expected; this is the
     * fallback when that guess was wrong or the app left the front mid-copy.
     */
    public static void showConfirmInstall(Context context, Intent confirmationIntent) {
        if (ActivityCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        Intent intent = new Intent(confirmationIntent);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent contentIntent = PendingIntent.getActivity(context,
                NotificationID.APK_UPDATE_CONFIRM_INSTALL, intent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        // Its own words, not "Tap to update" again: this is the step after
        // that tap, and the same text read as a tap that did nothing.
        CharSequence body = context.getText(R.string.update_confirm_install_body);
        NotificationCompat.Builder mBuilder = new NotificationCompat.Builder(context, App.UPDATES_NOTIFICATION_ID);
        mBuilder.setSmallIcon(R.drawable.ic_firedown_notification);
        mBuilder.setOnlyAlertOnce(true);
        mBuilder.setAutoCancel(true);
        mBuilder.setWhen(System.currentTimeMillis());
        mBuilder.setContentTitle(context.getText(R.string.update_prompt_install_title));
        mBuilder.setContentText(body);
        mBuilder.setContentIntent(contentIntent);
        mBuilder.setOngoing(false);
        NotificationManagerCompat.from(context).notify(NotificationID.APK_UPDATE_CONFIRM_INSTALL, mBuilder.build());
    }

    /** The install has an outcome: the confirmation has nothing left to open. */
    public static void cancelConfirmInstall(Context context) {
        NotificationManagerCompat.from(context).cancel(NotificationID.APK_UPDATE_CONFIRM_INSTALL);
    }

    /** Android's confirmation is waiting in the shade (see {@link #showConfirmInstall}). */
    public static boolean isConfirmInstallShowing(Context context) {
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) {
            return false;
        }
        try {
            for (StatusBarNotification n : nm.getActiveNotifications()) {
                if (n.getId() == NotificationID.APK_UPDATE_CONFIRM_INSTALL) {
                    return true;
                }
            }
        } catch (RuntimeException e) {
            return false;
        }
        return false;
    }

    /** Android answered (or never did): the progress has nothing left to say. */
    public static void cancelInstallProgress(Context context) {
        NotificationManagerCompat.from(context).cancel(NotificationID.APK_UPDATE_PROMPT_INSTALL);
    }

    /** Firedown may install apps ("Install unknown apps"); false when unknown. */
    private static boolean canRequestInstalls(Context context) {
        try {
            return context.getPackageManager().canRequestPackageInstalls();
        } catch (RuntimeException e) {
            return false;
        }
    }

    /**
     * "Tap to update": the verified update is ready. A silent update installs
     * from the tap; one Android will confirm opens the update sheet
     * ({@link UpdateInstallPolicy#confirmationExpected}).
     */
    public static void showInstallPrompt(Context context, String versionName) {
        NotificationManagerCompat mNotificationManager = NotificationManagerCompat.from(context);

        PendingIntent contentIntent;
        if (UpdateInstallPolicy.confirmationExpected(Build.VERSION.SDK_INT, canRequestInstalls(context))) {
            // Android will ask the user to confirm, and a dialog asked for
            // from the background cannot open (Android 10+): it became a
            // second notification with this one's words, so the tap seemed to
            // do nothing. The tap opens the update sheet instead; its Update
            // button installs with the app in front, so the dialog opens.
            contentIntent = PendingIntent.getActivity(
                    context,
                    NotificationID.APK_UPDATE_PROMPT_INSTALL,
                    SettingsActivity.openUpdateIntent(context),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        } else {
            // A silent update: the receiver installs without opening the app.
            Intent intent = new Intent(context, UpdateInstallReceiver.class);
            intent.setAction(UpdateInstallReceiver.ACTION_INSTALL_UPDATE);
            intent.putExtra(Keys.UPDATE_NAME, versionName);

            // FLAG_IMMUTABLE is safe here — all extras are set at creation time.
            // Only the PackageInstaller session callback PendingIntent needs
            // FLAG_MUTABLE (system writes EXTRA_STATUS into it).
            contentIntent = PendingIntent.getBroadcast(
                    context,
                    NotificationID.APK_UPDATE_PROMPT_INSTALL,
                    intent,
                    BuildUtils.hasAndroidS()
                            ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
                            : PendingIntent.FLAG_UPDATE_CURRENT
            );
        }

        NotificationCompat.Builder mBuilder = new NotificationCompat.Builder(context, App.UPDATES_NOTIFICATION_ID);
        mBuilder.setSmallIcon(R.drawable.ic_firedown_notification);
        mBuilder.setOnlyAlertOnce(true);
        mBuilder.setAutoCancel(true);
        mBuilder.setWhen(System.currentTimeMillis());
        mBuilder.setContentTitle(context.getText(R.string.update_prompt_install_title));
        // Show the version when we have it, generic text otherwise.
        CharSequence body = TextUtils.isEmpty(versionName)
                ? context.getText(R.string.update_prompt_install_body)
                : context.getString(R.string.update_prompt_install_body_versioned, versionName);
        mBuilder.setContentText(body);
        mBuilder.setContentIntent(contentIntent);
        mBuilder.setOngoing(false);
        if (ActivityCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        mNotificationManager.cancel(NotificationID.APK_UPDATE_FAILED_INSTALL);
        mNotificationManager.notify(NotificationID.APK_UPDATE_PROMPT_INSTALL, mBuilder.build());
    }

}