# Inline App Volume Mixer (`inline-app-mixer@yuup.com`)

A lightweight GNOME Shell extension for **GNOME 50 / 51+** that renders **always-visible per-application volume sliders** directly inside the Quick Settings menu — immediately below the master output/input volume sliders — with **zero extra clicks**.

## Why?

Most GNOME per-app mixer extensions either:
- Tuck application sliders behind a nested toggle arrow (`QuickMenuToggle`), requiring an extra click every time you open Quick Settings, **or**
- Monkey-patch `QuickSettingsMenu.prototype` (`removeItem`, reparenting built-in Shell sliders), which triggers a segmentation fault in Mutter 51 (`ClutterKeyController` detached from `Gjs_ui_panel_QuickSettings`).

**Inline App Volume Mixer** solves both:
- Inserts a single persistent `St.BoxLayout` container right beneath the system volume sliders (`_volumeOutput` / `_volumeInput`) with `column-span = 2`.
- Never monkey-patches `QuickSettingsMenu.prototype` or detaches built-in Shell actors.
- Displays `[Mute Button / App Icon] [App Name] [Volume %] [Slider]` for every active `Gvc.MixerSinkInput` audio stream.
- Automatically hides the section when no application streams are playing.

## Installation

### Option 1: Install from `.shell-extension.zip` (Recommended)
Download `inline-app-mixer@yuup.com.shell-extension.zip` from [labs.yuup.com](https://yuup.com/labs) or [GitHub Releases](https://github.com/aol-/inline-app-mixer/releases/latest) and run:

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
gsettings set org.gnome.shell enabled-extensions "$(gsettings get org.gnome.shell enabled-extensions | sed "s/]/, 'inline-app-mixer@yuup.com']/")"
```

## License

GPL-3.0-or-later — see [LICENSE](LICENSE).
