package com.solarized.firedown.settings;

import android.content.SharedPreferences;
import android.os.Bundle;

import androidx.annotation.Nullable;
import androidx.preference.Preference;
import androidx.preference.PreferenceGroup;
import androidx.preference.TwoStatePreference;
import com.solarized.firedown.Preferences;
import com.solarized.firedown.R;


public class QuitFragment extends BasePreferenceFragment implements SharedPreferences.OnSharedPreferenceChangeListener {


    @Override
    public void onCreatePreferences(Bundle savedInstanceState, String rootKey) {
        super.onCreatePreferences(savedInstanceState, rootKey);

        setPreferencesFromResource(R.xml.settings_quit, rootKey);

        Preference preference = getPreferenceScreen();

        boolean enabled = mSharedPreferences.getBoolean(Preferences.SETTINGS_QUIT_PREF, false);

        if(enabled) {
            if (preference instanceof PreferenceGroup group) {
                for (int i = 0; i < group.getPreferenceCount(); i++) {
                    Preference groupPreference = group.getPreference(i);
                    if (isWhatToDelete(groupPreference)) {
                        groupPreference.setEnabled(true);
                    }
                }
            }
        }

        tintIcons();


    }

    @Override
    public void onResume() {
        super.onResume();
        SharedPreferences sharedPreferences = mSharedPreferences;
        if(sharedPreferences != null)
            sharedPreferences.registerOnSharedPreferenceChangeListener(this);
    }

    @Override
    public void onPause() {
        super.onPause();
        SharedPreferences sharedPreferences = mSharedPreferences;
        if(sharedPreferences != null)
            sharedPreferences.unregisterOnSharedPreferenceChangeListener(this);
    }





    @Override
    public void onSharedPreferenceChanged(SharedPreferences sharedPreferences, @Nullable String key) {
        if(Preferences.SETTINGS_QUIT_PREF.equals(key)){
            boolean value = sharedPreferences.getBoolean(key, false);

            Preference preference = getPreferenceScreen();

            if (preference instanceof PreferenceGroup group) {
                for (int i = 0; i < group.getPreferenceCount(); i++) {
                    Preference groupPreference = group.getPreference(i);
                    if (isWhatToDelete(groupPreference)) {
                        groupPreference.setEnabled(value);
                        ((TwoStatePreference) groupPreference).setChecked(value);
                    }
                }
            }

        }
    }

    /**
     * One of the rows naming what to delete on quit. They are switches like
     * the master "Quit" row above them, so tell them apart by key: the master
     * switch must never be disabled or set by its own change.
     */
    private static boolean isWhatToDelete(Preference preference) {
        return preference instanceof TwoStatePreference
                && !Preferences.SETTINGS_QUIT_PREF.equals(preference.getKey());
    }
}
