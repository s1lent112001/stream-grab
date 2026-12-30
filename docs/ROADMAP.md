# StreamGrab roadmap

Plan agreed on 2026-11-11. Released versions are in [CHANGELOG.md](../CHANGELOG.md); v1.6.2
(a video never loses its sound, ads of players, Show in folder, 2026-12-25) is the latest.

StreamGrab is built and tested by one person. There is no beta group: the release candidate is
checked against the checklist below, and then the public Chrome Web Store listing collects real
use. 1.0.0 means "stable and public", not a feature milestone.

| Version | Content |
|---|---|
| v0.6.0 | Range resume for the progressive engine fallback; a failed forced-MP4 task switches to MKV and is merged again from the stored segments; audio size known earlier for estimates |
| v0.7.0 | Subtitles |
| v0.8.0 | Chrome Web Store preparation (below) |
| v0.9.0 | Chrome 116 check, then a **public** Chrome Web Store listing; multi-GB check during the review (below). Released 2026-11-13 |
| v0.9.x | Fixes asked for by the store review, and bugs reported after the listing; no new features |
| v1.0.0 | After 2–3 weeks on the store without serious bugs (checks and e2e pass on the newest Chrome and Chrome 116); new repository, store search (name, summary, description) done in full, uploaded to the store (below); no feature change |
| v1.1.0 | Junk filter, Settings in sections (below) |
| v1.2.0 | Video previews instead of the static icon (below) |
| v1.2.1 | Fix: after Back/Forward, on single-page sites and on sites whose service worker loads their pages, the list showed videos of other pages. Released 2026-11-24 |
| v1.2.2 | Junk filter hides a page's grid of previews (no length threshold); hidden videos in a folded section after the list. Released 2026-11-24 |
| v1.2.3 | Fix: a video stayed "Inspecting…" while a download from the same server, for another page, held its Referer rule (v1.4.0 Phase 1 item, done early). 2026-11-26 |
| v1.2.4 | Faster previews: popup lanes, pictures made before the popup opens, the frame of a video as it plays (below). Released 2026-11-27 |
| v1.3.0 | Record from the player, for live streams and players that hide their segments; no new permission (below) |
| v1.3.1 | Preview pictures for recordings in Queue and Completed, reusing the 1.2.x preview code (below). 2026-12-05 |
| v1.4.0 | Optimisation and bug fixes, no new feature (below); replaces the UI redesign (dropped 2026-11-24). 2026-12-11 |
| v1.4.1 | Fixes after 1.4.0: the frame of a short looping video, the quality-change warning's text, a wider and shorter popup (480 × 520) (below) |
| v1.5.0 | Eleven languages with a Language setting, and a rating tab that appears after 5 downloads (below); the next store update |
| v1.6.0 | Social networks: videos whose player loads MP4 / WebM files by script, also with picture and sound in two files, saved as one MP4; the video being watched comes first in the list (below) |
| v1.6.1 | Fixes after 1.6.0: every quality of a video and its sound, from the data the page keeps beside its player; the overall progress bar counts bytes; upright videos named as players do; long feeds folded (below). Released 2026-12-25 |
| v1.6.2 | Fixes after 1.6.1: a video is never saved without its sound because its check still runs; the ads of players hidden, and one file under two links listed once; Show in folder and "File missing"; small fixes in the popup (below). Released 2026-12-25 |
| v1.7.0 | Proposed, decided after v1.6.0: a download button on the video itself (below) |
| Later | fMP4 `wvtt` subtitles (deferred from 0.7.0, again on 2026-11-23); previews of HLS streams with MPEG-TS segments through FFmpeg (left out of 1.2.0); a two-level merge for streams with more than 8192 runs (left out of 1.4.0); no version yet |

Not planned: DRM, SAMPLE-AES, live download of segments (v1.3.0 records from the player instead), an "always ask where to save" setting (Chrome's own
setting does it), an Open file button (needs `downloads.open`), an FFmpeg upgrade, Edge and Firefox
versions (decided 2026-11-16: Chrome only).

## Funding: donate-only (decided 2026-11-12)

StreamGrab stays free and fully featured, funded by voluntary donations only (see the Donate link
item under v0.8.0). No paid plan, license check or feature limit is built for 0.x or 1.0.0.

A paid plan is a question for after v1.0.0, and only if there is real demand. If it comes:

- Only **new** features may be paid; nothing users already have for free is removed or limited.
- It needs its own payment provider (Chrome Web Store payments no longer exist), a license server,
  an updated privacy policy (a license check is a network call, so "nothing is sent anywhere" no
  longer holds) and a host permission for that server.
- Selling makes the developer a "trader" under the EU DSA: name and address shown publicly on the
  store listing.
- The code is GPL-3.0-or-later, so anyone can fork it without the check; the limit only stops
  ordinary users. The license stays GPL (the bundled FFmpeg core is GPL).
- The store description must not promise "free forever".

## v0.6.0: phases

1. Analysis and Chrome spikes (done 2026-11-11): a worker's OPFS sync access handle keeps every
   written byte when the offscreen document closes or Chrome is killed, and `Range` + `If-Range`
   from the offscreen document continue the file byte for byte.
2. Range resume of a video file the engine downloads (when the site needs the page's Referer):
   written to OPFS, continued after an error, a Retry or a browser restart. Without an `ETag` or
   `Last-Modified` from the server it starts again from the beginning, as Chrome does.
3. A failed forced-MP4 task gets a "Save as MKV" button that merges the stored segments again;
   the first segments of every track are fetched early so the size estimate includes audio sooner.
4. Regression tests, docs, release (done 2026-11-11).

## v0.7.0: subtitles

Scope agreed on 2026-11-12. Today every subtitle is dropped: HLS `TYPE=SUBTITLES` renditions and
DASH text adaptation sets are ignored, and the merge maps only video and audio.

- **Sources:** WebVTT text subtitles from HLS `TYPE=SUBTITLES` renditions (segmented `.vtt`),
  DASH text adaptation sets with `mimeType="text/vtt"` (one file or segments), and
  `<track src>` elements on a page's `<video>` for progressive MP4/WebM.
- **Joining:** segmented WebVTT is joined into one file (repeated headers removed) and its cue
  times are aligned with the video through `X-TIMESTAMP-MAP`.
- **Output:** by default each chosen subtitle is saved as a **separate file** next to the video
  (`.srt` by default; `.vtt` is a setting). A setting switches to embedding it in the merged file instead (MKV keeps
  WebVTT; MP4 needs `mov_text`) or doing both. Progressive files are never merged, so they always
  get separate files. Each track keeps its language and name, as audio tracks do.
- **UI:** subtitles are picked by language in the Detected tab, like audio tracks; Settings has
  default subtitle languages and the output mode.
- **Not planned:** subtitles inside fMP4 (`wvtt`, `stpp`/TTML; FFmpeg 5.1 handles them poorly),
  CEA-608/708 captions inside the video stream, image subtitles, burned-in subtitles.

Phases:

1. Analysis and Chrome spikes (done 2026-11-12): the bundled FFmpeg 5.1.4 core has the WebVTT
   demuxer, muxer and codec, the SRT muxer and the `mov_text` encoder; Matroska keeps WebVTT and
   both files still play in Chrome. A `STYLE` block makes its WebVTT demuxer drop every cue, so
   joined files leave it out. FFmpeg does not move a subtitle input to 0, so cues are written on
   the merged file's timeline and get no `-itsoffset`: `cue − LOCAL + MPEGTS/90000 − first PTS of
   the run + start of the run` (the concat demuxer starts a run at the sum of the earlier runs'
   durations), as hls.js does. A cue after the video's end lengthens the file, so cues are cut
   there. Chrome keeps `.vtt` for `text/vtt` and `.srt` for `application/x-subrip` (an untyped or
   `text/plain` Blob becomes `.txt`), from a blob: or a data: URL; `uniquify` renames a subtitle on
   its own, so its name is taken from the saved video's final name.
2. Parse HLS/DASH subtitle renditions and `<track>`, download and join WebVTT, save separate
   `.vtt`/`.srt` files; unit tests. Split in two:
   - 2a (done 2026-11-12): WebVTT parser, joiner (dedupe, split cues, cut to the video) and SRT
     writer; HLS `TYPE=SUBTITLES` and DASH `text/vtt` tracks (fMP4 text skipped); `<track>` of
     progressive files; subtitle lists in the Detected data, requests, tasks and the engine spec;
     Settings `subtitleFormat` (SRT by default).
   - 2b (done 2026-11-12): the engine downloads subtitle segments with the others (a subtitle
     playlist or segment that fails never fails the video), joins them on the merged file's
     timeline (joined runs probed one by one; a segment after a timestamp reset goes to the part it
     fits), and the files are saved after the video as `<video name>.<lang>.srt|vtt`; the task
     completes once they are saved. Progressive `<track>` files are fetched by the service worker
     and saved as data: URLs (at most 1.5 MB each). Cancel, Retry and a restart cover them.
     Not yet shown in the popup (Phase 3).
3. Embed in MKV/MP4 (when the setting asks for it), subtitle picker in the popup, Settings; e2e.
   Split in two:
   - 3a (done 2026-11-12): Settings `subtitleMode` (file by default, embed, both) and
     `subtitleLanguages`; the cues are timed before the merge and embedded after the audio
     (MKV keeps WebVTT, MP4 gets `mov_text`; language, name, none default, though FFmpeg's MP4
     muxer always enables the first one), cut at the video's expected end and counted when the
     result is checked. A merge that fails with subtitles is run again without them, and they are
     saved as files instead.
   - 3b (done 2026-11-12): subtitle picker in the Detected tab's Options (one track per
     Settings language ticked, in that order, never a forced one; a note says where they go),
     Settings rows for the languages, where subtitles go (Files / In video / Both) and the file
     format (SRT / WebVTT), and a Subtitles line in the Completed tab; e2e on a subtitled HLS
     demo stream through the real popup.
4. Regression tests, docs, release (docs and checks done 2026-11-12). fMP4 subtitles (`wvtt`) stay
   out: a real DASH stream with only `wvtt` text (Shaka's Angel One demo) shows none. A parser of
   its own (about 600 lines) is a candidate for a later version.

## v0.8.0: Chrome Web Store preparation

Done (2026-11-13). YouTube is blocked; no permission could be dropped; the About screen and the
Ko-fi line are in the popup; the privacy policy is [PRIVACY.md](PRIVACY.md) (no GitHub Pages site
needed). i18n was skipped. The plan as written:

- **Block YouTube** (`youtube.com`, `googlevideo.com`): the Chrome Web Store policy does not allow
  extensions that download YouTube videos, and this is the most common rejection for video
  downloaders. The code has no such block today.
- **Privacy policy page** (for example on GitHub Pages): everything runs in the browser, nothing
  is sent anywhere. Its URL goes into the store's Privacy practices tab.
- **Permission justifications** for the Privacy practices tab: `webRequest`,
  `declarativeNetRequestWithHostAccess`, `downloads`, `offscreen`, `unlimitedStorage`,
  `notifications`, the `http://*/*` and `https://*/*` host permissions, and the content script on
  every page. Drop any permission that turns out not to be needed. The broad host access means a
  longer, more careful review.
- **About section** in the popup: version, source link (GPL-3.0 and FFmpeg's GPL), a "Report a
  problem" link to GitHub Issues, and the donate link.
- **Donate link**: in the About section, the store description and the README
  (`.github/FUNDING.yml` adds GitHub's Sponsor button). It must stay voluntary: no feature behind
  it, no nagging popups, no misleading wording ("donate for faster downloads").
- Optional: i18n (English and Vietnamese).

## v0.9.0: self-test checklist

Automated tests (`npm run check`, `npm run test:e2e`) cover most behaviour. Changed on 2026-11-13:
the store listing comes first, and the 1–2 weeks of daily use on many sites is dropped (public store
users take that role, through the Report a problem link). Order:

1. **Chrome 116** (`minimum_chrome_version`): run the e2e suite in Chrome for Testing 116 before the
   first upload, because the store shows the minimum version. If it fails, raise the minimum version
   instead of changing code.
   Done 2026-11-13: Chrome for Testing 116.0.5845.96 passes (10 tests; the 2 that open the popup
   window need Chrome 127 for the test harness). Two failures were real bugs on every version, fixed
   in code: a stale job list made the engine download a finished task again and delete its segments
   (also seen on Chrome 157, about one run in three), and Chrome 116 lists earlier downloads a moment
   after startup.
2. **Release v0.9.0** (CHANGELOG, version, ZIP, GitHub Release; done 2026-11-13) and submit it to the store as a
   public listing.
3. While the review runs (usually a few days): **nearly full disk** (the Downloads folder, then the
   profile, on a small VHD of a few GB; check the disk-space messages) and **multi-GB video**
   (measure Chrome's RAM during a merge with OPFS output, v0.4.0). Fixes ship as 0.9.x.
   Done 2026-11-16 for the multi-GB video: 2.9 GiB merged, peak +540 MiB over rest, browser process
   flat (see ARCHITECTURE, Merged files on disk). The nearly-full-disk test with a VHD is dropped:
   it needs changes to the test machine's disks; the error paths stay covered by unit tests.

A first review often asks for changes (permission wording, policy); fixing them during 0.9.x keeps
1.0.0 free of that.

## v1.1.0–v1.5.0: features after 1.0.0 (agreed 2026-11-20)

One version at a time, each in user-approved phases (one session per phase, checks and e2e at the
end of each phase). v1.1.0 to v1.4.0 are released on GitHub only (tag, CHANGELOG, ZIP); after
v1.0.0 the store gets its next update with v1.5.0 (decided 2026-11-23, moved from v1.4.0 when a UI
redesign was planned there; the redesign was dropped on 2026-11-24), which carries every feature of
v1.1.0 to v1.5.0 in one review. Fixes for serious bugs that store users report still go to the
store as patch releases in between. No version adds a permission (v1.3.0 records from the player
with a content script declared in the manifest, decided 2026-12-02), so the v1.5.0 review is the
first one to see that script.

**Store listing.** The store search reads only the name, summary and description. Each version's
release step updates the local listing draft for what it adds, in everyday words first and
technical terms after (never a list of repeated keywords: the store rejects that as spam).
v1.0.0 does the full search work; from then on every version adds the search words for its own
features as part of its release step. The store sees the listing with v1.0.0 and then with v1.5.0,
so the listing never promises a feature the store version lacks.

| Version | Name | Summary | Description |
|---|---|---|---|
| v1.0.0 (store) | **StreamGrab - Video Downloader** | New, everyday words (below) | Rewritten: everyday words first, technical terms after |
| v1.1.0 | Same | Same | Draft: "Show hidden" junk filter line |
| v1.2.0 | Same | Same | Draft: a line on video previews (not a search term) |
| v1.3.0 | Draft: **StreamGrab - Video Downloader & Recorder** | Draft: add "record" and "live streams" | Draft: a section on recording from the player (what it saves, MP4, the tab must stay open and the video keep playing); remove "Live streams are not listed"; no new permission to justify |
| v1.4.0 | Same | Same | Same (no feature change) |
| v1.4.1 | Same | Same | Same (no feature change) |
| v1.4.2 | Same | Same | Same (a fix: videos whose player loads its manifest as JSON) |
| v1.5.0 (store) | **StreamGrab - Video Downloader & Recorder**, the part after "StreamGrab" translated | With "record live streams", translated | Every feature up to v1.5.0; translated into four languages (Phase 5b) |
| v1.6.2 (store) | English: **StreamGrab - Video Downloader** again; the other ten languages keep theirs | English: the one of v1.0.0 again | Rewritten in five languages: free, open source and the formats first, then questions and answers |

**v1.0.0: new repository and store search.** No feature change. In this order:

1. **New repository.** The project moves to a new GitHub repository (new account, fresh history).
   Every project link points to it: README, CHANGELOG, PRIVACY, the About page links and their test.
2. **Store search (SEO), done in full.** Name **StreamGrab - Video Downloader** (the brand stays
   "StreamGrab": toolbar title and `short_name` too). "& Recorder" is added with v1.3.0, when tab
   recording exists, so the name never promises a missing feature. Summary in everyday words, because most users
   do not know what HLS, DASH or m3u8 are: "Video downloader for websites: pick the quality and
   save one MP4 file with sound and subtitles. Supports HLS (m3u8) and DASH." Description rewritten
   with everyday words first and the technical terms after. Screenshot captions and the promo
   tiles use the same words (they do not change search, but they turn a search hit into an install).
3. **Release**: version, CHANGELOG, GitHub Release in the new repository, ZIP, store upload. In the
   store console: the new description, and the homepage, support and privacy policy URLs of the new
   repository.
4. Only after v1.0.0 is live on the store: the old repository is closed.

Done 2026-11-23: steps 1 to 3 (new repository, name and summary in the manifest, listing draft,
release 1.0.0). Next: the store upload, then step 4.

**v1.1.0: cleaner list and settings**

- **Junk filter.** Do not list ads, thumbnails, sprite sheets and hover previews: too short or too
  small media, known ad hosts, paths such as `thumb`, `preview`, `sprite`. The popup gets a "Show
  hidden" switch, because a heuristic will sometimes hide a real video.
- **Settings in sections** (for example Downloads, Subtitles, Detection, Appearance), before v1.3.0
  adds recording settings. Uses the existing design system.

Decided 2026-11-23:

- **Cautious filter**: a missed ad is better than a hidden video. A video is hidden when it comes
  from a known ad host, or when it is short (about 10–15 s) **and** has one more weak signal (a
  path word such as `thumb`, `preview`, `sprite`, `hover`, `ad`; a file under about 1 MB; under
  about 240p). A path word alone never hides a video. Never hidden: live streams, the page's only
  video, a video of a minute or more (its own length, else its `<video>` element's). Refined in
  Phase 1: an ad host hides even a long video (an ad can play in the page's own `<video>` element
  and report that video's length); the `<video>` element's length counts only when the stream does
  not know its own; `ad` / `ads` count only as a separate path word, not inside an id.
- **Marked, not dropped**: the stream keeps a `hidden` reason; the badge and "Select all" count
  only visible videos. Videos still being inspected that already match a host or path rule are
  hidden from the start, so they do not appear and then vanish.
- **Two switches**: a setting "Hide ads and previews" (Settings → Detection, on by default), and a
  "N hidden · Show" line in the popup that shows them until the popup closes.
- **Duration of MP4 / WebM files** read from the first bytes the file inspector already fetches
  (`mvhd` of a faststart MP4, `Info/Duration` of WebM); no extra request. Without it the
  "short" rule could not catch hover previews, which are mostly MP4.
- **Settings sections**: Downloads (segment requests, simultaneous downloads, resolution, output
  format, subfolder, remove finished tasks), Subtitles (languages, where they go, file format),
  Detection (detect automatically, hide ads and previews), Appearance (theme). Headings on one
  scrolling page, no tabs or accordions; element ids unchanged; Reset stays at the bottom.

Phases (one session each, checks and e2e at the end of each):

1. `core/detection/junk-filter.ts` (pure rules), the `hidden` field, MP4 / WebM duration in the
   file inspector; unit tests with sample URLs and file heads. **Done 2026-11-23**
   (`core/detection/media-head.ts` also reads the picture size).
2. Wiring: detection manager, badge, the setting, the popup "Show hidden" line, selection;
   e2e fixtures for an ad and a hover preview. **Done 2026-11-23**: the manager marks streams
   before every save; setting `hideJunk`; the popup line reads "2 ads or previews hidden · Show"
   and shown ones carry a "Likely an ad" / "Likely a preview" tag; an MP4 / WebM file's own
   length is shown in the popup; the e2e Chrome resolves a real ad host to the fixture site.
   "The page's only video" became: a page never lists nothing because of the filter; when every
   video would be hidden, the best guess (longest, else biggest; not from an ad host first) stays.
   The "Show" choice lasts until the popup closes, across its tabs.
3. Settings in sections, checked in the real popup in Chrome. **Done 2026-11-23**: Downloads,
   Subtitles, Detection, Appearance as `<section>` + `h2` (the Queue's header style); "Remove
   finished tasks" moved up into Downloads; ids unchanged; unit and e2e tests check the order.
4. Regression, docs (CHANGELOG, README, SPEC), version 1.1.0, ZIP, GitHub Release, listing draft
   line for "Show hidden". **Done 2026-11-23** (GitHub only; no store upload until v1.5.0).

**v1.2.0: video previews.** A picture for each detected video instead of the static icon. Previews
are made lazily (popup open, row visible) and cached; a DRM stream gets only a picture the page
gives (poster, declared picture), never a frame. No new permission and no new
install warning: everything uses the content script, host permissions, the offscreen document and
the header rules StreamGrab already has.

Decided 2026-11-23 (the "middle" option: no FFmpeg for previews, chosen for performance):

- **Order**, cheapest first:
  1. the `poster` of the stream's `<video>`;
  2. the frame the page's own player shows now, drawn by the content script on a canvas (no
     request, no decoding; only when the `<video>` has a picture, and not when the canvas is
     locked: DRM, a file from another site without CORS);
  3. a frame at about 10% of the length, made in the offscreen document: an MP4 / WebM file in a
     hidden video element; an HLS / DASH stream whose segments are fMP4 / CMAF: its init segment
     and one segment fed to the hidden video element with Media Source Extensions;
  4. the video's picture declared by the page;
  5. the static icon.

  Steps 1 and 2 count only when the `<video>` is known to play this stream: it points at it
  (`src` or a `<source>`), or it is the frame's only `<video>` and has no http(s) source of its own
  (an MSE player; stricter than `durationHint`, so a pre-roll ad's file is not taken for the video).
  Added 2026-11-23 after a Bradmax player kept the icon (an empty ad-slot `<video>` before its MSE
  `<video>`): when the tab lists one video, the frame's one `<video>` without an http(s) source
  that shows a picture counts too.
- **No FFmpeg for previews.** HLS with MPEG-TS segments (Chrome's MSE cannot read them) gets steps
  1, 2 and 4 only. A TS frame through FFmpeg would load a second 32 MB core next to a merge (memory,
  CPU, seconds of waiting); it moves to Later, done only if many rows keep the icon.
- **No plain `og:image`**: it usually pictures the page (article cover, logo), not the video. Step 4
  uses only a picture the page gives for the video itself: `thumbnailUrl` of a schema.org
  `VideoObject` (when the page has one `VideoObject`, or its name matches the `<video>` element's
  own title: not the stream's title, which is often the first `VideoObject`'s name), else
  `og:image` when `og:type` is `video.*` and the page has exactly one video.
- **Frame at about 10% of the length** (at most about 60 s in), not the first frame, which is often
  black or an intro. HLS / DASH: one segment of the **lowest** quality (little data); AES-128 HLS
  is decrypted as for downloads; SAMPLE-AES, CENC and DRM get no made frame. Live streams: none.
- **Everywhere a row has a tile**: Detected, Queue and Completed. The picture goes inside the
  existing 52 px tile; the duration label, the lock / warning / tick overlays and the grab
  animation stay.
- **No setting**: previews are always on. PRIVACY.md (local) gets a line: opening the popup may
  fetch a picture or a small part of a video from the page's own site. The offscreen document's
  `justification` mentions previews.
- **Pictures from the page are untrusted**: http(s) URLs only, bounded length, `data:`
  placeholders ignored. The offscreen document fetches them with the page's Referer and shrinks
  them (about 104 × 104, WebP or JPEG, a few KB); the popup never loads a page's image URL itself.
  A frame from the content script is shrunk there and checked (type, size) by the service worker.
- **Cache** in the extension's IndexedDB, keyed by the stream's dedupe key, oldest dropped past
  about 300; failures are cached too, so a video without a preview is not tried on every popup
  open; a cached failure is tried again when a later popup open finds the page's player has a
  picture. Kept while a task in Queue or Completed still uses it.
- **Request context**: the page's Referer must also reach the hidden video element's requests
  (resource type `media`, today only `xmlhttprequest`); a preview takes its own short lease with
  a timeout and is skipped rather than waiting long behind a download's lease on the same host.
  At most two previews are made at a time; they stop when the popup closes.

Phases (one session each, checks and e2e at the end of each):

1. Spike in Chrome 116 and the newest Chrome: drawing the page's `<video>` on a canvas from the
   content script (an MSE player, a file from another site with and without CORS, a video in an
   iframe); Referer on the hidden video's `media` requests; a frame at 10% of an MP4 whose index is
   at the end (range requests); MSE with an init segment and one fMP4 segment (HLS fMP4, DASH with
   separate audio); the popup reading a cached picture from IndexedDB. **Done 2026-11-23**:
   results in ARCHITECTURE.md "Version 1.2.0". Findings for Phases 2–3: the page's frame works for
   MSE players and same-site files (a file from another site without CORS is locked, so it goes to
   step 3); the hidden video needs no `crossorigin` and is never locked; the rule must add
   `media`; a file frame only when the server takes ranges (else Chrome reads the whole file);
   MSE needs a codecs string naming every track in the segment.
2. Core: the source-order rules (pure); the content script reading `poster`, `VideoObject`
   `thumbnailUrl`, `og:type` and `og:image` and drawing the player's frame (all parsed and bounded
   in the service worker); the preview cache with failures; unit tests. **Done 2026-11-23**
   (ARCHITECTURE.md "Preview core"). For Phase 3: a cached failure lists the kinds of source it
   tried and is tried again when a new kind is offered, so a cancelled attempt (popup closed) or a
   lease timeout must not be cached as a failure; `segment-frame` is offered from the light
   manifest summary (an HLS master often says `none` while its media playlists use SAMPLE-AES),
   so the maker checks the encryption of the rendition it picks again.
3. Preview makers in the offscreen document (page pictures, a file frame, an fMP4 segment frame,
   the preview lease, timeouts, cancelling) and the popup (previews asked when a row becomes
   visible, the tile showing the picture in Detected, Queue and Completed); e2e fixtures (poster,
   a playing MSE player, MP4, HLS fMP4, DASH, HLS TS without a picture, `VideoObject`, a video
   page's `og:image`, an article's `og:image` that is not used). Split into two sessions if it
   grows past about 80 tool calls. **3a done 2026-11-23** (makers, service worker, popup tiles,
   unit tests; ARCHITECTURE.md "Preview makers and the popup"). **3b done 2026-11-23**: the e2e
   fixtures above (`/previews/*`) pass in Chrome for Testing 157 and 116 (WebM there; fMP4 gets
   the icon without H.264); every source made its picture in a real browser, no maker needed a fix.
4. Regression, docs (CHANGELOG, README, SPEC, PRIVACY), version 1.2.0, ZIP, GitHub Release, listing
   draft line (GitHub only; no store upload until v1.5.0). **Done 2026-11-23.**

**v1.2.4: faster previews** (agreed 2026-11-26, GitHub only). Previews are made only when the
popup shows a tile, sources are tried one after another (a poster is fetched through the
offscreen document before the free player frame), and two slots serve both the cheap sources and
the frame makers (up to 8 s each), so two slow videos hold back every other tile. Goal: most tiles
show their picture as the popup opens, with no cost to browsing. No new permission.

- **Idea 3, popup lanes:** a cheap lane (player frame, poster, page picture; 3–4 at a time) and a
  heavy lane (file and segment frames; 1–2 at a time), so slow frames never hold back cheap tiles;
  the offscreen document is created as soon as a visible tile needs the heavy lane, alongside the
  cheap work; the player frame comes first when the video shows a picture.
- **Idea 2, pictures before the popup opens:** when a listed (not hidden) video is ready and has no
  cached picture, the service worker fetches its poster or page picture, one at a time, low
  priority, after the page has loaded, at most about 10 per page, and shrinks it itself
  (`createImageBitmap` + `OffscreenCanvas`, no offscreen document). No DNR rule: such a request
  goes out without cookies or Referer, and a refused one is left to the popup (a rule change
  clears the back/forward cache in every tab). The extension's HTTP cache is not the page's (it is
  partitioned), so each is a real request: one PRIVACY.md line. Frame makers never run in the
  background.
- **Idea 1, the frame of a video as it plays:** the content script listens for `playing` (one
  capture listener per document), takes one frame per `<video>` and src after 1–2 s of playback,
  when idle, at most about 5 per page and never in a hidden tab, and sends it to the service
  worker, which matches it to the listed video by the `playingVideo` rules (held in memory per tab
  until the video is listed, dropped on navigation). Locked canvases (cross-site files without
  CORS, DRM) are skipped as today.

Phases (one session each, measured before and after):

1. **Measure and spikes** (Opus high). An e2e timing harness: popup open → picture, per case (A
   playing with a poster, B playing without, C not played with a poster, D MP4 frame, E HLS/DASH
   fMP4 frame, F MPEG-TS or a locked cross-site file), one and several videos, as a baseline.
   Spikes in Chrome for Testing newest and 116: WebP from `OffscreenCanvas.convertToBlob` in the
   service worker; whether an extension fetch reuses the page's HTTP cache; `fetch` `priority:
   'low'` in the worker; a `playing` capture listener on `document` sees MSE and iframe players.
   **Done 2026-11-26** (ARCHITECTURE "Version 1.2.4"): the shared limiter is the largest delay (a
   quick tile 4.8 s behind two slow ones, else 0.3–0.9 s); poster-first costs ~220 ms on a playing
   video; tiles below the fold get nothing. WebP, `priority: 'low'` and the `playing` listener
   work in 116 and 157; the page's HTTP cache is not shared; a worker fetch sends the site's
   cookies unless `credentials: 'omit'`; `playing` misses shadow-root videos and fires in hidden
   tabs.
2. **Idea 3** (lanes, warm offscreen document, order), unit tests, e2e, measure.
   **Done 2026-11-27** (ARCHITECTURE "Popup lanes"): cheap lane 4, heavy lane 2, per attempt; the
   offscreen document created alongside the player frame; the player frame first for a video
   that has played. A playing video with a poster 302 → 88 ms; a poster tile beside two slow
   streams 4.1 s → 0.3 s; a quick HLS frame beside two slow ones still waits for the heavy lane.
3. **Idea 2** (background pictures in the service worker, caps, no rule), PRIVACY.md, e2e, measure.
   **Done 2026-11-27** (ARCHITECTURE "Pictures before the popup opens"): one picture at a time,
   after the tab loaded, at most 10 requests a page and one a video for the tab's life (session
   storage); no cookies, no Referer, `no-store`; waits while another page's header rule holds the
   host; a refused picture is left to the popup. The `many` page's poster tile 301 → 78 ms, its
   posters below the fold cached too; single-video cases unchanged.
4. **Idea 1** (capture on play, matching and holding), e2e for an SPA, an iframe player, an ad
   slot and a page of autoplay previews (the cap), measure.
   **Done 2026-11-27** (ARCHITECTURE "The frame of a video as it plays"): one frame per element and
   src after 1.5 s of playback, at an idle moment, five a page, never in a hidden tab, a black
   frame tried again; the service worker matches it with the popup's player-frame rules, holds it
   until the stream is listed and drops frames of a page left. Playing cases 82 → 67 ms (from the
   cache); the rest unchanged.
5. **Release** (Sonnet low): regression on the newest Chrome and 116, CHANGELOG, README, version
   1.2.4, ZIP, GitHub Release. **Done 2026-11-27.**

**v1.3.0: record from the player** (direction decided 2026-12-02; replaces the tab recording planned
on 2026-11-20). "Record this video" saves what the page's own player receives, for live streams and
for players that hide their segment addresses. A content script in the page's main world, declared
in the manifest (`"world": "MAIN"`, `document_start`, all frames, the same `matches` and YouTube
exclusions as today's content script), sleeps on every page until a recording arms it; armed, it
wraps `MediaSource.addSourceBuffer` and `SourceBuffer.appendBuffer` and records each
SourceBuffer's init segment and media fragments in append order: the original data, not
re-encoded, merged into one MP4 by the existing FFmpeg path.
No new permission and no new install warning: a content script declared in the manifest needs only
`matches`, which the host permissions already cover (`scripting` is only for registering or
injecting scripts at run time). Ported from the private edition's player capture (tested there on
recordings of 1.5–1.7 GB), without its background-playback tricks.

Decided 2026-12-02:

- **Not `tabCapture`**: a new permission, and it records the whole tab (page, overlays) at the size
  the player is shown, re-encoded. Other downloaders checked (Stream Recorder, FetchV, an unrelated
  "Streamgrab") record from the page or the player; none was found using `tabCapture`. FetchV
  (700,000 users, Featured, minimum Chrome 116) ships this same design: a main-world hook declared
  in the manifest, no `scripting`, no `tabCapture` (its 4.0.4 package read on 2026-12-03; only the
  approach is reused, its code is all rights reserved).
- **No background tricks** (store-review risk): no faked `document.hidden` / `visibilityState` /
  `hasFocus()`, no Worker timer shim. Kept: a Web Lock held while recording (stops Chrome 157
  freezing a hidden page, private spikes) and playing again when Chrome, not the page, paused the
  video. The popup asks to keep the sound on or the window visible, and shows a stalled player.
- **Arm, then reload** (decided 2026-12-03, as FetchV does): while nothing is recorded, the hook
  only reads a mark in the page's `sessionStorage` at `document_start` and wraps nothing, so pages
  that do not record pay nothing and see nothing. "Record this video" writes the mark (which
  `<video>`, optional start and end time) and reloads the page; the armed hook wraps `MediaSource`
  before the player starts, so the init segments come too, holds back the player's own seek to
  where the user left off so the video is recorded from its start, then seeks to the chosen start.
  The mark is removed once used, so the next load sleeps again. A live stream simply joins the live
  edge again after the reload. Pages can see the wrapped methods while armed (accepted).
- **Faster than real time** for a video that is not live: an option to play it at 2× or more while
  recording (`playbackRate`, set from the isolated content script), so a 1-hour video does not
  take an hour. Not for live streams.
- **Transport**: main-world hook → the isolated content script (`postMessage`, the buffer
  transferred) → the extension, either over a `runtime.connect` port with bytes as base64
  (private spike: 280–500 Mbit/s; raw bytes are lost, extension messaging is JSON) or as a `blob:`
  URL the extension reads (what FetchV does) → storage. No `web_accessible_resources`.
  Measured in Phase 1: `blob:` URL per append, base64 port as the fallback.
- **Never** on the excluded sites (YouTube) or for DRM (EME: refused with a message).
- **Core fixes** from the private edition come with it: empty fMP4 samples dropped
  (`fmp4-repair`), a track probed by its first run.
- **Fallback** if the spike fails (the armed hook does not take the player's `MediaSource` after
  the reload in Chrome 116 or the newest Chrome, or captures that do not merge):
  `video.captureStream()` + `MediaRecorder` in the existing isolated content script, WebM,
  re-encoded, still no new permission.
- Live download of segments (the private edition's live HLS recorder) stays not planned.

Phases (one session each, checks and e2e at the end of each):

1. **Spikes** (Opus high), Chrome for Testing 116 and newest: arm + reload, then the manifest
   main-world hook at `document_start` takes the player's `MediaSource` before the player (inline
   and external player scripts, an iframe, a clean about:blank iframe, MSE in a worker); finding
   the same `<video>` again after the reload; recording from the start (the player's own seek held
   back) and from a chosen start time; a live stream after the reload; the sleeping hook costs
   nothing measurable; playing at 2× / 4× while recording (does the player keep up, does it lower
   the quality); an update from 1.2.4 to a build with the new content script shows no new warning
   and stays enabled; a window covered for 10+ minutes, with sound and muted, with and without the
   Web Lock, without visibility tricks; transport rate, base64 port against `blob:` URL; merging
   captures (fMP4, TS, a quality switch). Output: go, or the captureStream fallback.
   **Done 2026-12-03: go** (ARCHITECTURE "Recording spikes"), in 157 and 116: the hook runs before
   every player tested (inline, external, cross-origin iframe, clean about:blank iframe, hls.js;
   a worker is refused), sleeps at 0.2 ms, finds the chosen `<video>`, records from the start
   with resume seeks held, joins a live edge; `blob:` transport 0.8–1.3 Gbit/s; same three install
   warnings as 1.2.4; captures merge with no decode errors. New for Phase 2: put each run in
   media-time order and drop media before the start (players append their resume fragment before
   the seek is held), anchored runs, the popup marks live streams (hls.js keeps a finite duration),
   faster playback steps down on a stall (on a slow link 2×/4× lowered hls.js to 180p).
   Not measured: the covered window without visibility tricks (needs a free screen; see
   ARCHITECTURE).
2. **Capture core** (Opus high): mark + reload, hook, relay, per-SourceBuffer tracks with a
   journal, start and end time, faster playback, Stop / `endOfStream()` / tab closed / navigation /
   limit, finalise and merge to MP4, the core fixes; unit tests, e2e on an MSE fixture.
   Split in three sessions (2026-12-03): the private capture leans on the private live
   recording (Stop, live progress, journal markers, anchored merge), none of it public.
   - **2a: media core.** **Done 2026-12-03.** The core fixes (`fmp4-repair`, a track probed by
     its first run); layouts with explicit runs and anchored places (`runs`, `runStartsSec`,
     `endSec`; ffconcat `duration` keeps gaps); `src/core/recording/`: times from the appends'
     bytes, the journal types, and the layout (time order, the last append wins over the same
     time, the chosen start and end, runs at a new init / offset / jump, MediaSources one after
     the other). Unit tests, real-FFmpeg merges, and the Phase 1 captures merged through it.
   - **2b: engine.** Recording task (`player` protocol, no download slot, recording progress,
     Stop, end reasons), journal in storage (marker entries, plan `recording`), the session and
     writer (`blob:` URL per append, base64 port fallback, acks), limits, a recording found
     unfinished after a restart finalised as `interrupted`, the data never discarded.
     An append that holds an init segment and media together (`ftyp`+`moov`+`moof`, simple
     players reading a fragmented MP4 by ranges) is stored as two appends, init then media
     (the layout puts the init in front of every run).
     **Done 2026-12-03** (ARCHITECTURE "Recording engine"): `TaskService.record`, protocol
     `player` without a slot, port `sg-record:<taskId>` with numbered appends (`blob:` URL,
     `resend` → base64 parts), writer + session + ports in `src/core/recording/`, Stop
     (`downloads/stop`), limits incl. the disk reserve, `interrupted` after a restart, media
     processing never discards a recording. Left for 2c: Retry of a recording that stored
     nothing has no page to arm (it waits 30 s and fails); the bridge must number appends from
     0, revoke a URL on its `ack`, and after `resend` send that append and every later
     unacknowledged one as base64 parts, in order, each part 0 once.
   - **2c: page.** Hook + bridge in the manifest and the build, mark + reload from the
     background, holding seeks, start / end, faster playback stepping down, Web Lock and playing
     again after Chrome paused, DRM / worker refused; e2e on an MSE fixture.
     **Done 2026-12-03** (ARCHITECTURE "Recording from the page"): `downloads/record` (task, mark
     via `content/armRecording`, engine started, then the reload), Retry of a recording with no
     data arms its page again, hook + bridge as two manifest content scripts (own IIFE builds),
     progress `rate`, recorded seconds from the chosen start. Found in e2e: the service worker
     must not `disconnect()` a recording port (it closed the bridge's), and the reload must come
     after the engine exists. After review: Retry only for a top-frame player and one recording
     per tab, the mark tied to the query too, the video decided once known (early init kept),
     holding from the first play, a bridge watchdog (no ack for 2 minutes), long segments in the
     layout. Left for Phase 3: the popup's "Record this video" (frame, index,
     live, speed) and showing the end reason and rate.
3. **UI and states** (Sonnet medium): "Record this video" in the popup (says the page reloads;
   speed for a video that is not live), Queue row (time, size, Stop, Player paused, Quality
   changed, DRM refused), Completed, badge, a recording interrupted by a crash finalised on
   restart; e2e.
   **Done 2026-12-03** (ARCHITECTURE "Recording in the popup"): "Record from the page" under
   Detected (videos of the top frame and the frames known to hold one, speed 1x / 2x / 4x, live
   from the element or a live manifest), Queue row (time, size, Stop / Cancel, Player paused,
   Quality changed, speed), the end reason in the Queue and Completed; recordings left out of the
   downloads total. No start / end time fields yet.
4. **Release** (Sonnet low): regression on the newest Chrome and 116, docs (CHANGELOG, README,
   SPEC, ARCHITECTURE, PRIVACY: the page script and what it keeps), listing draft, version 1.3.0,
   ZIP, GitHub Release. **Done 2026-12-04** (docs, version, ZIP; the manifest name stays "Video
   Downloader" until the store upload, as the listing table says).

**v1.3.1: preview pictures for recordings** (decided 2026-12-03). A recording's tile keeps the
icon today: its `streamId` (`player:<frameId>:<videoIndex>`) matches no listed stream, and it is
not unique (every recording of a frame's first video shares `player:0:0`). Reuse the preview
functions, never copy them:

- A unique key per recording task (`player:<taskId>`), so pictures never mix and
  `keptStreamIds` keeps them through pruning. Checked 2026-12-04: the coordinator's lookup by
  `source.streamId` (`#currentStream`) never runs for player tasks (`#spec` returns early), so
  only the `player:0:0` fixture in the coordinator test changes. Tasks left from 1.3.0 keep the icon.
- The frame to ask is the recording port's `sender.frameId`, not `task.recording.frameId`:
  starting a recording reloads the page, and its iframes get new frame IDs. `RecordingPorts`
  keeps that frame ID with the port.
- Once the session has the first media data, the service worker sends the existing
  `content/getPlayerFrame` (`drawVideoFrame`) to that frame and video, and tries again a few times
  (for example after about 2, 6 and 15 s) while the picture is blank (fade-in, an ad slot).
  `PlayerFrameRequest` gets two optional fields, passed on by `capturePlayerFrame`: `rejectBlank`
  (`drawVideoFrame` has it already) and a flag that finds the video by position only, since any
  `<video>` can be recorded and `findVideo` without `src` accepts only an element with no http
  src. The picture is checked with `parsePreviewDataUrl` and stored in the preview cache with the
  existing ready-record helper.
- `PosterTile` / `usePreview` unchanged. The tile's `revision` changes once the picture is
  stored (a task field such as `recording.previewAt`, sent to the popup with the task), not when
  recording starts: the popup keeps a "no picture" answer per revision, so a popup opened before
  the picture existed would keep the icon.
- DRM, a locked canvas, or a tab closed before the picture keeps the icon; the picture may be an
  ad the player showed first. Not in 1.3.1: a page-picture fallback, pictures in the "Record from
  the page" list.
- Unit tests for capture and store (frame from the port, blank retries, position-only lookup);
  the recording e2e checks the tile shows a picture, also for a player in an iframe.

Phases (agreed 2026-12-04; about 13–18M raw tokens, 2–3% of the weekly limit). No spike phase:
the open points (frame ID from the port, position-only lookup) are proven by the tests of Phase 1.

1. **Code and tests** (Opus medium): the key, the port's frame ID, the two `PlayerFrameRequest`
   fields, the capture with blank retries, the store, the `previewAt` revision, unit tests, the
   e2e (an iframe player included), review before commit. If the session passes about 80 calls,
   split it after the service-worker side and its unit tests; the popup revision and the e2e go
   in a new session. **Done 2026-12-05** (one session): `RecordingPictures` in the service
   worker, asked on engine reports; the picture is asked of the port's `sender.documentId` too
   (found in review: a tab that went on to another page must not give its picture), and a new
   run of the task (Retry) seeks again. E2E: the top-frame recording and a player in a frame from
   another site, whose tile in the real popup's Queue shows the picture.
2. **Release** (Sonnet low): regression on the newest Chrome and 116, CHANGELOG, README,
   ARCHITECTURE, version 1.3.1, ZIP, GitHub Release. **Docs, version and ZIP done 2026-12-05.**

**v1.4.0: optimisation and bug fixes** (decided 2026-11-24). The UI redesign planned here was
dropped: the popup keeps its tabs. No new feature and no new permission. It comes after v1.3.0, so
recording is measured and fixed with the rest. The list comes from a read-only audit of the code
on 2026-11-24; each item is checked again (and its impact measured where it can be) in its phase.

- **Phase 1: bugs.** Video checks wait without a time limit for another context's Referer rule on
  the same host (`request-context.ts` `acquire`), so a running download can hold back detection on
  that site, and three such waits stop detection in every tab (FIXED in 1.2.3, 2026-11-26: one-URL rule of
  higher priority, wait bounded by the 15 s timeout; e2e "holds its Referer rule"); navigation race: the tab generation
  is read after an `await` in `#handleCandidate`, so a video of the old page can join the new list;
  Queue count stuck when the user leaves Detected while a grab is starting; Settings sliders write
  on every step and can jump back; a quick Retry can leave a task in "downloading"; two callers can
  race to create the offscreen document. Smaller: empty subtitle segments are retried for about
  11 s each; on 429/503 only one worker backs off, so the task can fail; merges of very long
  streams whose timestamps reset at each segment pass FFmpeg's 8192-input cap and fail again on
  Retry. Checked again at 1.3.1 (2026-12-07): the offscreen race was already fixed; recording
  added three bugs (R1 a page that cannot be armed leaves a task, R2 two recordings for one tab,
  R3 Stop before the page connects keeps the page at 2x/4x for 30 s). Phase 1 is split in two:
  **1a** (navigation race with the cheap checks before `chrome.tabs.get`, Queue count, sliders,
  R1 to R3, and starts of recordings and Retries one at a time) **DONE 2026-12-09**; **1b**
  (quick Retry, empty subtitle segments, shared 429/503 pause, the FFmpeg input cap: a clear
  message only, two-level merge moved to Later) **DONE 2026-12-09**: a Retry that arrives while
  the failed run still cleans up starts once it has; an empty subtitle segment is complete at
  once; a 429/503 holds every worker of the task for the server's wait; more runs than FFmpeg
  can open fail before FFmpeg with a message that says why and that Retry will not help. Left open: sources the page reports itself get
  the worker's time, so a late report of the page before can still join the next page's list.
- **Phase 2: progress, storage and merge.** Every progress report reads and parses the whole task
  list (up to 500 tasks) in the service worker, and the popup parses it again and re-renders the
  whole tree: keep the list in memory in the worker, write only active tasks to `taskProgress`,
  keep unchanged task objects in the popup and memoise rows; the one-second clock only in running
  rows. Merge preparation reads every segment's head two or three times, one at a time: prepare
  once and read in parallel. Saving a finished file holds the merge slot, so FFmpeg unloads and
  the next task loads the 32 MB core again. Parts are copied twice before IndexedDB; segments are
  grouped by track in O(n²). Phase 2 is split in two: **2a** (`taskProgress` only for active
  tasks, a task being saved frees the merge slot, one copy of each part, grouping by track,
  prepare once and read segment heads in parallel) **DONE 2026-12-10**; **2b** (task list kept in
  memory in the worker, popup keeps unchanged tasks and memoises rows, the clock only in running
  rows) **DONE 2026-12-11**: `TaskStore` reads storage once per worker start and keeps a list only
  once its write succeeded; the popup's `StoredTasksMerger` keeps the object of each unchanged
  task, so a progress report re-renders only its own row.
- **Phase 3: detection, storage writes and the back/forward cache.** Do the cheap checks before
  `chrome.tabs.get`; the content script scans again only when a mutation touches a video, source
  or track element; child playlists go through the manifest cache (2–4 fewer fetches per HLS
  video); the tab record is not rewritten every 2 s when only the URL changed, and remembered pages
  get their own key; `findStreams` does not load every open tab. The back/forward cache flush by
  DNR rule updates (every rule change clears it in all tabs) is fixed here: fewer rule changes, a
  plain fetch first and the Referer rule only when needed, or a rule kept per site visit. Popup:
  version from the manifest instead of waking the worker, one `downloads.search` for Completed, no
  "No downloads" flash while settings load. Then the release (checks, e2e on the newest Chrome and
  Chrome 116, CHANGELOG, ZIP, GitHub Release). Phase 3 is split in two: **3a** (detection,
  storage writes, popup) **DONE 2026-12-11**: the cheap checks were done in 1a; the content script
  scans again only after a change to a video, source or track element; an HLS playlist waits for
  the check of a master in a directory that holds it, so a master's playlists are folded without
  being fetched; a URL-only change is written after 10 s or with the next list change, and
  remembered pages have their own key `detectionPages:<tabId>`; `findStreams` reads unloaded tabs
  in one storage call and loads none; the popup header shows the manifest's version (no
  "Connecting…" or "Background unavailable" any more), Completed searches downloads once, Queue
  shows nothing until settings are read. **3b** (the back/forward cache) **DONE 2026-12-11**:
  video checks (manifests, file heads, subtitle files) ask without the header rule first and
  install it only when the server refuses (an HTTP error, or a web page or other body instead of
  the video), or at once when another page's rule holds the server or the server refused before;
  a page whose videos need no header no longer clears the back/forward cache. Downloads and
  previews still hold a rule for their length. **4** (release) **DONE 2026-12-11**: regression, CHANGELOG, README, version 1.4.0, ZIP.

**v1.4.1: fixes after 1.4.0** (decided 2026-12-11, GitHub only). No new feature and no new
permission.

- **Phase 1: two small fixes.** (a) The frame of a video as it plays (1.2.4) can be lost for a
  short looping clip: the e2e "keeps the frame of a video as it plays" fails about 2 runs in 5 on
  Chrome 116 (also on 1.3.1). Measured: the fixture clip without H.264 lasts 2.021 s and loops; in
  the framed player the idle callback runs only during the loop's seek (`readyState` 1,
  `currentTime` 0), so the try finds no picture, and the next tries come 2000 ms later, about one
  loop later, on the same seek; after three tries the element is given up. Drawing itself works.
  Fix in `play-capture.ts`: a miss while the video seeks or has no current frame
  (`readyState` < 2) is not a try; try again soon after (the next `timeupdate`/`seeked`, or a
  short wait), and never on a fixed period that can match a loop. Unit tests; e2e on the newest
  Chrome and on Chrome 116, several runs. (b) The quality-change warning of a recording
  (`QUALITY_CHANGE_TEXT`) says the window size is the usual cause, but the player on Auto mostly
  changes quality with the connection speed. Only the text changes (no new detection): no claimed
  cause, and the advice is to pick a fixed quality in the player before recording.
- **Phase 2: popup 480 × 520** (was 400 × 560; sizes compared on 2026-12-11 with the real popup
  stretched to 400 × 560 … 600 × 440). A design pass first, shown before code: what the extra
  width is for in Detected, the Options panel, Queue, Completed and Settings, and the shorter
  height (fewer rows in view). Then `styles.css`, the layout changes, DESIGN.md, the e2e viewport;
  checked in the light and dark themes. The store screenshots are taken again before the v1.5.0
  upload. **2a** (design) **approved 2026-12-11**: Detected rows put the controls beside the tile
  (the tile spans two rows; about 102 px a row, three in view), the open Record panel stops at
  160 px, the Queue summary is one line (label, bar, speed); Completed, Settings and About only
  wrap less. Left out: tabs inside the header (needs about 520 px), a 16:9 tile, sliders beside
  their text. **2b** (code) **DONE 2026-12-11**: those changes, `styles.css`, DESIGN.md, the e2e viewport.
- **Phase 3: release.** Regression (check, e2e on the newest Chrome and Chrome 116, build,
  verify:dist), CHANGELOG, README, version 1.4.1, ZIP. **DONE 2026-12-11.**

**v1.4.2: videos whose player loads its manifest as JSON** (decided 2026-12-12, before v1.5.0,
GitHub only). No new feature and no new permission. Code and docs name the site nowhere (user,
2026-12-12).

Why it broke (diagnosed 2026-12-10): a video site's player no longer plays HLS (it did only under
an A/B test, which is gone). It now loads one DASH manifest as JSON
(`…/v2/playlist/av/primary/prot/…/playlist.json`, `application/json`, XHR) and fMP4 segments by
byte range. `classifyResponse` drops that request before the body probe: `application/json` is
an "other" Content-Type and `json` a non-manifest extension, so nothing is listed. No DRM. Asking
for the same path as `.m3u8` gives 403, because `pathsig` signs the path.

- **Phase 1: spikes on the live site.** Capture `playlist.json` from the site's own pages, an
  embed of its player on another site, an unlisted video (hash link) and a 4K video. Record:
  how segment URLs are built (the nested `base_url` values), the init segment (base64 in the
  JSON or its own URL), separate audio, subtitles, whether HLS still appears, whether a segment
  loads with the extension's Referer, how long the signed URLs live (resume after a pause), and
  whether `master.json` still exists. Save trimmed copies without signatures as test fixtures.
  Ends with go / no-go and the exact detection rule. **DONE 2026-12-12: go** (ARCHITECTURE
  "Spikes: a DASH manifest sent as JSON"): `omit` is not signed (drop it to list every codec), two
  segment styles (`range/prot` and `remux/avf`) in one JSON, inline base64 init, `audio` may be
  null, no Referer needed, URLs live about 1 h, `master.json` gone; fixtures in
  `tests/fixtures/manifests/json-playlist/`. Not tested: an unlisted (`?h=`) clip, captions.
- **Phase 2: code.** Detection: a `playlist.json` / `master.json` XHR reaches the
  existing body probe, and the probe recognises a JSON body with `clip_id`. A new parser
  (`src/core/protocols/dash/json-playlist.ts`) turns it into the same parsed shape the DASH
  adapter uses, so quality choice, separate audio, merging, previews and resume reuse the DASH
  path. Unit tests (parser, detector, probe) and an e2e on a local fixture
  (JSON + fMP4 segments). About 300–400 lines. **DONE 2026-12-12** (ARCHITECTURE "DASH manifests
  sent as JSON"): the rule is generic (any host; code and docs do not name the site), one quality
  per height (H.264 > AV1 > HEVC, HDR last), the init segment as a `data:` URL.
- **Phase 3: release.** Regression (check, e2e on the newest Chrome and Chrome 116, build,
  verify:dist), a manual download from the live site, CHANGELOG, README, version 1.4.2, ZIP, GitHub
  Release. **DONE 2026-12-12** (check, build, verify:dist, e2e on the newest Chrome and Chrome 116 pass;
  the live-site download was not run: captions and an unlisted clip stay untested).

**v1.5.0: translations and rating tab** (the next store update; plan agreed 2026-12-11).

Eleven languages in this version, so the store update carries them all (decided 2026-12-11; first
planned as an English and Vietnamese trial): English (`en`, the default), Vietnamese (`vi`),
Spanish (`es`), Portuguese (Brazil) (`pt_BR`), French (`fr`), German (`de`), Russian (`ru`),
Indonesian (`id`), Japanese (`ja`), Korean (`ko`) and Chinese (Simplified) (`zh_CN`). The store searches each
language's listing, so translations also bring search reach. This upload carries every feature
since v1.0.0, so the store screenshots are taken again at 480 × 520.

- **Language setting.** Settings > Appearance gets Language next to Theme: "Follow Chrome" (the
  default), then the eleven languages, each named in itself ("English", "Tiếng Việt", "Español",
  "Deutsch", "日本語", "한국어", …). `chrome.i18n.getMessage` always
  answers in Chrome's language, so the extension reads `_locales/<lang>/messages.json` itself: the
  popup loads the chosen file before its first render (no flash of English) and switches at once
  when the setting changes; the service worker does the same for notifications. "Follow Chrome"
  uses `chrome.i18n.getUILanguage()`, matched on the base language (`pt-PT` gets `pt_BR`, `es-419`
  gets `es`) except Chinese, where only Simplified Chinese (`zh-CN`, `zh-SG`) gets `zh_CN` and
  Traditional gets English; anything else falls back to English, and so does a missing message.
  Dates and numbers follow the chosen language. The store name and summary, the
  toolbar title and Chrome's own menus still follow Chrome's language: no extension can change
  those.
- **Messages built in the background.** A task's `statusMessage` (39 places), the `*_MESSAGE`
  constants, detection reasons and notification texts are English sentences saved with the task.
  They become a code with parameters that the popup turns into text; a task saved before 1.5.0
  keeps showing its English text. Strings used as logic (`format.ts` compares a label with
  `'Single quality'`) become flags first. Plurals go through `Intl.PluralRules`, one message per
  plural category a language uses (Russian has one, few and many; Vietnamese, Indonesian,
  Japanese, Korean and Chinese have one form).
- **Translations.** English is written by hand. Vietnamese is drafted by Claude and reviewed by the
  user. The other nine are drafted by Claude from the English text and each message's
  `description` (where it shows, how much room it has, what a placeholder holds), and are marked as
  machine translated in the README; people who speak them can send fixes (pull requests, later
  perhaps Weblate or Crowdin). From 1.5.0 on, every release translates its new messages into all
  eleven languages. Fonts: Bricolage Grotesque covers Latin, Latin Extended and Vietnamese;
  Russian, Japanese, Korean and Chinese use the system font from the existing fallback (`system-ui`, `Segoe UI`).
- **Checks.** A unit test: every locale has the same keys and the same placeholders and plural
  categories, no message is empty, a translation much longer than the English one is reported, and
  the store name and summary fit (75 and 132 characters). e2e keeps running in English, plus one
  run per language that opens each tab at 480 × 520 and reports any text that is cut off or
  overflows (measured in the page, `scrollWidth` > `clientWidth` on elements that are not meant to
  truncate); screenshots only for the languages that report a problem, and for a final look at
  Vietnamese, German (long words) and Japanese.
- **Rating tab.** After 5 successful downloads counted from 1.5.0 on (recordings, failed and
  cancelled tasks do not count; nothing else is checked), a fifth tab appears at the right end of
  the tab bar, after Settings, so no other tab moves: a star icon in the primary color and a short
  label ("Rate"; the icon alone in any language whose label does not fit). No dot, no animation; the
  tab appearing in another color is enough. Its page: one short line, a button to the store's
  review page and a "Don't ask again" button, shown to everyone the same way (no "are you happy?"
  gate, no stars, no reward). Either button removes the tab for good and the popup goes to
  Detected; a user who only opens the page keeps the tab. The count and the answer (`rated`,
  `dismissed`) live in `storage.local`; whether to ask is derived from both. About gets two lasting links, "Rate
  StreamGrab" and "Report a problem" (GitHub issues). The Ko-fi footer does not change.

Phases (one session each; checks and e2e at the end of each):

- **Phase 1: foundation.** `_locales/en/messages.json`, `default_locale`, `__MSG_` in the
  manifest (name, description, `default_title`), the message loader and `t()`, the plural helper,
  the Language setting, a fake for tests, the key-check test. Only a few strings move.
  **DONE 2026-12-12** (ARCHITECTURE "Translations: the foundation"): files in `src/_locales`,
  English bundled and other languages fetched, plural keys `<base>_<category>`; moved: store name
  and summary, toolbar title, notifications, the Appearance section and the Detected count.
- **Phase 2a: popup strings.** Every popup string becomes a message. The English output stays the
  same, so the e2e tests pass unchanged. **DONE 2026-12-12** in two parts (1564cbd, 431bbd6).
- **Phase 2b: background messages.** Codes with parameters for status messages, reasons and
  notifications, with the fallback for tasks saved before. Split in two sessions (ARCHITECTURE
  "Translations: text saved by the background"). Part 1: `Text`/`Note`, `TextError`, storage and
  display, the download path (coordinator, download manager, segment errors, disk space, subtitle
  saves, DRM). Part 2: media processing and FFmpeg, recordings, the task service's refusals,
  detection reasons, blocked sites, errors the popup shows from requests, fetch failures,
  download-folder reasons; manifest parse faults and internal errors stay English on purpose.
  **DONE 2026-12-12** (both parts; reviewer findings fixed).
- **Phase 3a: Vietnamese and the layout check.** `_locales/vi`, the per-language e2e overflow
  check, a layout pass at 480 × 520 in the light and dark themes. The user reviews the Vietnamese
  text. **DONE 2026-12-12** (ARCHITECTURE "Translations: Vietnamese and room for each language"):
  Vietnamese drafted by Claude (the user chose to go on without a review first); sizes, decimals,
  percentages and lists follow the language; option pills widen instead of wrapping; the overflow
  check runs per language in e2e.
- **Phase 3b: the other nine languages.** `_locales/es`, `pt_BR`, `fr`, `de`, `ru`, `id`, `ja`,
  `ko`, `zh_CN`; the overflow check for each; layout fixes that work in every language (wrapping,
  shorter `description` limits), never per-language CSS. **DONE 2026-12-12** (ARCHITECTURE
  "Translations: Vietnamese and room for each language"): drafted by Claude, no review first, like
  Vietnamese.
- **Phase 4: rating tab.** Counter, tab, page, About links, its messages in all eleven languages,
  tests (the arrow keys with 4 and with 5 tabs; the claw animation still lands on the Queue
  count), DESIGN.md. **DONE 2026-12-15** (ARCHITECTURE "Rating tab"): the star stands alone in
  German, the one language whose label has no room when nothing is queued.
- **Phase 5: release and store.** Split in three sessions (2026-12-15):
  - **5a: promo images.** The small tile (440 × 280) and the marquee (1400 × 560) drawn again: the
    claw lifts the video out of a web page, with the saved MP4 file beside it. Text: the name and
    "Video Downloader"; the marquee also has seven keywords. The store takes one set for every
    language, so the words stay English and there is no sentence. (A first version with only the
    claw and the name did not say what the extension does.) **DONE 2026-12-15.**
  - **5b: listing.** The long description in English, Chinese (Simplified), Russian, Spanish and
    Vietnamese (local draft, pasted per language in the developer console); the other languages
    show the English one. The name and summary are translated in all eleven already (`_locales`). One
    set of five screenshots, in English; the script takes the language, so a set for another
    language can follow if the store's numbers ask for it. **DONE 2026-12-15**: the screenshots show
    the list, one video's options, the queue, recording a live stream and the languages.
  - **5c: release.** Regression (check, e2e on the newest Chrome and Chrome 116, build,
    verify:dist), CHANGELOG, README, version 1.5.0, ZIP, store upload. **DONE 2026-12-15** (store upload by the owner).

**More languages later** (no version yet): Turkish, Hindi, Italian, Polish, Thai, Chinese
(Traditional). Right-to-left languages (Arabic, Hebrew) wait for a mirrored popup layout. A
language may also translate only the store name and summary (two messages) while the popup falls
back to English.

## v1.6.0–v1.7.0: videos on social networks (proposed 2026-12-16)

The main goal after 1.5.0: people who save videos from social networks and short-video platforms
are a very large group, and StreamGrab lists little or nothing there today. Rules are generic (how
a player loads its video), never a list of site names in the code. The store description names three
networks as examples since the 1.6.2 upload (decided 2026-12-30; the store allows five at most). No new
permission is planned. DRM and blocked sites stay as they are.

What is known from the code:

- `classifyResponse` takes an MP4 / WebM file only when a media element loads it itself (resource
  type `media`). A player that loads the file with `fetch` or XHR and feeds it to Media Source
  Extensions is ignored. Seen on one short-video platform (2026-12-08); the others are to be checked.
- The list is sorted by the time a video was first seen, oldest first. In an endless feed the
  video being watched ends up at the bottom, below everything the feed loaded before it.
- The download engine already sends cookies, and the page's Referer through its header rules. It
  already merges separate picture and sound tracks (HLS, DASH, DASH SegmentBase files).
- The main-world script of v1.3.0 runs in the page without a new permission; it could read what the
  player receives if the network requests alone do not say enough.

Gaps found on 2026-12-22 (the 1.5.0 code read, and its functions run on made-up input; no site opened):

- **One video, many rows.** `dedupeKey` keeps byte-range parameters in the URL (`bytestart` /
  `byteend`), so each part of a file would be a row, and signatures in the path, so each new link
  to a video would be one too.
- **Silent videos.** The file check takes an MP4 with a picture track only for a whole video, and
  nothing reads whether a file has sound. The single-file tracks of a DASH or HLS stream pass the
  same check, on every site: a DASH manifest names no child URLs to fold them under.
- **A feed that changes its URL.** After a `push`, the videos the page loaded before it are no
  longer listed, also the one now being watched. A `replace` keeps them.
- **The junk filter.** Three or more videos of one length and picture height count as a preview
  grid. In a simulated feed of 40 videos of random lengths about 25% were hidden.
- **Which video is being watched.** With several `blob:` players in a page nothing links a player
  to its row; the order, the picture and the file name of a row all need that link.

**v1.6.0: files loaded by script** (phases revised 2026-12-22; one session each). **Pairing of
picture and sound, first planned as v1.7.0, moved into this version on 2026-12-23**: without it only
the short videos of one platform would work (Phase 1 results).

1. **Spikes on the real sites**, with the owner signed in; no product code. For each platform: how
   the video and the sound are loaded, whether the link can be fetched again (cookies, Referer,
   expiry, single use), which qualities exist and where they are described, where the author and
   the caption are, what a feed preloads. Also: whether the feed changes its URL by `push` or
   `replace`; range parameters and signatures in the links; whether a file has sound; whether its
   header gives the length. Result: a table, and go or no-go for each platform. A site Claude cannot open is checked by the owner, with short written steps.
   **Done 2026-12-23: go for all five platforms** (A to D measured signed out, E checked by the owner):

   | Platform | How the player loads a video | Link fetched again (A and C from the extension, B and E from the page, D by downloading) | Without pairing |
   |---|---|---|---|
   | A | Up to about 45 s: one MP4 with sound (one of 8 minutes too). From about 60 s: a picture file and a sound file | Needs the page's cookie and Referer, 403 without either; the link says it lasts about 2 days | Only the short videos |
   | B | A picture file and a sound file in every video seen (67 s and longer; no shorter one was found) | Plain request works | Nothing seen |
   | C | A picture file and a sound file, always; the byte range is in the URL. The index of up to 9 qualities is loaded first: 4 videos were 34 files | Plain request works, also with the range parameters taken out (the whole file) | Nothing |
   | D | Standard HLS | Plain request works | Not needed: 1.5.0 lists and downloads its videos (tried by the owner) |
   | E | As C: a picture file and a sound file, the byte range in the URL. The player probably runs in a worker (its files are not in the page's resource list) | Plain request works for a picture file and a single MP4; the sound file was not tried | Nothing |

   - Loading: by script into a Media Source player everywhere. On A, 1.5.0 listed only an animation of
     the login dialog; on C and E nothing.
   - Pairing: on A and B the two files are requested within 2 ms of each other, their lengths differ by
     at most 0.04 s, and the last part of the path says picture or sound. On C and E each link carries a
     base64 JSON parameter with one id for all files of a video, the quality and the length.
   - One file can come from two hosts under two signed paths (B). The end of the path stays the same.
   - Matching the player to its file: the picture size is equal; the player's length is that of the
     longer file of a pair, but up to 0.17 s more than the header of a single MP4. Allow 0.25 s.
   - The header (`moov`) of a long single MP4 was 397 KB, with the sound track first: the 64 KB read
     today can miss the picture size.
   - Not videos, though served as `video/mp4`: WebVTT subtitles (A), small effect files (B).
   - Feeds: C and B change the URL by `replaceState`, A does not change it. A loads about 1 to 5
     videos ahead, B 1, C 3. E also uses `replaceState`.
   - A worker's requests reach `webRequest` with the right tab and frame (tried on a local page), but
     not the page's resource list, and its player has no `src`: detection must use the network.
   - Qualities, author and caption are in the page's own data on A, B and C. C and E also have a complete
     DASH manifest there and one MP4 with sound (720p; the manifest goes up to 1440p); A and B name single MP4 files too.

2. **Detection and download**, in three parts:
   - **2a. Files.** MP4 / WebM files loaded by script are recognised, one entry per file whatever its
     ranges (header or URL), signatures and host. The header tells whether a file has picture, sound
     or both; when it is longer than the first 64 KB, more is read. A file with both is listed and
     downloads. A file with one of the two is kept for 2b and not listed yet. Never listed: media
     segments, the single-file tracks of a listed DASH or HLS stream, short animations, subtitles
     served as video. Fixtures for each way of loading found in Phase 1 (one of them needs cookie
     and Referer), and for DASH and HLS streams in single files, which must list exactly what they
     list today.
     **Done 2026-12-23** (ARCHITECTURE "Files loaded by script"). Tried signed out on two platforms:
     on A three videos with sound were listed (6 s, 11 s and 8:50) and the picture and sound files of
     a 6-minute one kept; on C nothing listed and 12 files kept for 4 videos: two pictures and one
     sound file each, their lengths within 0.11 s (more than the 0.04 s of A and B). A silent
     animation in a login dialog is still listed when a media element plays it (platform A), as in 1.5.0: for 2c.
     A second try on A showed two more things left: files of equal length (8.2 s, 12.42 s) came as an
     H.264 and an HEVC file, probably one video in two encodings, so two rows (for 2b); and three real
     videos of 6 to 12 s were hidden as short clips, being HEVC files under 1 MB (for 2c).
   - **2b. Pairing.** The sound file that belongs to a picture file, and the qualities of one video
     as one row, from what the requests say: the same id in the links, requests at the same moment,
     equal length. A wrong pair is worse than none: without a sure match the row says that the
     sound is missing. The download is one task with two tracks, through the existing merge to MP4.
     **Done 2026-12-23** (ARCHITECTURE "Files loaded by script"). Decided: the page's own data is not
     read; C loads the start of every quality anyway. Links measured first: A and B have no id, and ask
     for picture and sound 0.3 to 1.5 ms apart; C asks for four videos within 8 ms, so only the id in the
     link counts there. Tried signed out: on C four videos of two qualities each, every one with its
     sound, and one downloaded and merged; on A the files with sound are listed. Not tried on the real
     sites: a pair on A or B in the extension (none came up in the feed; the fixture has one), and E.
     Two files with sound of one length and no id (A, maybe one video in two encodings) stay two rows:
     nothing in the links says they are one.
   - **2c. The list in a feed.** Videos loaded before a URL change stay available on the page that
     plays them; a short video is no longer hidden for its small file alone; the preview-grid rule no longer hides the videos of a feed, and still hides the
     grids it was made for (1.2.2).
     **Done 2026-12-23** (ARCHITECTURE "The list in a feed"). None of the five platforms opens a page
     per video by `push` in its feed, so that part is tested on the fixture site only
     (`/files/script/feed/1`). Tried signed out on the real sites: on A no video of the feed was hidden,
     the login animation was (2 s, 198 KB, index last), and four videos of a picture and a sound file
     were paired, which 2b had not seen there; on C a real video of 5.5 s and 942 KB, hidden before, is
     listed. Limits: an HLS or DASH manifest still being read when the page is left is not matched; a
     listed video that is as long and as large as the one playing is taken for it.
3. **Feeds**, in two parts:
   - **3a. The video being watched** comes first, and each row has its own picture. First choice:
     match the player's length (within 0.25 s) and picture size to the file's header, which needs no permission
     and no script that wraps the page's functions. No sure match: the order stays as it is.
     The same match for HLS and DASH rows: on platform D a replay of a live stream (1 h 20 min,
     MPEG-TS segments, so no frame can be made) had no picture, although its player has a poster:
     with several `blob:` players in the page nothing said which one is its own.
     **Done 2026-12-23** (ARCHITECTURE "The video being watched"). Tried signed out on the real feeds: on A
     and C the video in front comes first and each video that played got its own frame. Nothing is named
     between two videos, or when two listed ones have nearly the same length and size (seen once on A:
     8.20 s and 8.34 s for a player of 8.33 s). A loads some videos twice, in two encodings: the first
     row of the two is taken. A picture made from a file that needs the page's cookie
     and Referer works too (fixture site). Not tried on real sites: B and E, and the replay on D.
   - **3b. Names.** The file name comes from the author and the caption. New texts in all eleven
     languages.
     **Done 2026-12-23** (ARCHITECTURE "Names"). Read from the text around the player, not from the
     page's data. No text of the popup had to be added. Tried signed out: in the extension on A (the video being
     watched) and C (every video of the feed), and the reading alone on the pages of B and D. E checked by the owner:
     videos watched or being watched have their names, those only loaded ahead keep the page's title
     (accepted 2026-12-23). File names have no accents, and `_` between the words.
4. **Regression and release**: check, e2e (newest Chrome and Chrome 116), each platform by hand,
   docs, GitHub Release, store upload.

**v1.6.1: all qualities, the right sound, the overall bar, long feeds** (agreed 2026-12-24; one session per phase).
Three reports on platform A with 1.6.0, one on D, and one on feeds:

- **The overall bar stays at 0.0%.** `overallProgress` weighs downloads by segments, and a file saved
  whole is one segment, done only at the end. Every such download is affected, on any site.
- **One quality only.** Only files the player loaded are listed (decision of Phase 2b).
- **"No sound was found" for a video that has sound.** Without an id in the links, picture and sound
  are paired only when they are asked for within 300 ms. Two cases give it (the 1.6.0 function run on
  measured numbers): a picture file loaded later than the sound (another quality chosen), and any
  other file asked for within 300 ms of the pair that is still being checked or could not be fetched.
  Which one the report was is not known.

  Survey of 2026-12-24 with the 1.6.0 build, signed out: B, 16 pairs in several runs, one of them
  (63 s) listed without sound for up to 9 s although its sound file was known, then paired; C, 8 rows, all with
  sound (paired by id, so neither case applies); A, three pairs in the feed, all with sound. E: no missing sound
  seen (owner). D is HLS and was not run.
  A again, scrolled fast (a video every 0.9 to 3 s): in two of three runs one of 7 to 10 listed videos had no
  sound 3.5 s after the last step; not seen again in nine shorter runs, which met no pair at all. Cause found in
  Phase 1: the page cut off the request for the sound before its answer. Signed out, A stops after about ten videos: longer scrolling was not measured.
- **An upright video has other quality names than its player** (D: 378p to 1658p in the popup, 320p to
  1400p in the player). `variantLabel` names a quality by its height, players by the shorter side:
  720 x 1280 is "1280p" in the popup. `chooseVariant` compares heights too, so a preferred resolution
  of 1080p takes a lower quality of an upright video than it should. On every site.
- **A long feed fills the list.** A tab keeps up to 100 videos, oldest first, and every one stays listed.
  A row takes about 4 KB of session storage (measured), so a full tab takes about 0.4 MB, 1.3 MB with the lists of the
  pages before; Chrome gives all tabs 10 MB together (estimate: 7 or 8 such tabs).

Measured 2026-12-24, signed out, in the page itself (not from the extension): a page built with React keeps
the player's data in the properties of the elements around the `<video>`, also in a feed.

| Platform | Beside the player | Read |
|---|---|---|
| A | A list of picture qualities (up to 5: single MP4s and picture files) and a list of sound files | 3 elements up for the qualities, 5 at most for the sound; about 220 objects. All 4 qualities and both sounds of a one-hour video answered 206 |
| B | One list with picture and sound files, and one of up to 14 encodings, up to 2160p | 2 elements up, 11 to 18 ms with a plain search |
| C | A complete DASH manifest as text: 7 to 9 qualities and the sound, plus two single MP4s | 1 element up, about 100 objects, 1 ms |
| E | Not measured (cannot be opened); expected to be as C. Its player has no quality menu, yet 1.6.0 already lists several qualities (owner, 2026-12-24) | Whether some are missing: for the owner to check after 3b |

The links match the files seen on the network by path on A, B and C, so the data of the right video
is found by a link, without a site's name or field names. This replaces the decision of 2b not to
read the page's data. D is HLS and has all its qualities already.

1. **The bar, quality names, and sound without page data.**
   - Overall percentage = bytes received / total bytes of the running downloads, so a large video
     counts for more than a small one. The total of each is `estimateSize`, as in its row (declared
     size, else an estimate). No estimate yet: bitrate x length of the chosen quality; without those the download is left
     out of both sums, and when that leaves none the text is "Preparing". One running
     download shows its row's percentage, so the two lines agree. 100% only when everything is in.
   - A quality is named, and compared with the preferred resolution, by the shorter side of its picture (by its height
     when the width is not known). Wide videos keep their names. The order of the list, `matchVariant` and the junk
     filter stay as they are; names of tasks already saved are not changed.
   - Two more signs for a pair when the links have no id: picture and sound file in the same folder
     (`<id>/media-video-…`, `<id>/media-audio-…`) with equal lengths; and a picture file that comes
     later, of the length of exactly one video already paired in that frame (a change of quality).
     Two candidates: no pair, as today.
   - A file nearby that is unchecked or failed no longer breaks a pair of the same folder, or one asked for within
     20 ms with equal lengths and no other candidate. While its check runs, the row does not say that the sound is missing.
   - A quality without sound is marked as a warning, and is never the default when the video has
     one with sound.

   **Done 2026-12-25** (ARCHITECTURE "Files loaded by script").
   - The open cause: on A a feed scrolled fast asked for the picture and the sound of a video in the same
     millisecond; the picture was answered, the request for the sound was cut off without an answer. The
     extension sees a file only when its response starts. Such requests are now remembered, and one
     sent within 20 ms of a picture file without sound, to the same host and with a path like it, is checked
     once. Seen on A with the new build: a video paired although every request for its sound was cut off.
   - On A the picture and the sound of a video are mostly in one folder (4 of 5 pairs), on B never.
   - Added to the agreed signs, against wrong pairs (feeds are full of clips of one length): a folder counts
     only when it is named like an id and all its files are of one length; a quality chosen
     later must have the shape (width : height) of the video and a size of its own, and a whole file or a
     video without sound of that length is a second candidate; a file of the same 20 ms that is still
     being checked is waited for.
   - Known limits, both settled by Phase 3b for videos whose page names their files: a clip of another size whose sound was never seen may join a clip of its
     length; two qualities in the folder of one sound file, asked for at other moments, have no pair.
   - Not covered: a sound cut off on a page the tab has already left (a feed that opens a page per video).
2. **Long feeds** (decided by the owner 2026-12-24: fold, not delete). Before the page's data, which makes each row larger.
   - The popup of a feed shows the video being watched, then the 10 newest, newest first. Older ones are folded in a
     section "Videos scrolled past (N)", opened with a click, like the section of hidden videos. "Select all" covers
     the open list only. Pages that are no feed keep their list as it is. Texts in all eleven languages.
   - At most 50 videos per tab (100 today). The one that leaves is the oldest, never the one being
     watched nor one with an unfinished download (its link may have to be renewed from the list).
   - When session storage is nearly full, or a save fails, the remembered lists of pages left go first, then the
     oldest videos; the list being shown is never lost.
   - Tests: a feed of 200 videos and several such tabs; session storage and the time to open the popup, before and after.

   **Done 2026-12-25** (ARCHITECTURE "Long feeds").
   - A feed is a list whose videos were first asked for at 4 or more moments, each at least 3 s after
     the one before; no list of sites. A page that loads its videos at once keeps its list.
   - Order of leaving: the one not asked for the longest. Kept when storage is full: per tab the video
     being watched, the 10 newest and those with an unfinished download (failed and cancelled ones too:
     Retry renews the link from the list). "Nearly full" is 80% of Chrome's 10 MB; room is made to 70%.
   - While the user is at the list no row moves: videos found meanwhile go after the open ones.
   - Measured in Chrome for Testing with a local feed of 200 videos: session storage of 3 tabs
     1.46 MB → 0.74 MB; popup open (median of 7) 127 ms → 73 ms in one tab (100 rows → 10 drawn).
   - Known limits: a tab whose 50 newest videos all arrived within about 10 s is not folded; a page
     whose videos the user plays one by one, seconds apart, counts as a feed (newest first).
3. **Reading the page's data.**
   - **3a. The reader.** The script already in the page's world (`record-hook.js`, asleep until
     now) answers one question of the content script: which media links stand beside this `<video>`.
     It wraps nothing and changes nothing; no new permission. It searches upwards from the `<video>`
     with limits on elements, depth, objects and time, for lists of links and for a DASH manifest as text.
     Asked once when a video plays, and when the popup opens.
     The answer is data of a page and is not trusted: it counts only when one of its links is a file
     this tab really loaded; other links are used only on the hosts of that file or its registrable
     domain, over HTTPS; sizes and counts are limited. Otherwise a page could have the extension
     send requests with the cookies of another site. Privacy text and store answers are checked.

     **Done 2026-12-25** (ARCHITECTURE "The page's own data"). Shown in the popup since 3b.
     - Checked signed out on the live pages, against the files the tab loaded: A, 3 to 7 files a video (the
       one-video page: 4 pictures up to 1080p and 2 sounds); B, 22 to 24, up to 2160p, with the sound; C, 7 to 9 pictures
       and the sound, from the manifest. Every answer kept was vouched for by a file the tab had loaded.
     - Cost in the page: A 2 to 8 ms a video, C 2 to 5 ms, B 10 to 22 ms, 25 ms at most (then it stops). An
       answer takes 3 to 6 KB of session storage on A, 25 to 27 KB on B, 9 to 11 KB on C.
     - "The registrable domain" needs the Public Suffix List: new dependency `tldts` (MIT). Hosts that many
       parties share (list and own additions) count as themselves only.
     - Cookies are allowed only for links of the page's own site; B's and C's servers are another site, so their
       links are to be asked for without.
     - A manifest found in a page does not go through the DASH parser, which a hostile one can keep
       busy for minutes: a small scan takes its single files. Manifests with segment lists or
       templates, several periods or encryption are left out.
     - Only plain objects and lists are entered, so data kept in class instances is not found. A getter is never called.
     - Known limits: one object with 200,000 properties takes 21 ms, about 120 ms on a slow computer (listing its names cannot be
       cut short); a list of other videos that names no lengths may still pass for qualities, which the length check of 3b finds.
   - **3b. From data to qualities.** The files of one answer are one video: the strongest sign in
     `groupVideoFiles`, before the id and the moment. A file the player did not load is
     read (its first 64 KB) before it is offered: tracks, picture size, and a length equal to the
     video's. Only for the video being watched and for rows the popup shows, few at a time, so a
     feed does not cost hundreds of requests. One entry per height and codec (B names 14 encodings).
     A manifest as text has already become files in 3a. The two rows of one video in two encodings
     (known limit of 1.6.0) become one. Links that expired are read again from the page on Retry.
     To settle first: the requests made today send cookies and follow redirects, and so does Chrome's own
     download. A link of the page's data may do neither (`PageFile` in `core/models/page-files.ts`).

     **Done 2026-12-25** (ARCHITECTURE "The page's own data").
     - How a link only the page names is asked for is written once (`NamedLink`) and kept with the file, the
       task and each part, so a check, a download, Resume and Retry after a restart obey it. Never by Chrome's own download.
     - Decided on the way: files are read only when the popup opens, nothing while a feed is scrolled. The
       video being watched gets 14 looks per opening, the other rows shown 4 each and 120 a page, 4 at a time. The
       length may differ by 0.25 s (measured on A, B and C: 0 to 0.11 s), the shape by 3%. "One entry per height and codec"
       holds for videos whose page names their files; the others keep their list as in 1.6.0. The file the player
       loaded is preferred unless the page's has 10% more bitrate; the sound it loaded always is.
     - Checked signed out in the real popup. A: 1 quality became 3 or 4, up to 1080p; B: 1 became 3 to 6, up to
       2160p, without cookies; C: 9 entries of three sizes became 2 to 4. Rows were there as fast as before (0.3 to
       0.6 s), the qualities about 0.5 s later. Downloaded and decoded with sound: 1080p on A, 720p (picture and sound file)
       on B, both not loaded by the player; saved on B also 2160p and 576p. On C the player loads the start of every quality; 540p was saved.
     - Measured with 50 videos in one tab, links as long as real ones and the popup opened ten times on the way: session
       storage 0.15 MB → 0.42 MB with A's links, 0.33 MB → 0.83 MB with B's; 14 to 44 requests of at most
       64 KB an opening, none while the popup stays closed.
     - Phase 1's open points: a clip of the same length no longer joins a video whose page names its files,
       and both qualities in the folder of one sound get it.
     - Known limits: on B the page sometimes names the files on a server of another site than the one the player used;
       the rule of 3a then drops them, and only the loaded quality is listed. Videos folded as scrolled past or hidden as
       junk are not looked at. The one-hour video of the report could not be opened signed out (A's search answered with an error): for Phase 4.
   - **Missing qualities on B** (reported 2026-12-25, **fixed the same day**; signed in: for the owner to check). Of 15 videos looked at
     signed out, 5 listed only the quality being played, or a part. Not the trust rule of 3a: the hosts were the same. The player
     adds parameters of its own to the page's link, always for videos of one file with sound (under a minute) and
     for a video opened by its link, so the link it loaded was not, letter for letter, one the page names, and the answer or its
     fullest list was dropped. Such a video also stood in two or three rows: its two files, then the whole file the player
     went on with. Links are now compared without what the player added (ARCHITECTURE "The player's own parameters").
     Checked signed out: both reported videos list all their qualities (1080p to 576p, 1440p to 576p); 576p and 1440p, not loaded by
     the player, were saved with picture and sound. A and C list what they did. Known limit: the reader's 25 ms was enough here, but with a
     quarter of the time it found no list on B, so a slow computer may still list only what the player loaded.
   - **Names in a home feed** (reported on E 2026-12-25, **fixed the same day**, confirmed by the owner there). Videos of a feed that mixes
     pictures, texts and videos kept the page's title: two parts of a post look like a list, and most posts beside have no video
     (ARCHITECTURE "Names"). Two more reports of the same day, **fixed**: the video being watched
     was neither put first nor named when its player rounds the picture size differently from the file, and a post with an
     advertisement got the advertisement's text as its caption. Then two kinds of posts without a name, **fixed** as well: by
     somebody whose name is one word and the same as their page's path, and posts in a group. Then a video
     opened from a group in E's full-screen player had no name: the group's heading and the member stand under the player there. At the owner's
     wish **fixed** in a general way, so that posts not seen yet, and small changes of a site, do not lose the name again: where the page's
     title is only the site's name, a last set of loose rules reads the video's own post (ARCHITECTURE "A guess where the title tells nothing"). Confirmed by the owner there.
4. **Regression and release.** Other bugs found while testing any phase are fixed in this version; a large one is discussed first. Unit and fixture tests for each shape of data (lists, separate sound
   list, manifest text), a page that lies (foreign hosts, another video's links, huge data), pages
   without React; check, e2e on the newest Chrome and Chrome 116. By hand: A, B and C signed out, E by the owner,
   and the one-hour video of the report at 1080p with its sound. Docs, GitHub Release, store upload.

   **Done 2026-12-25.** A review of the whole version in three parts, then of its fixes. Fixed: a page's manifest
   text could keep the service worker busy for 10 s and more (its attributes were copied to every representation);
   previews the list hides could push the page's own video out of a list of 50; Cancel waited while a page was read
   again for a new link; a ticked row could drop into the folded section when two rows merged; the overall bar ran
   high before the sound of a stream had a sample; a guessed caption could be a byline or a date; and, older than
   this version, a short crafted DASH manifest could run the service worker out of memory (`dash-limits.ts`).
   Known limits left: asking for a variant playlist does not make its video newer in a full list; a crafted DASH
   manifest of a megabyte or more can still be expensive for the parser (for a later version: count attributes and
   timeline entries before `inheritAttributes`, or parse away from the service worker).
   Checked: check, build, verify:dist, e2e on Chrome 157 and 116 (the page data tests had not run on 116: one
   counted the WebM that stands in for H.264 there as a video; the test was fixed). By hand, signed out: A, B and C
   list, name and save a video with picture and sound (A 720p and B 1080p, neither loaded by the player); a long
   feed folded on A; the overall bar with two running downloads matched the bytes; ordinary HLS, DASH and MP4
   pages saved and played. The one-hour video of the report was not reachable signed out.

Limits known now: a page that keeps no data beside its player lists what the player loaded, as in
1.6.0. A site may change its data at any time; the list then falls back to the same.

**v1.6.2: a video never loses its sound, ads of players, Show in folder** (agreed 2026-12-25;
one session per phase, Phases 2 and 3 are short and can share one). Fixes only. All of it was found by
using the released v1.6.1 ZIP in Chrome as a user does, on real sites (signed out) and on the local test pages:

- **A video saved without its sound, or in a lower quality than asked for** (new in 1.6.1). A quality that only the
  page's data names can be a picture file with its sound in another file. It is listed as soon as the picture is
  checked; until the sound is checked too, the row is `soundPending`. In that time (seen for about 2 to 4 s on A; as
  long as the server takes to answer):
  - `chooseVariant` skips the quality as one without sound, and `mediaOfFiles` sorts it last. "Highest" shows and
    downloads 720p, and changes to 1080p a moment later. Seen on A in three openings of the popup, one of them
    with a download queued as 720p; most openings there show no such time.
  - A user who picks the quality and presses Download gets **the picture alone, without a warning**:
    `TaskService` finds no sound file and takes the video for one without sound, and the card holds its "no sound" note
    back while the check runs. Reproduced on a local page (whole 90p file played, 180p picture and sound named by the
    page, sound answered after 4 s): the saved file has no sound track. Not caught on A itself.
- **A player's advertisement is listed, often twice** (in 1.5.0 as well). Google's ad files come from
  `redirector.gvt1.com`, which is not in `AD_DOMAINS`. The path word `ads` alone hides only a clip of 15 s or less; these
  are 15.07 s, 26 s and 35 s long. The link redirects to one with a time and a signature in its **path**, new on
  every request, so the target the extension finds is not the one the player loaded, and `#applyProgressive` does not
  fold it: the ad stands there again, under the title of the page's own video. On 6 of 6 pages of a site
  with ads before its videos, twice on 5 of them.
- **Show in folder does nothing** when Chrome no longer knows the download (the user cleared Chrome's download list; the
  file is still there): `chrome.downloads.show` fails with "Invalid downloadId" and nobody looks. The same in Queue for a
  file that was deleted or moved. Completed says "File missing" only the second time it is opened, because
  `downloads.search` answers before Chrome has looked at the disk.
- Small: a name typed as `clip.mp4` is saved as `clip.mp4.mp4`; the popup on `chrome://` and blank pages says "Start playing
  a video"; in Queue, failed downloads stand below all finished ones, out of sight after a few videos.

Phases:

1. **The sound.** Two rules, so that neither the shown quality nor the saved file depends on when the user presses:
   - While `soundPending`, a quality without sound counts as one with sound: for the order in `mediaOfFiles`, and for
     `chooseVariant`. "Highest" is then 1080p from the moment 1080p is listed. If the check finds no sound, the quality
     goes last and the default falls back, as today; a quality the user picked stays picked and shows its note.
   - Download waits for the check. `DetectionManager` gets a method that resolves once a row is no longer `soundPending`
     (at most 10 s), and `TaskService` calls it before it takes the files of a quality without sound, then reads the row
     again. Sound found: both files are saved. None found: not queued, the row says so (one new text, 11 languages), and
     Download pressed again saves the picture alone, now with the note in view. No answer in time: the existing "still
     being inspected, try again in a moment".
   - Both ways a row becomes `soundPending` are covered: the page's data, and a sound file loaded by script.
   - Not covered, on purpose: Download pressed before the page's files are read at all (about half a second after the
     popup opens) takes the best quality listed at that moment.
   - Tests: unit tests for order, default and the three ends of the wait; an e2e page as in the finding (whole file
     played, picture and slow sound named by the page): Download at once with the default, and with the quality picked by
     hand; both saved files have the higher quality **and** a sound track. "Download selected" with two such rows.

   **Done 2026-12-25** (ARCHITECTURE "Files loaded by script", "A download waits for the sound"). Beyond the plan: a picture
   is saved alone only when the row showed its "no sound" note as Download was pressed (the request says so), which
   also covers a check that ended a moment before and a worker started anew; a picture without sound that the player
   loaded beside a whole file is `soundPending` too while its sound is checked; each row waits on its own,
   the others are queued at once. Known limits: when the page moves on to another address during the wait, the download
   is refused, as "no longer listed", or as without sound when the new page has the video too (the check of the page
   left is not used for it); and nobody sees a refusal when the popup was closed during the wait.
2. **Advertisements.**
   - Google's ad files are `ad-host` whatever their length: host `gvt1.com` or a subdomain **and** `source/dclk_video_ads` in
     the path. Not the whole domain: it also serves files that are no ads. The rules "never the page's only video" and "never a live
     stream" stay.
   - One file under two links is one row: `ProgressiveInfo.print` (size and hash of the first 64 KB, so far only for files
     loaded by script) is also made for files of media elements, without another request. `#applyProgressive` folds rows of the same
     tab with the same print: the older one stays, takes the other's link into its `childKeys`, and a title from the
     element wins over the page's. Without a known size nothing is folded.
   - To watch: `movedRows` follows only rows with `files`, so a ticked row that is folded has to be followed too; removing a
     row must also dismiss the links folded into it, or the ad comes back; the subtitles of a `<track>` stay with the row.
   - Tests: the measured links (time and signature in the path, both orders of arrival), a real video of another size on the same
     host, two different files of one length; e2e with a redirect that signs anew on every request.

   **Done 2026-12-25** (ARCHITECTURE "One file under two links"). Beyond the plan: the row is asked for with the link that
   redirects, not with an address already signed, which may expire; a download keeps the print of its file, so
   Retry finds the video under new links, and the same file is not queued twice; a file loaded by script and by a
   media element is one row as well; a row is an ad's when any of its links is on an ad host. Known limits: a new
   address is listed as "being inspected" until it is checked, also after its row was removed; two links to a file
   whose server does not say its size stay two rows; a site that answers several links with one and the same file (a
   "not available" clip) has one row for them.
3. **The popup's small things.**
   - One function for Queue, Completed and the notification looks the download up first. Known and there: show it. Known
     and gone: "File missing", in Queue as in Completed. Not known to Chrome: open the Downloads folder
     (`downloads.showDefaultFolder`) and say that Chrome's list was cleared, with the name the file was saved under. An
     extension cannot select a file Chrome has forgotten.
   - `useSavedFiles` follows `downloads.onChanged` (`exists`), which Chrome sends when its look at the disk ends, so "File
     missing" appears the first time. To be checked first: that the event comes in Chrome 116 too.
   - A typed name loses an ending `.mp4`, `.m4v`, `.mkv`, `.webm` or `.mov` when the download starts, not while typing; other dots stay.
     A name that is only such an ending counts as empty.
   - Pages that are not web pages say "Nothing to detect here" (the text exists; `tab.url` is undefined there). To be checked first: a
     tab still loading, and Chrome's "on click" site access, have no `tab.url` either and must not be told so wrongly.
   - Queue: "Failed or cancelled" above "Finished".
   - Tests: unit tests, and an e2e that clears Chrome's list and deletes a file.

   **Done 2026-12-25** (ARCHITECTURE "A file that is gone, a list that was cleared"). Measured in Chrome 116 and 157:
   `onChanged` brings `exists` in both, after a first search that still says the file is there; a tab on its way to
   its first page has a `pendingUrl`; with site access "on click" no tab has an address, and
   `permissions.contains` for all sites is false, so "Nothing to detect here" is said only with full access, for a
   loaded tab without an address. Beyond the plan: the cleared list is also said as a notification, since the folder
   closes the popup; a download ID that Chrome now uses for another file counts as forgotten. Known limits: with
   access "on click" or for some sites only, such pages keep "Start playing a video"; a file deleted within 10 s of
   Chrome's last look at it shows as there until the popup is opened again.
4. **Regression and release.** Review of the whole version; check, build, verify:dist, e2e on the newest Chrome and Chrome 116. By
   hand, signed out: A (first opening of the popup on several videos), C, a page with an ad before its video, ordinary HLS, DASH and
   MP4 pages; B and E by the owner. Changelog, docs, GitHub Release, store upload by the owner.

   **Done 2026-12-25.** The review of the whole version found, and its fixes then had fixed: two different videos
   could become one row when their links differ only in a token (their prints now have the last word); a removed
   video could be listed again; a video waiting for its sound could be dropped from a long list; a refusal was lost
   when another popup tab was opened during the wait; a row joined during the wait stayed ticked; the text for a
   cleared download list named the Downloads folder for files saved elsewhere (it now gives the path, one new text).
   By hand, signed out, Chrome for Testing: A (4 videos) and C saved with sound in the highest quality listed; three
   talk pages with ads before their videos show the ad hidden once; an HLS, a DASH and an MP4 page. Known limits:
   while a popup stays open after a video was removed, another video that gets its row can show its old picture;
   after leaving Detected during the wait, Download can be pressed again (the second is refused as already queued).

Left as they are: when the last real video of a page is removed from the list, a hidden preview takes its place (the
page's only video is never hidden); with automatic detection just turned on, the page has to be loaded again.
Not looked at in that test: the sites that ask for a human check when signed out (B among them), and E.

**Later: all qualities on E** (reported 2026-12-25, put off by the owner: not a big problem; no version yet). There only
the quality the player loaded is listed; another one appears after it was chosen in the player and the popup opened again.
Measured by the owner on E: the page keeps nothing on the elements around the player (45 up), so the reader of 3a has nothing
to find. The scripts the page came with hold DASH manifests of the first posts only, none of a post loaded
while scrolling. But the page gives the manifest of every video to `DOMParser` (12 of 12 videos played in 45 s; all 34 calls were
manifests, one of them with 11 single files, one period, not protected).

- Proposed: in the page's world, from `document_start`, look at what `DOMParser.prototype.parseFromString` is given, keep
  only text that starts with `<MPD`, a limited amount, in the page's memory; when the reader is asked about a `<video>`,
  hand on the manifests of its length as `PageGroup.manifest`. All checks of 3a and 3b stay as they are. No other response of
  the page is read, no site is named, no new permission.
- Price: one function of every page is wrapped, which a page can notice, so the privacy policy ("changes nothing in the
  page"), ARCHITECTURE ("It wraps nothing") and the changelog have to say so. The owner decides before it is built.
- Not known: whether the links in those manifests are the files the player loads (they are on C, which has the same format).

**Later: whole files named `.m4s`** (found 2026-12-30 with the packed 1.6.2; no version yet). On a large
video site the video plays and the list stays empty (2 of 2 videos, signed out).

- *Cause.* The player loads one picture file and one sound file by script, asking for byte ranges
  (`206`, `video/mp4`, `content-range: bytes 0-977/21239023`). They are whole MP4 files, but named
  `.m4s`, and `scriptFile` in `manifest-detector.ts` refuses that extension before reading a byte.
- *Direction.* Let such a link through when the answer itself shows a whole file: `206`, a range that
  starts at 0 and a total far larger than the part. Real segments are expected to come as `200`,
  or with a total of their own size, and stay refused. The check of the head and the pairing of 1.6.0 should then do the rest.
- *Qualities.* The page keeps them in inline JSON shaped like a DASH manifest (`video` and `audio`
  lists, `base_url`, `segment_base`): 6 pictures up to 480p and 3 sounds signed out. A second step; the
  first alone gives the quality being played.
- *To measure first.* Whether the links can be fetched again from the service worker (cookie,
  `Referer`), whether one file has several links (the same file came from two hosts), what is listed
  when signed in, and that no site with real `.m4s` segments gets new rows.
- *Until then.* Recording from the player may work there; not tried.

**v1.7.0: a button on the video (proposed)**. A small download button over the video in the feed,
which saves the best quality without opening the popup; can be turned off. Decided after v1.6.0:
it changes what users see on every page, and it only makes sense when detection is reliable.

**Risks.** Listing files loaded by script changes detection on every site, not only these: the sites
that work today are the first thing to check after Phases 2a and 2b. Social networks change their players
without notice, so each one needs a hand check before every release and quick patch releases after
it. If a link cannot be fetched again, recording from the player (v1.3.0) stays the way to save
that video. Store listing: no platform logos, and no platform in the name, summary or images.

Dropped (2026-11-20): download a time range, audio only, file name templates, copy the stream URL
or an ffmpeg command.
