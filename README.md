<div align="center">

<img src="public/icons/icon-128.png" width="96" height="96" alt="StreamGrab icon">

# StreamGrab: open-source video downloader for Chrome

**StreamGrab is a free, open-source Chrome extension that downloads the videos a web page plays.**
It saves HLS (`.m3u8`), MPEG-DASH (`.mpd`), MP4 and WebM videos, merges the segments into one MP4
file with sound and subtitles, and records live streams. No account, no ads, no tracking, nothing
uploaded: everything happens in your browser.

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/mfdeanadgjolbgnbaimnbfohfgcldcok?label=Chrome%20Web%20Store&logo=googlechrome&logoColor=white&color=FF8A33)](https://chromewebstore.google.com/detail/mfdeanadgjolbgnbaimnbfohfgcldcok)
[![License: GPL-3.0](https://img.shields.io/github/license/s1lent112001/stream-grab?color=1B2030)](LICENSE)
[![Release](https://img.shields.io/github/v/release/s1lent112001/stream-grab?color=1B2030)](https://github.com/s1lent112001/stream-grab/releases)

![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-149ECA?logo=react&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-06B6D4?logo=tailwindcss&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-646CFF?logo=vite&logoColor=white)
![FFmpeg.wasm](https://img.shields.io/badge/FFmpeg.wasm-007808?logo=ffmpeg&logoColor=white)
![Vitest](https://img.shields.io/badge/Vitest-6E9F18?logo=vitest&logoColor=white)

[**Add to Chrome**](https://chromewebstore.google.com/detail/mfdeanadgjolbgnbaimnbfohfgcldcok) ·
[Watch the video](https://youtu.be/N6NNfwwRSJ8) ·
[What's new](CHANGELOG.md) ·
[Report a problem](https://github.com/s1lent112001/stream-grab/issues) ·
[Support on Ko-fi](https://ko-fi.com/s1lent91505)

<img src="docs/images/overview.png" width="800" alt="The StreamGrab popup listing three videos found on a page, two of them selected for download">

</div>

## What it does

Open a page that plays a video, click the StreamGrab icon, pick a video and press **Download**.
StreamGrab finds the streams the page loads, downloads their segments and merges video, audio and
subtitles into one MP4 file in your Downloads folder. No FFmpeg install and no companion app.

<div align="center">

https://github.com/user-attachments/assets/18c3b5d2-e597-4aed-a0f4-2710b84357a5

[Watch it on YouTube](https://youtu.be/N6NNfwwRSJ8)
</div>

- **Pick the quality**: every resolution the site offers, with the audio track and subtitles you
  want.
- **Social networks and short videos**: videos a player loads by script, also with picture and
  sound in two files, are saved as one MP4. The video you are watching comes first, named after its
  author and caption.
- **One file with sound**: video and audio are joined into one MP4 (or MKV when MP4 cannot hold
  them); subtitles are saved next to it as SRT or VTT, or put inside the video.
- **Several videos at once**: they download in the background, with progress, speed and time left.
  Close the popup, they keep going; after a crash or a browser restart they continue where they
  stopped.
- **Record live streams and `blob:` videos**: *Record from the page* saves what the page's player
  receives, in its original quality, for live streams and players that hide their video.
- **Embedded videos**: players a page embeds from another site are found too.
- **Big files are fine**: a video of several gigabytes is written straight to disk, not kept in
  memory.
- **A clean list**: likely ads and hover previews are hidden, each video shows a preview picture.
- **Eleven languages**, light and dark themes.
- **Private**: no server, no account, no tracking. Videos go from the site to your computer and
  nowhere else ([privacy policy](docs/PRIVACY.md)).

<div align="center">
<img src="docs/images/demo.gif" width="800" alt="Animation: two videos selected, downloaded in the Queue tab and saved as MP4 files">
</div>

## Supported formats

| Format | What StreamGrab does |
| --- | --- |
| HLS (`.m3u8`) | MPEG-TS and fMP4 segments, AES-128 encryption, every quality and audio track |
| MPEG-DASH (`.mpd`) | SegmentTemplate, SegmentList, SegmentBase; video and audio joined |
| MP4 and WebM files | Saved as they are, byte for byte; a picture file and a sound file are joined into one MP4 |
| Subtitles | WebVTT inside HLS and DASH, `<track>` files and files a player loads; saved as SRT or VTT, or inside the video |
| Live streams, hidden segments | Recorded from the page's player as one MP4 |

**Not supported:** DRM-protected videos (they are flagged, never downloaded) and YouTube (not
allowed by the Chrome Web Store).

## Install

**Chrome Web Store** (recommended): open the
[StreamGrab listing](https://chromewebstore.google.com/detail/mfdeanadgjolbgnbaimnbfohfgcldcok)
and choose **Add to Chrome**. Updates arrive automatically. Needs Chrome 116 or later.

**From a release ZIP:**

1. Download `StreamGrab-v<version>.zip` from the
   [releases page](https://github.com/s1lent112001/stream-grab/releases) and extract it.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Choose **Load unpacked** and select the extracted folder (the one that contains
   `manifest.json`).

## Frequently asked questions

### Is there a free, open-source video downloader extension for Chrome?

Yes. StreamGrab is free and open source (GPL-3.0). It saves HLS (`.m3u8`) and DASH streams as one MP4
with sound and subtitles, and MP4 and WebM files as they are. Everything runs inside the browser: no
FFmpeg install, no companion app, no account, no ads and no tracking. It is on the
[Chrome Web Store](https://chromewebstore.google.com/detail/mfdeanadgjolbgnbaimnbfohfgcldcok), and its
full source code is in this repository.

### Is there an open-source alternative to Video DownloadHelper?

Yes, StreamGrab is one for Chrome. It finds the videos a page plays, lets you pick the quality, sound
and subtitles, and joins them into one MP4 without a companion app or a paid version. It does not
support YouTube. StreamGrab is an independent project, not affiliated with Video DownloadHelper.

### How do I download a video from a website that has no download button?

Install StreamGrab, open the page and start the video, then click the StreamGrab icon. It lists the
videos the player loads; pick a quality and press **Download**.

### How do I save an m3u8 (HLS) or mpd (DASH) stream as MP4?

Play the video on its page. StreamGrab reads the playlist, downloads the segments in parallel,
decrypts AES-128 where the stream uses it, and merges everything into one MP4 without re-encoding.

### Can it download a `blob:` video?

A `blob:` address is not a file; it points to data the player builds in memory. The video behind it
is often an HLS or DASH stream, which StreamGrab lists. If nothing is listed, use *Record from the
page*.

### Which social networks does it work with?

Facebook, Instagram, TikTok, X and Douyin have been tried. Open the video or the feed, let it play,
then click the StreamGrab icon: the video you are watching comes first, named after its author and
caption. On Facebook only the quality the player is loading may be listed. These sites change their
players often, so [open an issue](https://github.com/s1lent112001/stream-grab/issues) if a video is
not found. StreamGrab is an independent project, not affiliated with any of them.

### Can it save subtitles?

Yes, as SRT or VTT files next to the video, inside the video, or both.

### Which videos can it not download?

DRM-protected videos (Widevine, PlayReady, FairPlay) and YouTube. No extension works on every site.

### Is it really free?

Yes, every feature, with no account and no ads. If it saves you time you can
[support it on Ko-fi](https://ko-fi.com/s1lent91505); nothing in the extension depends on it.

### Why does Chrome say it can "read and change all your data on all websites"?

Videos play on any site, so StreamGrab must see the media requests a page makes to find them, and
fetch the video from the site that hosts it. It never changes the pages you visit and sends
nothing anywhere. The full list of permissions and why each is needed is in the
[privacy policy](docs/PRIVACY.md).

### A video is not listed. What can I do?

Start playing it, then open the popup again. If it still does not show, try
*Record from the page*. If that fails too, [open an issue](https://github.com/s1lent112001/stream-grab/issues)
with the page's address.

### Where are the files saved?

In your Downloads folder, or a subfolder you choose in Settings. An existing file is never
overwritten.

### Does it upload my videos or browsing anywhere?

No. Downloading and joining (FFmpeg compiled to WebAssembly) run inside your browser.

### Is this the same as other projects named StreamGrab?

No. Several unrelated programs use the same name. This one is the Chrome extension by s1lent, with
the store ID `mfdeanadgjolbgnbaimnbfohfgcldcok`; it needs no desktop app and has no paid version.

## Languages

English, Vietnamese, Spanish, Portuguese (Brazil), French, German, Russian, Indonesian, Japanese,
Korean and Chinese (Simplified). Only English and Vietnamese were reviewed; the others are machine
translations, and fixes are welcome (`src/_locales/<language>/messages.json`).

## Development

StreamGrab is written in TypeScript: a Manifest V3 service worker, an offscreen document that runs
the download engine and FFmpeg.wasm in a Web Worker, and a React + Tailwind popup, built with Vite
and tested with Vitest and Chrome for Testing.

```bash
npm install
npm run build   # then load dist/ in chrome://extensions (Developer mode > Load unpacked)
```

Build, tests, the local test site and the source layout: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
Design and known limitations: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Planned versions:
[docs/ROADMAP.md](docs/ROADMAP.md). Every release: [CHANGELOG.md](CHANGELOG.md).

## Support

Bugs and requests go to [GitHub Issues](https://github.com/s1lent112001/stream-grab/issues). In the
popup, *About* (under every tab) has the version, the license, the source code and
*Report a problem*.

## License

Copyright (C) 2026 s1lent112001.

StreamGrab is free software: you can redistribute it and/or modify it under the terms of the
GNU General Public License as published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version. See [LICENSE](LICENSE) for the full text
(SPDX: `GPL-3.0-or-later`).

The name "StreamGrab", the icon and the logo are not part of that license: forks must use their
own name and icon. See [TRADEMARK.md](TRADEMARK.md).

Bundled third-party components keep their own licenses: FFmpeg.wasm (`@ffmpeg/core`) is
GPL-2.0-or-later, `m3u8-parser` and `mpd-parser` are Apache-2.0, and React, `@xmldom/xmldom` and
the other runtime dependencies are MIT (`tldts` contains the Public Suffix List, MPL-2.0). The popup font, Bricolage Grotesque, is under the SIL Open
Font License 1.1 ([public/fonts/OFL.txt](public/fonts/OFL.txt), shipped as `fonts/OFL.txt`).
