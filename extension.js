/*
 * Inline App Volume Mixer for GNOME Shell 50/51+
 * Renders always-visible per-application volume sliders inside a single persistent
 * container directly below the master output slider in Quick Settings.
 *
 * Avoids monkey-patching QuickSettingsMenu.prototype or reparenting built-in Shell
 * widgets so Mutter 51's ClutterKeyController actors remain untouched.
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

const AppSliderRow = GObject.registerClass(
class AppSliderRow extends St.BoxLayout {
    _init(stream, control) {
        super._init({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'padding: 6px 12px 4px 12px; margin-top: 4px; border-radius: 12px; background-color: rgba(255, 255, 255, 0.06); spacing: 2px;',
        });

        this._stream = stream;
        this._control = control;

        const header = new St.BoxLayout({
            x_expand: true,
            style: 'spacing: 8px;',
        });

        this._icon = new St.Icon({
            icon_name: this._resolveIconName(),
            icon_size: 16,
        });
        this._muteBtn = new St.Button({
            child: this._icon,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'icon-button',
            style: 'padding: 2px 4px; border-radius: 6px;',
        });
        this._muteBtn.connectObject(
            'clicked', () => this._stream.change_is_muted(!this._stream.is_muted),
            this
        );
        header.add_child(this._muteBtn);

        const name = stream.get_name?.() ?? '';
        const desc = stream.get_description?.() ?? '';
        const titleText = (name && desc && name !== desc)
            ? `${name} — ${desc}`
            : (name || desc || 'Audio Stream');

        this._titleLabel = new St.Label({
            text: titleText,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 0.9em; font-weight: 600;',
        });
        this._titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(this._titleLabel);

        this._pctLabel = new St.Label({
            text: '100%',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 0.8em; opacity: 0.75;',
        });
        header.add_child(this._pctLabel);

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
        this.add_child(this._slider);

        this._stream.connectObject(
            'notify::is-muted', () => this._syncFromStream(),
            'notify::volume', () => this._syncFromStream(),
            this
        );

        this._syncFromStream();
    }

    _resolveIconName() {
        if (this._stream.is_muted)
            return 'audio-volume-muted-symbolic';
        const iconName = this._stream.get_icon_name?.();
        return (iconName && iconName.length > 0) ? iconName : 'audio-volume-high-symbolic';
    }

    _onSliderChanged() {
        const maxNorm = this._control.get_vol_max_norm();
        const volume = this._slider.value * maxNorm;
        const wasMuted = this._stream.is_muted;
        if (volume < 1) {
            this._stream.volume = 0;
            if (!wasMuted)
                this._stream.change_is_muted(true);
        } else {
            this._stream.volume = volume;
            if (wasMuted)
                this._stream.change_is_muted(false);
        }
        this._stream.push_volume();
        const pct = Math.round(this._slider.value * 100);
        this._pctLabel.text = this._stream.is_muted ? 'Muted' : `${pct}%`;
    }

    _syncFromStream() {
        const maxNorm = this._control.get_vol_max_norm();
        const normalized = this._stream.is_muted
            ? 0
            : Math.min(1.0, Math.max(0.0, this._stream.volume / maxNorm));

        this._slider.block_signal_handler(this._sliderChangedId);
        this._slider.value = normalized;
        this._slider.unblock_signal_handler(this._sliderChangedId);

        this._icon.icon_name = this._resolveIconName();
        this._pctLabel.text = this._stream.is_muted
            ? 'Muted'
            : `${Math.round(normalized * 100)}%`;
    }

    destroy() {
        if (this._slider && this._sliderChangedId) {
            this._slider.disconnect(this._sliderChangedId);
            this._sliderChangedId = null;
        }
        this._muteBtn?.disconnectObject(this);
        this._stream?.disconnectObject(this);
        this._stream = null;
        this._control = null;
        super.destroy();
    }
});

export default class InlineAppMixerExtension extends Extension {
    enable() {
        this._waitTimerId = null;
        this._container = null;
        this._control = null;
        this._streamAddedId = null;
        this._streamRemovedId = null;
        this._rows = new Map();

        let attempts = 0;
        this._waitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            attempts += 1;
            const qs = Main.panel.statusArea.quickSettings;
            const volItem = qs?._volumeOutput?.quickSettingsItems?.[0];
            if (volItem && volItem.get_parent()) {
                this._waitTimerId = null;
                this._attachMixer(qs, volItem);
                return GLib.SOURCE_REMOVE;
            }
            if (attempts >= 40) {
                this._waitTimerId = null;
                console.warn('InlineAppMixer: Quick Settings volume slider not ready.');
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _attachMixer(qs, volItem) {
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
        if (!this._container || this._rows.has(id))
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
        if (row.get_parent() === this._container)
            this._container.remove_child(row);
        row.destroy();
        if (this._container)
            this._container.visible = this._rows.size > 0;
    }

    disable() {
        if (this._waitTimerId !== null) {
            GLib.source_remove(this._waitTimerId);
            this._waitTimerId = null;
        }
        if (this._control) {
            if (this._streamAddedId) {
                this._control.disconnect(this._streamAddedId);
                this._streamAddedId = null;
            }
            if (this._streamRemovedId) {
                this._control.disconnect(this._streamRemovedId);
                this._streamRemovedId = null;
            }
            this._control = null;
        }
        for (const row of this._rows.values())
            row.destroy();
        this._rows.clear();

        if (this._container) {
            const parent = this._container.get_parent();
            if (parent)
                parent.remove_child(this._container);
            this._container.destroy();
            this._container = null;
        }
    }
}
