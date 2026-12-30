/*
 * Inline App Volume Mixer for GNOME Shell 47-51+
 * Renders always-visible per-application volume sliders inside a single persistent
 * container directly below the master output slider in Quick Settings, with a
 * dedicated per-stream mute toggle button, middle-click mute toggle, and live
 * tabular percentage readout.
 *
 * Avoids monkey-patching QuickSettingsMenu.prototype or reparenting built-in Shell
 * widgets so Mutter 50/51's ClutterKeyController actors remain untouched.
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gvc from 'gi://Gvc';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

export const DEFAULT_UNMUTE_FRACTION = 0.5;
export const MIN_AUDIBLE_REMEMBER_FRACTION = 0.05;

export function isAudibleVolume(volume, maxNorm) {
    if (!Number.isFinite(volume) || !Number.isFinite(maxNorm) || maxNorm <= 0)
        return false;
    const floor = Math.max(1, Math.round(maxNorm * MIN_AUDIBLE_REMEMBER_FRACTION));
    return volume >= floor;
}

export function normalizeStreamVolume(volume, maxNorm, isMuted) {
    if (isMuted)
        return 0.0;
    if (!Number.isFinite(volume) || !Number.isFinite(maxNorm) || maxNorm <= 0)
        return 0.0;
    return Math.min(1.0, Math.max(0.0, volume / maxNorm));
}

export function formatVolumeReadout(normalized, isMuted) {
    if (isMuted)
        return 'Muted';
    const clamped = Number.isFinite(normalized)
        ? Math.min(1.0, Math.max(0.0, normalized))
        : 0.0;
    return `${Math.round(clamped * 100)}%`;
}

export function volumeIconForState(normalized, isMuted) {
    if (isMuted || !Number.isFinite(normalized) || normalized <= 0)
        return 'audio-volume-muted-symbolic';
    if (normalized < 0.34)
        return 'audio-volume-low-symbolic';
    if (normalized < 0.67)
        return 'audio-volume-medium-symbolic';
    return 'audio-volume-high-symbolic';
}

export function resolveStreamTitle(stream) {
    const name = (stream?.get_name?.() ?? '').trim();
    const desc = (stream?.get_description?.() ?? '').trim();
    if (name && desc && name !== desc)
        return `${name} — ${desc}`;
    return name || desc || 'Audio Stream';
}

const AppSliderRow = GObject.registerClass(
class AppSliderRow extends St.BoxLayout {
    _init(stream, control) {
        super._init({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            reactive: true,
            style: 'padding: 6px 12px 4px 12px; margin-top: 4px; border-radius: 12px; background-color: rgba(255, 255, 255, 0.06); spacing: 2px;',
        });

        this._destroyed = false;
        this._cleanedUp = false;
        this._destroyId = 0;
        this._stream = stream;
        this._control = control;
        this._lastNonZeroVolume = 0;

        this._destroyId = this.connect('destroy', () => this._cleanup());

        const titleText = resolveStreamTitle(stream);

        const header = new St.BoxLayout({
            x_expand: true,
            style: 'spacing: 8px;',
        });

        this._appIcon = new St.Icon({
            icon_name: this._resolveAppIconName(),
            icon_size: 16,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._appIcon);

        this._titleLabel = new St.Label({
            text: titleText,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 0.9em; font-weight: 600;',
        });
        if (this._titleLabel.clutter_text)
            this._titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(this._titleLabel);

        this._pctLabel = new St.Label({
            text: '100%',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 0.8em; font-weight: 600; opacity: 0.82; min-width: 3.6em; text-align: right; font-feature-settings: "tnum";',
        });
        header.add_child(this._pctLabel);

        this._muteIcon = new St.Icon({
            icon_name: 'audio-volume-high-symbolic',
            icon_size: 15,
        });
        this._muteBtn = new St.Button({
            child: this._muteIcon,
            can_focus: true,
            toggle_mode: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'icon-button',
            style: 'padding: 2px 5px; border-radius: 6px;',
            accessible_name: `Mute ${titleText}`,
        });
        this._muteBtn.connectObject(
            'clicked', () => this._toggleMute(),
            this
        );
        header.add_child(this._muteBtn);

        this.add_child(header);

        this._slider = new Slider(0);
        this._slider.x_expand = true;
        this._slider.y_align = Clutter.ActorAlign.CENTER;
        this._slider.style = 'min-height: 22px;';
        this._slider.accessible_name = titleText;
        this._sliderChangedId = this._slider.connect(
            'notify::value',
            this._onSliderChanged.bind(this)
        );
        this._slider.connectObject(
            'button-press-event', (_actor, event) => this._onButtonPress(event),
            this
        );
        this.add_child(this._slider);

        // Middle-click anywhere on the row toggles mute cleanly
        this.connectObject(
            'button-press-event', (_actor, event) => this._onButtonPress(event),
            this
        );

        this._stream.connectObject(
            'notify::is-muted', () => this._syncFromStream(),
            'notify::volume', () => this._syncFromStream(),
            'notify::name', () => this._syncTitle(),
            'notify::description', () => this._syncTitle(),
            this
        );

        this._syncFromStream();
    }

    _resolveAppIconName() {
        const iconName = this._stream?.get_icon_name?.();
        return (iconName && iconName.length > 0) ? iconName : 'audio-x-generic-symbolic';
    }

    _onButtonPress(event) {
        if (this._destroyed || !this._stream)
            return Clutter.EVENT_PROPAGATE;
        const button = event?.get_button?.() ?? 0;
        const middleBtn = Clutter.BUTTON_MIDDLE ?? 2;
        if (button === middleBtn) {
            this._toggleMute();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _toggleMute() {
        if (this._destroyed || !this._stream || !this._control)
            return;
        const maxNorm = this._control.get_vol_max_norm();
        const wasMuted = Boolean(this._stream.is_muted);
        const targetMuted = !wasMuted;

        if (!targetMuted) {
            // Unmuting: restore remembered audible volume (or DEFAULT_UNMUTE_FRACTION) if currently 0
            let targetVol = Number.isFinite(this._stream.volume) ? this._stream.volume : 0;
            if (targetVol < 1) {
                const fallback = (Number.isFinite(maxNorm) && maxNorm > 0)
                    ? Math.round(maxNorm * DEFAULT_UNMUTE_FRACTION)
                    : 0;
                targetVol = isAudibleVolume(this._lastNonZeroVolume, maxNorm)
                    ? this._lastNonZeroVolume
                    : fallback;
                if (targetVol >= 1) {
                    this._stream.volume = targetVol;
                    this._stream.push_volume();
                }
            }
            const targetNorm = normalizeStreamVolume(targetVol, maxNorm, false);
            if (this._slider && this._sliderChangedId) {
                this._slider.block_signal_handler(this._sliderChangedId);
                this._slider.value = targetNorm;
                this._slider.unblock_signal_handler(this._sliderChangedId);
            }
            this._stream.change_is_muted(false);
            this._updateVisualState(targetNorm, false);
        } else {
            if (isAudibleVolume(this._stream.volume, maxNorm))
                this._lastNonZeroVolume = this._stream.volume;
            if (this._slider && this._sliderChangedId) {
                this._slider.block_signal_handler(this._sliderChangedId);
                this._slider.value = 0.0;
                this._slider.unblock_signal_handler(this._sliderChangedId);
            }
            this._stream.change_is_muted(true);
            this._updateVisualState(0.0, true);
        }
    }

    _syncTitle() {
        if (this._destroyed || !this._stream)
            return;
        const titleText = resolveStreamTitle(this._stream);
        this._titleLabel.text = titleText;
        this._slider.accessible_name = titleText;
        this._muteBtn.accessible_name = `${this._stream.is_muted ? 'Unmute' : 'Mute'} ${titleText}`;
        this._appIcon.icon_name = this._resolveAppIconName();
    }

    _onSliderChanged() {
        if (this._destroyed || !this._stream || !this._control)
            return;
        const maxNorm = this._control.get_vol_max_norm();
        if (!Number.isFinite(maxNorm) || maxNorm <= 0)
            return;
        const val = Number.isFinite(this._slider.value)
            ? Math.min(1.0, Math.max(0.0, this._slider.value))
            : 0.0;
        const volume = Math.round(val * maxNorm);
        const wasMuted = Boolean(this._stream.is_muted);
        const targetMuted = volume < 1;
        if (targetMuted) {
            this._stream.volume = 0;
            if (!wasMuted)
                this._stream.change_is_muted(true);
        } else {
            if (isAudibleVolume(volume, maxNorm))
                this._lastNonZeroVolume = volume;
            this._stream.volume = volume;
            if (wasMuted)
                this._stream.change_is_muted(false);
        }
        this._stream.push_volume();
        this._updateVisualState(targetMuted ? 0.0 : val, targetMuted);
    }

    _updateVisualState(normalized, isMuted) {
        this._muteIcon.icon_name = volumeIconForState(normalized, isMuted);
        this._muteBtn.checked = isMuted;
        this._muteBtn.style = isMuted
            ? 'padding: 2px 5px; border-radius: 6px; background-color: rgba(255, 110, 110, 0.22);'
            : 'padding: 2px 5px; border-radius: 6px;';
        const titleText = resolveStreamTitle(this._stream);
        this._muteBtn.accessible_name = `${isMuted ? 'Unmute' : 'Mute'} ${titleText}`;
        this._pctLabel.text = formatVolumeReadout(normalized, isMuted);
        this._pctLabel.style = isMuted
            ? 'font-size: 0.8em; font-weight: 600; opacity: 0.55; min-width: 3.6em; text-align: right; font-feature-settings: "tnum";'
            : 'font-size: 0.8em; font-weight: 600; opacity: 0.85; min-width: 3.6em; text-align: right; font-feature-settings: "tnum";';
        this._slider.opacity = isMuted ? 128 : 255;
    }

    _syncFromStream() {
        if (this._destroyed || !this._stream || !this._control)
            return;
        const maxNorm = this._control.get_vol_max_norm();
        const isMuted = Boolean(this._stream.is_muted);
        if (!isMuted && isAudibleVolume(this._stream.volume, maxNorm))
            this._lastNonZeroVolume = this._stream.volume;
        const normalized = normalizeStreamVolume(this._stream.volume, maxNorm, isMuted);

        if (this._slider && this._sliderChangedId) {
            this._slider.block_signal_handler(this._sliderChangedId);
            this._slider.value = normalized;
            this._slider.unblock_signal_handler(this._sliderChangedId);
        }

        this._updateVisualState(normalized, isMuted);
    }

    _cleanup() {
        this._destroyed = true;
        if (this._cleanedUp)
            return;
        this._cleanedUp = true;
        if (this._destroyId) {
            this.disconnect(this._destroyId);
            this._destroyId = 0;
        }
        if (this._slider && this._sliderChangedId) {
            this._slider.disconnect(this._sliderChangedId);
            this._sliderChangedId = 0;
        }
        this._slider?.disconnectObject(this);
        this._muteBtn?.disconnectObject(this);
        this._stream?.disconnectObject(this);
        this.disconnectObject(this);
        this._slider = null;
        this._muteBtn = null;
        this._stream = null;
        this._control = null;
    }

    destroy() {
        this._cleanup();
        super.destroy();
    }
});

export default class InlineAppMixerExtension extends Extension {
    enable() {
        if (this._enabled)
            this.disable();

        this._enabled = true;
        this._waitTimerId = 0;
        this._container = null;
        this._control = null;
        this._streamAddedId = 0;
        this._streamRemovedId = 0;
        this._rows = new Map();

        const initialQs = Main.panel.statusArea.quickSettings;
        const initialVolItem = initialQs?._volumeOutput?.quickSettingsItems?.[0];
        if (initialVolItem && initialVolItem.get_parent()) {
            this._attachMixer(initialQs, initialVolItem);
            return;
        }

        let attempts = 0;
        this._waitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            if (!this._enabled) {
                this._waitTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            attempts += 1;
            const qs = Main.panel.statusArea.quickSettings;
            const volItem = qs?._volumeOutput?.quickSettingsItems?.[0];
            if (volItem && volItem.get_parent()) {
                this._waitTimerId = 0;
                this._attachMixer(qs, volItem);
                return GLib.SOURCE_REMOVE;
            }
            if (attempts >= 40) {
                this._waitTimerId = 0;
                console.warn('[inline-app-mixer] Quick Settings volume slider not ready.');
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _attachMixer(qs, volItem) {
        if (!this._enabled || this._container)
            return;

        this._container = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
            style: 'margin-top: 2px; margin-bottom: 2px;',
        });

        const gridContainer = volItem.get_parent();
        let inserted = false;
        if (gridContainer) {
            // Find the position right after _volumeInput (if present) or _volumeOutput
            const inputItem = qs?._volumeInput?.quickSettingsItems?.[0];
            const anchor = (inputItem && inputItem.get_parent() === gridContainer) ? inputItem : volItem;
            const nChildren = gridContainer.get_n_children();
            for (let i = 0; i < nChildren; i++) {
                if (gridContainer.get_child_at_index(i) === anchor) {
                    gridContainer.insert_child_at_index(this._container, i + 1);
                    gridContainer.layout_manager?.child_set_property?.(
                        gridContainer, this._container, 'column-span', 2
                    );
                    inserted = true;
                    break;
                }
            }
        }
        if (!inserted)
            qs.menu.addItem(this._container, 2);

        this._control = Volume.getMixerControl();
        if (!this._control)
            return;
        this._streamAddedId = this._control.connect(
            'stream-added',
            (ctrl, id) => this._onStreamAdded(ctrl, id)
        );
        this._streamRemovedId = this._control.connect(
            'stream-removed',
            (_ctrl, id) => this._onStreamRemoved(id)
        );

        for (const stream of this._control.get_streams())
            this._onStreamAdded(this._control, stream.get_id());
    }

    _onStreamAdded(control, id) {
        if (!this._enabled || !this._container || this._rows.has(id))
            return;

        const stream = control.lookup_stream_id(id);
        if (!stream || stream.is_event_stream || !(stream instanceof Gvc.MixerSinkInput))
            return;

        const row = new AppSliderRow(stream, control);
        this._rows.set(id, row);
        this._container.add_child(row);
        this._container.visible = this._rows.size > 0;
    }

    _onStreamRemoved(id) {
        const row = this._rows.get(id);
        if (!row)
            return;
        this._rows.delete(id);
        if (this._container && row.get_parent() === this._container)
            this._container.remove_child(row);
        row.destroy();
        if (this._container)
            this._container.visible = this._rows.size > 0;
    }

    disable() {
        this._enabled = false;

        if (this._waitTimerId) {
            GLib.Source.remove(this._waitTimerId);
            this._waitTimerId = 0;
        }
        if (this._control) {
            if (this._streamAddedId) {
                this._control.disconnect(this._streamAddedId);
                this._streamAddedId = 0;
            }
            if (this._streamRemovedId) {
                this._control.disconnect(this._streamRemovedId);
                this._streamRemovedId = 0;
            }
            this._control = null;
        }
        if (this._rows) {
            for (const row of this._rows.values()) {
                if (this._container && row.get_parent() === this._container)
                    this._container.remove_child(row);
                row.destroy();
            }
            this._rows.clear();
        }

        if (this._container) {
            const parent = this._container.get_parent();
            if (parent)
                parent.remove_child(this._container);
            this._container.destroy();
            this._container = null;
        }
    }
}
