<div align="center">

<img src="assets/logo.png" alt="FunkForge logo" width="110">

# FunkForge (Beta)

**The Friday Night Funkin' mod downloader.**

Browse, download and manage FNF mods — with live stats, one-click install,
and a hand-picked Engines & Tools tab.

<img src="docs/screenshots/hero.png" alt="FunkForge Discover tab with live mod stats" width="520">

</div>

## Download

| Platform | Get this |
|---|---|
| Windows | `FunkForge-Beta-*-win.exe` (installer) or `*-portable.exe` |
| macOS | `FunkForge-Beta-*-arm64-mac.dmg` (Apple Silicon) or `*-x64-mac.dmg` (Intel) |
| Linux | `FunkForge-Beta-*.AppImage` (`chmod +x`, then run) or `*.deb` |

Grab the latest from the [Releases page](https://github.com/Makerxm800/FunkForge/releases).

> Builds are unsigned (free hobby project), so Windows SmartScreen / macOS
> Gatekeeper may warn on first launch. Choose **More info → Run anyway** on
> Windows, or right-click → **Open** on macOS — once.

## How to use

1. **Discover** — search or browse mods. Downloads, likes and views are live from GameBanana.
2. **Click a mod → Install** — FunkForge downloads and unpacks it for you, with progress.
3. **Installed** — launch, manage or uninstall your mods. They live in `~/FunkForgeMods` by default.

Want FPS Plus, Psych Engine or the official game? They're in the **Tools** tab.

## Features

- Live GameBanana stats on every card — downloads, likes, views
- Search mods, tools and sounds; sort by downloads, likes, views or newest
- One-click install with download progress (zip, 7z and rar supported)
- Curated **Engines & Tools** tab: FPS Plus, Psych, Codename, Kade, official Funkin'
- Installed manager with launch + uninstall, plus install history
- 7 themes with swatch picker, grid/list layouts, keyboard shortcuts (`/` search, `Esc` close)
- **Check for updates** in Settings (manual, or optional auto-check — off by default)

## Screenshots

| Discover — live stats | Engines & Tools |
|---|---|
| ![Discover](docs/screenshots/discover.png) | ![Tools](docs/screenshots/tools.png) |

| Mod detail | Installed |
|---|---|
| ![Detail](docs/screenshots/detail.png) | ![Installed](docs/screenshots/installed.png) |

![Settings](docs/screenshots/settings.png)

## Privacy

No accounts, no ads, no telemetry. FunkForge talks to **GameBanana** for mods
and stats, and to **GitHub** only when you check for updates.

## Build from source

```bash
npm install
npm start          # run the app
npm test           # run tests
npm run dist:win   # or dist:mac / dist:linux
```

## Credits

- Mods and stats: [GameBanana](https://gamebanana.com/games/8694) and their authors
- Friday Night Funkin' by The Funkin' Crew

MIT License — see [LICENSE](LICENSE).
