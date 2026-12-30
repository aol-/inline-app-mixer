# Inline App Volume Mixer (`inline-app-mixer@yuup.com`)

A lightweight GNOME Shell extension for **GNOME 47 – 51+** that renders **always-visible per-application volume sliders** directly inside the Quick Settings menu — immediately below the master output/input volume sliders — with **zero extra clicks**.

## Features (`v1.1.0`)

- **Mutter 50/51 Safe Layout:** Inserts a single persistent `St.BoxLayout` container right beneath the system volume sliders (`_volumeOutput` / `_volumeInput`) with `column-span = 2`, without monkey-patching `QuickSettingsMenu.prototype` or detaching built-in Shell actors (`ClutterKeyController`-safe).
- **Per-Stream Mute Button & Middle-Click Toggle:** Every active `Gvc.MixerSinkInput` audio stream displays `[App Icon] [App Name] [Tabular Volume %] [Mute Toggle Button] [Slider]`. Click the dedicated mute button — or middle-click anywhere on the stream row or slider — to mute/unmute immediately (restoring the previous non-zero volume when unmuting a `0%` stream).
- **Live Tabular Percentage Readout & Dynamic Volume Icons:** Displays aligned `tnum` volume percentages (`0%`–`100%` or `Muted`), updates stream titles dynamically, and switches mute/low/medium/high speaker icons in real time.
- **Zero Leaked Signals Across Lock/Unlock:** Uses `GLib.Source.remove()` and strict `disconnectObject()` / GObject signal cleanup on every stream, slider, mute button, and mixer control when disabled or screen-locked, with `maxNorm <= 0` / `NaN` protection during PipeWire restarts.
- **Auto-Hides When Quiet:** Automatically hides the inline mixer section when no application streams are playing.

## Installation

### Option 1: Install from `.shell-extension.zip` (Recommended)
Download `inline-app-mixer@yuup.com.shell-extension.zip` from [labs.yuup.com](https://labs.yuup.com/) or [GitHub Releases](https://github.com/aol-/inline-app-mixer/releases/latest) and run:

```bash
gnome-extensions install --force inline-app-mixer@yuup.com.shell-extension.zip
```

Then log out and log back in (required on Wayland for GNOME Shell to discover newly installed local extensions), and enable it:

```bash
gnome-extensions enable inline-app-mixer@yuup.com
```

### Option 2: Install from Source
```bash
mkdir -p ~/.local/share/gnome-shell/extensions/inline-app-mixer@yuup.com
cp extension.js metadata.json LICENSE README.md ~/.local/share/gnome-shell/extensions/inline-app-mixer@yuup.com/
```

## Testing

Run the headless SpiderMonkey/GJS syntax, mute/readout behavior, and lock/unlock signal-leak test suite (strictly isolated in `/tmp`):

```bash
gjs -m tests/test_extension.mjs
```

## License

GPL-3.0-or-later — see [LICENSE](LICENSE).
