# Changelog

All notable changes to StreamGrab are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The English name in the Chrome Web Store is "StreamGrab - Video Downloader" again, with the summary of 1.0.0.
  The other ten languages keep theirs. The README opens with what the extension is and answers more questions.

## [1.6.2] - 2026-12-25

### Fixed

- **A video saved without its sound, or in a lower quality than asked for,** when Download was pressed while the sound
  of a quality was still being checked. The best quality is now the default from the moment it is listed,
  and the download waits for the check, 10 seconds at most. When no sound is found, nothing is saved until
  Download is pressed again, with the "no sound" warning in view.
- **A player's advertisement was listed**, often twice, the second time under the title of the page's own video. Google's
  ad files are now hidden as likely ads whatever their length.
- **A video whose link is signed anew on every request** was listed twice, once for the player's link and once for the
  page's. It is now one row, recognised by the size and the first bytes of the file, and removing it keeps
  both links away.
- **"Show in folder" did nothing** after Chrome's download list was cleared. It now opens the Downloads folder and
  says so, with where the file was saved. A file that was deleted or moved is marked "File missing" in the
  Queue too, and the first time the popup is opened.
- **A name typed with a video's ending**, such as "clip.mp4", was saved as "clip.mp4.mp4".
- **Pages that are not web pages**, such as `chrome://` and blank pages, asked to start a video; they now say
  "Nothing to detect here".

### Changed

- In the Queue, failed and cancelled downloads now stand above the finished ones.

## [1.6.1] - 2026-12-25

### Changed

- **Qualities of upright videos** are named as players name them, by the shorter side of the picture:
  720 x 1280 is "720p", no longer "1280p". The preferred resolution in Settings goes by the same
  number, so it no longer takes a lower quality of an upright video than it should.
- **A quality without sound** is marked "no sound" in the list of qualities, with a warning under the video.
- **A long feed** no longer fills the list: the popup shows the video being watched and the 10 newest,
  newest first; older ones are folded under "Videos scrolled past (N)". "Select all" covers the open
  list. A tab keeps at most 50 videos (100 before), never giving up the one being watched or one with
  an unfinished download.
- **When the browser's session storage is nearly full**, the lists of pages already left are forgotten
  first, then the oldest videos, instead of a list no longer being saved.

- **All qualities of a video, not only the one the player loaded**, where the page keeps their links beside
  its player, as many social and short-video sites do. They appear about half a second after the popup opens, each checked
  by its first bytes, with one entry per resolution and codec. Reading them changes nothing in the page and stays on your
  computer. See the [privacy policy](docs/PRIVACY.md).
- **Retry finds new links** for such a video when the old ones have expired, while its page is open.

### Fixed

- **The overall progress in the Queue** stayed at 0.0% while files were saved whole. It is now the bytes
  received out of all bytes of the running downloads, so a large video counts for more than a small one.
- **Videos in a home feed** that mixes pictures, texts and videos are named after their author and caption, no
  longer after the page. A post in a group is named after the member who posted it.
- **Videos named only after the site**: where a page's title is no more than the site's name and the post is built in a
  way StreamGrab does not know, the name is now read from the heading and the text of the video's own post, for example of a
  video opened from a group. When it is not sure whose post it is, the video keeps the page's title.
- **Missing qualities, and one video in two or three rows**, on pages whose player adds something of its own to
  the links it is given: mostly short videos and videos opened by a link.
- **The video being watched** was not put first, nor named after its post, when the player shows its picture a
  pixel or two larger or smaller than the file says.
- **A post with an advertisement** is no longer named after the advertisement's text.
- **"No sound was found" for videos that have sound**: when a feed is scrolled fast and the page gives up
  its request for the sound, when another quality is chosen in the player, and when another file is
  loaded at the same moment. The sound a page names is found even when the player never loaded it. While a file that may be the sound is being checked, the row no longer
  says that the sound is missing.
- **A crafted DASH manifest** of a few hundred bytes could stop the extension's background worker (out of
  memory). A manifest that stands for an impossible number of segments, or of characters, is now
  refused. This was also so before 1.6.1.

## [1.6.0] - 2026-12-23

Videos of social networks and short-video sites: what a player loads by script. No new permission.

### Added

- **Videos a player loads by script**: MP4 and WebM files that a page fetches itself (as many social
  networks and short-video sites do) are now listed and can be downloaded, one row per video. When the
  picture and the sound are two files, they are downloaded together and merged; the qualities the
  player loaded are offered in one row. When no sound can be found for sure, the row says so instead
  of guessing. Segments and tracks of a listed stream, short silent animations and subtitles are not
  listed.

### Changed

- **The video being watched comes first** in the Detected list, when the page says for sure which one
  it is; otherwise the list keeps its order. Rows do not move once the pointer is on the list.
- **Each video has its own picture** on pages with several players or with one player that shows one
  video after the other: a player is matched to its video by length and picture size. When two
  videos fit, neither takes the picture of the player.
- **Names of the videos of a feed**: a video is named after its author and caption, without emoji, instead of the
  page's title, which is the same for every video there; the file name follows. When the page does not
  say for sure who posted it, the page's title stays.
- **File names** made by StreamGrab no longer have accents, and a long title is cut at 80 letters:
  "Phim hay – Tập 1" is saved as `Phim_hay_Tap_1_1080p.mp4`. The lists still show the full title. Letters of other scripts stay. A name you type is
  kept as typed.
- **Feeds**: when a site opens a page per video without loading a new document, the video being
  played is listed also when the page before loaded it. A short video with sound is no longer hidden
  because its file is small, nor are videos of a feed because a few of them have the same length.
- A small animation of the page whose MP4 index comes last is now recognised as a short clip and
  hidden with the other ads and previews.

### Fixed

- **A web page saved before the video** (`.htm`): when a site gives a file only to its own page, Chrome's
  download got a web page first, and asked where to save it when Chrome is set to ask for every file.
  StreamGrab now fetches such a file the right way at once.

## [1.5.0] - 2026-12-15

Eleven languages and a rating tab. No new permission.

### Added

- **Eleven languages**: English, Vietnamese, Spanish, Portuguese (Brazil), French, German, Russian,
  Indonesian, Japanese, Korean and Chinese (Simplified). Settings > Appearance has a **Language**
  setting ("Follow Chrome" by default); the popup and the notifications switch at once. Text the
  extension saved with a task before 1.5.0 keeps its English wording. Only Vietnamese was drafted
  for review by the owner; the other nine are machine translations, and fixes are welcome.
- **Rating tab**: after 5 successful downloads (counted from 1.5.0) a "Rate" tab appears at the
  right end of the tab bar, with the store review link and a "Report a problem" link. "Rate" or
  "Don't ask again" removes it for good; both links also stay in About. Nothing is sent anywhere:
  the count is kept in the extension's own storage.
- The store name is now "StreamGrab - Video Downloader & Recorder" and its summary mentions live
  streams.

### Fixed

- Cancelling a download right after it started could fail while the engine was still starting
  ("Receiving end does not exist"); the task is now cleaned up.
- Outlined buttons (secondary, download) showed no outline.
- Clicking a Settings row's label or the space beside a select focused the select and left a
  focus ring.

## [1.4.2] - 2026-12-12

A fix for videos whose player loads its manifest as JSON. No new feature and no new permission.

### Fixed

- Videos whose player stopped using HLS and loads one DASH manifest as a `playlist.json` (a JSON
  file, not an MPD) are detected again. The request used to be dropped before its body was
  looked at, so nothing was listed.
- Such a manifest lists one quality per height (H.264 first, then AV1, then HEVC; HDR only when
  nothing else has that height). Segments by byte range and as separate files, the init segment
  sent inline in the JSON, and a missing audio track are all handled by the existing DASH path
  (quality choice, merging, previews, resume).

## [1.4.1] - 2026-12-11

Fixes after 1.4.0 and a wider, shorter popup. No new feature and no new permission.

### Fixed

- The frame of a video as it plays (the preview picture) is no longer lost for a short looping
  clip: a miss while the video seeks or has no current frame is not counted as a try, and the
  next try comes soon after instead of on a fixed 2 s period that could match the loop.
- The recording's quality-change warning no longer blames the window size. It says the player on
  Auto changes quality with the connection speed or the player size, and advises picking a fixed
  quality in the player before recording.

### Changed

- **The popup is 480 × 520** (was 400 × 560). Detected rows put the controls beside the preview
  picture, so about three rows fit in view; the open Record panel stops at 160 px; the Queue
  summary is one line (label, bar, speed); Completed, Settings and About wrap less.

## [1.4.0] - 2026-12-11

Optimisation and bug fixes. No new feature and no new permission.

### Fixed

- A video of the page you just left no longer joins the new page's list; the Queue count no
  longer sticks when you leave Detected while a grab is starting; Settings sliders no longer jump
  back while you drag them.
- Recording: a page that cannot be armed no longer leaves a task behind, two recordings of one tab
  can no longer start, and Stop before the page connects no longer keeps the video at 2x/4x for
  30 s. Recordings and Retries now start one at a time.
- A quick Retry no longer leaves a task stuck in "downloading".
- Empty subtitle segments are complete at once (they were retried for about 11 s each).
- On HTTP 429/503 every worker of a task waits for the server's delay, so the task no longer
  fails because only one worker backed off.
- A stream with more pieces than FFmpeg can open (8192) now fails before FFmpeg with a message
  that says why and that Retry will not help.

### Changed

- **Faster and lighter.** The task list is kept in memory in the background worker and only
  active tasks write progress; the popup re-renders only the row whose progress changed, and the
  clock runs only in running rows. Merging reads each segment's head once, in parallel; saving a
  finished file no longer holds the merge slot (FFmpeg stays loaded for the next task); parts are
  copied once before they are stored.
- Detection does less work: the page script scans again only after a change to a video, source or
  track element, an HLS playlist of a known master is folded without being fetched, a URL-only
  change is saved after 10 s, and finding streams does not load every open tab.
- Video checks ask without the Referer header rule first and install the rule only when the
  server refuses, so pages whose videos need no header no longer clear the browser's back/forward
  cache. Downloads and previews still hold a rule for their length.
- The popup header shows the version from the manifest without waking the worker, Completed
  searches downloads once, and Queue shows nothing until settings are read (no "No downloads"
  flash).

### Notes

- Not measured: the real CPU and request savings. A late report from a page you left can still
  join the next page's list when the page reports the source itself.

## [1.3.1] - 2026-12-05

### Added

- **Preview pictures for recordings.** A recording's row in Queue and Completed now shows a
  picture of the video being recorded instead of the static icon. The picture is taken from the
  page's player a few seconds after the first media is stored (asked again a few times while it
  is still black, for example a fade-in or an ad slot), also for a player inside an iframe.

### Notes

- No new permission. DRM-protected videos, a locked canvas or a tab closed before the picture
  keeps the icon; a recording that was left from 1.3.0 keeps the icon too. The picture can be an
  ad the player showed first.

## [1.3.0] - 2026-12-04

### Added

- **Record from the page.** A new "Record from the page" section under Detected lists the videos
  a page is playing (the top frame and frames known to hold a video) and records the one you
  pick: live streams, and players that hide their segment addresses. The page reloads once so
  the recorder is in place before the player starts; the video is recorded from its start (or the
  live edge) and saved as one MP4 file, from the original data, not re-encoded. A video that is
  not live can be recorded at 2× or 4× so a long one does not take as long as it plays.
- The Queue shows a recording as "Recording · time · size" with Stop (keeps and merges what was
  recorded) and Cancel (discards), and notes "Player paused", "Quality changed" (with a hover
  hint) and the speed. Queue and Completed say why a recording ended (stopped, the video ended,
  the page was closed or left, the size or time limit, an error, interrupted). A recording cut
  short by a crash or restart is finished and merged on the next start; recorded data is never
  discarded by itself.
- Merging fixes for recordings: empty fMP4 samples are dropped, each track is probed from its
  first run, and runs are placed by media time with gaps kept.

### Notes

- **No new permissions and no new install warning.** The recorder is a content script declared in
  the manifest (a page-world hook plus a bridge). It does nothing until you press Record: it only
  reads a one-time mark in the page's `sessionStorage`, then wraps the page's media buffers for
  that one load. Not on YouTube, and DRM-protected videos are refused. See PRIVACY.md.
- The tab must stay open and the video keep playing while recording; keep the sound on or the
  window visible, because Chrome pauses a muted video in a hidden tab. Some players draw the part
  after a picture-size change wrongly (the file keeps the first size): keep the window size.
- Live streams are still not listed for download (their segments are not saved); recording from
  the player is the way to save them.

## [1.2.4] - 2026-11-27

### Changed

- Previews show faster. The popup makes the cheap pictures (the player's frame, a poster, a page
  picture) in their own lane, so a slow video's frame never holds them back, and it starts its
  hidden helper page early. A video that has played shows its player frame first.
- Posters and page pictures of listed videos are fetched in the background after the page has
  loaded (one at a time, at most about 10 a page, low priority, without cookies or Referer), so
  most tiles already have their picture when the popup opens. A refused one is left to the popup.
- A frame of a video is kept as it plays (after about 1.5 seconds, when the page is idle, at most
  5 a page, never in a hidden tab), so a video you watched has its picture at once.

### Notes

- No new permissions. The background pictures are extra requests to the page's own servers; see
  PRIVACY.md.

## [1.2.3] - 2026-11-26

### Fixed

- A video could stay "Inspecting…" until a download from the same server ended, when that
  download came from another page of the site (its Referer rule held the server). The check now
  gets a rule for its own URL and goes ahead at once, and waiting for a rule can no longer outlast
  the 15-second request timeout, so a stuck check never holds back detection in other tabs.

## [1.2.2] - 2026-11-24

### Changed

- Hidden ads and previews now sit in their own folded section at the end of the Detected list
  ("N hidden as likely ads or previews"), instead of mixing into the list when shown. "Select all"
  ticks the videos of the list only; a hidden one can still be ticked by hand.

### Fixed

- The junk filter now hides a page's grid of hover previews. Three or more different videos of
  one family (same host, same folder name, same file type, same picture height) are hidden when
  their paths all name a preview and each is under a minute, or when they all have the same
  length, however long. Before, a preview a moment longer than 15 seconds was always listed, so a
  page of 15.1-second previews listed every one. The qualities of one video are never taken for a
  grid. Real videos cut to one length (story segments, stock clips) may be hidden too; "Show"
  lists them.
- On a page with only previews, the one entry the filter keeps listed no longer changes each time
  another preview appears or finishes inspection.

## [1.2.1] - 2026-11-24

### Fixed

- After Back or Forward the list no longer shows videos of the page before. On single-page
  sites (pages that change without loading a new page) each page now lists its own videos,
  instead of every video watched in the tab piling up. A page Chrome shows again from its
  back/forward cache gets its list back. No new permission.
- On sites whose own service worker loads their pages, the list now starts anew with each page,
  instead of keeping every video seen in the tab.

## [1.2.0] - 2026-11-23

### Added

- Video previews: each detected video shows a picture instead of the static icon, in Detected,
  Queue and Completed. The picture is the first of: the `poster` of the page's `<video>`; the frame
  the page's own player shows now; a frame at about 10% of the length, made from an MP4 / WebM
  file or from one segment of an HLS / DASH stream with fMP4 segments; a picture the page declares
  for the video (a schema.org `VideoObject` `thumbnailUrl`, or `og:image` of a video page); else
  the icon. Previews are made when a row becomes visible and cached; a DRM stream gets only a
  picture the page gives. HLS with MPEG-TS segments, live streams and encrypted streams (other
  than AES-128) keep the icon unless the page gives a picture.
- No new permission and no setting: previews are always on.

### Fixed

- A preview is found for an MSE player placed after an empty ad-slot `<video>`.
- Every `EXT-X-MEDIA` playlist of an HLS master is folded into it.

## [1.1.0] - 2026-11-23

### Added

- Junk filter: likely ads, thumbnails, sprite sheets and hover previews are no longer listed. A
  video is hidden when it comes from a known ad host, or when it is short and has one more weak
  signal (a path word such as `thumb` or `preview`, a small file, or a low picture). Live streams,
  videos of a minute or more and a page's best guess at its main video are never hidden.
- The popup shows "N ads or previews hidden · Show" to list them until it closes; shown ones are
  tagged "Likely an ad" or "Likely a preview". The toolbar badge and Select all count only listed
  videos, and the popup says so when a page has only ads or previews.
- Setting "Hide ads and previews" (Settings > Detection, on by default).
- The length of an MP4 / WebM file is read from its first bytes (no extra request) and shown in the
  popup and the Completed tab.

### Changed

- Settings is grouped into Downloads, Subtitles, Detection and Appearance sections, each with a
  bold heading that folds its options (the choice is remembered). "Remove finished tasks" moved
  into Downloads.

## [1.0.0] - 2026-11-23

### Changed

- The extension is named "StreamGrab - Video Downloader" in Chrome and on the store, with a
  summary in everyday words: "Video downloader for websites: pick the quality and save one MP4
  file with sound and subtitles. Supports HLS (m3u8) and DASH." The toolbar title stays
  "StreamGrab".
- The project moved to a new GitHub repository,
  [s1lent112001/stream-grab](https://github.com/s1lent112001/stream-grab). The About page, the
  README and the privacy policy link to it. Versions before 1.0.0 have no tags or release ZIPs
  there.
- The README installs from the Chrome Web Store first; the release ZIPs on GitHub are now real ZIP
  files (earlier ones were tar archives named `.zip`).
- The privacy policy lists each permission and why it is needed.

### Removed

- Chrome Web Store listing material (`docs/STORE.md`, `docs/store/`, the store screenshot
  scripts and `npm run store:assets`): the repository keeps the app's source and documentation.

## 0.9.0 - 2026-11-13

First version submitted to the Chrome Web Store as a public listing.

### Fixed

- A finished download could be fetched a second time and its segments deleted before the merge
  ("The downloaded data is gone"): the engine now ignores a job list the service worker sent before
  it learned the outcome. The same for a merge that failed (its segments were deleted, so Retry
  downloaded everything again).
- After Chrome crashed during a video Chrome downloads itself, the task could fail with "The
  download was removed from Chrome's downloads" on Chrome 116: at startup StreamGrab now waits a few
  seconds for Chrome to list its earlier downloads.

### Changed

- Tested on Chrome 116 (`minimum_chrome_version`) with the end-to-end suite.

## 0.8.0 - 2026-11-13

Preparation for the Chrome Web Store.

### Added

- **About** screen in the popup: version, a "Support on Ko-fi" panel, license (GPL-3.0-or-later,
  with FFmpeg.wasm's GPL-2.0-or-later), source code, Report a problem (GitHub Issues) and What's
  new (this changelog).
- A quiet line under every tab: "StreamGrab is free. Support on Ko-fi" and the way into About.
  Donating is voluntary and unlocks nothing. GitHub shows a Sponsor button
  (`.github/FUNDING.yml`).
- Privacy policy ([docs/PRIVACY.md](docs/PRIVACY.md)): StreamGrab collects no data.
- Chrome Web Store listing text, permission justifications, store icon, screenshots and promo
  tile (removed from the repository later).

### Changed

- **YouTube is not supported**, as the Chrome Web Store requires: videos of `youtube.com`,
  `youtu.be`, `youtube-nocookie.com`, `youtubekids.com`, `googlevideo.com` and
  `youtube.googleapis.com` are not detected or
  downloaded, the content script does not run there, and the popup says the site is not
  supported. Queued tasks of those sites from an earlier version fail with that message.
- Every permission was checked against its use; none could be dropped.

## 0.7.2 - 2026-11-13

### Fixed

- Subtitles a site's player loads as a separate WebVTT file (outside the HLS/DASH manifest and
  without a `<track>`, often named like `captions.zh.vtt.r20240612`) were never offered. They are
  now detected when the player loads them, checked once, named by their language, and offered
  under Options with every video of the page. They are saved as files or added to the video like
  a manifest's subtitles, timed from the video's start.
- When the page's player shifts such a file's subtitles (seen on a site that shows every line
  4.56 s later than the file says), the saved subtitles are shifted the same way, read from the
  cues the player holds, so they match the video as the site plays it.

## 0.7.1 - 2026-11-12

### Fixed

- The Queue tab count no longer jumps before the grab animation: it keeps its old value until the
  poster tile lands on the tab, then updates and bumps.

## 0.7.0 - 2026-11-12

### Added

- **Subtitles.** WebVTT subtitles from HLS `TYPE=SUBTITLES` renditions, DASH text tracks
  (`text/vtt`) and the `<track>` elements of a page's `<video>` are listed under *Options* of a
  video in the Detected tab and picked like audio tracks. Segmented subtitles are joined into one
  file and timed to match the merged video.
- **Where subtitles go** (Settings): *Files* (default, saved next to the video as
  `<video name>.<language>.srt`), *In video* (embedded in the MKV, or as `mov_text` in the MP4) or
  *Both*. A merge that fails with subtitles is run again without them, and they are saved as files.
  Progressive files always get separate files.
- **Subtitle files** (Settings): SRT (default) or WebVTT. **Subtitle languages** (Settings): the
  languages ticked by default, for example `en, pt-BR`; empty means none.
- The Completed tab shows a *Subtitles* line for each video (in video, file saved, or the error).

### Known limits

- Subtitles inside fMP4 (`wvtt`, `stpp`/TTML), CEA-608/708 captions inside the video, image
  subtitles and burned-in subtitles are not supported. A subtitle that cannot be downloaded never
  fails the video.

## 0.6.0 - 2026-11-11

### Added

- **Resume of video files the extension downloads itself** (sites that need the page's Referer):
  the file is written to disk in the extension's private storage and continues from where it
  stopped after an error, a Retry or a browser restart, when the server sends a strong `ETag` or
  `Last-Modified`. Without one it starts again from the beginning, as Chrome does.
- **Save as MKV**: a task set to MP4 that fails because MP4 cannot hold its codecs now shows a
  *Save as MKV* button, which merges the stored segments again without downloading. The MP4
  setting itself is unchanged.

### Changed

- The size estimate includes audio sooner: the first segments of every track are downloaded first.
- Such files no longer sit in Chrome's memory while downloading (OPFS instead of Blob parts).

## 0.5.0 - 2026-11-10

### Changed

- **New popup design, "Claw"**: a new look for all four pages (Detected, Queue, Completed,
  Settings) with a bundled font (Bricolage Grotesque), a tangerine and ink palette, a new toolbar
  icon, thumbnail tiles, pill controls and an animation when a download is queued. The toolbar
  badge count is now ink instead of indigo. Nothing about how StreamGrab works changed. The design
  is described in [docs/DESIGN.md](docs/DESIGN.md).

### Added

- **Theme** (Settings, and a sun/moon button in the header): System (default), Light or Dark.
  The popup opens in the right theme without a flash.

## 0.4.0 - 2026-11-09

### Added

- **Save in a subfolder** (Settings): videos go to a folder inside Chrome's download folder, such
  as `StreamGrab` or `Videos/StreamGrab` (default empty: the download folder itself, as before).
  What is typed is cleaned like file names; `..` and full paths are refused with a reason. Chrome
  creates the folder; a folder that cannot be created or a path that is too long fails the task
  with a message saying so (Retry after changing the folder).
- **Completed tab: Remove all** (after a confirmation) and **Remove missing (N)** (only while
  saved files are missing). Both remove entries only; the files stay on disk.

### Changed

- **Merging a large video no longer takes 1–2 GB of Chrome's memory**: FFmpeg writes the merged
  file straight to disk, in the extension's private file system (OPFS), instead of Blob parts
  Chrome kept in its browser process until the save completed. The file is deleted once Chrome
  has saved its copy, when the merge fails or is cancelled, and, if the browser closed mid-merge,
  at the next start. A disk that fills up while merging now says so ("Free up disk space, then
  press Retry"). Where OPFS cannot be used, merging works in memory as before.

### Fixed

- **Live pages no longer flood the Detected list**: a live stream's playlist reloads (LL-HLS
  `_HLS_msn`/`_HLS_part`, `t=` and other changing queries) each became a new entry and a new
  request, up to 99+ on the badge, evicting the page's real videos. Live manifests (they cannot be
  downloaded yet) are no longer listed, and their reloads are not fetched again until the next
  page. A page with both a VOD and a live still lists the VOD. A broken VOD playlist without
  `#EXT-X-ENDLIST` counts as live and is hidden too.

## 0.3.0 - 2026-11-06

Format release: progressive MP4 and WebM files are detected and downloaded as they are, through
the existing queue, task store and popup. HLS and DASH work as in 0.2.0, with several merge fixes.

### Added

- **Progressive MP4/WebM detection**: files played by a `<video>` element (webRequest resource type
  `media`, by Content-Type or, with a generic one, by `.mp4`/`.m4v`/`.webm`) and files referenced
  by `<video src>`/`<source>`. Each candidate's first 64 KiB are read once, with the page's
  Referer/Origin, to tell a whole file (MP4 `ftyp`…, WebM EBML DocType `webm`) from a segment or
  initialization segment of a stream (native HLS playback), which is not listed. The listing
  records the container, MIME type, size, byte-range support and the server's file name. A link
  that redirects is listed once; requests by script (Media Source Extensions) stay ignored.
- **Progressive downloads**: the original file is saved byte for byte (no FFmpeg, no segments,
  nothing in IndexedDB), in its own container (`.mp4`/`.webm`), in one download slot of the
  existing queue. Chrome downloads it (`chrome.downloads`, with the site's cookies and Chrome's own
  resume); its progress (bytes, speed, ETA) is read once a second and shown in the Queue tab like
  any download. Cancel, Retry (continuing an interrupted download when Chrome can), Remove (also
  deleting a resumable partial file), notifications, Completed tab and duplicate prevention are
  the existing ones.
- **Files that need the page's Referer/Origin**: Chrome's own downloads cannot carry them
  (declarativeNetRequest rules never apply to `chrome.downloads` requests, checked in Chrome 157).
  When the server refuses Chrome's download (401, 403, 404, a web page instead of the video, or a
  size other than the detected one) and the task has a request context, the offscreen engine
  fetches the file with the page's Referer/Origin into Blob parts and hands it to Chrome, like a
  merged video.
- End-to-end tests for progressive files: detection, byte-for-byte downloads next to an HLS
  stream, the Referer fallback, cancel and retry, and a download interrupted by Chrome crashing
  or quitting. The local fixture site has a `/files` page (`npm run fixtures`).

### Fixed

- **A merged video came out a few seconds long** ("The merged file is much shorter than the
  video (30 of 7407 seconds)") when a site disguises its HLS segments as pictures (`.png` names, a
  small PNG or GIF before the MPEG-TS data): FFmpeg read them as one picture per segment. The bytes
  before the first MPEG-TS packet are now skipped when analysing and merging (the downloaded data
  is not changed), also for segments whose names give no container.
- **Timestamps that go back without a discontinuity in the manifest** (an intro or ad on its own
  timeline, a clock wrap) no longer squeeze the rest of the video onto a few seconds: such places
  start a run of their own, joined by the concat demuxer (fragmented MP4 always; MPEG-TS when the
  track is joined from several runs).
- Fragmented MP4 tracks with a new initialization segment at each discontinuity were reported as
  unreadable and their downloaded data discarded; they are now analysed by their first run.
- "The merged file is much shorter…" now quotes FFmpeg's last notable log line.

### Known limitations

- Chrome's own downloads send no Referer/Origin; the engine fallback needs the task's request
  context (lost after a browser restart until the video is played again), restarts from the
  beginning after a failure (no Range resume), and needs disk room for the file twice while
  Chrome saves it.
- Quitting Chrome normally cancels its running downloads: the task fails saying so, and Retry
  downloads the file again. After a crash, Chrome 157 completed the file but fetched it from the
  start; after Chrome resumes a download by itself, the file may take the URL's name instead of
  the chosen one (the Completed tab shows the real name).
- Progressive files show no resolution or codecs (they are not analysed by FFmpeg); their only
  quality is the file itself ("Single quality"). Audio-only files, Matroska/MOV and files fetched
  by script are not listed.

## 0.2.0 - 2026-11-06

UI/UX release: detailed download progress with size estimates and ETA, a compact Completed tab
and an easier Detected tab. Detection, parsing, downloading and merging work as in 0.1.0.

### Added

- **Queue: detailed progress per download** — percentage, completed / total segments,
  downloaded size, estimated total size, remaining size, current speed and estimated time left
  (ETA). Estimated values carry `~`; a total that cannot include a track yet (its first segments
  are not in) is shown as a lower bound with `+` and a tooltip.
- **Size and ETA estimates** (`src/core/download/estimate.ts`, shared by the engine and the
  popup): exact sizes when the manifest declares every segment's byte range; otherwise each
  track is extrapolated from its own completed segments (the engine downloads the video track
  before the audio tracks, so a per-task average would overestimate by up to 2×). ETA uses a
  time-based moving average of the speed and is withheld when there is not enough data (fewer
  than 3 segments of a track, a run younger than 3 s, zero speed, no segment count).
- **Stall detection**: a download that receives nothing for 8 s shows *Stalled* instead of a
  stale speed and ETA.
- The engine's progress reports carry per-track figures (`progress.tracks`) and an averaged
  speed (`progress.averageBytesPerSecond`); both are optional, so progress stored by 0.1.0 is
  still read (and estimated as a single track).
- **Completed: summary** of saved videos, their total size, and how many files are missing.
- **Completed: overflow menu (⋯)** holding *Remove from list*.
- **Detected: per-card quality selector and Download button**; the bulk button shows the number
  of selected videos (*Download selected (n)*).
- `STREAMGRAB_EXTENSION_DIR` lets the end-to-end tests run against another extension folder,
  e.g. an extracted release ZIP.
- `LICENSE`: StreamGrab is licensed under GPL-3.0-or-later (`license` field in `package.json`,
  License section in the README).
- README *Supported formats* section and an *Adding a streaming format* guide in
  `docs/ARCHITECTURE.md`.

### Changed

- **Queue items** are grouped into six states: Pending, Downloading, Processing, Completed,
  Failed and Cancelled (a downloaded task waiting for FFmpeg is *Processing*). FFmpeg's progress
  has its own violet bar and stage label ("Merging tracks 63%") under a "Downloaded · n segments ·
  size" line, separate from network progress. The output file name moved into the title tooltip.
- **Completed items** follow a compact hierarchy: title; protocol · resolution · duration · real
  file size (as saved by Chrome, not the downloaded segment bytes); codecs · audio layout ·
  container in smaller type; completion date. The file name is shown only when it differs from
  the title; manifest URLs are never shown. *Show in folder* is the primary action. A file that
  is no longer on disk is marked *File missing* (was "File moved or deleted").
- **Detected cards**: the title is the most prominent line; protocol, site and duration follow
  in smaller type; the manifest file name appears only to tell apart streams with the same
  title; codecs moved into the expandable options (audio tracks and file name); selected cards
  are highlighted; "Ready" is no longer shown as a badge.
- Visual consistency: shared button styles, badges, progress bars, hover and selection states,
  empty states with icons, and translucent dark-mode banners; same dark navy theme and indigo
  accent.
- The project, `package.json` and extension (`manifest.json`) descriptions are no longer limited
  to HLS and MPEG-DASH: StreamGrab is described as a downloader for online media streams, with
  HLS and MPEG-DASH listed as the formats supported so far.
- Popup texts on the Detected tab and the "Detect videos automatically" setting now refer to
  supported streams instead of naming HLS and DASH.

### Known limitations

- While the video track downloads, the audio track has no samples yet: the total, remaining
  size and ETA are lower bounds (`+`) until its first segments arrive. Usually audio is a small
  share of a video; for low-bitrate video it can be large.
- Estimates are of the downloaded data. The merged file is usually somewhat smaller (MPEG-TS
  overhead is removed); the Completed tab shows the real size.

## 0.1.0 - 2026-11-06

First release: a Chrome (Manifest V3) extension that detects, downloads and merges HLS and
MPEG-DASH streams entirely in the browser, with no server and no native helper.

### Added

- **Stream detection**: network monitoring (`webRequest`) and a content script find HLS and DASH
  manifests per tab, including extensionless manifests, manifests in iframes and
  `<video src="….m3u8">`; segments and API calls are ignored, duplicates are merged and
  DRM-protected streams are flagged.
- **HLS parsing**: master and media playlists, variants, alternative audio renditions,
  AES-128 keys, discontinuities and `EXT-X-MAP` initialization segments.
- **DASH parsing**: MPDs with SegmentTemplate, SegmentList and SegmentBase, multiple Periods
  with matching Representations, and audio adaptation sets.
- **Selection UI** (React + Tailwind popup): select one, several or all detected videos and
  choose quality, audio tracks, output format and file name.
- **Download engine**: persistent queue running in an offscreen document, segments downloaded
  in parallel with retries and backoff, AES-128 decryption, cancel and retry, and the page's
  Referer/Origin replayed through `declarativeNetRequest` rules.
- **Storage and recovery**: segments stored in IndexedDB with completion markers; downloads
  resume after Retry, a browser restart or an extension reload; disk-space guard; orphaned data
  cleaned up.
- **Merging**: bundled FFmpeg.wasm (`@ffmpeg/core` 0.12.10, loaded on demand in a Web Worker)
  merges video and audio by stream copy into MP4, or MKV when MP4 cannot hold the codecs,
  streaming the output without holding the whole file in memory.
- **Output**: files saved to the Downloads folder through `chrome.downloads` (never overwriting
  an existing file), temporary segments deleted, a completion notification shown, and a
  Completed tab listing saved videos.
- **Error handling and privacy**: clear error messages per failure type; signed URL tokens,
  cookies and credential headers redacted from logs.
- **Tooling and tests**: Vite build with dist verification, TypeScript checks, ESLint, Vitest
  unit and integration tests, an end-to-end test of the built extension in Chrome for Testing,
  and a local fixture site for manual checks (`npm run fixtures`).

### Known limitations

See [Known limitations](docs/ARCHITECTURE.md#known-limitations) in the architecture notes.
Notably: merging is stream copy only (no re-encoding); SAMPLE-AES and DRM-protected streams are
not supported; subtitles are ignored; the bundled FFmpeg.wasm core is licensed
GPL-2.0-or-later and adds 32 MB to the extension.

[Unreleased]: https://github.com/s1lent112001/stream-grab/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/s1lent112001/stream-grab/releases/tag/v1.0.0
