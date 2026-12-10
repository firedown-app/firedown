package com.solarized.firedown.phone.dialogs;

import android.annotation.SuppressLint;
import android.app.Dialog;
import android.content.res.Resources;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputFilter;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.LayoutInflater;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AlertDialog;
import androidx.lifecycle.ViewModelProvider;

import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.solarized.firedown.R;
import com.solarized.firedown.data.RestoredFileAccess;
import com.solarized.firedown.data.entity.DownloadEntity;
import com.solarized.firedown.data.models.DownloadsViewModel;
import com.solarized.firedown.ui.FocusEditText;
import com.solarized.firedown.utils.FileUriHelper;
import com.solarized.firedown.utils.FragmentArgs;
import com.solarized.firedown.Keys;
import com.solarized.firedown.StoragePaths;
import com.solarized.firedown.utils.GalleryPublisher;

import org.apache.commons.io.FilenameUtils;

import java.io.File;
import com.google.android.material.snackbar.Snackbar;
import java.io.IOException;

public class RenameFileDialog extends BaseDialogFragment implements TextWatcher {

    private static final String TAG = RenameFileDialog.class.getName();

    private DownloadsViewModel mDownloadsViewModel;

    private String mFilename;

    private FocusEditText mEditText;

    private View mInfoText;

    private DownloadEntity mDownloadEntity;

    private File[] mFileList;

    @Override
    public void onResume() {
        super.onResume();
        if (getDialog() != null && getDialog().getWindow() != null) {
            Window window = getDialog().getWindow();
            Resources resources = getResources();
            int width = Math.min((int)(resources.getDisplayMetrics().widthPixels*0.90), resources.getDimensionPixelOffset(R.dimen.max_dialog_width));
            window.setLayout(width, WindowManager.LayoutParams.WRAP_CONTENT);
        }
    }



    @Override
    public void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        DownloadEntity downloadEntity = FragmentArgs.parcelable(this, Keys.ITEM_ID, DownloadEntity.class);

        mDownloadsViewModel = new ViewModelProvider(this).get(DownloadsViewModel.class);

        if (downloadEntity == null) {
            // Args lost on restore — onCreateDialog dismisses on first show.
            return;
        }

        mDownloadEntity = new DownloadEntity(downloadEntity);

        File file = new File(mDownloadEntity.getFilePath());

        File parent = file.getParentFile();

        mFileList = parent != null && parent.exists() && parent.isDirectory() ? parent.listFiles() : null;

        mFilename = mDownloadEntity.getFileName();
    }



    @NonNull
    @Override
    public Dialog onCreateDialog(@Nullable Bundle savedInstanceState) {

        if (mDownloadEntity == null) {
            Dialog dialog = new Dialog(requireContext());
            dialog.setOnShowListener(d -> dismissAllowingStateLoss());
            return dialog;
        }

        int themeResId = mIsIncognito
                ? R.style.Theme_FireDown_VaultDialogTheme
                : getTheme(); // or just use the default

        LayoutInflater inflater = getLayoutInflater();

        @SuppressLint("InflateParams") View v = inflater.inflate(R.layout.fragment_dialog_reame_file, null);

        mEditText = v.findViewById(R.id.edit_text);

        mInfoText = v.findViewById(R.id.info_text);

        mEditText.setFilters(new InputFilter[]{FileUriHelper.filenameInputFilter()});

        mEditText.addTextChangedListener(this);

        mEditText.setText(mFilename);

        // Select the basename of the text ACTUALLY IN THE FIELD, not of
        // mFilename: the filename InputFilter above can strip characters
        // during setText, so a range computed from the unfiltered string can
        // end past the field's length (the SaveFileDialog 1.1.90 crash) — or
        // silently select the wrong span when stripped characters sit before
        // the extension. Deriving the range from the field's own text keeps
        // it valid by construction.
        String actual = mEditText.getText().toString();
        mEditText.setSelection(0, FilenameUtils.removeExtension(actual).length());

        mEditText.focusAndShowKeyboard();

        return new MaterialAlertDialogBuilder(requireContext(), themeResId)
                .setTitle(getString(R.string.rename_file))
                .setView(v)
                .setPositiveButton(getString(R.string.rename), (dialog, which) -> {
                    String filename =  mEditText.getText() != null ? mEditText.getText().toString() : null;
                    if (TextUtils.isEmpty(filename)) {
                        return;
                    }
                    String filePath = mDownloadEntity.getFilePath();
                    File file = new File(filePath);
                    filename =  FileUriHelper.sanitizeFileName(filename);
                    // Renamed IN PLACE: the folder the file is in, not the
                    // download folder — a vault file renamed used to move into
                    // public storage, a file on the SD card onto the phone.
                    File folder = file.getParentFile();
                    if (folder == null) {
                        folder = new File(StoragePaths.getDownloadPath(mActivity));
                    }
                    File fileDest = new File(folder, filename);
                    if (fileDest.getName().equals(file.getName())) {
                        // Unchanged: nothing to do. (Through the grant the
                        // provider would make the name unique against the
                        // file itself and rename it to "name (1)".)
                        mNavController.popBackStack();
                        return;
                    }
                    if (fileDest.exists() && !sameFile(file, fileDest)) {
                        // rename(2) replaces its target: another download's
                        // file would be destroyed and two rows share one file.
                        Snackbar.make(mActivity.getSnackAnchorView(), R.string.error_file_exists,
                                Snackbar.LENGTH_LONG).show();
                        mNavController.popBackStack();
                        return;
                    }
                    File renamed = null;
                    if (file.renameTo(fileDest)) {
                        renamed = fileDest;
                    } else if (RestoredFileAccess.isSharedStoragePath(filePath)
                            && !fileDest.getName().equalsIgnoreCase(file.getName())) {
                        // A restored file this install doesn't own (after a
                        // reinstall) can't be renamed by path, even when it
                        // is readable: rename it through the restore grant
                        // (RestoredFileAccess). The provider may adjust the
                        // name (FAT-safe, unique in the folder), so take the
                        // path it reports. Not for a case-only change: shared
                        // storage ignores case, so the provider would see the
                        // file's own name as taken and add " (1)".
                        String newPath = RestoredFileAccess.renameViaGrant(
                                mActivity, filePath, fileDest.getName());
                        if (newPath != null) {
                            renamed = new File(newPath);
                        }
                    }
                    if (renamed != null) {
                        GalleryPublisher.forget(mActivity, filePath);
                        if (filePath.equals(mDownloadEntity.getFileImg())) {
                            mDownloadEntity.setFileImg(renamed.getPath());
                        }
                        String ext = FilenameUtils.getExtension(renamed.getName());
                        if(!TextUtils.isEmpty(ext))
                            mDownloadEntity.setFileMimeType(FileUriHelper.getMimeTypeFromFile(renamed.getName()));
                        mDownloadEntity.setFilePath(renamed.getPath());
                        mDownloadEntity.setFileName(renamed.getName());
                        mDownloadsViewModel.addDownload(mDownloadEntity);
                        if (!mDownloadEntity.isFileSafe()) {
                            GalleryPublisher.publishIfEnabled(mActivity, renamed.getPath(),
                                    mDownloadEntity.getFileMimeType());
                        }
                    }
                    mNavController.popBackStack();
                } )
                .setNegativeButton(getString(R.string.cancel), (dialog, which) -> {
                    mNavController.popBackStack();
                } )
                .create();
    }





    /** The same file under two spellings (a case-only rename on a case-folding volume). */
    private static boolean sameFile(File a, File b) {
        try {
            return a.getCanonicalPath().equals(b.getCanonicalPath());
        } catch (IOException e) {
            return false;
        }
    }

    @Override
    public void beforeTextChanged(CharSequence s, int start, int count, int after) {

    }

    @Override
    public void onTextChanged(CharSequence s, int start, int before, int count) {
        boolean present = false;
        if(mFileList != null){
            for(File file : mFileList){
                String name = file.getName();
                if((!TextUtils.isEmpty(mFilename) && !mFilename.contentEquals(s)) && name.contentEquals(s)){
                    present = true;
                    break;
                }
            }
        }
        AlertDialog dialog = (AlertDialog) getDialog();
        if(dialog != null) dialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(!present);
        mInfoText.setVisibility(present ? View.VISIBLE : View.INVISIBLE);
    }

    @Override
    public void afterTextChanged(Editable s) {

    }


    @Override
    public void onDestroyView() {
        super.onDestroyView();
        if(mEditText != null) mEditText.removeTextChangedListener(this);
        mEditText = null;
        mInfoText = null;
    }
}
