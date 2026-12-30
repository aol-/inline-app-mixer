#!/usr/bin/env gjs -m
/*
 * Headless SpiderMonkey/GJS test suite for inline-app-mixer@yuup.com
 * Audits metadata, pure volume/readout helpers, per-stream mute button &
 * middle-click mute toggle, percentage readout polish, and zero leaked GObject
 * signals or GLib timers across enable/disable (lock/unlock) cycles.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import system from 'system';

const decoder = new TextDecoder('utf-8');

function fail(msg) {
    throw new Error(msg);
}

function assert(cond, msg) {
    if (!cond)
        fail(`Assertion failed: ${msg}`);
}

function assertEq(actual, expected, msg) {
    if (actual !== expected)
        fail(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function readText(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    assert(ok, `Failed to read ${path}`);
    return decoder.decode(bytes);
}

function writeText(path, text) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, text);
}

function rmRf(path) {
    const file = Gio.File.new_for_path(path);
    if (!file.query_exists(null))
        return;
    const ftype = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (ftype === Gio.FileType.DIRECTORY) {
        const enumerator = file.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let child;
        while ((child = enumerator.next_file(null)) !== null)
            rmRf(GLib.build_filenamev([path, child.get_name()]));
        enumerator.close(null);
    }
    file.delete(null);
}

const scriptFile = Gio.File.new_for_uri(import.meta.url);
const repoRoot = scriptFile.get_parent().get_parent().get_path();
const tmpDir = GLib.dir_make_tmp('inline-app-mixer-test-XXXXXX');

let passed = 0;
let failed = 0;

function runTest(name, fn) {
    try {
        fn();
        passed++;
        print(`  [PASS] ${name}`);
    } catch (err) {
        failed++;
        printerr(`  [FAIL] ${name}: ${err?.message ?? err}`);
        if (err?.stack)
            printerr(err.stack);
    }
}

try {
    const metadata = JSON.parse(readText(GLib.build_filenamev([repoRoot, 'metadata.json'])));
    runTest('metadata.json schema & GNOME 47-51 contract', () => {
        assertEq(metadata.uuid, 'inline-app-mixer@yuup.com', 'uuid');
        assert(Number.isInteger(metadata.version) && metadata.version >= 2, 'version >= 2');
        for (const v of ['47', '48', '49', '50', '51'])
            assert(metadata['shell-version'].includes(v), `shell-version includes ${v}`);
        assertEq(metadata.url, 'https://github.com/aol-/inline-app-mixer', 'url');
    });

    const harness = {
        activeTimers: new Map(),
        nextTimerId: 100,
        allSignals: new Map(), // key -> Set<entry>
        totalConnectedSignals: 0,
        activeSignalCount() {
            let n = 0;
            for (const list of this.allSignals.values())
                n += list.length;
            return n;
        },
        reset() {
            this.activeTimers.clear();
            this.allSignals.clear();
            this.totalConnectedSignals = 0;
            this.mixerControl = null;
            this.grid = null;
            this.volOutputItem = null;
        },
        fireTimers() {
            for (const [id, cb] of [...this.activeTimers.entries()]) {
                this.activeTimers.delete(id);
                const keep = cb();
                if (keep === GLib.SOURCE_CONTINUE)
                    this.activeTimers.set(id, cb);
            }
        },
    };
    globalThis.__IAM_HARNESS__ = harness;

    const mocksDir = GLib.build_filenamev([tmpDir, 'mocks']);

    writeText(GLib.build_filenamev([mocksDir, 'signalBase.mjs']), `
let nextSigId = 1;

export class SignalEmitter {
    constructor() {
        this._sigEntries = [];
        const h = globalThis.__IAM_HARNESS__;
        h.allSignals.set(this, this._sigEntries);
        this._blockedIds = new Set();
    }

    connect(signal, cb) {
        const id = nextSigId++;
        this._sigEntries.push({id, signal, cb, owner: null});
        globalThis.__IAM_HARNESS__.totalConnectedSignals++;
        return id;
    }

    disconnect(id) {
        const idx = this._sigEntries.findIndex(e => e.id === id);
        if (idx < 0)
            throw new Error('Unknown signal disconnect id ' + id);
        this._sigEntries.splice(idx, 1);
    }

    connectObject(...args) {
        const owner = args[args.length - 1];
        for (let i = 0; i < args.length - 1; i += 2) {
            const signal = args[i];
            const cb = args[i + 1];
            const id = nextSigId++;
            this._sigEntries.push({id, signal, cb, owner});
            globalThis.__IAM_HARNESS__.totalConnectedSignals++;
        }
    }

    disconnectObject(owner) {
        for (let i = this._sigEntries.length - 1; i >= 0; i--) {
            if (this._sigEntries[i].owner === owner)
                this._sigEntries.splice(i, 1);
        }
    }

    block_signal_handler(id) {
        this._blockedIds.add(id);
    }

    unblock_signal_handler(id) {
        this._blockedIds.delete(id);
    }

    emit(signal, ...args) {
        let lastResult = undefined;
        for (const entry of [...this._sigEntries]) {
            if (entry.signal !== signal || this._blockedIds.has(entry.id))
                continue;
            lastResult = entry.cb(this, ...args);
        }
        return lastResult;
    }
}
`);

    writeText(GLib.build_filenamev([mocksDir, 'clutter.mjs']), `
export default {
    Orientation: {VERTICAL: 1, HORIZONTAL: 0},
    ActorAlign: {CENTER: 2},
    BUTTON_PRIMARY: 1,
    BUTTON_MIDDLE: 2,
    BUTTON_SECONDARY: 3,
    EVENT_PROPAGATE: false,
    EVENT_STOP: true,
};
`);

    writeText(GLib.build_filenamev([mocksDir, 'gobject.mjs']), `
export default {
    registerClass(cls) { return cls; },
};
`);

    writeText(GLib.build_filenamev([mocksDir, 'pango.mjs']), `
export default {
    EllipsizeMode: {END: 3},
};
`);

    writeText(GLib.build_filenamev([mocksDir, 'glib.mjs']), `
import RealGLib from 'gi://GLib';

const WrappedSource = new Proxy(RealGLib.Source, {
    get(target, prop) {
        if (prop === 'remove') {
            return id => {
                globalThis.__IAM_HARNESS__.activeTimers.delete(id);
                return true;
            };
        }
        return target[prop];
    },
});

export default new Proxy(RealGLib, {
    get(target, prop) {
        if (prop === 'Source')
            return WrappedSource;
        if (prop === 'timeout_add') {
            return (_prio, _ms, cb) => {
                const h = globalThis.__IAM_HARNESS__;
                const id = h.nextTimerId++;
                h.activeTimers.set(id, cb);
                return id;
            };
        }
        return target[prop];
    },
});
`);

    writeText(GLib.build_filenamev([mocksDir, 'st.mjs']), `
import {SignalEmitter} from './signalBase.mjs';

class Actor extends SignalEmitter {
    constructor(...args) {
        super();
        this._children = [];
        this._parent = null;
        this.destroyed = false;
        this.visible = true;
        this.opacity = 255;
        this.checked = false;
        this._init(...args);
    }
    _init(props = {}) {
        if (props && typeof props === 'object')
            Object.assign(this, props);
    }
    get_parent() { return this._parent; }
    get_n_children() { return this._children.length; }
    get_child_at_index(i) { return this._children[i]; }
    add_child(child) {
        child._parent = this;
        this._children.push(child);
    }
    insert_child_at_index(child, idx) {
        child._parent = this;
        this._children.splice(idx, 0, child);
    }
    remove_child(child) {
        const i = this._children.indexOf(child);
        if (i >= 0) {
            this._children.splice(i, 1);
            child._parent = null;
        }
    }
    destroy() {
        if (!this.destroyed) {
            this.destroyed = true;
            this.emit('destroy');
        }
        for (const c of [...this._children])
            c.destroy?.();
        this._children.length = 0;
    }
}

export class BoxLayout extends Actor {}
export class Icon extends Actor {}
export class Label extends Actor {
    constructor(props = {}) {
        super(props);
        this.clutter_text = {ellipsize: 0};
    }
}
export class Button extends Actor {}

export default {BoxLayout, Icon, Label, Button};
`);

    writeText(GLib.build_filenamev([mocksDir, 'slider.mjs']), `
import {SignalEmitter} from './signalBase.mjs';

export class Slider extends SignalEmitter {
    constructor(val = 0) {
        super();
        this._value = val;
        this.opacity = 255;
        this.destroyed = false;
    }
    get value() { return this._value; }
    set value(v) {
        this._value = v;
        this.emit('notify::value');
    }
    destroy() {
        this.destroyed = true;
    }
}
`);

    writeText(GLib.build_filenamev([mocksDir, 'gvc.mjs']), `
import {SignalEmitter} from './signalBase.mjs';

export class MixerSinkInput extends SignalEmitter {
    constructor({id, name, description = '', iconName = '', volume = 32768, isMuted = false, isEventStream = false, asyncMute = false}) {
        super();
        this._id = id;
        this._name = name;
        this._description = description;
        this._iconName = iconName;
        this.volume = volume;
        this.is_muted = isMuted;
        this.is_event_stream = isEventStream;
        this.asyncMute = asyncMute;
        this.pendingMuted = null;
        this.pushCount = 0;
    }
    get_id() { return this._id; }
    get_name() { return this._name; }
    get_description() { return this._description; }
    get_icon_name() { return this._iconName; }
    change_is_muted(muted) {
        if (this.asyncMute) {
            this.pendingMuted = Boolean(muted);
            return;
        }
        this.is_muted = Boolean(muted);
        this.emit('notify::is-muted');
    }
    completePendingMute() {
        if (this.pendingMuted !== null) {
            this.is_muted = this.pendingMuted;
            this.pendingMuted = null;
            this.emit('notify::is-muted');
        }
    }
    push_volume() {
        this.pushCount++;
    }
}

export class MixerControl extends SignalEmitter {
    constructor(maxNorm = 65536) {
        super();
        this._maxNorm = maxNorm;
        this._streams = new Map();
    }
    get_vol_max_norm() { return this._maxNorm; }
    get_streams() { return [...this._streams.values()]; }
    lookup_stream_id(id) { return this._streams.get(id) ?? null; }
    addStream(stream) {
        this._streams.set(stream.get_id(), stream);
        this.emit('stream-added', stream.get_id());
    }
    removeStream(id) {
        this._streams.delete(id);
        this.emit('stream-removed', id);
    }
}

export default {MixerSinkInput, MixerControl};
`);

    writeText(GLib.build_filenamev([mocksDir, 'volume.mjs']), `
export function getMixerControl() {
    return globalThis.__IAM_HARNESS__.mixerControl;
}
`);

    writeText(GLib.build_filenamev([mocksDir, 'extension.mjs']), `
export class Extension {
    constructor(meta) { this.metadata = meta || {uuid: 'inline-app-mixer@yuup.com'}; }
}
`);

    writeText(GLib.build_filenamev([mocksDir, 'main.mjs']), `
export const panel = {
    statusArea: {
        get quickSettings() {
            const h = globalThis.__IAM_HARNESS__;
            return {
                _volumeOutput: {quickSettingsItems: h.volOutputItem ? [h.volOutputItem] : []},
                _volumeInput: {quickSettingsItems: []},
                menu: {
                    addItem(actor) {
                        h.grid?.add_child(actor);
                    },
                },
            };
        },
    },
};
`);

    const rawSrc = readText(GLib.build_filenamev([repoRoot, 'extension.js']));
    const patchedSrc = rawSrc
        .replace("'gi://Clutter'", `'file://${mocksDir}/clutter.mjs'`)
        .replace("'gi://GLib'", `'file://${mocksDir}/glib.mjs'`)
        .replace("'gi://GObject'", `'file://${mocksDir}/gobject.mjs'`)
        .replace("'gi://Gvc'", `'file://${mocksDir}/gvc.mjs'`)
        .replace("'gi://Pango'", `'file://${mocksDir}/pango.mjs'`)
        .replace("'gi://St'", `'file://${mocksDir}/st.mjs'`)
        .replace("'resource:///org/gnome/shell/extensions/extension.js'", `'file://${mocksDir}/extension.mjs'`)
        .replace("'resource:///org/gnome/shell/ui/main.js'", `'file://${mocksDir}/main.mjs'`)
        .replace("'resource:///org/gnome/shell/ui/slider.js'", `'file://${mocksDir}/slider.mjs'`)
        .replace("'resource:///org/gnome/shell/ui/status/volume.js'", `'file://${mocksDir}/volume.mjs'`);

    const patchedPath = GLib.build_filenamev([tmpDir, 'extension.patched.mjs']);
    writeText(patchedPath, patchedSrc);

    const extMod = await import(`file://${patchedPath}`);
    const InlineAppMixerExtension = extMod.default;
    const St = (await import(`file://${mocksDir}/st.mjs`)).default;
    const Gvc = (await import(`file://${mocksDir}/gvc.mjs`)).default;
    const Clutter = (await import(`file://${mocksDir}/clutter.mjs`)).default;

    runTest('pure volume normalization, readout formatting, and icon helpers', () => {
        assertEq(extMod.normalizeStreamVolume(32768, 65536, false), 0.5, '50% volume');
        assertEq(extMod.normalizeStreamVolume(32768, 65536, true), 0.0, 'muted -> 0');
        assertEq(extMod.normalizeStreamVolume(32768, 0, false), 0.0, 'maxNorm=0 safe');
        assertEq(extMod.normalizeStreamVolume(NaN, 65536, false), 0.0, 'NaN safe');
        assertEq(extMod.formatVolumeReadout(0.754, false), '75%', '75%');
        assertEq(extMod.formatVolumeReadout(0.754, true), 'Muted', 'Muted readout');
        assertEq(extMod.formatVolumeReadout(NaN, false), '0%', 'NaN readout');
        assertEq(extMod.volumeIconForState(0.0, true), 'audio-volume-muted-symbolic', 'muted icon');
        assertEq(extMod.volumeIconForState(0.2, false), 'audio-volume-low-symbolic', 'low icon');
        assertEq(extMod.volumeIconForState(0.5, false), 'audio-volume-medium-symbolic', 'med icon');
        assertEq(extMod.volumeIconForState(0.9, false), 'audio-volume-high-symbolic', 'high icon');
    });

    runTest('per-stream mute button, middle-click mute toggle, 0%-unmute restore & readout polish', () => {
        harness.reset();
        const grid = new St.BoxLayout();
        grid.layout_manager = {child_set_property() {}};
        const volOut = new St.BoxLayout();
        grid.add_child(volOut);
        harness.grid = grid;
        harness.volOutputItem = volOut;

        const ctrl = new Gvc.MixerControl(65536);
        const s1 = new Gvc.MixerSinkInput({id: 1, name: 'Firefox', description: 'YouTube', iconName: 'firefox', volume: 49152});
        const evStream = new Gvc.MixerSinkInput({id: 2, name: 'Bell', isEventStream: true});
        ctrl.addStream(s1);
        ctrl.addStream(evStream);
        harness.mixerControl = ctrl;

        const ext = new InlineAppMixerExtension();
        ext.enable();
        harness.fireTimers();

        assertEq(ext._rows.size, 1, 'event stream ignored, 1 app row created');
        const row = ext._rows.get(1);
        assertEq(row._pctLabel.text, '75%', 'initial percentage readout');
        assertEq(row._muteBtn.checked, false, 'initially unmuted');
        assertEq(row._muteIcon.icon_name, 'audio-volume-high-symbolic', 'high icon at 75%');

        // 1. Click dedicated mute button -> mutes stream & updates readout/icon/opacity
        row._muteBtn.emit('clicked');
        assertEq(s1.is_muted, true, 'mute button muted stream');
        assertEq(row._pctLabel.text, 'Muted', 'Muted readout');
        assertEq(row._muteBtn.checked, true, 'mute button checked');
        assertEq(row._muteIcon.icon_name, 'audio-volume-muted-symbolic', 'muted icon');
        assertEq(row._slider.opacity, 128, 'slider dimmed when muted');

        // 2. Middle-click on slider -> unmutes stream cleanly & returns EVENT_STOP
        const resMid = row._slider.emit('button-press-event', {get_button: () => Clutter.BUTTON_MIDDLE});
        assertEq(resMid, Clutter.EVENT_STOP, 'middle-click consumes event');
        assertEq(s1.is_muted, false, 'middle-click unmuted stream');
        assertEq(row._pctLabel.text, '75%', '75% restored on unmute');

        // 3. Left-click on row propagates normally without toggling mute
        const resLeft = row.emit('button-press-event', {get_button: () => Clutter.BUTTON_PRIMARY});
        assertEq(resLeft, Clutter.EVENT_PROPAGATE, 'left click propagates');
        assertEq(s1.is_muted, false, 'left click did not mute');

        // 4. Drag slider to 0 -> mutes; clicking mute button restores last non-zero volume (75%)!
        row._slider.value = 0;
        assertEq(s1.is_muted, true, 'dragging slider to 0 mutes stream');
        assertEq(s1.volume, 0, 'volume set to 0');
        row._muteBtn.emit('clicked');
        assertEq(s1.is_muted, false, 'unmuted from 0');
        assertEq(s1.volume, 49152, 'remembered last non-zero volume restored');

        // 5. Middle-click on row header mutes again
        const resRowMid = row.emit('button-press-event', {get_button: () => Clutter.BUTTON_MIDDLE});
        assertEq(resRowMid, Clutter.EVENT_STOP, 'row middle-click stops event');
        assertEq(s1.is_muted, true, 'row middle-click muted stream');

        ext.disable();
    });

    runTest('zero leaked GObject signals and GLib timers across lock/unlock (disable/enable) cycles', () => {
        harness.reset();
        const grid = new St.BoxLayout();
        grid.layout_manager = {child_set_property() {}};
        const volOut = new St.BoxLayout();
        grid.add_child(volOut);
        harness.grid = grid;
        harness.volOutputItem = volOut;

        const ctrl = new Gvc.MixerControl(65536);
        const s1 = new Gvc.MixerSinkInput({id: 10, name: 'Spotify', volume: 32768});
        const s2 = new Gvc.MixerSinkInput({id: 20, name: 'mpv', volume: 65536});
        ctrl.addStream(s1);
        harness.mixerControl = ctrl;

        const ext = new InlineAppMixerExtension();
        // Cycle 1: disable BEFORE wait timer fires (volOutput not ready yet)
        harness.volOutputItem = null;
        ext.enable();
        assertEq(harness.activeTimers.size, 1, 'wait timer active when volOutput not ready');
        ext.disable();
        assertEq(harness.activeTimers.size, 0, 'wait timer cleaned on early disable');
        assertEq(harness.activeSignalCount(), 0, '0 signals after early disable');

        // Cycle 2: immediate synchronous attach when volOutput IS ready (0 poll timers!)
        harness.volOutputItem = volOut;
        ext.enable();
        assertEq(harness.activeTimers.size, 0, 'attaches synchronously without 250ms poll timer');
        ctrl.addStream(s2);
        assertEq(ext._rows.size, 2, '2 active rows');
        assert(harness.activeSignalCount() > 0, 'signals connected while active');

        ctrl.removeStream(10);
        assertEq(ext._rows.size, 1, '1 row after stream removed');
        assertEq(s1._sigEntries.length, 0, 'removed stream has 0 leaked signals');

        ext.disable();
        assertEq(harness.activeTimers.size, 0, '0 leaked timers after disable');
        assertEq(harness.activeSignalCount(), 0, '0 leaked GObject signals across control/streams/sliders/buttons/rows');
        assertEq(grid.get_n_children(), 1, 'container cleanly detached from QuickSettings grid');

        // Cycle 3: unlock/re-enable + C-initiated 'destroy' signal cleanup check
        ext.enable();
        assertEq(ext._rows.size, 1, 'row recreated synchronously on unlock/re-enable');
        const row20 = ext._rows.get(20);
        // Simulate C-side clutter_actor_destroy firing 'destroy' signal without JS override
        row20.emit('destroy');
        assertEq(s2._sigEntries.length, 0, 'C-initiated destroy signal disconnected stream handlers');
        ext.disable();
        assertEq(harness.activeTimers.size, 0, '0 leaked timers after unlock/disable');
        assertEq(harness.activeSignalCount(), 0, '0 leaked GObject signals after 2nd cycle');
    });

    runTest('async Gvc.MixerStream.change_is_muted optimistic UI & smooth drag-to-0 audible unmute floor', () => {
        harness.reset();
        const grid = new St.BoxLayout();
        grid.layout_manager = {child_set_property() {}};
        const volOut = new St.BoxLayout();
        grid.add_child(volOut);
        harness.grid = grid;
        harness.volOutputItem = volOut;

        const ctrl = new Gvc.MixerControl(65536);
        const sAsync = new Gvc.MixerSinkInput({id: 30, name: 'VLC', volume: 32768, asyncMute: true});
        ctrl.addStream(sAsync);
        harness.mixerControl = ctrl;

        const ext = new InlineAppMixerExtension();
        ext.enable();
        const row = ext._rows.get(30);
        assertEq(row._pctLabel.text, '50%', 'initial 50%');

        // Click mute button while async IPC has NOT yet flipped sAsync.is_muted
        row._muteBtn.emit('clicked');
        assertEq(sAsync.is_muted, false, 'pre-IPC stream.is_muted still false');
        assertEq(sAsync.pendingMuted, true, 'change_is_muted(true) dispatched');
        assertEq(row._muteBtn.checked, true, 'optimistic mute button checked immediately');
        assertEq(row._pctLabel.text, 'Muted', 'optimistic Muted readout immediately');
        assertEq(row._muteIcon.icon_name, 'audio-volume-muted-symbolic', 'optimistic muted icon');

        // Complete async IPC reply
        sAsync.completePendingMute();
        assertEq(sAsync.is_muted, true, 'authoritative muted state reconciled');
        assertEq(row._pctLabel.text, 'Muted', 'still Muted after notify::is-muted');

        // Unmute optimistically before IPC completes
        row._muteBtn.emit('clicked');
        assertEq(sAsync.pendingMuted, false, 'change_is_muted(false) dispatched');
        assertEq(row._muteBtn.checked, false, 'optimistic unmuted button state');
        assertEq(row._pctLabel.text, '50%', 'optimistic 50% restored immediately');
        sAsync.completePendingMute();

        // Smooth drag down 50% -> 2% (below 5% floor) -> 0% must preserve 50% last audible volume
        row._slider.value = 0.02;
        row._slider.value = 0.0;
        assertEq(row._pctLabel.text, 'Muted', 'optimistic Muted at 0% before IPC');
        sAsync.completePendingMute();
        row._muteBtn.emit('clicked');
        assertEq(sAsync.volume, 32768, 'unmute from smooth drag-to-0 restored 50% audible floor, not 2%');
        assertEq(row._pctLabel.text, '50%', 'optimistic 50% readout on unmute');
        sAsync.completePendingMute();

        ext.disable();
        assertEq(harness.activeSignalCount(), 0, '0 leaked signals after async test');
    });
} finally {
    rmRf(tmpDir);
}

print(`\nInline App Mixer test results: ${passed} passed, ${failed} failed.`);
if (failed > 0)
    system.exit(1);
