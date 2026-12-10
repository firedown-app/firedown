package com.solarized.firedown.manager.tasks;

import android.util.Log;

import com.solarized.firedown.data.Download;
import com.solarized.firedown.data.RestoredFileAccess;
import com.solarized.firedown.data.TaskEvent;
import com.solarized.firedown.data.entity.DownloadEntity;
import com.solarized.firedown.data.repository.DownloadDataRepository;
import com.solarized.firedown.ffmpegutils.FFmpegEncoder;
import com.solarized.firedown.ffmpegutils.FFmpegListener;
import com.solarized.firedown.manager.ServiceActions;
import com.solarized.firedown.utils.FileUriHelper;
import com.solarized.firedown.StoragePaths;
import com.solarized.firedown.utils.GalleryPublisher;
import com.solarized.firedown.utils.Utils;

import java.io.File;
import java.util.ArrayList;
import java.util.UUID;


public class AudioEncodeTask extends TaskRunnable implements FFmpegListener {

    private static final String TAG = AudioEncodeTask.class.getSimpleName();

    /* Built on the worker, interrupted from the main thread. */

    private volatile FFmpegEncoder mFFmpegEncoder;

    private final DownloadDataRepository mDownloadRepository;
    private final TaskManager mTaskManager;


    public AudioEncodeTask(TaskManager taskManager, DownloadDataRepository downloadDataRepository) {
        super(taskManager);
        mTaskManager = taskManager;
        mDownloadRepository = downloadDataRepository;
    }

    @Override
    public void stoppableRun() {

        final ArrayList<DownloadEntity> mQueueList = getQueueList();

        File outFile = null;

        /* A private copy of the source when this install can't read it by
         * path; deleted when the task ends. */
        File stagedCopy = null;

        DownloadEntity mDownloadEntity = null;

        if(mQueueList == null || mQueueList.isEmpty()){
            Log.w(TAG, "Empty Queue");
            return;
        }

        try {

            deliverMessage(new TaskEvent.Started(ServiceActions.AUDIO_ENCODE));

            StoragePaths.ensureDownloadPath(mTaskManager);

            mDownloadEntity = mQueueList.get(0);

            String filePath = mDownloadEntity.getFilePath();

            if (Thread.interrupted() || isStopped()) {
                Log.d(TAG, "Interrupted");
                mDownloadEntity.setFileStatus(Download.ERROR);
                return;
            }

            //get content address

            Log.d(TAG, "start FFmpeg download");

            mDownloadEntity.setFileStatus(Download.PROGRESS);

            mDownloadEntity.setId(UUID.randomUUID().hashCode());

            mDownloadEntity.setFileDate(System.currentTimeMillis());

            mDownloadEntity.setFileMimeType(FileUriHelper.AUDIO_AAC);

            mFFmpegEncoder = new FFmpegEncoder();

            mFFmpegEncoder.addListener(this);

            outFile = ensureFilePath(Utils.changeExtension(filePath, "aac"));

            mDownloadEntity.setFilePath(outFile.getAbsolutePath());

            mDownloadEntity.setFileImg(null);

            mDownloadEntity.setFileName(outFile.getName());

            /* stop() sets the flag, then interrupts the native object if it
             * exists. A cancel that landed while it was being built found
             * none and interrupted nothing, so look at the flag again now
             * that it is set, before the long native run. */
            if (isStopped()) {
                Log.d(TAG, "Stopped before start");
                mDownloadEntity.setFileStatus(Download.ERROR);
                return;
            }

            /* After a reinstall the app doesn't own a restored file in the
             * public Download folder, so opening its path fails with EACCES.
             * The native encoder takes only a path, so read the file through
             * the restore grant into a private copy (RestoredFileAccess). An
             * own or readable file is used as is. */
            String inputPath = RestoredFileAccess.readablePath(mTaskManager, filePath,
                    new File(mTaskManager.getCacheDir(), "audio-input"), this::isStopped);
            if (inputPath == null) {
                Log.w(TAG, "Source not readable: " + filePath);
                mDownloadEntity.setFileStatus(Download.ERROR);
                return;
            }
            if (!inputPath.equals(filePath)) {
                stagedCopy = new File(inputPath);
            }

            if (isStopped()) {
                Log.d(TAG, "Stopped while staging the source");
                mDownloadEntity.setFileStatus(Download.ERROR);
                return;
            }

            if ((mFFmpegEncoder.start(null, null, inputPath, outFile.getAbsolutePath(), FFmpegEncoder.UNKNOWN_STREAM, FFmpegEncoder.UNKNOWN_STREAM)) < 0) {
                Log.d(TAG, "FFmpegDownloader start error");
                mDownloadEntity.setFileStatus(Download.ERROR);
                return;
            }

            if (Thread.currentThread().isInterrupted() || isStopped()) {
                Log.d(TAG, "Thread interrupted");
                mDownloadEntity.setFileStatus(Download.ERROR);
                return;
            }

            mDownloadEntity.setFileSize(outFile.length());

            mDownloadEntity.setFileStatus(Download.FINISHED);

            mDownloadRepository.addSync(mDownloadEntity);
            GalleryPublisher.publishIfEnabled(mTaskManager, mDownloadEntity.getFilePath(), mDownloadEntity.getFileMimeType());

            // Pass the extracted audio through so the UI can offer a "View"
            // that opens it regardless of the active downloads filter.
            deliverMessage(new TaskEvent.Finished(ServiceActions.AUDIO_ENCODE, mDownloadEntity));

        } catch (IllegalArgumentException e) {
            Log.e(TAG, "IOException ", e);
            if(mDownloadEntity != null)
                mDownloadEntity.setFileStatus(Download.ERROR);
        } finally {
            int status = mDownloadEntity != null ? mDownloadEntity.getFileStatus() : Download.ERROR;
            if(status != Download.FINISHED){
                if (outFile != null)
                    outFile.delete();
                deliverMessage(new TaskEvent.Finished(isStopped() ? ServiceActions.CANCEL_AUDIO_ENCODE : ServiceActions.ERROR_AUDIO_ENCODE, null));
            }
            if (mFFmpegEncoder != null) {
                mFFmpegEncoder.stop();
                mFFmpegEncoder.free();
            }
            if (stagedCopy != null && !stagedCopy.delete()) {
                Log.w(TAG, "Staged source copy not deleted: " + stagedCopy);
            }
            Log.d(TAG, "Finished");
        }


    }

    @Override
    public void stop() {
        super.stop();
        Log.d(TAG, "FFmpegRunnable STOP");
        /* Null until the task builds the encoder: a Cancel before that, or
         * the stop() that run() makes after an early return, used to throw
         * here (on the main thread or the worker) and end the process. */
        FFmpegEncoder encoder = mFFmpegEncoder;
        if (encoder != null) {
            encoder.interrupt();
        }
    }


    @Override
    public void onProgress(long downloadedLength, long totalLength) {
        publishProgress(downloadedLength, totalLength);
    }

    @Override
    public void onStarted() {

    }

    @Override
    public void onFinished() {

    }

}
