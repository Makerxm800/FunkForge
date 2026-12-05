<div align="center">

<img src="assets/logo.png" alt="FunkForge" width="120" height="120">

# FunkForge (Beta)

**A modern desktop app for browsing, installing and managing Friday Night Funkin' mods.**

[![Latest release](https://img.shields.io/badge/release-v2.0.2-blue.svg)](https://github.com/Makerxm800/FunkForge/releases)
[![C++](https://img.shields.io/badge/C%2B%2B-20-00599C.svg?logo=cplusplus)](https://isocpp.org/)
[![Qt](https://img.shields.io/badge/Qt-6-41CD52.svg?logo=qt)](https://www.qt.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](License)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)]()

[Download](#-download) • [Features](#-features) • [Mods folder](#-where-is-my-mods-folder) • [Develop](#-developing) • [Privacy](#-privacy)

</div>

---

## ✨ What is FunkForge (Beta)?

FunkForge is a desktop mod manager for *Friday Night Funkin'*. The active
rebuild is a **native C++20 / Qt 6 application** in `cpp/`: it browses the
public [GameBanana](https://gamebanana.com) API, displays the real stats that
API returns, and safely installs the selected download into your library.

No hunting through game folders. No manual unzipping. Pick a file, review what
will be installed, and FunkForge handles the verified download and extraction.

> **Release note:** the public v2.0.2 installers linked below are the previous
> Electron edition. The C++ rebuild is under active development and has not yet
> replaced those published downloads. The old Electron browser preview remains
> available with `npm run preview`; the original Python/tkinter app remains in
> `legacy/python/` for reference.

---

## 📦 Download

Grab your platform's build from the
**[Releases](https://github.com/Makerxm800/FunkForge/releases)** page:

| Platform | File | What to do |
|---|---|---|
| **Windows 10/11** | `FunkForge-Beta-2.0.2-x64-win.exe` | Run the installer |
| **Windows (portable)** | `FunkForge-Beta-2.0.2-x64-portable.exe` | No install — just double-click |
| **macOS (Intel)** | `FunkForge-Beta-2.0.2-x64-mac.dmg` | Open the DMG, drag the app to Applications |
| **macOS (Apple Silicon)** | `FunkForge-Beta-2.0.2-arm64-mac.dmg` | Same as above |
| **Linux** | Not included in v2.0.2 | The optional Linux packaging job failed in CI; no Linux installer is attached. |

> ### ⚠️ First-launch warnings — these are normal
>
> The builds are **unsigned**, because code-signing certificates cost hundreds
> of dollars a year and this is a free, open-source hobby project. Nothing is
> wrong with the files, and you can verify that by reading the source.
>
> - **Windows SmartScreen:** *"Windows protected your PC"* → **More info → Run anyway**
> - **macOS Gatekeeper:** right-click the app → **Open** the first time, or allow it
>   under *System Settings → Privacy & Security*
> - **Linux:** No Linux installer is attached to v2.0.2; this release includes Windows and macOS builds only.

---

## 🚀 Features

### 🔎 Discover
- Browse Friday Night Funkin' mods and search across **Mods, Tools and Sounds**
- Every result shows the stats GameBanana actually provides: author, downloads, likes, views, dates, and other returned counts
- Missing stats stay missing—FunkForge does not invent values
- Sort by downloads / likes / newest / recently updated / A→Z
- Load another page when you want more results

### 📁 Installed
- Review your library, folder size, original download name, and install date
- Open a mod's folder or source page, launch a detected executable, or remove the install
- Files-only mods are clearly distinguished from standalone games

### 🎨 Interface
- Compact left-side navigation for Discover, Installed, and Activity
- Settings opens from a small gear button and stays out of the way until needed
- Native Qt widgets, keyboard focus, accessible labels, and clear loading/error states

### 🔄 Updates
- Settings checks the official GitHub Releases feed and links to the real release page
- The browser preview can check the same feed; a browser cannot replace a native desktop installation

### ⚡ Under the hood
- C++ network client follows HTTPS redirects only and checks real GameBanana responses before install
- ZIP and ZIP64 extraction rejects traversal, symlinks, encrypted entries, and corrupt payloads
- Installs stage in the Mods folder and are only surfaced in the library after extraction succeeds

---

## 📂 Where is my mods folder?

The current C++ app keeps the selected folder visible at the bottom of the sidebar:

```
┌─ Sidebar ──────────┐
│  ⌕  Discover       │
│  ▣  Installed · 3  │
│  ◷  Activity       │
│                    │
│  📁 MODS FOLDER    │
│  ~/FunkForgeMods   │
│  [ Change folder ] │
└────────────────────┘
```

Choose **Change folder** or open the small gear menu and use the folder picker.
The default is `~/FunkForgeMods` (`C:\Users\you\FunkForgeMods` on Windows).

---

## 🔒 Privacy

> **TL;DR — FunkForge uses GameBanana for mod content and GitHub Releases only
> to check for app updates. No telemetry, ever.**

| | |
|---|---|
| ✅ **No telemetry** | We do not track you. Ever. |
| ✅ **No analytics** | No Google Analytics, no pixels, no hidden callbacks. |
| ✅ **No ads** | Zero ads, zero sponsors. |
| ✅ **No accounts** | No sign-up, no login, no email. |
| ✅ **No data sold** | Nothing is shared or sold, because nothing is collected. |

FunkForge contacts **`gamebanana.com`** for search, previews and mod files, and
**GitHub Releases** for version checks and update downloads you explicitly start.
It does not send installed-mod lists, settings, account data or usage analytics.
There is no FunkForge server or telemetry backend.

Everything is stored locally. The previous v2.0.2 Electron build uses its
platform app-data folder. The C++ rebuild uses Qt's platform settings store and
keeps its activity file under the platform application-data directory.

**Verify it yourself:** inspect `cpp/src/gamebanana_client.cpp` for the
GameBanana and GitHub endpoints. The C++ app does not upload installed-mod
lists, settings, or activity history.

---

## 🛠️ Developing

The C++ rebuild requires **C++20**, **CMake 3.21+**, and **Qt 6.9.2+** with Core,
Gui, Widgets, Network, and Concurrent. Node 18+ is still used for the browser
preview, legacy Electron edition, and JavaScript tests.

```bash
git clone https://github.com/Makerxm800/FunkForge.git
cd FunkForge

npm start             # configure, build, and run the native C++/Qt app
npm run build:native  # build only
npm run test:native   # build and run the C++ safety/metadata tests
npm run preview       # run the existing browser preview
npm run start:electron # launch the previous Electron desktop edition
```

The browser preview is the older HTTP-backed UI and is kept separate from the
native Qt desktop rebuild.

### Project layout

```
cpp/
  src/                Qt desktop UI, GameBanana client, and install workflow
  src/archive_utils.* safe ZIP/ZIP64 extraction and path checks
  third_party/miniz/  miniz ZIP/ZIP64 dependency (MIT license included)
  tests/              native archive-safety and metadata tests
electron/             previous v2.0.2 desktop edition and browser API
renderer/             browser preview for the previous edition
assets/               shared logo artwork
legacy/python/        pre-2.0 Python/tkinter version
```

GitHub Actions builds the C++ app and runs its native tests on Windows, macOS,
and Linux through `.github/workflows/cpp-ci.yml`.

### Existing release installers

```bash
npm run icons      # regenerate legacy Electron icons
npm run dist:win   # previous Electron Windows NSIS + portable builds
npm run dist:mac   # previous Electron macOS dmg + zip
npm run dist:linux # previous Electron AppImage + deb
```

The published v2.0.2 installers are still the Electron edition. Native Qt
release packaging will replace these only after the C++ build and installers
are verified.

---

## 🙏 Credits

Built by **Makerxm800**.

*Friday Night Funkin'* is made by **The Funkin' Crew Inc.**
FunkForge is an **UNOFFICIAL fan tool** and is not affiliated with or endorsed
by them. Mod data comes from **GameBanana**; all mods belong to their
respective creators.

---

## 📜 License

**MIT** — free to use, modify and share. See [License](License).

**FunkForge (Beta) v2.0.2 release · native C++/Qt rebuild in progress** 🎤🔥
