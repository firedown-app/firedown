package com.solarized.firedown.ui.adapters;

import android.app.Activity;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.Log;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.annotation.PluralsRes;
import androidx.appcompat.widget.AppCompatImageButton;
import androidx.appcompat.widget.AppCompatImageView;
import androidx.core.content.ContextCompat;
import androidx.recyclerview.widget.DiffUtil;
import androidx.recyclerview.widget.RecyclerView;

import com.bumptech.glide.Glide;
import com.bumptech.glide.load.engine.DiskCacheStrategy;
import com.bumptech.glide.load.resource.bitmap.RoundedCorners;
import com.bumptech.glide.request.RequestOptions;
import com.bumptech.glide.signature.ObjectKey;
import com.google.android.material.card.MaterialCardView;
import com.google.android.material.color.MaterialColors;
import com.solarized.firedown.GlideHelper;
import com.solarized.firedown.R;
import com.solarized.firedown.utils.SelectionStyling;
import com.solarized.firedown.data.TabThumbnailStore;
import com.solarized.firedown.data.entity.GeckoStateEntity;
import com.solarized.firedown.ui.IncognitoColors;
import com.solarized.firedown.ui.OnItemClickListener;
import com.solarized.firedown.ui.diffs.GeckoStateDiffCallback;
import com.solarized.firedown.utils.Utils;

import java.util.Collections;
import java.util.List;
import java.util.Set;


public class BrowserTabsAdapter extends GridListBaseAdapter<GeckoStateEntity, RecyclerView.ViewHolder> {

    private static final String TAG = BrowserTabsAdapter.class.getSimpleName();

    /**
     * Reserved view type for the archive banner. Picked far above the
     * grid/list values inherited from {@link GridListBaseAdapter} so
     * there's no chance of collision if more tab view types are added
     * later.
     */
    public static final int TYPE_BANNER = 1_000;

    /** Per-adapter banner state. There is at most one banner row, always at
     *  adapter position 0 when {@link #mBannerVisible} is true. */
    public interface OnBannerActionListener {
        void onViewArchive();
        void onDismiss();
    }

    private final OnItemClickListener mOnItemClickListener;
    private final Context mContext;
    private final int mColorNormal;
    private final int mColorIncognitoNormal;
    private final int mColorSelected;
    private final int mSelectedStrokePx;
    private final RoundedCorners mRoundedCorners;
    private final RequestOptions mRequestOptions;
    private final TabThumbnailStore mThumbnails;
    /** Set of session IDs that currently have active media playback. */
    private Set<Integer> mMediaSessionIds = Collections.emptySet();

    private boolean mBannerVisible = false;
    private int mBannerCount = 0;
    @PluralsRes private int mBannerTitleResId = R.plurals.archive_banner_title;
    @Nullable private OnBannerActionListener mBannerListener;


    public BrowserTabsAdapter(Context context, @NonNull DiffUtil.ItemCallback<GeckoStateEntity> diffCallback,
                              OnItemClickListener onItemClickListener, boolean enableGrid,
                              TabThumbnailStore thumbnails) {
        super(diffCallback);
        mContext = context;
        mThumbnails = thumbnails;
        mList = enableGrid;
        mOnItemClickListener = onItemClickListener;
        mColorIncognitoNormal = IncognitoColors.getSurfaceContainerHigh(mContext, true);
        // Flat cards on a tinted tone (surfaceContainerHigh, the incognito
        // twin above): the raised, shadowed cards were the last elevated
        // surface in the app, and a flat card needs the tint to read as one.
        mColorNormal = MaterialColors.getColor(mContext,
                com.google.android.material.R.attr.colorSurfaceContainerHigh, 0);
        // The active tab's stroke is selection chrome — the same brandInk every
        // list's check and stroke use (SelectionStyling), so the light theme
        // gets the deeper coral that clears the 3:1 line floor on its page.
        // Resolved off the NON-incognito context deliberately: the incognito
        // grid keeps the coral border it has today (the purple palette has
        // no better accent for it), and the wash below composes over each
        // mode's own resting tone either way.
        mColorSelected = SelectionStyling.selectionInk(mContext);
        // Active-tab chrome = the coral STROKE alone. The old full
        // primaryContainer fill made the current tab the loudest object on
        // screen; a faint wash replaced it, and went too once the cards were
        // flat and tinted: on the tinted header it only muddied the tone, and
        // the stroke already says "you are here".
        mSelectedStrokePx = Math.round(2f * mContext.getResources().getDisplayMetrics().density);
        int mRoundedPixels = mContext.getResources().getDimensionPixelOffset(R.dimen.icon_rounded);
        mRoundedCorners = new RoundedCorners(mRoundedPixels);
        mRequestOptions = RequestOptions.bitmapTransform(mRoundedCorners);


    }

    // ── Banner API ───────────────────────────────────────────────────

    /**
     * Show (or refresh) the archive banner at adapter position 0.
     * Listener stays attached across {@link #showBanner} re-calls; pass
     * null to keep the existing listener.
     */
    public void showBanner(int count, @PluralsRes int titleResId,
                           @Nullable OnBannerActionListener listener) {
        if (count <= 0) return;
        if (listener != null) mBannerListener = listener;
        boolean wasVisible = mBannerVisible;
        mBannerCount = count;
        mBannerTitleResId = titleResId;
        mBannerVisible = true;
        if (wasVisible) {
            notifyItemChanged(0);
        } else {
            // Inserting at 0 shifts every diffed row down by one; the
            // OffsetListUpdateCallback installed in GridListBaseAdapter
            // makes subsequent AsyncListDiffer events line up with the
            // shifted positions automatically.
            notifyItemInserted(0);
        }
    }

    public void dismissBanner() {
        if (!mBannerVisible) return;
        mBannerVisible = false;
        mBannerCount = 0;
        notifyItemRemoved(0);
    }

    /**
     * Set banner state without dispatching any notify event. Used by
     * the fragment's first-snapshot application path so the adapter
     * carries the banner row from the moment it's attached to the
     * RecyclerView — the first layout pass sees the banner via
     * {@link #getItemCount} / {@link #getItemViewType} and lays it out
     * together with the tabs in a single pass. After the adapter is
     * attached use {@link #showBanner} / {@link #dismissBanner} which
     * dispatch proper {@code notifyItem*} events.
     */
    public void setBannerSilently(boolean visible, int count,
                                  @PluralsRes int titleResId,
                                  @Nullable OnBannerActionListener listener) {
        mBannerVisible = visible && count > 0;
        mBannerCount = mBannerVisible ? count : 0;
        if (mBannerVisible) mBannerTitleResId = titleResId;
        if (listener != null) mBannerListener = listener;
    }

    public boolean isBannerVisible() {
        return mBannerVisible;
    }

    @Override
    public int getPositionOffset() {
        return mBannerVisible ? 1 : 0;
    }

    @Override
    public int getItemCount() {
        return super.getItemCount() + getPositionOffset();
    }

    @Override
    public int getItemViewType(int position) {
        if (mBannerVisible && position == 0) return TYPE_BANNER;
        return super.getItemViewType(position);
    }

    /** Translate an adapter position into the differ's tab-list index.
     *  Caller is responsible for not invoking this on the banner row. */
    private int toTabIndex(int adapterPosition) {
        return adapterPosition - getPositionOffset();
    }

    private GeckoStateEntity getTab(int adapterPosition) {
        return getItem(toTabIndex(adapterPosition));
    }

    @NonNull
    @Override
    public RecyclerView.ViewHolder onCreateViewHolder(@NonNull ViewGroup viewGroup, int viewType) {

        if (viewType == TYPE_BANNER) {
            View view = LayoutInflater.from(viewGroup.getContext())
                    .inflate(R.layout.fragment_tabs_archive_banner, viewGroup, false);
            // Brand wash (primaryContainer @ 20% over surface) — the same
            // tonal lift the incognito-downloads banner and selected list rows
            // use (SelectionStyling), so the two scrolling list-banners read as
            // siblings. Composed in code, hence set here rather than in XML.
            if (view instanceof MaterialCardView card) {
                card.setCardBackgroundColor(SelectionStyling.selectedCardWashOver(
                        viewGroup.getContext(), com.google.android.material.R.attr.colorSurface));
            }
            return new BannerViewHolder(view);
        }
        if (viewType == TYPE_LIST) {
            View view = LayoutInflater.from(viewGroup.getContext())
                    .inflate(R.layout.fragment_tabs_item_list, viewGroup, false);
            return new BrowserTabsAdapter.TabEntityViewHolderPhone(view, mOnItemClickListener);
        }else{
            View view = LayoutInflater.from(viewGroup.getContext())
                    .inflate(R.layout.fragment_tabs_item, viewGroup, false);
            return new BrowserTabsAdapter.TabEntityViewHolderPhone(view, mOnItemClickListener);
        }
    }



    @Override
    public void onBindViewHolder(@NonNull RecyclerView.ViewHolder viewHolder,
                                 int position,
                                 @NonNull List<Object> payloads) {

        if (viewHolder instanceof BannerViewHolder bannerHolder) {
            bannerHolder.bind(mBannerCount, mBannerTitleResId, mBannerListener);
            bannerHolder.alignWithCards(mList);
            return;
        }

        if (payloads.isEmpty()) {
            Log.d("BrowserTabsAdapter", "FULL BIND position=" + position
                    + " id=" + getTab(position).getId()
                    + " active=" + getTab(position).isActive());
            onBindViewHolder(viewHolder, position);
            return;
        }

        Log.d("BrowserTabsAdapter", "PARTIAL BIND position=" + position
                + " id=" + getTab(position).getId()
                + " payloads=" + payloads.size());

        TabEntityViewHolderPhone holder = (TabEntityViewHolderPhone) viewHolder;
        GeckoStateEntity entity = getTab(position);
        boolean incognito = entity.isIncognito();

        for (Object raw : payloads) {
            if (!(raw instanceof Bundle bundle)) continue;

            if (bundle.containsKey(GeckoStateDiffCallback.PAYLOAD_THUMB)) {
                bindThumb(holder, entity);
            }
            if (bundle.containsKey(GeckoStateDiffCallback.PAYLOAD_ACTIVE)) {
                boolean active = bundle.getBoolean(GeckoStateDiffCallback.PAYLOAD_ACTIVE);
                applySelectionChrome(holder, active, incognito);
            }
            if (bundle.containsKey(GeckoStateDiffCallback.PAYLOAD_TITLE)) {
                String title = bundle.getString(GeckoStateDiffCallback.PAYLOAD_TITLE);
                String url = entity.getUri();
                holder.file_name.setText(TextUtils.isEmpty(title) ? url : title);
            }
            if (bundle.containsKey(GeckoStateDiffCallback.PAYLOAD_ICON)) {
                String icon = bundle.getString(GeckoStateDiffCallback.PAYLOAD_ICON);
                GlideHelper.load(icon, entity.getUri(), holder.file_icon, mRequestOptions, !incognito);
            }
        }

        // Always rebind media indicator on partial bind
        bindMediaIndicator(holder, entity);
    }


    @Override
    public void onBindViewHolder(@NonNull RecyclerView.ViewHolder viewHolder, int position) {

        if (viewHolder instanceof BannerViewHolder bannerHolder) {
            bannerHolder.bind(mBannerCount, mBannerTitleResId, mBannerListener);
            bannerHolder.alignWithCards(mList);
            return;
        }

        GeckoStateEntity geckoStateEntity = getTab(position);
        TabEntityViewHolderPhone holder = (TabEntityViewHolderPhone) viewHolder;

        String fileIcon = geckoStateEntity.getIcon();
        String title = geckoStateEntity.getTitle();
        String url = geckoStateEntity.getUri();
        boolean incognito = geckoStateEntity.isIncognito();

        boolean active = geckoStateEntity.isActive();

        Log.d(TAG, "bind fileIcon: " + fileIcon + " fileUrl: " + url + " isHome: " + geckoStateEntity.isHome() + " isActive: " + geckoStateEntity.isActive());

        if (geckoStateEntity.isHome()) {
            Glide.with(holder.itemView).clear(holder.file_image);
            Glide.with(holder.itemView)
                    .load(geckoStateEntity.isIncognito() ? R.drawable.new_incognito_tab : R.drawable.new_tab)
                    .dontAnimate()
                    .into(holder.file_image);
            holder.file_icon.setVisibility(View.GONE);
            holder.file_url.setText(mContext.getString(R.string.popup_tabs_new));
            holder.file_name.setText(mContext.getString(R.string.popup_tabs_new));
        } else {
            bindThumb(holder, geckoStateEntity);

            holder.file_icon.setVisibility(View.VISIBLE);

            {
                holder.file_name.setText(TextUtils.isEmpty(title) ? url : title);
                holder.file_url.setText(url);
                GlideHelper.load(fileIcon, url, holder.file_icon, mRequestOptions, !incognito);
            }
        }

        Log.d(TAG, "TabsFragment adapter: " + geckoStateEntity.getId() + " active: " + geckoStateEntity.isActive());

        applySelectionChrome(holder, active, incognito);

        // Media indicator
        bindMediaIndicator(holder, geckoStateEntity);
    }

    /**
     * Active-tab chrome: a 2dp coral stroke on the mode's resting card tone;
     * inactive = no stroke. Text and the close glyph stay onSurface in both
     * states. Shared by the full bind and the PAYLOAD_ACTIVE partial bind so
     * the two can't drift.
     */
    private void applySelectionChrome(TabEntityViewHolderPhone holder,
                                      boolean active, boolean incognito) {
        holder.item.setCardBackgroundColor(incognito ? mColorIncognitoNormal : mColorNormal);
        holder.item.setStrokeColor(active ? mColorSelected : Color.TRANSPARENT);
        holder.item.setStrokeWidth(active ? mSelectedStrokePx : 0);

        int onSurfaceColor = IncognitoColors.getOnSurface(mContext, incognito);
        holder.file_name.setTextColor(onSurfaceColor);
        holder.file_url.setTextColor(onSurfaceColor);
        holder.close.setColorFilter(onSurfaceColor);
    }


    @Override
    public long getItemId(int position) {
        if (mBannerVisible && position == 0) return Long.MIN_VALUE;
        GeckoStateEntity geckoStateEntity = getTab(position);
        if (geckoStateEntity != null) {
            return geckoStateEntity.getId();
        }
        return 0;
    }

    @Override
    public void onViewRecycled(@NonNull RecyclerView.ViewHolder holder) {
        super.onViewRecycled(holder);
        if (holder instanceof TabEntityViewHolderPhone tabHolder) {
            GlideHelper.clearSafe(tabHolder.file_image, tabHolder.file_icon);
        }
    }


    // ── Media indicator ──────────────────────────────────────────────────

    /**
     * Updates the set of session IDs that are currently playing media.
     * Call this from your Fragment/Activity whenever GeckoMediaController
     * reports a change in active sessions.
     */
    public void setMediaSessionIds(@NonNull Set<Integer> sessionIds) {
        Set<Integer> old = mMediaSessionIds;
        mMediaSessionIds = sessionIds;

        // Iterate the differ's tab list directly so banner-shift bookkeeping
        // doesn't sneak into the per-item check; convert tab index back to
        // adapter position once via getPositionOffset() when we actually
        // dispatch the change notification.
        int offset = getPositionOffset();
        int tabCount = super.getItemCount();
        for (int i = 0; i < tabCount; i++) {
            int id = getItem(i).getId();
            boolean wasPaying = old.contains(id);
            boolean isPlaying = sessionIds.contains(id);
            if (wasPaying != isPlaying) {
                notifyItemChanged(i + offset);
            }
        }
    }

    private void bindMediaIndicator(TabEntityViewHolderPhone holder, GeckoStateEntity entity) {
        if (holder.mediaIndicator == null) return;
        boolean playing = mMediaSessionIds.contains(entity.getId());
        holder.mediaIndicator.setVisibility(playing ? View.VISIBLE : View.GONE);
    }


    // ── Thumbnail binding ────────────────────────────────────────────────

    /**
     * The tile's screenshot comes from the {@link TabThumbnailStore} by tab
     * id, never from the entity. The memory tier is set on the view
     * SYNCHRONOUSLY — the just-captured tab is always a memory hit, so opening
     * the grid never shows a placeholder frame for it. A regular tab the
     * memory tier has evicted, or one restored from a previous process,
     * decodes its WEBP through Glide, keyed by the snapshot's thumb version so
     * a recapture is never served stale; Glide's own disk cache is OFF for it
     * (the store IS the disk tier, a second copy would only double the IO).
     * An incognito tab has no file: evicted, it shows the placeholder.
     */
    private void bindThumb(TabEntityViewHolderPhone holder, GeckoStateEntity entity) {
        int id = entity.getId();
        Bitmap cached = mThumbnails.peek(id);
        if (cached != null) {
            // A recycled holder may still have a Glide load in flight for its
            // previous tab; clear it so it can't paint over the bitmap later.
            Glide.with(holder.itemView).clear(holder.file_image);
            holder.file_image.setImageBitmap(cached);
            return;
        }
        // No-thumbnail placeholder = the mode's SURFACE tone — an "empty page"
        // recessed into the card. The old md_theme_onSurfaceVariant fill
        // resolved to #C5C6CD in dark: a near-white plate that glared out of
        // the dark grid (on-device review, the 'white slabs'). The active tab
        // shows nothing, as before.
        ColorDrawable placeholder = entity.isActive() ? null
                : new ColorDrawable(IncognitoColors.getSurface(mContext, entity.isIncognito()));
        if (entity.isIncognito() || !mThumbnails.hasFile(id)) {
            Glide.with(holder.itemView).clear(holder.file_image);
            holder.file_image.setImageDrawable(placeholder);
            return;
        }
        Glide.with(holder.itemView)
                .load(mThumbnails.fileFor(id))
                .signature(new ObjectKey(entity.getThumbVersion()))
                .diskCacheStrategy(DiskCacheStrategy.NONE)
                .dontAnimate()
                .placeholder(null)
                .error(placeholder)
                .into(holder.file_image);
    }


    // ── ViewHolder ───────────────────────────────────────────────────────

    static class TabEntityViewHolderPhone extends RecyclerView.ViewHolder implements View.OnClickListener {
        OnItemClickListener mOnItemClickListener;
        MaterialCardView item;
        AppCompatImageButton close;
        TextView file_name;
        TextView file_url;
        AppCompatImageView file_image;
        AppCompatImageView file_icon;
        AppCompatImageView mediaIndicator;

        public TabEntityViewHolderPhone(View view, OnItemClickListener onItemClickListener) {
            super(view);
            mOnItemClickListener = onItemClickListener;
            item = view.findViewById(R.id.tab_item);
            file_name = view.findViewById(R.id.tab_title);
            close = view.findViewById(R.id.tab_close);
            file_image = view.findViewById(R.id.tab_thumbnail);
            file_url = view.findViewById(R.id.tab_url);
            file_icon = view.findViewById(R.id.tab_icon);
            mediaIndicator = view.findViewById(R.id.tab_media_indicator);
            file_icon.setClipToOutline(true);
            file_image.setClipToOutline(true);
            item.setOnClickListener(this);
            close.setOnClickListener(this);
            Utils.expandTouchArea(close);
        }

        @Override
        public void onClick(View v) {
            int position = getAbsoluteAdapterPosition();
            if (mOnItemClickListener != null) {
                mOnItemClickListener.onItemClick(position, v.getId());
            }
        }
    }


    // ── Banner ViewHolder ────────────────────────────────────────────────

    /** Renders the "X tabs archived in the last [interval]" card.
     *  Listeners are rebound on every bind so the adapter can be swapped
     *  between fragments / configurations without leaking the previous
     *  listener instance. */
    static class BannerViewHolder extends RecyclerView.ViewHolder {

        private final TextView mTitle;
        private final TextView mSubtitle;
        private final View mDismiss;

        BannerViewHolder(@NonNull View itemView) {
            super(itemView);
            mTitle = itemView.findViewById(R.id.archive_banner_title);
            mSubtitle = itemView.findViewById(R.id.archive_banner_subtitle);
            mDismiss = itemView.findViewById(R.id.archive_banner_dismiss);
        }

        /**
         * The banner's edges on the tab cards' edges: a grid card is 4dp
         * inside its cell, a list row 6dp, and the banner's cell is as wide
         * as theirs.
         */
        void alignWithCards(boolean list) {
            if (!(itemView.getLayoutParams() instanceof ViewGroup.MarginLayoutParams params)) {
                return;
            }
            int side = Math.round((list ? 6 : 4) * itemView.getResources().getDisplayMetrics().density);
            if (params.getMarginStart() != side || params.getMarginEnd() != side) {
                params.setMarginStart(side);
                params.setMarginEnd(side);
                itemView.setLayoutParams(params);
            }
        }

        void bind(int count, @PluralsRes int titleResId,
                  @Nullable OnBannerActionListener listener) {
            mTitle.setText(itemView.getResources().getQuantityString(titleResId, count, count));
            mSubtitle.setText(R.string.archive_banner_subtitle);
            if (listener == null) {
                itemView.setOnClickListener(null);
                mDismiss.setOnClickListener(null);
            } else {
                itemView.setOnClickListener(v -> listener.onViewArchive());
                mDismiss.setOnClickListener(v -> listener.onDismiss());
            }
        }
    }
}