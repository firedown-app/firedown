package com.solarized.firedown.manager.tasks;


import android.util.Log;


import com.solarized.firedown.data.Download;
import com.solarized.firedown.data.RestoredFileAccess;
import com.solarized.firedown.data.TaskEvent;
import com.solarized.firedown.data.entity.DownloadEntity;
import com.solarized.firedown.data.repository.DownloadDataRepository;
import com.solarized.firedown.manager.ServiceActions;
import com.solarized.firedown.StoragePaths;
import com.solarized.firedown.utils.GalleryPublisher;

import org.apache.commons.io.FileUtils;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;

public class InSafeTask extends TaskRunnable {

    private static final String TAG = InSafeTask.class.getSimpleName();

    private final DownloadDataRepository mDownloadRepository;
    private final TaskManager mTaskManager;

    public InSafeTask(TaskManager taskManager, DownloadDataRepository downloadDataRepository) {
        super(taskManager);
        mTaskManager = taskManager;
        mDownloadRepository = downloadDataRepository;
    }


    @Override
    public void stoppableRun() {


        final byte[] buffer = new byte[BYTE_SIZE];

        final ArrayList<DownloadEntity> mQueueList = getQueueList();

        if(mQueueList == null || mQueueList.isEmpty()){
            Log.w(TAG, "Empty Queue");
            return;
        }

        StoragePaths.ensureSafePath(mTaskManager);

        long[] written = {0L};
        long totalLength = 0L;

        for(DownloadEntity entity :  mQueueList){
            totalLength += entity.getFileSize();
        }

        /* Counted as each file lands. The count used to read every entity's
         * status at the end, and a finished download arrives FINISHED, so
         * files a cancel or an error never reached were reported as moved. */
        int moved = 0;

        try{

            deliverMessage(new TaskEvent.Started(ServiceActions.ENCRYPTION));

            for(DownloadEntity entity : mQueueList){

                if (isStopped()) {
                    Log.d(TAG, "Interrupted");
                    return;
                }

                String fileName = entity.getFileName();
                String filePath = entity.getFilePath();
                File inFile = new File(filePath);
                File outFile = new File(StoragePaths.getSafePath(mTaskManager), fileName);

                outFile = ensureFilePath(outFile.getAbsolutePath());

                /* After a reinstall the app doesn't own a restored file in
                 * the public Download folder: reading or deleting it by path
                 * fails with EACCES, so both fall back to the restore grant
                 * (RestoredFileAccess). */
                InputStream source = RestoredFileAccess.openInputStream(mTaskManager, filePath);
                if (source == null) {
                    Log.w(TAG, "source not readable: " + fileName);
                    continue;
                }

                boolean copied;
                try {
                    copied = copyFile(source, outFile, buffer, written, totalLength);
                } catch (IOException e) {
                    // This file stays where it was; the rest still move.
                    Log.e(TAG, "copy failed: " + fileName, e);
                    continue;
                }

                if (!copied) {
                    Log.d(TAG, "Interrupted");
                    return;
                }

                /* The public copy goes BEFORE the row moves: by path, else
                 * through the grant. Decided by trying, not by canRead(): a
                 * restored file can be readable (READ_EXTERNAL_STORAGE on
                 * Android 11-12) yet not deletable. When neither removes it
                 * (a read-only grant, no grant), a "vault" file still sitting
                 * in the public folder is worse than one not moved, so undo
                 * the copy and leave this file where it was. */
                if (!deletePublicCopy(inFile)) {
                    Log.w(TAG, "public copy not deletable, not moved: " + fileName);
                    if (!outFile.delete()) {
                        Log.w(TAG, "could not delete the vault copy: " + outFile);
                    }
                    continue;
                }

                entity.setFileSize(outFile.length());
                entity.setFilePath(outFile.getAbsolutePath());
                entity.setFileSafe(true);
                entity.setFileStatus(Download.FINISHED);

                mDownloadRepository.addSync(entity);
                moved++;

                // Locked away: the gallery must forget the public copy at once,
                // not when the system next rescans on its own.
                GalleryPublisher.forget(mTaskManager, filePath);

            }

        }finally {
            deliverMessage(new TaskEvent.Finished(ServiceActions.ENCRYPTION, moved));
        }

    }



    /** Remove the source after its vault copy landed: by path, else through
     *  the restore grant. True once it is gone. */
    private boolean deletePublicCopy(File inFile) {
        try {
            FileUtils.delete(inFile);
            return true;
        } catch (IOException e) {
            Log.d(TAG, "delete by path failed: " + inFile, e);
        }
        return RestoredFileAccess.deleteViaGrant(mTaskManager, inFile.getAbsolutePath());
    }

}
