# StreamGrab architecture

Living design notes. Requirements are in [SPEC.md](SPEC.md); this file records how they map onto
Manifest V3 and why.

StreamGrab is meant to handle several streaming formats and protocols. Version 0.3.0 supports HLS
and MPEG-DASH, and progressive MP4/WebM files; everything protocol-specific sits behind
`StreamingProtocolAdapter`, so further streaming formats are added as adapters (see
[Adding a streaming format](#adding-a-streaming-format)). Progressive files have no manifest and
no segments: they go through the same detection, queue, task store and popup, but are saved as
they are (see [Progressive files](#progressive-files-v030)).

## Phase status

| Phase | Scope                                              | Status |
| ----- | -------------------------------------------------- | ------ |
| 1     | Project initialisation and extension configuration | Done   |
| 2     | Network monitoring and video detection             | Done   |
| 3     | HLS manifest parsing                               | Done   |
| 4     | DASH manifest parsing                              | Done   |
| 5     | Multiple video selection UI                        | Done   |
| 6     | Download queue and concurrent segment downloading  | Done   |
| 7     | IndexedDB storage and recovery                     | Done   |
| 8     | FFmpeg.wasm integration                            | Done   |
| 9     | Audio/video merging and output generation          | Done   |
| 10    | Error handling, performance, testing               | Done   |

Version 0.3.0 (progressive MP4/WebM) was built in four further phases on top of the above:

| Phase | Scope                                              | Status |
| ----- | -------------------------------------------------- | ------ |
| 1     | Architecture analysis (reuse of the existing pipeline) | Done |
| 2     | MP4/WebM detection                                 | Done   |
| 3     | Progressive download integration                   | Done   |
| 4     | Regression testing and release                     | Done   |

Version 0.4.0 (storage and housekeeping) in four phases:

| Phase | Scope                                              | Status |
| ----- | -------------------------------------------------- | ------ |
| 1     | Analysis and Chrome spikes (OPFS, downloads into a subfolder) | Done |
| 2     | Live streams not listed; Completed *Remove all*; Downloads subfolder | Done |
| 3     | Merge output to OPFS                               | Done   |
| 4     | Regression testing and release                     | Done    |

## Execution contexts

```
 web page frame                     extension origin (chrome-extension://<id>)
┌──────────────────┐   runtime     ┌───────────────────────────┐  runtime   ┌─────────────────────────────┐
│ content script    │──messages───▶│ service worker            │──messages─▶│ offscreen document          │
│ (isolated world,  │◀─────────────│ coordinator               │◀───────────│ engine                      │
│  every http(s)    │              │ • webRequest monitor      │            │ • download manager/queue    │
│  frame)           │              │ • detections per tab      │            │ • segment fetch (no CORS)   │
│ • page metadata   │              │ • task metadata (storage) │            │ • IndexedDB segment store   │
│ • <video> titles  │              │ • DNR request context     │            │ • FFmpeg.wasm Web Worker    │
└──────────────────┘              │ • chrome.downloads        │            │ • blob: URL of the result   │
                                   │ • notifications           │            └─────────────────────────────┘
          popup (React) ──────────▶│                           │
          view only; may close     └───────────────────────────┘
          at any time
```

| Context            | Lifetime                                                       | APIs it has                          | Role                                                              |
| ------------------ | -------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------- |
| Service worker     | Terminated after ~30 s without events; restarted on demand     | All declared `chrome.*`              | Coordinator, single owner of persistent task state                |
| Offscreen document | Lives until closed by us                                       | `chrome.runtime` only; DOM, Workers  | Long-running engine (downloads, IndexedDB, FFmpeg)                |
| Popup              | Destroyed whenever it loses focus                              | All declared `chrome.*`              | View/controller only; never runs downloads                        |
| Content script     | Per frame, until navigation                                    | `chrome.runtime` messaging           | Page metadata; everything it sends is untrusted input             |

### Why an offscreen document hosts the engine

- The service worker is killed after ~30 s idle and cannot be relied on to keep a multi-minute
  download or FFmpeg run alive.
- Service workers cannot create dedicated Web Workers (FFmpeg.wasm requires one) or call
  `URL.createObjectURL` (needed to hand a finished file to `chrome.downloads`).
- An offscreen document created with reasons `WORKERS` + `BLOBS` has a DOM, can spawn workers,
  shares the extension origin's IndexedDB, and stays alive until we close it.
- It only gets `chrome.runtime`, so `chrome.downloads`, `chrome.storage`, `declarativeNetRequest`
  and notifications stay in the service worker; the engine requests them by message.
- Only one offscreen document may exist per extension. `ensureOffscreenDocument()`
  (`src/background/offscreen-host.ts`) checks `runtime.getContexts` and deduplicates concurrent
  creation.

### Surviving service-worker suspension

- All listeners are registered synchronously at the top level of `service-worker.ts`; Chrome
  only redelivers wake-up events to listeners present at startup.
- No state lives only in module variables. Settings and task metadata go to
  `chrome.storage.local`; per-tab detections go to `chrome.storage.session` (in memory,
  survives worker restarts, cleared on browser restart); segment bytes go to IndexedDB.
- Downloads run in the offscreen document, so closing the popup or suspending the worker does
  not interrupt them; the engine's progress messages wake the worker when it has something to
  record. If the browser itself restarts, `downloading` tasks resume on the next startup from
  the segments IndexedDB holds (see "Storage and recovery").

## Messaging

`src/shared/messaging/` defines one contract per receiving context (`BackgroundContract`,
`OffscreenContract`, `ContentContract`): message type → request/response types.

- `createMessageRouter(target, handlers)` requires a handler for every type in that context's
  contract (compile-time), ignores envelopes for other targets so the right context answers,
  ignores senders that are not this extension, and always replies with
  `{ ok: true, data } | { ok: false, error }`. Lookups use `Object.hasOwn`, so names like
  `toString` or `__proto__` are rejected.
- `sendToBackground` / `sendToOffscreen` / `sendToContent` infer payload and response types and
  turn transport failures and remote errors into `StreamGrabError`s with a code.
- `runtime.sendMessage` reaches every extension context, hence the `target` field.
- Payloads from content scripts originate in a renderer running untrusted page code. Handlers
  validate payloads at runtime (`parseDomSources`, `parseFrameMetadata`, `parsePageFilesReport`), take the tab/frame from
  the browser-provided `sender`, never from the payload, and refuse popup-only messages
  (`detections/*`) from content scripts.

## Permissions

| Permission                            | Why                                                                                          | Used from |
| ------------------------------------- | -------------------------------------------------------------------------------------------- | --------- |
| `host_permissions: http(s)://*/*`     | Observe requests on any site; fetch manifests/segments cross-origin without CORS from extension pages | Phase 2   |
| `webRequest`                          | Non-blocking observation of manifest requests, response content types and request headers    | Phase 2   |
| `declarativeNetRequestWithHostAccess` | Set `Referer`/`Origin` on the extension's own manifest/segment requests (forbidden headers for `fetch`) | Phase 2   |
| `storage`                             | Settings, task metadata, session detections                                                  | Phase 1   |
| `unlimitedStorage`                    | Multi-GB temporary IndexedDB segment storage without a fixed quota or eviction; free disk space is still checked | Phase 7   |
| `offscreen`                           | Engine host (see above)                                                                      | Phase 6   |
| `downloads`                           | Save the merged file; download progressive files and follow their progress (0.3.0)           | Phase 9   |
| `notifications`                       | Completion notification                                                                      | Phase 9   |

Deliberately not requested: `tabs` (tab URL/title are readable with host permissions),
`scripting` (the content script is declared statically), `webRequestBlocking` (unavailable to
MV3 extensions; not needed for observation), `web_accessible_resources` and
`externally_connectable` (nothing is exposed to web pages). `tests/unit/manifest.test.ts` fails if
the permission list changes, so additions are deliberate.

CSP for extension pages: `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`.
`wasm-unsafe-eval` is required to compile FFmpeg.wasm; no `unsafe-eval`, no remote code. MV3
forbids remotely hosted code, so the FFmpeg core is copied into the package (`dist/ffmpeg/`,
Phase 8). Workers started by extension pages get the same policy.

## Network access, CORS and the request context

- Extension pages, the service worker and the offscreen document hold host permissions and are
  exempt from CORS for `fetch`. Content scripts are not (they follow the page's CORS rules), so
  content scripts never fetch media.
- Requests from the extension are not the page's requests. `fetch(…, { credentials: 'include' })`
  sends the browser's first-party cookies for the target host, but not the page's `Referer` or
  `Origin`, not headers the page added in JavaScript (e.g. `Authorization`), and not partitioned
  (CHIPS) cookies keyed to the embedding site.
- Controlled request context (`src/background/request-context.ts`):
  1. `webRequest.onSendHeaders` (with `extraHeaders`, required to see `Referer`) observes media
     requests and keeps only `Referer` and `Origin`. Cookie and credential values are never
     copied; the browser attaches cookies itself.
  2. The context is stored with the detection in `chrome.storage.session` (memory only, never
     written to disk) and disappears with the tab or the browser session.
  3. While the extension fetches from a host, `RequestContextRules` installs a
     `declarativeNetRequest` session rule that sets those headers only for requests initiated by
     this extension outside any tab (`initiatorDomains: [extension id]`, `tabIds: [-1]`,
     `requestDomains: [host]`). Rules are reference-counted per host; a different context for the
     same host waits until the current rule is released, so two contexts never mix. Leftover
     rules are removed when a new service-worker instance starts. Inspection holds a rule for the
     length of one fetch; a download holds one lease per (task, host) for the whole task (see
     "Download engine"), re-acquired after a worker restart.
     Since 1.2.3 the service worker's own checks (manifests, file heads, subtitle files: one URL
     each, `oneUrl`) do not wait for a host held by another context, such as a download from the
     same server for another page: they get a rule for that URL alone (`urlFilter: |url|`,
     priority 2, both headers set or removed), which outranks the host's rule (a header a
     higher-priority rule sets or removes is not changed by lower ones; checked in Chrome by the
     e2e "holds its Referer rule" case). A host rule counts the URLs its holders asked for (a
     download's lease names its file): a check of one of those URLs gets no rule of its own, which
     would change the holder's requests, but borrows the host rule (the server takes that context
     for this URL). Any caller waits while a one-URL rule of another context holds its own URL, and
     a host share taken while such a rule came is given back. A URL with `*`, `^` or `|` waits for
     the host as before. Every wait is covered by the request's own 15 s timeout (the `signal`
     given to `acquire`), so a check can no longer hang, nor hold one of the three inspection
     slots, for the length of a download. Known limit: a check redirected to another URL on the
     same host leaves its one-URL rule behind, so the redirected request carries the host rule's
     context (the download's) instead of its own.
     Since 1.4.0 these checks ask with a plain request first (`plainFirst` in
     `manifest-fetcher.ts`, used by `ManifestFetcher`, `inspectProgressiveFile` and
     `inspectSubtitleFile`): every change of the session rules clears Chrome's back/forward cache in
     every tab, and most servers answer without the page's headers. The check asks again with the
     rule only when the plain answer looks refused: a client error (4xx but 429, `refusedStatus`),
     a connection closed without an answer (network error; nginx's `444` hotlink rule does this),
     or a body that is not what was expected (not a manifest; a web page, or unknown bytes not
     typed `audio/*` or `video/*`, instead of a media file; not WebVTT). A timeout, a 429 or a
     server error is not asked again. It goes to the rule at once when
     `RequestContextRules.ruleFirst` says so: a rule of another context would change the plain
     request (`appliesTo`; a rule of the check's own context sets the same headers), or the host
     refused a plain check before and the rule's attempt then found the video (`ruleHelped`, only
     on success; up to 256 hosts, for the worker's lifetime). A page whose videos need no header so
     changes no rule at all; a protected server costs one refused request per host and worker. The
     manifest a download reads again when its 5-minute cache has expired (`TaskService`, the same
     `ProtocolRegistry`) goes plain-first too. Downloads' segments and previews still hold a rule
     for their length (one change at the start, one at the end). Known limits: a plain request may
     meet a rule of another context installed while it is in flight (a refusal then sends it to
     the rule); a server that answers a request without the Referer with another valid video (a
     short preview playlist, a placeholder MP4) has that one listed; each attempt has its own 15 s
     timeout, so a slow refusal and a slow rule attempt can hold a detection slot for about 30 s.
  4. Streams found in the DOM (no request seen yet) get the Referer the element's own request
     would carry under the default referrer policy; a real network observation replaces it.
- Logging goes through `createLogger`, which redacts URLs (query values, credentials, fragments,
  token-like path segments) and masks credential-like keys. See `src/shared/utils/redact.ts`.

## Detection pipeline (Phase 2)

```
webRequest.onSendHeaders ──▶ Referer/Origin by requestId (bounded map)
webRequest.onResponseStarted (xhr, media, other) ──▶ classifyResponse ──▶ DetectionManager
content script: <video>/<source> manifests ──▶ content/domSources ──▶ DetectionManager
                                                                          │
                ManifestFetcher (SW fetch + DNR context) ◀── inspect ─────┤
                page metadata (content script, retried) ◀── title ────────┤
                chrome.storage.session  detections:<tabId> ◀── persist ───┘──▶ popup (live), badge
```

1. **Classification** (`core/detection/manifest-detector.ts`, pure). Signals, strongest first:
   HLS/DASH Content-Type (works for extensionless URLs); a Content-Type that rules a manifest out
   (`video/mp2t`, `video/mp4`, images, HTML, JSON…); `.m3u8`/`.m3u`/`.mpd` path extension (query
   strings and tokens ignored); format hints in the URL (`manifest(format=m3u8-cmaf)`,
   `?url=…/x.m3u8`); manifest keywords with a generic Content-Type → *probe*. Segment, key,
   subtitle and asset extensions are never manifests; WebVTT files are *subtitle* (page subtitle
   files, see Subtitles). Only `GET` 2xx/304 responses of type
   `xmlhttprequest`/`media`/`other` from tab documents are considered; requests without a tab
   (including the extension's own) are skipped. The content script (`content/video-detector.ts`)
   scans the page's `<video>`/`<source>` elements once, then again (500 ms debounce) only after a
   DOM change that adds, removes or changes a `video`, `source` or `track` element (1.4.0; any
   change used to start a scan of the whole document, all the time on feeds and chats).
2. **Probing.** A probe fetches the body and lists the URL only if it is an HLS playlist or an
   MPD. Negative results are cached per URL *shape* (digits collapsed), so the segments of one
   stream are probed once; at most 40 probes per page load.
3. **Inspection** (`manifest-inspector.ts`, `stream-inspector.ts`). Every new manifest is
   fetched once (3 at a time, 15 s timeout, 16 MiB cap, abandoned after the first 4 KB if the
   body is not a manifest) and its protocol confirmed from the content. The body then goes to
   that protocol's adapter, chosen through the `ProtocolRegistry` (reusing the downloaded body;
   see below). For HLS it classifies master vs media playlists, lists the child playlists and
   reads the first variant for live state, duration and keys; for DASH it parses the whole MPD.
   Both yield a media summary (qualities, codecs, audio tracks, duration) for the popup. AES-128
   with an identity key is recorded as supported encryption, not DRM. An HLS playlist waits for
   the checks still running of HLS playlists on its origin whose directory holds it (1.4.0): a
   player requests its variant and rendition playlists while the master is checked, and once the
   master is in they are folded under it and never fetched (2 to 4 fewer requests per video; the
   master's first variant comes through the adapter's cache). It waits outside the 3 slots, so it
   never holds one the master needs, and only for checks that do not wait themselves (no chain);
   masters in other directories, or at the same path with another query (a grid of previews), do
   not wait for each other.
4. **Deduplication and grouping** (`detection-manager.ts`). Streams are keyed per tab by
   `dedupeKey` (URL without signed-URL tokens, expiry stamps and cache busters); a re-request
   updates the URL and context to the freshest ones. Variant and rendition playlists of an
   inspected master are removed from the list and ignored afterwards, whichever order they
   arrive in, so a player loading 1 master + N playlists shows one video. A master's children are
   read from every `EXT-X-MEDIA` `URI` too (1.2.0): `m3u8-parser` keeps one rendition per
   `GROUP-ID` and `NAME`, and a Bradmax master names its 128k and 256k audio both "Audio", so the
   128k playlist its player loads was listed as a second stream (the audio tracks offered still
   come from the parser: the last of two alike).
   **Live manifests are not listed** (0.4.0, see *Version 0.4.0* below): a live player reloads
   its playlist every few seconds, often with a query `dedupeKey` keeps.
5. **Statuses.** `pending` → `ready` | `drm` (never downloaded, reason shown) | `error` (HTTP
   status explained; retried when the page requests the manifest again with a new URL or
   context, e.g. a re-signed link). Bodies that turn out not to be manifests are dropped.
6. **Lifecycle.** A top-frame navigation (main-frame response, prerenders excluded) bumps the
   tab's generation and clears its list; results of work started earlier are discarded. Closed
   tabs are forgotten. Removed streams stay hidden until the next navigation. Writes are
   debounced (100 ms) and chained per tab; `pending` streams found after a worker restart are
   re-inspected. A change of the page's URL alone (a replaced playback position, every 2 s on
   some sites) is written after 10 s, or with the next change of the list (1.4.0). Looking for a
   task's video in other tabs (`DetectionManager.findStreams`, a Retry after a browser restart, a
   preview) reads the tabs this worker has not loaded in one storage call and loads none of them
   (1.4.0; it used to load every open tab and check again what each had left `pending`). Pages that load no new document (a single-page site, the back/forward cache)
   are reported by the content script since 1.2.1, and each page keeps its own list (see
   *Version 1.2.1* below).
7. **Titles** (`stream-title.ts`; the videos of a feed: see "Names" below). Exact element title for `<video src>` sources; otherwise the
   frame's only `<video>` title, JSON-LD `VideoObject` name, `og:title`, the frame's document
   title (embedded players usually title it after the video), then the top page and the tab.
   Generic titles ("Player", "Video") are skipped. Content-script data is validated and bounded.
8. **Settings.** With automatic detection off, the media listeners are removed (Chrome stops
   waking the worker for every XHR); navigation tracking stays on.

Testing: unit tests per module, plus `tests/integration/detection-pipeline.test.ts`, which
replays the fixture site through the real classifier, fetcher, inspector and manager. The same
site runs locally for manual checks with `npm run fixtures` (see README).

## Protocol adapters and HLS parsing (Phase 3)

```
core/protocols/protocol-adapter.ts   StreamingProtocolAdapter, ParseOptions, SegmentOptions, ProtocolRegistry
core/protocols/manifest-cache.ts     shared parse cache (TTL decided per value, aliases, per-caller abort)
core/protocols/segment-builder.ts    shared ordered segment list with init-section handling
core/protocols/manifest-values.ts    shared validators for parser output (numbers, byte ranges, containers)
core/protocols/codecs.ts, drm.ts     codec kinds/names, DRM descriptions
core/protocols/hls/hls-adapter.ts    HlsAdapter: fetching, caching, DRM guard, track selection
core/protocols/hls/hls-playlist.ts   pure: m3u8-parser output → VideoVariant / AudioTrack / MediaSegment
core/protocols/hls/hls-keys.ts       pure: DRM key formats, IVs, key URIs
core/protocols/dash/                 DashAdapter, dash-mpd (pure normalisation), dash-scan (raw XML: live, DRM)
core/network/manifest-fetcher.ts     shared fetcher (request context, size cap, timeout, sniffing)
core/models/                         StreamingManifest, VideoVariant, AudioTrack, MediaSegment
```

- **Interface.** As in the spec: `canHandle`, `parseManifest`, `getAvailableVariants` (best
  first: resolution, then bandwidth; audio-only last), `getSegments`. `getSegments` takes an
  optional `{ audioTrackIds, signal }` (default: the variant's default audio track) and returns
  one flat list where every segment carries its `trackId`/`trackType` and its `index` within the
  track, so output order never depends on download order. The download manager (Phase 6) only
  sees this protocol-independent model; `ProtocolRegistry` picks the adapter by URL, Content-Type
  or protocol, so DASH (Phase 4) only has to register.
- **Library.** `m3u8-parser` (video.js/VHS) parses the playlist syntax, including implicit
  byte-range offsets, `EXT-X-MAP`, keys and `EXT-X-DEFINE`. Everything taken from it is
  validated (numbers, strings, sizes) because playlists are untrusted, and URLs are resolved
  against the playlist's **final** (post-redirect) URL with only http(s) accepted. Two gaps of the
  library are covered by our own code: it drops `EXT-X-SESSION-KEY` (where a multivariant
  playlist declares FairPlay), so DRM is detected by scanning the raw key tags; and some numeric
  attributes arrive as strings.
- **What is extracted.** Multivariant: variants (bandwidth, average bandwidth, resolution, frame
  rate, codecs split into video/audio, audio-only detection), audio renditions (group, name,
  language, default, playlist or muxed when it has no URI), I-frame playlists. Media: segments
  with duration, media sequence, discontinuity sequence, byte range, container (`EXT-X-MAP` →
  fMP4; otherwise by extension: TS, packed audio), init segments (emitted once before the first
  media segment that needs them and again when `EXT-X-MAP` changes), live state, total duration.
- **Encryption.** AES-128 and SAMPLE-AES with `KEYFORMAT=identity` produce per-segment
  `{ method, keyUrl, iv }`; the IV is the explicit one or, per RFC 8216 §5.2, the media sequence
  number as a 128-bit big-endian integer. Key URIs may be http(s) or inline `data:`. The
  download engine fetches keys and decrypts AES-128 segments (WebCrypto AES-CBC); SAMPLE-AES is
  refused when queuing, since it encrypts inside the media samples.
- **DRM guard.** Any non-identity key format (FairPlay, Widevine, PlayReady, Clear Key, unknown)
  marks the manifest as DRM-protected; `getSegments` then throws `DRM_PROTECTED` instead of
  returning segments, also when only a media playlist declares the key.
- **Requests.** Playlists are fetched through the shared fetcher, so the page's Referer/Origin
  are replayed (DNR) for every playlist, not just the first. Parsed playlists are cached per URL
  (and per post-redirect URL): 5 min for VOD and multivariant playlists, half a target duration
  for live ones, at most 64 entries. A caller's abort signal stops only that caller from waiting;
  the shared request keeps going for others. Detection hands its already-downloaded body to the
  adapter (`prefetched`), so the master is not downloaded twice.
- **Errors.** `MANIFEST_UNAVAILABLE` (HTTP status explained, e.g. expired links),
  `MANIFEST_INVALID` (malformed, over limits: 200 000 segments, 200 variants, 100 audio
  tracks), `DRM_PROTECTED`, `UNSUPPORTED` (e.g. `skd:` key URIs, unknown methods, foreign
  variants or audio tracks). A multivariant playlist whose first variant cannot be read is still
  described (no duration).
- **Live.** Live playlists are parsed and `getSegments` returns the current window, with
  `isLive` set; detection does not list them (0.4.0) and the engine refuses them. Whether to record live
  streams is a later decision, not a parser concern.

## DASH parsing (Phase 4)

- **Library.** `mpd-parser` (video.js/VHS, XML via `@xmldom/xmldom`, both pure JS so they run in
  the service worker) expands SegmentTemplate (`$Number$`, `$Time$`, `$RepresentationID$`,
  `$Bandwidth$`, width formats such as `%05d`), SegmentTimeline (including `r` repeats),
  SegmentList (media URLs or `mediaRange` byte ranges, `Initialization` by URL or range),
  BaseURL inheritance and relative/absolute resolution, and joins Periods by
  `Representation@id`. It ships no typings; `src/types/mpd-parser.d.ts` declares the parts used,
  all optional, and `dash-mpd.ts` validates every value like the HLS side does.
- **Raw-XML scan** (`dash-scan.ts`) is the authority for two facts: `MPD@type="dynamic"` (the
  parser's top-level `endList` is `true` even for dynamic MPDs) and `ContentProtection` (DRM
  systems by scheme UUID; a bare CENC marker counts as DRM).
- **Hardening.** MPDs with `<!DOCTYPE`/`<!ENTITY` are refused (no DTD is ever needed; rules out
  entity-expansion tricks). Segment, representation and audio-track counts are capped like HLS.
- **What a manifest stands for** (`dash-limits.ts`, 1.6.1). The parser writes out every segment before
  anything can look at them, and a few hundred bytes can stand for billions: the service worker then runs
  out of memory. So they are counted first, from the parser's own steps before the expansion
  (`stringToMpdXml`, `inheritAttributes`): a manifest of more than 3,000,000 segments, more than
  50,000 periods, sets and representations (base URLs multiply them), more than 10^9 characters of segment
  URLs, or numbers padded to more than 20 digits is not read. A day in 2 s segments with 16
  representations on 3 CDNs has 2,100,000 segments. Not covered: crafted manifests of a megabyte or more
  that make the parser's own attribute merging expensive (ROADMAP).
- **Model mapping.** Each video Representation becomes a `VideoVariant` (`dash.representationId`;
  duplicates created by several BaseURLs are dropped). Each audio AdaptationSet becomes one
  `AudioTrack`: named by `Label`, or language plus role ("fr (dub)"); default from role `main`;
  its highest-bandwidth Representation is used; the codec is kept per track. An audio-only MPD
  turns its audio tracks into audio-only variants. Text adaptation sets are ignored.
- **Segments.** The shared `SegmentListBuilder` emits the initialization segment before the first
  media segment that needs it and again at each Period whose initialization differs; a change of
  timeline (Period boundary) increments the discontinuity counter. Containers come from the URL
  (fMP4 by default, WebM, TS). `getSegments` adds the default audio track unless the
  representation already carries audio (its codecs include an audio codec).
- **SegmentBase** (on-demand profile: one indexed file per representation): the parser lists no
  segments, only the `sidx` location. Such a representation is returned as **one segment: the
  whole file**, which is a complete MP4 on its own. The download manager, not the parser, splits
  it into ranged requests for parallel download.
- **Dynamic MPDs.** Parsed with the current wall clock, so the segment window is "now"; cached
  only until the next `minimumUpdatePeriod` (1–5 s), so each `getSegments` sees a fresh window.
  Detection does not list them (0.4.0); downloading live streams is not supported yet.
- **Caching and requests** work as for HLS (shared `ManifestCache`, post-redirect aliases,
  `prefetched` body from detection, page request context replayed): one MPD is fetched and
  parsed once for detection, variant listing and segment lists of every representation.

## Adding a streaming format

HLS and DASH are the two streaming formats in 0.3.0; the rest of the pipeline is written against
the protocol-independent model (`StreamingManifest`, `VideoVariant`, `MediaSegment`). A new
streaming format or protocol touches these places:

1. **Protocol id.** Add it to `STREAMING_PROTOCOLS` in `core/models/detected-stream.ts`. Stored
   detections, stored tasks and engine messages validate against `MEDIA_PROTOCOLS`, which is the
   streaming protocols plus `progressive` (0.3.0: plain files, no adapter; see
   [Progressive files](#progressive-files-v030)).
2. **Detection.** Teach `core/detection/manifest-detector.ts` its MIME types
   (`classifyMimeType`), file extensions (`MANIFEST_EXTENSIONS`, `protocolFromUrl`) and URL
   keywords; `core/protocols/sniff.ts` (`sniffManifest`) how to recognise it by its first bytes;
   and `core/detection/manifest-inspector.ts` (`inspectManifest`) how to summarise it for the
   popup. The content script (`content/video-detector.ts`) recognises `hls`/`dash` manifests and
   progressive MP4/WebM files from a `<source type>` or the URL (`parseDomSources` validates them).
3. **Adapter.** Implement `StreamingProtocolAdapter` under `core/protocols/<format>/`, reusing
   `ManifestCache`, `segment-builder` and the shared fetcher, and register it in both registries:
   `background/detection-service.ts` (detection) and `offscreen/offscreen.ts` (download engine).
4. **Segments and merging.** Segments carry a `ContainerFormat` (`mpeg-ts`, `fmp4`, `webm`,
   `packed-audio`); a new segment container needs handling in `core/download/track-layout.ts`
   and `core/media/merge-plan.ts`. Formats whose media is not split into segments can still be
   expressed as byte ranges of one file, as DASH SegmentBase already is.
5. **Protocol-specific defaults.** `defaultAudioTracks` in `core/download/variant-choice.ts`
   and the protocol title in `popup/components/StreamCard.tsx` distinguish HLS from DASH.
6. **Tests and fixtures.** Sample manifests under `tests/fixtures/manifests/<format>/`, adapter
   unit tests, and cases in the detection and media pipeline tests; add the format to the
   fixture site (`npm run fixtures`) when it can be served locally.

Then list it under *Supported formats* in the README and in the changelog.

## Selection UI and download tasks (Phase 5)

```
popup ── downloads/start {requests} ──▶ service worker: TaskService
                                            │ stream still listed? ready, not DRM, not live?
                                            │ parse manifest (adapter cache) → quality + audio tracks still offered?
                                            │ sanitise + uniquify the file name
                                            ▼
                         chrome.storage.local "tasks" (queued)   chrome.storage.session "taskContexts"
popup ◀── storage change events ── Queue tab, tab count
```

- **Detected tab.** Each stream has a checkbox; it is enabled only when the stream can be
  downloaded (ready, not live, not DRM, parsed media), otherwise its tooltip says why.
  "Select all" is tri-state over the downloadable streams; selections of streams that vanish or
  become unavailable drop out by themselves. Each card has a quality selector, an
  "Audio: English ▾" toggle that expands into the audio tracks offered for that quality
  (several may be ticked) and the file name with the extension that the output format implies,
  and its own Download button; "Download selected (n)" queues the selection, each with its own
  choice (layout since 0.2.0, see [Popup progress, estimates and layout](#popup-progress-estimates-and-layout-v020)).
- **Defaults** (`core/download/variant-choice.ts`): the preferred resolution from Settings, or
  the nearest lower one (the smallest when all are larger); audio-only variants only when
  nothing else exists. Qualities are named, and compared with the preferred resolution, by the shorter
  side of the picture (1.6.1, `shorterSide`; by the height when the width is not known), as players
  name upright videos. The order of the list and `matchVariant` go by the height as before, and a task
  saved before 1.6.1 keeps its name. Audio: the quality's default track, none for a DASH representation that
  already carries audio. Name: `Title_Words_1080p` (Latin letters without accents, other scripts as they are, 80 letters of the title at most; 1.6.0). The lists show the title itself. Changing quality resets audio and the name,
  unless the user edited the name.
- **Validation in the service worker** (`core/download/task-service.ts`). The popup sends IDs,
  not URLs. Each request is checked on its own and refused with a reason when the stream is no
  longer listed, still being inspected, DRM-protected, live, or its link expired (the manifest
  is re-parsed through the adapter, normally from cache), or when the chosen quality or audio
  track is no longer offered. Variant IDs are positions in the manifest, so if the manifest
  changed the variant with the same resolution and bandwidth is used. Requests are validated as
  untrusted input (`parseDownloadRequests`) and accepted only from extension pages.
- **File names** (`core/download/file-name.ts`): characters Windows/Chrome reject, control
  characters, leading/trailing dots and spaces are removed, device names (`CON`, `nul.txt`) are
  renamed, length is capped at 120 characters without splitting a character; letters of any
  script are kept. Names are unique among active tasks (`_2`, `_3`, case-insensitive). The
  extension is `.mp4` (`auto`, `mp4`) or `.mkv`; `auto` may still become `.mkv` when merging.
- **Tasks** (`core/models/download-task.ts`, `core/download/task-store.ts`). A task records the
  source (protocol, manifest URL, title, page, stream), the selection (variant, label,
  resolution, audio tracks, duration) and the output (name, format), with status `queued`.
  Tasks live in `chrome.storage.local` (they must survive restarts for Phase 7), capped at 500
  with the oldest finished ones dropped first. The page's Referer/Origin for each task stays in
  `chrome.storage.session` and is never written to disk. The service worker is the only writer;
  writes are serialised; the popup only reads and follows change events. Queued and finished
  tasks can be removed; running ones must be cancelled first.
- **Duplicates.** A request is refused when an active task already downloads the same video
  (manifest URL without token-like parameters), quality and set of audio tracks; once that task
  failed or was cancelled the video can be queued again.

## Download engine (Phase 6)

```
popup ── downloads/start|cancel|retry|remove ──▶ service worker: DownloadCoordinator
                                                   │ tasks in chrome.storage.local (status, progress)
                                                   │ pump(): queued → downloading, oldest first, ≤ "simultaneous downloads"
                                                   ▼
          engine/sync {tasks}, engine/cancel ──────▶ offscreen document: DownloadManager
          ◀── engine/report (progress, outcome)       plan: manifest → quality → segments (protocol adapters)
          ◀── engine/acquireContext/releaseContext    worker pool ("parallel segments") → SegmentFetcher
          ◀── engine/freshSource                      → IndexedDB "streamgrab-segments"
```

- **Roles.** The service worker owns task state and is the only writer of the task store; the
  engine (`src/offscreen/offscreen.ts` hosting `core/download/download-manager.ts`) owns the
  transfers and keeps nothing the worker needs. `pump()` is serialised: it moves queued tasks
  to `downloading`, oldest first, up to "simultaneous downloads" (Settings, 1–4, default 2),
  creates the offscreen document when something runs and closes it when nothing does, then sends
  `engine/sync` with every task that should run. The engine converges on that list: it starts
  missing tasks and aborts ones no longer listed. A restarted worker re-sends the same list, so
  nothing runs twice.
- **Reports.** The engine reports progress at most every 500 ms per task, and once with the
  outcome (`downloaded`, `failed` with a message, `cancelled`). The coordinator ignores reports
  for tasks that are no longer `downloading` (cancelled or removed meanwhile), stores the rest,
  and pumps the next queued task when one ends. Engine messages are accepted only from the
  offscreen document's URL.
- **Planning.** The engine re-reads the manifest (fresh fetch with the task's request context),
  finds the chosen quality by ID, or by resolution and bandwidth if positions moved, and refuses
  DRM, live streams, SAMPLE-AES and a quality that disappeared. The video and every selected
  audio track form one segment list; each segment keeps its track and index, so storage order
  never depends on download order.
- **Concurrency** (`download-queue.ts`). A bounded worker pool: N workers ("parallel segments",
  1–16, default 6) pull from a shared cursor, so at most N requests per task are in flight and
  memory does not grow with the number of segments. The first fatal error aborts the others.
- **Retries** (`retry-policy.ts`). Network errors, stalled bodies (30 s without data), HTTP 408,
  425, 429 and 5xx are retried, up to 5 attempts, with exponential backoff (1 s base, 30 s cap,
  "equal jitter"); `Retry-After` is honoured up to 60 s. A 429 or 503 pauses the whole task for
  that wait (1.4.0): no worker starts a request until it is over, since the server limits the
  client, not one request. Other 4xx responses, invalid data and storage errors fail the task at
  once, naming the segment ("Segment 88 of 150 failed after 5 attempts: Server error (HTTP
  500)"). An empty body fails a media segment but completes a subtitle segment at once (a WebVTT
  segment with no cues), unless the server announced a length.
- **A Retry during cleanup** (1.4.0). The engine reports a failure before the run has released
  its rules; a sync that lists the task with a new run number meanwhile is held and started once
  the old run is gone, instead of being taken as already running.
- **Expired links.** HTTP 401/403/404/410 on a segment or key means the signed URL or session
  expired. The engine asks for a fresh source (`engine/freshSource`): the newest detection of
  the same video (same URL without token parameters) with its request context, which also
  replaces the task's stored URL and context. It re-plans from it and continues; at most 2
  refreshes per task. Without a fresh detection the task fails with "The video link expired or
  access was denied. Play the video again on its page, then press Retry."
- **Request context.** The offscreen document has no DNR API. `ContextLeases` asks the worker
  for a lease on the first request to each host of a task (`engine/acquireContext`) and
  releases them when the task ends: a few messages per download, not two per segment. The
  worker drops all rules when it restarts, so on startup it asks a running engine to re-acquire
  (`engine/reacquireContexts`).
- **Transfer** (`segment-fetcher.ts`). Response bodies are streamed and written to IndexedDB in
  8 MiB parts, so a large segment never sits in memory whole. Byte-range segments use `Range`; a
  server that answers 200 with the whole file is sliced locally. A SegmentBase file (one segment
  for a whole representation) is probed with `Range: bytes=0-0` for its size and split into
  16 MiB ranged chunks downloaded in parallel; if the server does not support ranges it is
  downloaded as one stream.
- **AES-128** (`aes.ts`). Keys are fetched once per URL per task (`data:` URIs decoded inline),
  must be 16 bytes, and are imported into WebCrypto; segments are decrypted with AES-CBC and the
  playlist's IV. Encrypted segments are buffered whole (WebCrypto has no streaming CBC), capped
  at 256 MiB. Keys are never logged or stored.
- **Storage** (`download-storage.ts`). Object store `parts`, key
  `[taskId, trackId, index, part]`, value a Blob plus its size, index `byTask`. Phase 6 started
  every run from scratch; since Phase 7 runs resume from completed segments and a full disk
  stops a task cleanly (see "Storage and recovery"). Cancel and remove delete a task's data.
- **Stopping.** The worker closes the offscreen document as soon as nothing is running, which
  kills whatever the engine is still doing. So `engine/cancel`, and an `engine/sync` that stops
  tasks, answer only after those tasks have stopped, deleted their parts and released their
  rules (at most 15 s). A lease still queued behind another context's rule does not hold a
  stopping task up: it is released when granted, and the worker drops any rule granted to a
  task that is no longer downloading, and every remaining rule when it closes the engine.
- **Progress** (`progress.ts`). Percent = completed segments / total, floored to 0.1 % so 100 %
  appears only when done; bytes stored; speed over a 5 s sliding window; retries. The Queue tab
  shows each task and the sum over running ones.
- **Statuses.** `queued → downloading → downloaded` (all segments stored; media processing,
  Phases 8–9, adds `processing → completed`), or `failed` / `cancelled`. Cancel stops a running task and
  deletes its data; Retry re-queues failed and cancelled tasks (a failed one continues from its
  stored segments, Phase 7); Remove deletes queued and finished tasks with their data.

## Storage and recovery (Phase 7)

```
IndexedDB "streamgrab-segments", version 2 (offscreen engine writes; service worker reads and cleans up)
  parts     [taskId, trackId, index, part] → Blob + size     index byTask   segment bytes (Phase 6)
  segments  [taskId, trackId, index]       → bytes, parts    index byTask   completion markers
  plans     taskId                         → signature, segmentsTotal,      what the stored segments belong to
                                             layout (Phase 8)               and how each track fits together
```

- **Completion markers** (`download-storage.ts`). Parts are written while a segment streams in;
  its marker only after the last part is stored. Parts alone never prove a segment complete. A
  segment counts as complete when its marker exists and exactly parts 0…n−1 are stored (checked
  with a key cursor, so the Blobs are not touched). Parts without a marker (a write cut off by a
  crash) and markers whose parts are missing are deleted, and those segments are fetched again.
  Retrying a segment deletes its marker and parts in one transaction.
- **Plan signature** (`planSignature()` in `download-manager.ts`). A hash of the segment list's
  shape: track, position, kind, byte range, duration. URLs are left out, since re-signed links
  change them and the video stays the same. A run whose signature matches the stored plan reuses
  the stored segments. Otherwise the task's data is replaced by an empty plan in one transaction,
  and the run starts over: the server published another version, and two versions must not be
  mixed. A version change found mid-run (manifest refresh) fails the task and discards its data,
  as in Phase 6. The size probe that splits single-file representations into ranges retries
  transient errors instead of falling back to one segment, because a different split changes
  the plan and would discard the stored chunks.
- **Every run resumes**: Retry, an engine restarted by the service worker, a browser restart.
  Failed runs keep their segments, so Retry continues where they stopped. Cancel and Remove
  delete them. A run that finds the video changed deletes them too.
- **Truthful progress.** Reused segments count as done, and their bytes as stored, but never as
  received bytes, so the speed stays real. Reports carry `resumedSegments`. Until the engine
  confirms, the coordinator shows what storage holds (markers and plan, read in the service
  worker), marked `stale` and with no speed. This covers a retried task waiting for a slot and
  tasks interrupted by a restart. Queue lines:
  - waiting: "Waiting for a free download slot · 30 / 240 segments already downloaded"
  - before the engine checked: "Resuming · 54 / 120 segments already downloaded"
  - running: "62.5% · 150 / 240 segments (96 reused) · 113 MB · 2.4 MB/s"
  - failed: "36.6% · 88 / 240 segments kept · 66 MB"

  A run that fails before it has read its segment list keeps showing what is stored, not
  "0 / 0".
- **Browser restart.** Tasks (`chrome.storage.local`) and segments (IndexedDB) survive. The
  request context (Referer/Origin in `chrome.storage.session`) does not, by design. On startup
  without an engine, the coordinator treats `downloading` tasks as interrupted: their progress
  becomes what storage holds, then the queue resumes. If a task's context is missing
  (`TaskStore.findContext()` → undefined, while every task gets one, possibly empty, when it is
  created), the coordinator looks for the same video among current detections. It checks the
  task's own tab first, then any open tab: stream IDs come from the URL without tokens, so they
  are the same in every tab, while tab IDs change after a restart. If it finds the video, it
  adopts its URL, tab and context. If not, it tries the stored link without a context, since
  many CDNs do not check the Referer. If that link fails as expired (reason `expired`), the task
  fails with "The browser (or the extension) restarted since this download began, and the video
  now needs its page again: play the video on its page, then press Retry…" and keeps its
  segments. Once the page has played the video again, Retry picks up the new detection and
  continues. When the stored link of a task expired before a run, the engine asks for a fresh
  source once (`engine/freshSource`, which also searches every tab) before giving up. Reloading
  or updating the extension behaves the same: it clears session storage and closes the
  offscreen document.
- **Orphans.** Data whose task was removed, cancelled or completed: queued, downloading,
  downloaded, processing and failed tasks keep theirs. `DownloadCoordinator.cleanup()` first
  lists the task IDs present in IndexedDB (one `nextunique` key-cursor step per task and store),
  then reads the task store, then deletes. Because storage is read first, a task created in
  between cannot be taken for an orphan. Because cleanup runs serialised with `pump()`, no task
  starts writing between the reads and the deletes. Cleanup runs at service-worker startup and
  whenever `pump()` finds nothing to run and closes the engine, which catches cancel cleanups
  that hit the 15 s limit.
- **Disk space** (`storage-space.ts`). With `unlimitedStorage` the origin has no fixed quota and
  its data is never evicted. Chrome then reports a quota of about usage + free disk, minus a
  margin it keeps. `SpaceGuard`, shared by all tasks of the engine, works like this:
  - It checks before each run (fresh `navigator.storage.estimate()`) and after each stored
    segment, and stops while 256 MiB are still free. It re-reads the estimate every 64 MiB
    written or every 15 s, and subtracts the bytes written since locally.
  - The failure has reason `disk-full` and the message "Not enough disk space to continue
    (200 MB free). Free up disk space, then press Retry: the download continues where it
    stopped." The segments are kept.
  - A `QuotaExceededError`, or any write error while the disk is nearly full (Chrome may report
    a full disk as `UnknownError`), gets the same message.
  - Queued tasks that start meanwhile fail at their pre-check, before any request. "Retry all
    failed" in the Queue tab re-queues them all at once.
  - The Queue tab shows the downloaded data and the free space, and warns below 512 MiB.
- **Schema upgrade.** A version 1 database (Phase 6) gains the two stores. Its parts have no
  markers, so a task interrupted under Phase 6 downloads again (and orphaned Phase 6 data is
  cleaned up).
- **Failure reasons.** Failed outcomes in `EngineReport` carry `reason: 'expired' | 'disk-full'`,
  so the coordinator words them (context lost) without matching message text.

Testing: `tests/unit/core/download/download-storage.test.ts` (markers, inspection, reset,
orphan listing, v1 upgrade), `storage-space.test.ts`, `progress.test.ts`,
`download-manager.test.ts` ("resume", "disk full": Retry, a crashed engine with cut-off writes,
another video version, size-probe retries), `download-coordinator.test.ts` ("resume and
recovery": carried progress, lost contexts, cleanup), and
`tests/integration/download-pipeline.test.ts` "across a browser restart". There, the first
browser session's engine is crashed mid-download (`tests/fakes/crash.ts`), and a second session
starts on the same `chrome.storage.local` and IndexedDB with an empty session area. One case
checks that the download resumes without fetching a stored segment twice, never shows less than
what was stored, and that orphaned data is deleted. The other checks that a Referer-protected
stream fails with the restart message and then completes once the video is detected again.
Storage deletes are slowed down there, as in Phase 6.

## Media processing with FFmpeg.wasm (Phase 8)

```
service worker: DownloadCoordinator
  downloaded ──▶ processing ── engine/sync {downloads, media: [{taskId, job: 'process', format, title}]}
                                                    │
offscreen document: Engine = DownloadManager + MediaManager
  MediaManager ── analyseTask ── IndexedDB: plan.layout, completion markers, track Blobs (references, no copies)
       │
       ▼  FfmpegService (main thread)  ── postMessage {run, coreUrl, job: tool, args, input Blobs} ──▶
  workers/media-worker.js (module worker)
       MediaWorkerHost → import('/ffmpeg/ffmpeg-core.js') once → FfmpegSession
         InputFs /in (mounted Blobs, read in 4 MiB chunks)   SinkFs /out (merge → OPFS file; else Blob parts)
       ◀── started / progress / done {stdout, stderr tail, output Blobs} / failed {kind}
  ◀── engine/mediaReport (stage, step, percent; outcome failed | cancelled)
  ── engine/save (merged file, Phase 9) ──▶ service worker
```

- **Package.** `@ffmpeg/core` 0.12.10 (exact pin; FFmpeg 5.1, single-threaded build: no
  `SharedArrayBuffer`, so no COOP/COEP headers, and stream copy is I/O bound anyway). The
  `streamgrab:ffmpeg-core` Vite plugin (`build/ffmpeg-core-plugin.ts`) copies `ffmpeg-core.js`
  (112 KB) and `ffmpeg-core.wasm` (32 MB) unchanged into `dist/ffmpeg/`; they are not bundled.
  `@ffmpeg/ffmpeg`, the wrapper, is not used: its default core URL points at a CDN (remote code)
  and its worker hides the parts we need (WORKERFS mounts, chunked output reads, abort
  semantics). The core's Emscripten build runs only in Web Workers and caps its heap at 2 GiB.
- **Lazy loading.** Nothing FFmpeg-related runs until a task needs processing. `FfmpegService`
  starts `workers/media-worker.js` (6 KB, built by Vite from `new Worker(new URL(…), { type:
  'module' })` in `offscreen.ts`) with the first command; the worker imports the core from the
  extension URL it is given (only same-origin URLs are accepted) on its first command and keeps
  it for the next ones. The worker is terminated after 10 s without commands, which is the only
  way to give the WebAssembly heap back (Emscripten heaps only grow); the offscreen document
  itself closes when no download and no processing is left.
- **Commands** (`ffmpeg-job.ts`, `ffmpeg-session.ts`). A job is one `ffmpeg` or `ffprobe`
  command with named input Blobs and output names. Inputs are mounted read-only (WORKERFS until
  Phase 10, now InputFs, which reads larger chunks)
  under `/in`: FFmpeg reads them on demand through `FileReaderSync`, so a multi-GB track is never
  copied into the heap. Outputs are written to `/out` (SinkFs, Phase 9; Phase 8 used MEMFS): to
  a file on disk in OPFS when the job names one (`outputFiles`, the merge since 0.4.0), otherwise
  streamed into Blob parts. Every command unmounts its inputs and clears `/out`, and its
  logger/progress handlers are scoped to it. Names, argument counts and input counts are
  validated. Behaviour of the core that was checked rather than assumed: `exec()` returns 0/1
  and calls `onAbort("")` after every run; `ffprobe()` always returns −1, so its stdout (JSON)
  and stderr are the result; an instance survives failed commands and timeouts.
- **One command at a time.** FFmpeg's `exec()` is synchronous: the worker cannot even receive
  messages while it runs. `FfmpegService` serialises commands; aborting one, its timeout (the
  core's own timer first, then a watchdog 5 s later), a load that takes over 2 minutes, a crash
  or running out of memory **terminate the worker**. Any FFmpeg failure discards the instance; the
  next command starts a fresh worker.
- **Memory.** Out-of-memory shows up as an abort reason ("OOM"), a `RangeError` from
  `Memory.grow`, "Cannot allocate memory" in FFmpeg's log, or "memory access out of bounds".
  All become `FfmpegError` kind `memory` with "FFmpeg ran out of memory. The browser gives it at
  most 2 GB…"; the downloaded segments are kept for Retry. Other kinds: `load`, `timeout`,
  `crashed`, `invalid-job`, each worded for the Queue tab (`describeFfmpegFailure`).
- **Task lifecycle.** `downloaded → processing → completed` (Phase 8 stopped after the
  analysis). The coordinator hands downloaded tasks to the engine one at a time
  (`MEDIA_SLOTS = 1`: FFmpeg's heap can take 2 GB), oldest first,
  in the same `engine/sync` as downloads; one task whose file Chrome is saving (stage `saving`)
  frees the slot (1.4.0), so the next merge starts while FFmpeg is still loaded instead of loading
  its core again after the save (only one: each held file takes memory or disk until Chrome has its
  copy, and the next merge's disk check counts that copy). An engine that went away with such a file
  sends its task back to `downloaded` when another one is processing, so two merges never run at once, so processing runs alongside downloads and a restarted
  worker converges the same way. Cancel stops FFmpeg (worker terminated) and deletes the data.
  After a browser restart, `processing` tasks go back to `downloaded` and are processed again.
  Retry of a failed task re-queues it: its download run reuses every stored segment.
- **Track layout.** Media processing must not depend on the manifest (its link may have expired)
  and URLs never go to IndexedDB, so the download manager saves each track's layout with the
  plan: segment count, positions of init segments and discontinuities, container, duration,
  audio track name and language (`core/download/track-layout.ts`). A plan stored by Phase 7
  gets its layout on the next download run (all segments reused); analysing a task without one
  fails with "downloaded by an earlier version… press Retry".
- **Analysis** (`analyseTask`, `media-analysis.ts`). Checks that storage holds every segment
  of the layout (markers and parts, and that the Blob sizes add up), builds each track as one
  Blob of its stored Blobs in output order (references: no bytes are read or copied), and runs
  `ffprobe -show_format -show_streams -of json` on it. Result per track: demuxer, duration,
  bytes, segments, streams (codec, profile, resolution, frame rate, channels, sample rate,
  language; cover art is not video). Then the output container (`containers.ts`): `auto` → MP4
  when every audio/video stream can be stream-copied into MP4 (H.264, HEVC, AV1, VP9, MPEG-4/2,
  AAC, MP3, MP2, AC-3, E-AC-3, Opus, ALAC; checked against this FFmpeg build: VP8 and Theora are
  refused, FLAC is "experimental", Vorbis is written but players ignore it), otherwise MKV with
  the reason; `mkv` always; `mp4` fails clearly when re-encoding would be needed.
- **Failures and data.** Data FFmpeg cannot read as media (an HTML error page answered with 200
  instead of segments), an audio track without audio, or Blob sizes that do not add up: the task
  fails and its data is **discarded** (`discardedData`), so Retry downloads it again. Missing
  segments, an old plan, FFmpeg load/memory/crash errors and a refused forced MP4 keep the data.
- **Progress.** Stages `waiting` (set by the service worker), `preparing`, `loading` (only
  while FFmpeg loads), `analysing` with step/steps and the audio track's name; new stages and
  steps are always reported, finer updates at most every 250 ms. The Queue tab shows a bar and
  "Loading FFmpeg…" / "FFmpeg is checking "English" (2 of 2)…"; once the file is handed over,
  "H.264 640×360 · English: AAC stereo → MP4", and the output name takes the chosen extension.
  Overall percentage: analysis 0–10, merge 10–95, check 95, saving 97.
- **Measured** (Chromium, production bundle under the extension CSP, 8-minute demo stream): the
  first analysis including loading FFmpeg took about 0.2 s on a fast machine; a download of 241
  segments plus analysis less than a second from localhost.

Testing. The real core runs in Node for tests (`tests/fixtures/media/node-core.ts`: it gets
`self.location` and a `FileReaderSync` that reads `SyncBlob`, the only Node stand-in; WORKERFS,
commands and output collection are the production code). Synthetic media
(`tests/fixtures/media/synthetic-media.ts`) is generated by the same core in about a second: a
test pattern with a frame counter and a beep, encoded once per rendition (H.264/AAC) and repeated
with `-stream_loop` and stream copy into MPEG-TS (video-only, audio-only, muxed) and fMP4 (init +
fragments) segments, with playlists and SegmentTimeline MPDs built from the real durations
(`synthetic-manifests.ts`). Unit tests: `ffmpeg-session` (probe through WORKERFS, TS → MP4 remux
read back in chunks, failing commands, crash/OOM), `ffmpeg-service` (fake worker: laziness,
ordering, abort, timeouts, load failure, idle release), `media-worker-host`, `ffmpeg-protocol`,
`probe`, `containers`, `track-layout`, `media-manager` (real FFmpeg on stored synthetic HLS TS,
fMP4/DASH and muxed tracks; not-media, missing segments, old plans, forced MP4, cancel). The
integration test `media-pipeline.test.ts` downloads HLS MPEG-TS, HLS fMP4 and DASH (separate
audio and video) streams of synthetic media end to end and checks FFmpeg's findings (spec
scenarios 1–3); the download pipeline tests answer probes with canned output, since their
segments are filler bytes that prove storage order. The fixture site's download demo now serves
real media (generated at server start), so the whole flow can be watched in Chrome.

## Build

Two Vite 8 builds, orchestrated by `scripts/build.ts`:

1. `vite.config.ts`: popup, offscreen document and the module service worker. They share ES
   module chunks; Vite's root is `src/`, so pages land at `dist/popup/index.html` and
   `dist/offscreen/offscreen.html`. File names carry no hashes (no caching concerns inside a
   package; watch rebuilds overwrite instead of accumulating).
2. `vite.content.config.ts`: the content script as a single IIFE, because manifest-declared
   content scripts are classic scripts and cannot `import`.

`build/manifest-plugin.ts` emits `manifest.json` with the version from `package.json`;
`build/ffmpeg-core-plugin.ts` copies the FFmpeg core into `dist/ffmpeg/`. Web Workers are built as
ES modules into `dist/workers/`. `scripts/verify-dist.ts` then checks the output: every referenced
file exists, no `_`-prefixed names (Chrome rejects them), no module syntax in the content script,
no dynamic `import()` in the service worker's module graph, no remote resources in pages, the
FFmpeg core is byte-identical to the package's (and its .wasm is WebAssembly), some script
references it and starts a worker, and each worker's module graph resolves without remote URLs.

Type checking uses three configurations: `tsconfig.app.json` (extension code, DOM, no Node
types), `tsconfig.test.json` (tests: also Node, which loads the FFmpeg core from `node_modules`)
and `tsconfig.node.json` (build tooling, scripts, Vitest configs). `vitest.config.ts` runs unit
and integration tests (`npm test`, `npm run coverage`); `vitest.e2e.config.ts` runs the
end-to-end tests in Chrome for Testing (`npm run test:e2e`).

TypeScript is pinned to 6.0.x: the TypeScript 7 native compiler is out, but `typescript-eslint`
supports only `<6.1` today.

## Storage plan

| Data                         | Where                     | Why                                                           |
| ---------------------------- | ------------------------- | ------------------------------------------------------------- |
| Settings                     | `chrome.storage.local`    | Persistent; readable from SW and popup; normalised on read    |
| Download tasks and progress  | `chrome.storage.local`    | Popup can render them while the SW sleeps; survive restarts   |
| Task request context         | `chrome.storage.session`  | Referer/Origin per task; sensitive, so never written to disk  |
| Detections per tab           | `chrome.storage.session`  | Survives SW restarts, never hits disk, cleared with browser; at most 50 per tab (1.6.1, see *Long feeds*) |
| Files named by the page (1.6.1) | `chrome.storage.session` | Checked links of the page's own data, 10 videos per tab; cleared with the page |
| Request context headers      | `chrome.storage.session`  | Same; sensitive, so never persisted                           |
| Segment bytes                | IndexedDB (offscreen doc) | Large binary data in 8 MiB Blob parts; never all in RAM; deleted on cancel/remove; kept by failed tasks for Retry |
| Segment completion markers   | IndexedDB                 | A segment is complete only with its marker; resume reuses exactly those |
| Plan per task                | IndexedDB                 | Signature of the segment list the stored data belongs to; another version starts over |
| Track layout                 | IndexedDB (with the plan) | Init segments, discontinuities, containers per track; no URLs. Media processing reads it |
| Media analysis               | `chrome.storage.local`    | On the task: what FFmpeg found and the container chosen |
| FFmpeg.wasm core             | Extension package         | `dist/ffmpeg/`, loaded by the media worker only while processing |
| Merged file while saving     | OPFS `merges/` (0.4.0)    | `<taskId>.<attempt>.mp4\|mkv`, written by the media worker; a blob: URL of its File Chrome reads; deleted after the save, orphans at startup. Blob parts if OPFS fails |
| Progressive file (0.3.0)     | Downloads folder (Chrome) | Chrome writes it there itself; with the engine fallback, a Blob of parts until Chrome saved it. Never IndexedDB |
| Saved file                   | Downloads folder          | Path, size and download ID on the task (`output.saved`), for the Completed tab |

## Merging and saving (Phase 9)

```
offscreen: MediaManager job ─ analyseTask ─ mergeTask ─────────────────────────────▶ blob: URL
             tracks → runs (init / discontinuity) → FFmpeg -c copy → SinkFs → OPFS File ─ ffprobe check
             ── engine/save {taskId, url, container, size, media} ──▶
service worker: DownloadCoordinator.startSave
             chrome.downloads.download({url, filename: baseName + .mp4|.mkv, conflictAction: 'uniquify'})
             task: processing (stage saving, downloadId)
chrome.downloads.onChanged (complete | interrupted) ──▶ #settleSave
             complete: task completed (saved path, size), segments deleted, notification, pump
             interrupted: task failed with Chrome's reason, segments kept
             pump → engine/sync without the task → MediaManager revokes the blob: URL, deletes the OPFS file
```

- **Runs** (`merge-plan.ts`, `trackRuns`). Byte-joining a track's segments is valid only within
  a run: MPEG-TS and packed audio between discontinuities; fMP4 and WebM as an init segment plus
  the fragments that use it, also cut at discontinuities (a run that starts without its own init
  gets the current one prepended, a run of only an init segment is dropped). One run is mounted
  as one input; several runs go through FFmpeg's concat demuxer (`ffconcat` list mounted as a
  Blob), which places each run after the previous one, so timestamps that restart at a
  discontinuity (ad breaks, re-encodes) do not fold the video back on itself. Each run is a Blob
  of the stored Blobs (`trackData` returns them with their segment positions): nothing is copied.
- **Command** (`buildMergeJob`). Main track first (video, and muxed audio if any), then each
  alternative audio track; `-map 0:V? -map 0:a? -map N:a` (no cover art, no data or in-stream subtitle
  streams), `-c copy`, no re-encoding. FFmpeg starts every input at 0, which would lose the
  offset between separately delivered audio and video, so each input gets `-itsoffset` = its
  start (probed: `startSec`) minus the earliest track's. Metadata: `-map_metadata -1` (no
  encoder or service tags from the inputs), the page title as `title`, each audio stream's
  ISO 639-2 language (`languages.ts` maps manifest codes such as `en`, `pt-BR`), its manifest
  name as `title` and, in MP4, as `handler_name` (what players show for MP4 tracks; a name that
  is only the language code is left out), the first audio stream as default. HEVC in MP4 is
  tagged `hvc1`. No `faststart`: moving the index to the front means rewriting the file.
- **Streaming output** (`output-sink.ts`, `sink-fs.ts`). Since 0.4.0 the merged file is a file
  on disk (FileSink, see "Merged files on disk"); what follows is the fallback when OPFS cannot
  be used. `/out` is a custom Emscripten
  filesystem whose files are BlobSinks: the first 1 MiB stays in memory (muxers patch sizes and
  durations there at the end), the most recent ≤ 64 MiB too, everything older is flushed into
  32 MiB Blob parts, which Chrome's Blob storage holds (in its own memory up to a limit, then on
  disk; see Known limitations). The merged file is therefore never in
  memory whole, and neither MEMFS's growth-by-copy nor its single typed array limits the output
  size. A muxer that writes or reads inside flushed data gets EIO, and the session refuses the
  output even if FFmpeg exits with 0 (MP4 `faststart` does exactly that). Tested byte for byte
  against MEMFS for MP4 and Matroska with a window far smaller than the file.
- **Check** (`mergeTask`). After the merge, ffprobe reads the file: it must have the planned
  number of video and audio streams and must not be shorter than half the expected duration
  (manifest sum, or probed duration plus offsets). Failures keep the segments; Retry merges again.
  A merge is stopped when FFmpeg reports no progress for 2 minutes (`stallTimeoutMs`), whatever
  the video's length.
- **Saving** (`file-saver.ts`). Service workers cannot create blob: URLs, so the offscreen document
  does and keeps it alive (`MediaManager` holds it) until the service worker drops the task from
  its work list; the offscreen document stays open meanwhile, since processing tasks count as
  work. `chrome.downloads.download` gets the task's file name (`baseName` + the analysed
  container's extension) in the Downloads folder (or its subfolder from Settings, 0.4.0),
  `conflictAction: 'uniquify'` (an existing file
  is never overwritten: Chrome adds " (1)"), `saveAs: false`. The merged Blob carries the
  container's MIME type (`video/mp4`, `video/x-matroska`): Chrome names a download after the
  response's type and replaces an extension that does not belong to it, and an untyped Blob was
  sniffed as text/plain, so the first real test saved "Movie.txt". The tests' chrome.downloads
  stand-in applies the same rule (`chromeFileName`). `engine/save` is accepted only from
  the offscreen document and only for a blob: URL of this extension (`parseSaveRequest`), so no
  message can make Chrome download anything else. `startSave` never pumps while the engine waits
  for its answer (that would deadlock a sync); a save Chrome finished before the download ID was
  stored is caught by checking right after storing it, and repeated change events are idempotent.
- **Completion.** `chrome.downloads.onChanged` (registered at the top of the service worker, so
  it also wakes a suspended worker) → the item's final path and size go into
  `task.output.saved`, the task is `completed`, its segments are deleted ("clean up temporary
  files after success") and a notification names the file and its size; clicking it shows the
  file in its folder (`chrome.downloads.show`, no extra permission). An interrupted save fails the
  task with Chrome's reason worded (`saveFailureMessage`: no space, FAT32's 4 GB limit, name too
  long, blocked, cancelled in Chrome's download bar, Chrome closed) and keeps the segments: Retry
  merges and saves again without downloading anything. Failed downloads and failed processing are
  notified too.
- **Recovery.** Cancel while saving cancels Chrome's download (the partial file goes) and the
  engine releases the URL and deletes the data. A service-worker restart finds saves Chrome
  finished meanwhile at startup. An engine that restarted while saving processes the task again;
  the new save abandons the old download first. After a browser restart, the blob: URL is gone, so
  processing (and saving) starts over from the stored segments.
- **Popup.** Queue: "Merging the tracks into one file · 63%", "Checking the merged file…",
  "Saving to the Downloads folder…", then a *Finished* section with *Show in folder* and *Clear*
  (`downloads/dismiss`), unless Settings → *Remove finished tasks from the queue* is on.
  Completed: every saved video, newest first, with file name (as saved, e.g. "Movie (1).mp4"),
  size, time, quality, what FFmpeg found, *Show in folder*, and *Remove* (the entry, never the
  file). *Failed or cancelled* stands above *Finished* (1.6.2).
- **A file that is gone, a list that was cleared** (1.6.2). Queue and Completed mark a file moved or
  deleted since as *File missing* and offer no *Show in folder*. `useSavedFiles` takes `exists` from
  one `chrome.downloads.search` and then follows `downloads.onChanged`: the search answers before
  Chrome has looked at the disk (at most once in 10 s per download), and what it finds comes as an
  event (measured in Chrome 116 and 157). The result is kept by task: Chrome starts its IDs anew
  after its download list was cleared, so an ID may name two tasks, or another download by now (the
  item's `filename` tells). *Show in folder* of both tabs and the click on the notification go
  through `revealSavedFile`, which looks the download up first: there, `downloads.show`; gone,
  *File missing* (a notification, for the click on one); unknown to Chrome, `downloads.showDefaultFolder`
  and "Chrome's download list was cleared" with the full path the file was saved to, which may be a
  subfolder of Downloads or anywhere else ("ask where to save"); with the file's name only when no path
  was kept. That is also said as a notification, made first: the folder's window takes the focus, which
  closes the popup.
- **Typed names** (1.6.2) lose an ending `.mp4`, `.m4v`, `.mkv`, `.webm` or `.mov` when the task is
  made; the file gets its ending from its container. Only such an ending counts as no name.
- **Measured** (Chromium, production bundle under the extension CSP, 8-minute 360p demo): download
  of 241 segments 0.8 s from localhost, analysis + merge + check 0.4 s; the 5.3 MB MP4 plays in a
  `<video>` element (480 s, 640×360, seekable). Multi-GB merges: see Phase 10.

Testing: `output-sink.test.ts` (window logic; MP4 and Matroska written through a 16 KiB window
identical to MEMFS; faststart refused), `merge-plan.test.ts` (runs, arguments, offsets,
metadata, concat lists, languages), `media-manager.test.ts` (real FFmpeg: separate A/V TS, fMP4,
muxed into MKV, read back by ffprobe; scripted: merge failure, missing streams, cancel during
merge and while saving, a save the service worker refuses), `download-coordinator.test.ts`
(save, completion, cleanup, notification, interruption, refusal, cancel while saving, restart),
`notifier.test.ts`, and `media-pipeline.test.ts`, which downloads HLS MPEG-TS, HLS fMP4 and DASH
streams of synthetic media, merges them with the real core, "saves" them through a
chrome.downloads stand-in that resolves the blob: URL, and reads each saved file back with
FFmpeg (streams, 8 s duration, title, language, track name), plus a playlist whose timestamps
restart at a discontinuity (8 s, not 4) and a save that fails for lack of space, then succeeds
after Retry without downloading again. The download pipeline tests use a stand-in FFmpeg whose
"merge" concatenates its inputs, so the saved file proves the order in which segments were
assembled across a browser restart.


## Error handling, performance and testing (Phase 10)

### Error handling

- **Pages instead of segments** (`segment-fetcher.ts`, `documentKind`). A server that answers 200
  with an HTML error or login page, an XML "AccessDenied" document or a JSON error used to have it
  stored as a segment; the merge then skipped it and saved a video with a gap. No media container
  starts with "<" or "{" (MPEG-TS starts with 0x47, MP4 with a box size, WebM with 0x1A,
  ADTS/MP3 with 0xFF, ID3 with "I"), so a body that does (after whitespace or a BOM) is refused
  before anything is stored (`SegmentContentError`). Encrypted bodies are random bytes, so for
  them only a `text/html`/XML/JSON Content-Type counts; a range from the middle of a file is not
  judged. The segment is retried like a network error (overload pages go away), and if it
  persists the task fails with "Segment 12 of 240 failed after 5 attempts: The server sent a web
  page instead of video data (HTTP 200). The link may have expired, or the site may want you
  signed in: play the video again on its page, then press Retry".
- **Disk space before merging** (`MediaManager`, `mergeSpaceNeeded`). The merged file (about the
  size of the segments; Chrome moves large Blobs to disk beyond its memory limit) and the copy Chrome saves need room on
  top of the stored segments. Before merging, `navigator.storage.estimate()` must leave twice the
  tracks' size plus the 256 MiB reserve; otherwise the task fails at once with how much is needed
  and free, and keeps its segments for Retry. (Seen working in Chromium: a plain web page's
  quota refused a 1.5 GB merge with "about 3.1 GB is needed…, 2.5 GB is free".)
- **Unhandled errors** of the service worker and the offscreen document are logged (redacted)
  instead of disappearing (`unhandledrejection`, `error`).
- **Saved file type** (found in the first real test after Phase 9): merged Blobs carry
  `video/mp4` / `video/x-matroska`, or Chrome sniffs them as text/plain and saves "Movie.txt".

### Performance (measured)

| What                                   | Before                     | After                      | How |
| -------------------------------------- | -------------------------- | -------------------------- | --- |
| Storage write per progress report (300 completed tasks in the list) | 255 KiB | 0.2 KiB | progress in its own key (`taskProgress`) |
| Merge of a 1.48 GB HLS stream (Chromium, production bundle) | 20.8 s (71 MiB/s) | 4.6 s (322 MiB/s) | `InputFs` reads 4 MiB chunks |

- **Task progress** (`task-store.ts`). Engine reports arrive twice a second per running task and
  used to rewrite the whole task list (up to 500 tasks with their media details), which
  Chrome writes to disk and delivers, old and new value, in an onChanged event to every
  extension context. Progress, processing stage and their time now live under `taskProgress`;
  `tasks` is written only when something else changes. Only active tasks have an entry there
  (1.4.0): a finished task's progress no longer changes and is kept inline in `tasks`, so the key
  written on every report stays as small as the running work. Readers merge both (`mergeStoredTasks`,
  `useTasks`); tasks stored the old way are still read and migrate on their next write (a finished
  task's entry left by 1.3 forces that write to include the list). The service worker keeps the
  list in memory (1.4.0): `TaskStore` reads storage once per worker start, writes each change to
  storage first and keeps it only once the write succeeded, so a report no longer reads and parses
  the whole list. Each kept task is a copy as storage would give it back (JSON, then `parseTask`);
  development builds and unit tests freeze them, so code that changes a task it was given fails
  there. The service worker stays the only writer of both keys.
- **Queue rendering** (`useTasks`, `QueuePage`). The popup merges the keys with
  `StoredTasksMerger`: the list is parsed again only when its key changes, and a task whose stored
  data did not change keeps its object, so the memoised `TaskRow` re-renders only the rows that
  changed. The one-second clock runs only in rows that are downloading.
- **Segment parts** (`segment-fetcher.ts`). A part reaches its sink as the network chunks it
  arrived in (`PartSink`, 1.4.0); the segment sink makes the Blob for IndexedDB from them in one
  copy (it used to join them into one array, then copy that into the Blob).
- **Merge preparation** (`track-data.ts`). `prepareTrack` reads segment heads eight at a time,
  and the analysis keeps each media track it prepared (`Analysed.prepared`) for the subtitle
  timeline and the merge, which used to read and prepare the main track up to three times.
- **Reading inputs** (`input-fs.ts`). FFmpeg reads its inputs 32 KiB at a time; WORKERFS made each
  read a synchronous Blob read (some 47 000 for 1.5 GB). `InputFs` reads 4 MiB at once and serves
  the following reads from it, keeping four chunks across inputs (a merge alternates between
  video and audio): 16 MiB of memory whatever the input size. The bytes FFmpeg sees are the same
  (the MP4/Matroska byte-for-byte tests now run through it).
- Measured with a 5-minute 720p stream at ~40 Mb/s (synthetic, `noise` option of the generator):
  download 1479 MiB from localhost in 6–10 s, analysis 0.5 s, merge 4.6 s, check 0.1 s; the
  1446 MiB MP4 is written through SinkFs with about 70 MiB in memory.

### Testing

- **End to end in Chrome** (`tests/e2e/extension.e2e.ts`, `npm run test:e2e`). Chrome for Testing
  (`npm run e2e:install`: downloaded into `.cache/chrome`; branded Chrome ignores
  `--load-extension`) runs headless with `dist/` loaded unpacked, its own profile and Downloads
  folder; the fixture site runs on a free port. The popup's messages are sent from an extension
  page. Two scenarios, about 20 s together:
  1. The download page's five streams are detected by the real webRequest listener; the plain
     HLS, the DASH and the Referer-protected HLS streams are queued with the popup's defaults,
     downloaded, merged by FFmpeg in the offscreen document's worker and saved by
     chrome.downloads; each saved `.mp4` is read back (H.264 + AAC, 8 minutes), and every request
     of the protected stream carried the page as Referer (the DNR rule).
  2. Chrome is closed while a download is under way and started again on the same profile: the
     task resumes (≥ 30 segments reused, not downloaded again) and its file is saved.
  Scenario 1 also opens the real popup's Completed tab and checks each saved video's line
  (resolution · duration · the saved file's real size, codecs · container, *Show in folder*).
  `STREAMGRAB_EXTENSION_DIR=<folder>` runs the suite against another extension folder, e.g. an
  extracted release ZIP (`npx vitest run --config vitest.e2e.config.ts` skips the build).
  The newest Chrome for Testing in `.cache/chrome` runs it; `STREAMGRAB_CHROME_BUILD=116` picks
  another one by its version prefix, e.g. the `minimum_chrome_version` (install it with
  `npx @puppeteer/browsers install chrome@116 --path .cache/chrome`). Before Chrome 126 the
  extension is loaded with `--load-extension` instead of Puppeteer's CDP call; before Chrome 127
  the tests that open the real popup window (`chrome.action.openPopup()`) are skipped. The
  overflow check of each language (1.5.0) is described under "Translations: Vietnamese and room
  for each language".
  Not covered there: notifications (headless Chrome has no notification center to inspect), the
  Queue tab's live progress (component tests), and real sites.
- **Estimates** (`tests/unit/core/download/estimate.test.ts`, `progress.test.ts`,
  `tests/unit/popup/task-view.test.ts`): known and extrapolated totals, per-track extrapolation,
  lower bounds, zero speed, too few samples, fluctuating speeds, live streams (no segment count),
  stalls, stale progress, completed downloads, the real final size and missing files, and the
  status mapping from download to processing to completed.
- **Detected tab** (`tests/unit/popup/detected-page.test.ts`, happy-dom): title and secondary
  line, manifest names only for repeated titles, quality selector, audio toggle, per-video and
  bulk download with the selected count.
- **Popup components** (`tests/unit/popup/pages.test.ts`, happy-dom): the Queue tab's stages,
  progress bars, Finished section and its Settings switch, and the messages its buttons send; the
  Completed tab's list, sizes, missing files, *Show in folder* and *Remove*.
- **Coverage** (`npm run coverage`, V8): 87 % of lines of `src/` (core modules 92–99 %; the rest
  is chrome.* wiring, which the end-to-end tests exercise, and the Detected and Settings tabs).

Spec scenarios (SPEC.md §8) and where they are tested:

| # | Scenario | Tests |
| - | -------- | ----- |
| 1 | HLS with MPEG-TS segments | `media-pipeline.test.ts`, `extension.e2e.ts` (1), `hls-adapter.test.ts` |
| 2 | HLS with fMP4 segments | `media-pipeline.test.ts`, `media-manager.test.ts`, `hls-playlist.test.ts` |
| 3 | DASH with separate audio and video | `media-pipeline.test.ts`, `extension.e2e.ts` (1), `dash-adapter.test.ts` |
| 4 | Page with multiple streaming videos | `detection-pipeline.test.ts`, `extension.e2e.ts` (1) |
| 5 | Manifest with multiple resolutions | `hls-adapter.test.ts`, `dash-mpd.test.ts`, `variant-choice.test.ts`, `extension.e2e.ts` (1) |
| 6 | Failed segment requests with retry | `download-manager.test.ts` (5xx, error pages), `download-fixtures.test.ts` (flaky), `retry-policy.test.ts` |
| 7 | Large downloads with limited memory | `segment-fetcher.test.ts` (bounded parts), `download-manager.test.ts` (ranged chunks), `output-sink.test.ts`, `input-fs.test.ts`, the 1.5 GB benchmark above |
| 8 | Expired manifest URLs | `download-manager.test.ts` (refresh, expired), `download-fixtures.test.ts` (expiring), `download-pipeline.test.ts` (lost context) |
| 9 | Popup closed during download | `download-pipeline.test.ts` (no popup at all), `extension.e2e.ts` (no popup; browser restart) |
| 10 | Unsupported DRM-protected streams | `detection-pipeline.test.ts`, `manifest-inspector.test.ts`, `download-manager.test.ts` (refusals), `task-service.test.ts` |

Unit tests asked for by the spec: HLS parsing (`hls-playlist`, `hls-adapter`), DASH MPD parsing
(`dash-mpd`, `dash-scan`, `dash-adapter`), relative URL resolution (`url`, `hls-playlist`,
`dash-mpd`), segment ordering (`download-manager`, `download-storage`, `trackRuns`), concurrent
download scheduling (`download-queue`), retry logic (`retry-policy`), cancellation
(`download-manager`, `media-manager`, `ffmpeg-service`), progress calculation (`progress`,
`format`), FFmpeg processing workflows (`ffmpeg-session`, `merge-plan`, `media-manager`,
`output-sink`, `input-fs`).

## Popup progress, estimates and layout (v0.2.0)

Version 0.2.0 changes what the popup shows, not how videos are detected, downloaded or merged.

**Data sources.** Everything shown comes from data the extension already measures:

| Shown | Source |
| ----- | ------ |
| Percentage, completed / total segments | `progress.segmentsDone` / `segmentsTotal` (engine, per completed segment) |
| Downloaded size | `progress.bytes`: bytes stored in IndexedDB (reused segments included) |
| Current speed | `progress.bytesPerSecond`: received bytes over the last 5 s (`ProgressTracker`) |
| Average speed (for ETA) | `progress.averageBytesPerSecond`: time-based exponential moving average (τ = 10 s) of the current speed |
| Per-track figures (for size estimates) | `progress.tracks[]`: media segments total / done and their stored bytes per track, plus `declaredBytes` when every segment of the track has a byte range and is not encrypted |
| FFmpeg stage and percentage | `task.processing` (`MediaProgress`, unchanged) |
| Resolution, duration, codecs, channels, container (Completed) | `task.media` (FFmpeg's analysis of the downloaded data) |
| Final file size (Completed) | `task.output.saved.bytes`: the size Chrome reports for the saved file (`DownloadItem.fileSize`) |
| File missing (Queue, Completed) | `chrome.downloads.search(…).exists`, then `downloads.onChanged`: one search for every file since 1.4.0, the downloads started from a minute before the oldest task was created |

`tracks` and `averageBytesPerSecond` are optional fields of `TaskProgress`: progress stored by
0.1.0 has neither and is still read (the parsers in `engine-messages.ts` and `task-store.ts`
drop malformed values instead of the whole progress). Without `tracks` the task is estimated as
one track.

**Estimates** (`core/download/estimate.ts`, pure functions; the engine uses `averageSpeed`, the
popup `estimateDownload`):

- *Known size*: a track whose every segment declares its byte range (HLS `EXT-X-BYTERANGE`, DASH
  SegmentList/SegmentBase, single files split into ranged chunks) contributes its exact size.
  When all tracks are known (or done), sizes are shown without `~`.
- *Unknown size*: each track is extrapolated from its own completed media segments
  (stored bytes ÷ segments done × segments left), from at least 3 segments. Per track because
  the plan lists the main track before the audio tracks and the worker pool takes positions in
  order: a per-task average taken during the video phase applies video-sized segments to the
  audio ones and overestimates by up to 2×. Init segments are not counted (a few KB).
- A track without enough samples is left out and the total is marked as a lower bound
  (`partial`, shown with `+` and a tooltip). If no track has samples, no estimate is shown.
- *ETA* = remaining bytes ÷ average speed, only when a size estimate exists, the run is at least
  3 s old (`progress.startedAt` to the latest report, `task.updatedAt`), the speed is above 0,
  and the progress is not carried over from an earlier run (`stale`).
- *Stalled*: the current speed is 0, or no report arrived for 8 s while downloading (the engine
  reports at most twice a second, but only when data arrives; `useNow` re-renders each downloading
  row of the Queue tab every second). A run that has not completed a segment of its own
  yet (just planned, or just resumed) is not called stalled.
- Live streams never reach the engine (refused when queued and when planned); a progress without
  a segment count has no estimate and no ETA.
- *Overall bar* (`overallProgress`, 1.6.1): bytes received / total bytes of the running downloads. The
  total of each is its size estimate, else the file's declared size, else bitrate x length of the chosen quality; one
  without any of these is left out of both sums ("preparing" when none is left). An estimate without samples
  of the picture track is a lower bound far below the truth and is not used here; one that lacks only the
  sound is close to it and is used. A single download
  shows its row's percentage. 100% only when everything of every running download is in. A recording
  from the player is not counted.

**Popup view model** (`popup/format.ts`): `downloadStats` turns a progress into the strings of a
Queue item; `taskPhase` maps the seven stored statuses onto the six the user sees (Pending,
Downloading, Processing — `downloaded` and `processing` —, Completed, Failed, Cancelled);
`processingStageLabel` names FFmpeg's stage; `completedFacts` and `completedSummary` build the
Completed tab; `qualityOptions` labels the quality selector (bitrate only to tell equal labels
apart); `fileNameAddsInfo` decides whether a file name says more than the title (a generated name
is the title plus the quality).

**Layout.** Queue items: title (tooltip: title and file name), protocol · quality · audio ·
duration, then per state: network progress (bar, segments, sizes, speed, remaining, ETA,
retries) or FFmpeg progress (a "Downloaded · n segments · size" line, then a violet bar with the
stage) or a status line; actions at the bottom right. Completed items: title, file name only when
it adds something, protocol · resolution · duration · size, codecs · audio layout · container,
date, *Show in folder* and a ⋯ menu with *Remove from list*. Detected cards: checkbox, title,
protocol · site · duration (manifest file name only when titles repeat), badges for status other
than ready and for Live/encryption, then quality selector, audio/options toggle and Download;
options hold audio tracks, file name and codecs. Shared pieces live in `popup/components/`
(`Badge`/`ProtocolBadge`, `ProgressBar`, `Menu`, `buttons.ts`, `EmptyState`).

## Progressive files (v0.3.0)

A progressive file is one plain media file (MP4, WebM) that a `<video>` element plays while it
downloads. It has no manifest and no segments, so it needs neither adapters, IndexedDB nor FFmpeg:
the original file is saved as it is. Everything else is the existing pipeline: detection manager,
task service, queue and slots (`DownloadCoordinator.pump`), task store, retry/cancel/remove,
`chrome.downloads` saving and its `onChanged` follow-up, notifications and the popup's tabs.

```
webRequest (type media, MP4/WebM)  ─┐
content script <video src>/<source> ┴─▶ DetectionManager ── inspect first 64 KiB (DNR context) ──▶ ready
popup Download ─▶ TaskService (#prepareFile) ─▶ task { progressive: { container, fetch: 'browser' } }
pump: one slot ─▶ chrome.downloads.download(url, baseName.mp4|.webm) ── poll search() 1/s ──▶ progress
                  onChanged complete ─▶ completed (saved path, size)
                  refused (401/403/404, page, other size) + context ─▶ fetch: 'extension'
                       ─▶ engine/sync ─▶ DownloadManager #runFile ─▶ Blob parts ─▶ engine/save ─▶ Chrome
```

- **Detection** (`manifest-detector.ts`, `file-inspector.ts`). `classifyResponse` reports
  `progressive` for an MP4/WebM Content-Type (`video/mp4`, `video/x-m4v`, `video/webm`), or a
  generic one with a `.mp4`/`.m4v`/`.webm` path, but only for the `media` resource type (a media
  element's own requests), and before the manifest size cap. Files loaded by XHR/fetch are handled
  apart (see [Files loaded by script](#files-loaded-by-script-v160)). The content script reports `<video src>`
  and `<source>` files the same way. Each new candidate is inspected once: a `Range: bytes=0-65535`
  request with the page's Referer/Origin (the existing DNR rules) whose first bytes must be a
  whole file — MP4 starting with `ftyp`/`moov`/`mdat`/`free`… (and holding media data when the
  whole file fits), or WebM (EBML DocType `webm`). Segments (`styp`/`moof`/`sidx`, a WebM Cluster)
  and initialization segments of streams (native HLS playback through a media element) are
  dropped, and later requests of the same URL shape are skipped until the next navigation; a web
  page or JSON instead of media lists the file as unavailable with the reason. The detection
  records the container (from the bytes), MIME type, size (Content-Range total or Content-Length),
  whether ranges are served (206), and a file name (Content-Disposition, else the URL). A link that
  redirects folds its target under it (`childKeys`), whichever is seen first. A ready file is
  listed with one variant, `file` ("Single quality"), so the Detected tab's selection works
  unchanged; an element's own title wins over frame-level titles even when its request came first.
- **One file under two links** (1.6.2). A link may be signed anew on every request: the check then ends
  at another address than the player did, and the address says nothing. So the file has a print
  (`ProgressiveInfo.print`: its size and a hash of the first 64 KiB, which the check reads anyway), and rows of a
  tab with one print become one (`#foldSameFile`). Without a size there is no print and nothing is folded; nor for a
  media element's file when the server sent less than was asked for. A script file's print then ends with the
  number of bytes, and says nothing next to one of another number: the links decide (`samePrint`). The older row keeps its id and place; the other's links go to its
  `childKeys`. Its title is the best known: an element's, a post's, a guess, the page's; `<track>`s stay. The same
  goes for rows of files that turn out to be one video (`#groupFiles`). Two prints that differ are two files,
  whatever their links say (`samePrint`): `dedupeKey` leaves out tokens, so `/play/1` and `/play/2` may lead to one
  key. Such a key stays with the row that had it first (`#isOfOtherFile`). What follows from that:
  - `url` may be another link than `dedupeKey` names. It is the one that redirected when it was checked
    (`redirects`: it outlives the addresses it leads to), else the one the player asked for last.
  - A row that has `files` takes the link instead, whichever is older, and the page's data may go on from a
    folded row. Its file keeps the link that redirects, and the mark, in the same way (`TrackFile.info`).
  - The row is found by the id of a folded one too (`#rowOf`), and a download finds its video by any of the links or by
    the print (`isVideoOf`), which its task keeps. The popup follows ticked, opened and failed rows (`movedRows`).
  - Removing a row also dismisses its links and its print, so a new address does not bring it back. Until that address
    is checked, it is listed as being inspected. When the print is known, a link whose key leaves out a token is
    dismissed only at the addresses known to lead to the file (`#isDismissed`): one with another token is checked,
    for it may be another video. When that check gives no print to compare, the address stays away. The removed
    row's preview is dropped (`PreviewHost.forget`), as another video may get its id. The same file loaded by script and not listed yet is removed with it.
  - Known limit: while a row is listed, a request whose key is one of its links counts as its own, unchecked. Another
    video behind that key is listed only when it is also seen under a link of its own. A row without `redirects`
    even takes the other address as its `url` (`#refresh`), and then saves the other video, as in 1.6.1. An element
    at such an address gives the row no title or `<track>`s when the key is only one of its `childKeys`.
- **Tasks** (`task-service.ts`, `download-task.ts`). `source.protocol` is `progressive` and
  `progressive = { container, fetch, bytes?, resumeId? }`; the default name is the title without
  a quality. The output format setting does not apply: the file keeps its container. Duplicate
  prevention and name uniqueness are the existing ones.
- **The `browser` route** (default). In `pump`, a progressive task takes a download slot but not
  the engine: the coordinator adopts the freshest detection of the video (a re-signed link), then
  `chrome.downloads.download({ url, filename: baseName.container, conflictAction: 'uniquify' })`.
  Chrome sends the site's cookies; it sends **no Referer/Origin**: declarativeNetRequest rules never
  apply to `chrome.downloads` requests, and webRequest does not see them (checked in Chrome 157
  under every rule condition, including `urlFilter` alone), while the `headers` option refuses
  them (forbidden XHR headers). `chrome.downloads.onChanged` reports no progress, so the service
  worker reads `chrome.downloads.search` once a second while such downloads run and writes the
  bytes into the existing `TaskProgress` (`fileProgress`: one "segment", the size as the track's
  declared bytes), so estimates, ETA and the Queue tab work as for streams.
- **Refusals and the `extension` route.** A download that ends with `SERVER_UNAUTHORIZED`,
  `SERVER_FORBIDDEN` or `SERVER_BAD_CONTENT` (401/403/404), whose MIME type is a page or JSON
  (Chrome would save it as `.htm`), or whose size differs from the detected file while a request
  context exists (a hotlink placeholder), is stopped (a saved page is deleted with
  `removeFile`). If the task has the page's Referer/Origin, it switches to `fetch: 'extension'`:
  the engine (`DownloadManager.#runFile`) fetches the file with its DNR leases through the
  segment fetcher (8 MiB Blob parts, stall detection, web pages refused, retries with backoff, an
  expired link refreshed from the newest detection), then hands it over with `engine/save`
  (no container, no analysis) and holds the blob: URL until the service worker drops the task;
  `startSave` saves it under the task's name. Without a context the task fails saying what the
  server did. When the detection's check already got the file only with the page's context
  (`ProgressiveInfo.needsContext`, 1.6.0), the task starts as `extension`: Chrome's own download would
  save the page first, or ask where to save it when the user has Chrome ask for every file.
- **Lifecycle.** Completion and interruption come through the existing `onChanged` listener
  (`#settleFile`). Interruptions keep the Chrome download's ID as `resumeId` when Chrome can
  resume it: Retry calls `chrome.downloads.resume`, otherwise it starts over (deleting the
  partial file). Cancel cancels the Chrome download; Remove of a failed task deletes a
  resumable partial file (`beforeRemove`). A download erased from Chrome's list fails the task.
  At service-worker start, downloads Chrome finished meanwhile are completed; one interrupted by a
  crash, a shutdown or the network is resumed once. Browser facts checked in Chrome 157: a
  dropped connection is resumed by Chrome itself with `Range`/`If-Range`; after a crash the file
  was completed but fetched again from the start; quitting Chrome normally **cancels** running
  downloads (`USER_CANCELED`, partial file deleted), which the task reports, and Retry downloads
  again; after Chrome resumes a download by itself, the file may take the URL's name instead of
  the one the extension gave (the task records the real path).

### Files loaded by script (v1.6.0)

Many players fetch MP4/WebM with `fetch` or XHR (also from a worker) and feed it to Media Source
Extensions. Such a request can be a segment of a stream, a whole video, or only the picture or the
sound of one. First each file is checked, then the files are grouped into videos.

```
webRequest (XHR/fetch, MP4/WebM or MP4/WebM sound) ─▶ classifyResponse: evidence `script`, URL without its byte range
  ─▶ DetectionManager.#handleScriptFile: known, removed, a segment's shape, a listed stream's part? ─▶ done
  ─▶ wait for the manifests being inspected ─▶ inspectScriptFile (first 64 KiB, more of a long header)
  ─▶ tracks known: #regroup (groupVideoFiles over all files of the page)   anything else: ignored
  ─▶ a video: one row with `files`   a file of no video: `trackFiles`, not listed
```

- **Cheap signs first** (`scriptFile` in `manifest-detector.ts`). A segment, subtitle or key
  extension (`.m4s`, `.cmfv`, `.vtt`…) or a `range=a-b` query is never checked. `bytestart` and
  `byteend` are cut from the link (`withoutByteRange`): what is left is the whole file.
- **Nothing is listed before its bytes are known**, so there is no pending row and no count on the
  badge. The state of these checks is `ScriptFileChecks` (`script-files.ts`), per page: links of one
  URL shape are checked one after the other, and the first segment rules out the rest; after 12
  checks in a row that found nothing the page's files are left alone; a file that could not be
  fetched is checked twice at most. The checks have two slots of their own, so they never hold back
  a manifest.
- **Tracks** (`readFileHead` in `media-head.ts`). An MP4's `hdlr` and `stsd` (a WebM's TrackEntry)
  say which tracks there are, and their codec. The index of a long MP4 is hundreds of kilobytes, one
  track after the other: the reader names the byte it needs next and up to six ranges of 16 KiB are
  read, not the tables between. An encrypted track, or tracks that stay unknown: not listed.
- **One entry per file.** `print` is the size and a hash of the first 64 KiB. A link with a known
  print (another host, a new signature) is folded under the entry (`childKeys`, `otherKeys`), which
  takes the newest link. Without a size there is no print, and each link is a file of its own.
- **Parts of a listed stream** (`isPartOf`). A manifest's inspection keeps the URL shapes of some of
  its media files (`mediaShapes`: every DASH representation, the HLS playlist that was read). A file
  of such a shape is never listed; one listed before the manifest was read is taken off, unless a
  media element plays it too. Of an HLS master only the first variant is read: a file whose path
  differs from that variant's in one segment, or that lies next to one of the master's playlists,
  counts as well. A stream that leaves the list (removed, cleared, the page before on a
  single-page site) is still recognised until the next document (`goneStreams`, in memory).
- **Which files are one video** (`video-files.ts`). Decided again from all files whenever one is
  added, so the order of the checks does not matter. A wrong pair is worse than none; four signs count:
  - *One id in the links*: a parameter named like a video's id (`vid`, `video_id`, `asset_id`), or such
    a field in a parameter that is base64 JSON. Empty ids (`null`) are skipped. An id whose files
    differ by more than 1 s names something else and is not used; of several ids the one that the
    fewest files share, but more than one, is taken (an app's id is on every file).
  - *One moment and one length*, for links without an id: requests at most 300 ms apart (measured 0.3
    to 1.5 ms; `requestedAt`, from `onSendHeaders`), lengths within 0.15 s, same frame, and each the
    other's only match (or the only one within 20 ms). Next to a file of that moment that is
    still being checked or could not be fetched, only a pair within 20 ms without any other candidate
    counts (1.6.1); a file of the same 20 ms still being checked is a candidate until it is known. A video the user removed still counts as a rival.
  - *One folder and one length* (1.6.1), for links without an id: `<id>/media-video-1` and
    `<id>/media-audio-1`, at any moment. Only a folder named like an id (letters and
    digits mixed, or a long number; not a word or a date), and not one whose files differ in length by
    more than 1 s (it holds many videos). Looked at before the moment.
  - *A change of quality* (1.6.1): a picture file without a pair, asked for later than the pair of
    the only video of its frame, length (0.15 s) and shape (width : height within 3 %), joins that
    video. Its size must differ from the video's other pictures and from other pictures that would join:
    clips of a feed cut to one length mostly have one size. Not when a sound file of its own moment is
    known, being checked or not fetched. A clip of another size whose sound was never seen can still
    join a clip of its length; not for a video whose page names its files (see "The page's own data").

  Two files with sound and no id are never merged, even of one length.
- **A sound cut off before its answer** (1.6.1). Files are seen when their response starts. A feed
  scrolled fast cuts off the requests of the video it leaves; measured: picture and sound asked for in
  the same millisecond, the picture answered, the sound given up without an answer, so the video was
  listed without sound. `NetworkMonitor.unanswered` keeps the requests by script that wait for their
  answer or that the page aborted (the newest 200 of the last minute, in memory). `#askForSounds` checks, like any other
  file, those sent within 20 ms of a picture file without sound, to the same host, with as deep a path that
  shares a folder's name with the picture's and no extension of something else (`isLikelyHalfOf`): each
  once, three per picture at most (`askOnce`), and not counted when they turn out to be no media. Not on
  a page the tab already left.
- **Rows** (`#regroup`, `#applyFiles`). A row keeps its id while its picture file stays with it.
  `DetectedStream.files` holds every file; `media.variants` the qualities, those without any sound last
  and marked `silent` (the popup warns, "1080p · no sound", and defaults avoid them). While a file of the
  moment or folder of a silent picture file is being checked, or the sound its page names, the row has
  `soundPending`: the popup says nothing yet (1.6.1), and the quality counts as one with sound, in the
  order (`bestFirst`) as in the default (`chooseVariant`) (1.6.2). `url` and `progressive` are the best
  quality's. A picture file waits unlisted while files are being checked. One without an id, without
  any possible sound and shorter than 10 s is an effect of the page and stays in `trackFiles`.
- **A download waits for the sound** (1.6.2). For a picture file of a video with no sound file yet,
  `TaskService.start` first asks `DetectionManager.soundChecked`: it resolves when the row is no longer
  `soundPending`, when it is gone (removed, page left, tab closed), or after 10 s, with the id of the row
  the video is in by then. Until then the row is not evicted (`soundWaits`). Each request of a press waits on its own, the videos that need no wait are queued at once, and the row is read again after the wait. With a sound file
  both are saved; still pending: "still being inspected"; none: refused with `errNoSoundFound`. A picture is
  saved alone only when the request says `withoutSound`: the row showed its "no sound" note when Download was
  pressed. So neither a check that ended a moment ago nor a restarted worker, which forgets the checks it
  ran, leads to a silent file without a warning. A second press during the wait (the popup opened anew)
  is prepared after the first one's tasks are stored, and refused as already queued.
  The popup keeps the reply (refusals, counts, errors) in App with the tab and the list (`listStartedAt`) it was asked on,
  so one that comes while another popup tab is open is shown on the way back to Detected; leaving
  Detected drops what was shown.
- **Qualities the player did not load** come from the page's own data, when the popup opens (1.6.1, below).
- **`trackFiles`** (at most 60 per tab) are stored with the tab's detections, so a service-worker
  restart does not lose or fetch them again. A new page starts without them; files the next page of a
  single-page site asks for again are kept.

**The list in a feed** (Phase 2c).

- **A page per video.** A feed that calls `history.pushState` for each video loads the next ones
  before their page is opened, and the new page's list (1.2.1) starts without them. After such a
  change the top frame's content script (`player-starts.ts`) reports each `<video>` that *starts* to
  play, from 3 s before the change on and once it has played for 1 s: its length, picture size, and
  when its page and document started (`content/playerStarted`). A video that plays on from the page
  before, and an element that names its file, are not reported. `DetectionManager.playerStarted`
  waits for the checks still running; when no listed video can be what plays (`mayPlay`; an unknown
  length counts as "can"), it lists the videos of the document's pages before whose length is within
  0.25 s and one of whose qualities has that picture size (`player-match.ts`), three at most. They
  stay in the lists of their own pages.
- **Where it looks** (`#earlierVideos`): the remembered pages of the same document
  (`documentStart`, stored) and `earlier`, in memory: files that were in no list when their page was
  left, and those whose check ended later. All are grouped into videos again.
- **One file is enough** (`#bringFileOf`): when the new page asks for the picture of such a video
  only, the entry comes with the sound the page before loaded.
- **Junk filter.** For a video loaded by script with its sound, the size of the file and a length
  shared with others are no signs of a preview. A batch of one length is a preview grid only when it
  is at least half of its family's videos of that picture height. An MP4 under 1 MB that a media element
  plays and whose index comes last is read there too (one more request): its length tells an
  animation of the page from a video.

**The video being watched** (Phase 3a).

- **Which player plays which video** (`playingVideo` in `preview-sources.ts`, for posters, player frames
  and frames taken as a video plays). After an element that points at the stream: the one MSE player
  whose length is within 0.25 s of the stream's and that shows one of its picture sizes, when no other
  video of the tab, also a hidden one, fits that player (`player-match.ts`). The sides may differ by 0.5%
  (1.6.1: a file's header said 850 x 478, its player 852 x 479; one of the very same size wins), and the length may be the picture file's, whose sound is
  often a little longer. When the sizes cannot be
  compared, a stream whose length is not known yet counts as a rival. A file loaded by script is not
  matched by length while others are being checked (`TabVideos.checking`): a frame taken as a video
  plays is held until they are known, and the popup waits 2 s at most, then makes the picture from the
  file. Then the rules of 1.2.0 (the frame's only `<video>`; one
  listed video next to an empty ad slot), no longer for a player whose length is another video's: a
  feed with one player gave every row the same picture. A page's one HLS or DASH video is taken
  whatever its player's length (a manifest and what the player buffered can differ), unless a hidden
  video has that length or one whose length is unknown. One video listed twice (lengths within 1% and
  2 s, not two files loaded by script) keeps the player's picture in both rows. The popup asks for the
  frame of a player of the length it saw; one that went on to another video gives none.
- **Which player is watched** (`pickWatched` in `watched-video.ts`). `content/getMetadata` adds to each
  `<video>` on the screen the area inside the view, and whether it plays and is heard. The only one
  heard is the one; else the largest, and of several at least half as large the one that plays, then
  the one that has played; two alike, or a large one nobody started beside one that plays: none. A
  frame cannot tell whether it is on the screen itself, so a silent video in a frame does not count
  while one of the top frame plays or has played. A paused one counts (players pause when the popup takes the
  focus), and so does a transparent one (measured: one platform draws the picture on a canvas and
  keeps its `<video>` at `opacity: 0`).
- **The popup** (`useWatched`) asks `detections/watched` once it has the list; the service worker looks in
  the top frame and the frames that showed a video (`watched-stream.ts`). The list waits up to 300 ms
  for the answer, so it does not jump. No sure match: the order of the list stays, and it is asked
  again when the list changes. Once the pointer or a key is on the list, its rows stay where they are.
- **Frames as videos play** (1.2.4): after the five of a page, the video being watched is still taken, up
  to 60 a page (`CAPTURES_PER_FEED`). A player that is given a `srcObject` has no URL: its next video is
  known by its length.
- **One video in two encodings** (platform A loads some so): two rows of one length. For the order, the
  first of them is taken when nothing else fits the player; their pictures are made from the files.
- **Limits.** Two listed videos of nearly one length and size are not told apart (estimated: with 40 videos of 10 to 60 s in
  the list, that is about one in three): their pictures are then made from the files, and the order
  stays. A video hidden by the junk filter is neither put first nor given a picture.

**Names** (Phase 3b). The page's title is the same for every video of a feed, so the title of a video is made
from its post: "Author - caption" (`post-title.ts`; without links, emoji and the tags at the end, 120 letters
of caption at most). The file name follows from the title as always.

- **Reading the post** (`content/post-text.ts`, no list of sites; the page's own JSON is not read). From the
  `<video>` upwards, the first element that names an author: a link to `/@name`, a link whose text is
  exactly its path (`/name`, `/name/clips/`), a heading that links to a page of the first level (these two
  only in an item of a feed: on an ordinary page they are links of the site), or a text
  `@name` that is no link. Links in menus do not count, and the search ends at `<main>` and at an element around a `<nav>`.
  The caption is the first line of text after that name which is no number, date, control or one-word
  label (a line three times as long that follows wins: "Replying to …"), up to the next name that stands on a line of its own (a comment, another
  post). A name inside a sentence is a mention, never the author.
  Nor is the caption one of several lines inside a link to another host (`isInCard`, 1.6.1): the card of an advertisement,
  longer than a caption that is folded; a line that is such a link itself counts. Where the name is a heading, what a "·" of
  its own follows on the same row stands beside the name ("Was live 5 hours ago") and is left out as well. Limits: a card
  of one line, or one that leads to a page of the site, is read like any text.
- **Text beside the list.** Outside the video's own item of a list (`isListItem`, or another `<video>` in the
  same element), the text counts only for the video being watched, once it has played, and when it names one author.
  Measured: platform A shows the names of the current post in a panel of its own, and loads the next
  video beside a post that has none.
- **A home feed of pictures, texts and few videos** (1.6.1, reported on platform E). Two parts of one post may be made
  the same way and look like a list (`isAmongPosts` tells them from posts), and most posts beside have no video. So only when
  the rules above find nobody, a name in a heading *over* the video counts (`postUnderHeading`): its link has to be one to a
  person as such feeds have them (`/profile.php?id=`, or a parameter of 40 characters and more; a front page's "Sports" or a
  film has neither), and a post beside has to have a video or such a name. A name of one word that is its page's path to
  the letter counts there too. A post in a group has the group in the heading (`/groups/1`): it is named after the member
  right under it (`/groups/1/user/2`), when the name stands alone or before a "·"; an anonymous one has no name. What
  else the heading says ("is with Bob") is no caption. One under the player may be a related film. A post
  that shares another one, with both names in headings around the video, keeps the page's title. Limit: a video without a
  name in a column with one named post, beside columns with one named post each, gets the name of its neighbour; a heading that is no person's, with such a
  parameter, is taken for one.
  A link to the front page whose text is one long word with digits in several places is no caption: platform E mixes up a
  post's date like that.
- **A guess where the title tells nothing** (`content/post-guess.ts`, 1.6.1). The rules above know the links and headings of
  the posts they were measured on; a site builds others, and changes them. Where they find nobody, every title of the top
  frame (document, `og:title`, JSON-LD) only names the site (`isSiteTitle`: "(3) Site" on `www.site.com`) and the element has no title,
  looser rules read the video's own post: the nearest element around it that is one of a list (`isOneOfAList`: alike
  elements with a video, headings or, three and more, text; or still empty ones, as in a feed that shows one video at a time).
  Outside a list, and for a shelf of videos, there is no answer. The name is the one link in the post's headings, of whatever form, and for a group the
  member under it. A heading under the player counts only when nothing stands over the player and nothing between the two. The caption has to be
  on the name's side of the player; under the player it ends at the next line that begins with a link (a comment). Counts and lines
  like "Anonymous member · 2 h" are passed over, and when no line is clearly the longest the name is given alone: a guess has no
  way to tell a byline from the text. A heading longer than a name is a caption. Without a heading that names anybody, a single long line over the player is given alone. No answer for two names (a post
  that shares another, its author in a heading or in a link that begins a line), or a name inside a heading's sentence; a heading without a link ("Suggested for you") and a link
  outside a heading ("New York") are no names.
  `VideoPost.guess` goes along to the row as `titleFrom: 'guess'`: it takes the place of a title that only names the site, and
  gives way to a name by the strict rules and to the title of a next page that plays the video and says more.
  Limits: text beside the player, outside its post, is not read; a comment or another film with a linked heading right under a player, with nothing over it, is
  taken for the post, and so are a linked heading that is a label and the sharer of a post whose author is no link; a long label that stands alone over the player ("Suggested because you follow Ann") is taken for the caption.
- **From the post to the row** (`post-names.ts`). `VideoElementInfo.post` comes with a frame's metadata
  (the popup's question which video is watched) and with each played frame, so a video scrolled past keeps its name. The
  `<video>` is matched to its row by the rule of the pictures. HLS and DASH rows are named only when the
  frame shows several posts: a page about one video has a better title.
- **`DetectionManager.nameStream`** sets `title` and `titleFrom: 'post'` (or `'guess'`). A title of the video's own element stays,
  and the first post's name stays too: a feed that moves on may show the next text beside the player
  for a moment. The same author's caption, loaded later, is added. No name is given while files loaded by script are being checked: one of them may be the player's. The name goes along to the next page of a feed.
- **Limits.** A video that never played and has no item of its own keeps the page's title, and so do two
  rows that fit one player. A caption of fewer than 9 letters is left out.

**Long feeds** (1.6.1; `feed.ts`, `eviction.ts`).

- **A feed** is a list whose videos kept arriving: first asked for at 4 or more moments, each at least
  3 s after the one before (`isFeed`). Nothing else marks one, and no site is named.
- **The popup** (`splitList`) lists the video being watched, then the 10 newest, newest first; the
  others are folded in "Videos scrolled past (N)" (`FoldedSection`, also the hidden ads'), drawn only
  when opened. "Select all" covers the open list; folding unticks. Once the user is at the list (pointer,
  key, "Select all") no row moves until the popup closes: the open and the folded rows stay, and videos
  found since go after the open ones. The count above the list and the badge are of every listed video.
- **At most 50 videos per tab** (`maxStreamsPerTab`). Ads and previews the list hides leave first (once inspected), then
  the one not asked for the longest, never
  the newest found, nor one `keptStreams` names: the video being watched (`findWatchedStream`) and one
  with a download that is not completed, by stream id or file (`hasUnfinishedDownload`). The page is
  asked only when the list is full, so the list is shortened a moment after the new video (`#trim`).
  When which videos to keep cannot be told (the tasks cannot be read), none leaves.
  Known limit: asking for a variant playlist does not count as asking for its video, so a video whose
  player only changes quality looks old; it is kept while it is the one being watched.
- **Session storage** (Chrome's 10 MB for all tabs). Above 80%, or when a write fails for want of room,
  the remembered lists of the pages left are removed first (all tabs), then the oldest videos of all
  tabs until 70% is used (`#freeRoom`, `#dropRememberedPages`, `#dropOldVideos`). One pass at a time,
  beside the saves: no write waits for a tab that is slow to answer, and a list whose tab moved on
  while it was asked is left alone. Every list keeps the video being watched, its 10 newest (found,
  and shown) and those with an unfinished download. A write that fails with room to spare costs
  nothing. When what must stay alone is above 80%, room is not made again until 256 KiB more is used.

**The page's own data** (1.6.1). A page built with a component library keeps what it told its
player in properties of the elements around the `<video>`: the other qualities, the sound, sometimes a
DASH manifest as text. The popup lists them once their first bytes were found to be of the video.

- **Asking.** `record-hook.js`, already in the page's world, answers one question: which media links stand
  beside this `<video>` (`content/page-files/channel.ts`). The question is an event on the element, under a
  random name agreed at `document_start` with the bridge; the answer comes back in the same call.
  It wraps nothing. `watchPageFiles` asks once per video and element, 1 s after it plays (200 times a page at most);
  the popup asks once per opening, for the videos on screen (`detections/readPage`).
- **Reading** (`reader.ts`). Up to 9 elements up, own data properties only, plain objects and arrays only: no
  getter is called and no class instance entered; a proxy may see the reading, but nothing it throws reaches
  the page. Limits: 5,000 objects, 10 deep, 100 items a list, 25 ms.
  A list counts as the files of one video when its items hold links and differ in size, bitrate or codec, but not in
  length or shape. No site and no single site's field name is written down.
- **Checking** (`core/detection/page-files.ts`, in the service worker). The answer is the page's word: another script of the page could give
  it too. Its shape and sizes are validated (`parsePageFilesReport`), tab, frame and origin are the
  browser's. A group of links counts only when it holds a file this frame loaded, of the
  length that was played; groups that also hold a file of another length are dropped. Other links must be HTTPS, without
  credentials, and on the very host of the file that vouches or, on the default port, one of its registrable domain
  (`core/network/site.ts`, `tldts` with the private part of the Public Suffix List and further shared
  hosts). An address, a local name or an unknown suffix counts as that exact host only.
- **The player's own parameters** (`same-link.ts`). A player may add query parameters to the link it was given (measured
  on B: an id, a time, a retry counter; none is ever missing). A loaded link is therefore a named one when host
  and path are the same, it has every parameter of the named link with the same value, and the byte counts agree
  where the page gives one. Of several, the one most like it. Two links the page itself names are one file only
  when it also gives both the same byte count: qualities may differ by a parameter alone. For the same reason nothing counts as added that
  another file of the page has on that path (`/play` beside `/play?id=1`), unless the byte count proves it. Up to 16 links a path and 64
  parameters a link are compared; beyond that only the very same link counts. Each loaded link is compared with an answer once, 1000 links at most. This decides which file is spoken of, not what may be asked
  for: hosts, cookies and redirects follow the loaded files as before, and the page's link is the one kept (two servers of a file, and a third link when the page names it in both forms). Known limit: a link kept only as a mark (`others`) is not known with something
  added until the page is read again.
- **Cookies.** `PageFile.cookies` is set only for links of the page's own site.
- **Asking for a file only the page names** (`core/network/named-link.ts`). `NamedLink` is `omit` (no cookies) or
  `include` (the page's own site); either way `redirect: 'manual'`, and a redirect counts as an expired link. The mark is
  set once, where the file is found (`TrackFile.named`), and goes with it into the task (`SourceFile.named`,
  `ProgressiveTaskInfo.named`), the engine's spec and every part (`MediaSegment.named`); storage reads anything
  unexpected as `omit`. Such a file is never handed to Chrome's own download. A request of the page
  itself for the file removes the mark; an element that names it does not. The row's own link (`url`, `progressive`),
  which previews ask for as it is, is always of a file the player loaded.
- **From data to qualities** (`DetectionManager.readPageFiles`, when the popup opens). `filesToRead` chooses by the
  page's word: the sound while a picture lacks one, then the best encoding of each height and codec not there
  yet. `isOfVideo` decides by the first 64 KB: length within 0.25 s and shape within 3% of a picture the player
  loaded, and a codec that can be merged. The video being watched gets 14 looks per opening, others shown 4 each and
  120 a page, 4 at a time; what was refused is not asked for again (what could not be fetched is, for the video being
  watched). The row keeps its place and `firstSeen`.
- **One video** (`TrackFile.group`, `tagGroups`). Loaded files that one answer names are one video: the strongest
  sign of `groupVideoFiles`, before folder, id and moment. The tag outlives its answer. `PageFiles.others` holds marks of the
  links not kept (a third server, another site), to know a file by when the player loads it, never to ask for.
  A link only the page names adds nothing by the id in it. Such a video has one entry per height and codec, under
  the id of its oldest file, so what the user picked stays picked; `bestOf` chooses the file.
- **Expired links.** When the list has no newer link, `freshSource` reads the page again (`readPageAgain`: the tab
  that lists the video, or tabs at its address, three at most) and checks what it names like the first time.
- **Manifests** (`page-manifest.ts`). Not the DASH parser: text a page wrote can keep that busy for minutes, and
  the service worker with it. One pass over the tags takes the single files of a static manifest with one period
  (of each tag only the attributes used are kept, so representations cannot multiply a set's thousands);
  comments, a DTD, segment templates or lists, and encryption end it without files.
- **Keeping.** `detectionPageFiles:<tabId>` in session storage, apart from the list, so a change of one does not
  write the other: the 10 newest answers, 24 files each, 40,000 characters each and 200,000 a tab. A
  fuller answer is kept for 10 minutes against a poorer one. They leave with the page, and first of all when
  storage is nearly full. `DetectionManager.getPageFiles(tabId, streamId)` gives those of a listed video.
- **Measured** (Chrome for Testing 157): 0.4 ms for a list of 14 files, 6 ms beside a heavy player (3,400 objects);
  1.6 ms and 25 ms with the CPU slowed four times. One object of 200,000 properties takes 21 ms (about 120 ms slowed):
  listing its names cannot be cut short. The largest answers the checks let through keep the service worker busy for about 0.3 s.

Download of a file with sound (or without any to add) is the progressive path above: a server that
wants the page's cookie and Referer refuses Chrome's own download, and the engine fetches the file
with both. A picture file with its sound file is a task of protocol `files` (`TASK_PROTOCOLS`, never a
detected stream's): `DownloadTask.files` names both, `DownloadManager.#planFiles` makes a `main` and an
`audio` track of them, cut into ranges like any single-file track, and the merge is that of a stream.
An expired link is renewed from the detected video that has the same file (by link, else by
`print`), whatever that row's id is: it depends on the quality the page loaded first. A server that needs the Referer
also makes each check change the header rules, which clears Chrome's back/forward cache (as for
other files, 1.4.0).

Testing: `script-files.test.ts` (unit: the manager's rules and the grouping; integration: the fixture site's
`/files/script` pages through the real classifier, inspectors and adapters), `media-head.test.ts`,
`file-inspector.test.ts`, `post-text.test.ts`, and end-to-end scenarios on the same pages. The page's own data:
`page-reader.test.ts`, `page-files*.test.ts` (with `same-link.ts`), `page-qualities.test.ts`, `named-links.test.ts`, `moved-rows.test.ts`,
`site.test.ts`, and `page-files.e2e.ts` on `/files/data` over HTTPS (a certificate made for each run, hosts mapped to
this machine): every shape of data, and a page that lies, downloaded from with cookies and redirects watched for at the server.

### Merge fixes (v0.3.0)

Found with a 2.5 GB, 7407 s HLS video that came out "30 of 7407 seconds" long:

- **Segments disguised as pictures.** The site served its MPEG-TS segments as `.png` with a 1×1
  PNG (95 bytes) before the data; players skip it, FFmpeg read the track as one picture per
  segment (750 at 25 per second: 30 s). `track-data.ts` (`prepareTrack`, run by the analysis,
  its result reused by the merge) reads each segment's first 64 KiB (1 MiB if needed) and skips the bytes before the first
  MPEG-TS packet (`tsSyncOffset`: sync bytes 188 apart), for tracks declared MPEG-TS and for
  segments whose names give no container; MP4, WebM and packed-audio starts are never cut. The
  stored data is not changed.
- **Timestamps that go back without a discontinuity in the manifest** (an intro or ad on its own
  timeline, a clock wrap) made FFmpeg clamp decode times and squeeze the rest of the video onto
  their end. `timestamps.ts` reads each segment's first decode time (the first PES DTS/PTS per PID;
  `tfdt` per track fragment) and such places start a run of their own (concat demuxer):
  fragmented MP4 always (FFmpeg corrects no jump in MP4 input; `-use_tfdt 0` does not help in
  5.1), MPEG-TS when the track already has several runs (FFmpeg corrects jumps in one MPEG-TS
  input, not inside concat runs). A command may mount up to 8 192 inputs; a merge that would need
  more fails before FFmpeg runs, saying why and that Retry would fail the same way (1.4.0; a
  two-level merge is in Later).
- **Analysis by the first run.** A track joined from several runs is probed by its first run (a
  new initialization segment mid-track made ffprobe fail and the data be discarded); its duration
  is the manifest's.
- "The merged file is much shorter…" quotes FFmpeg's last notable log line.

Testing: `file-inspector.test.ts` (real MP4/WebM from `tests/fixtures/media/synthetic-files.ts`,
segments, init segments, pages, headers, ranges), `progressive-detection.test.ts` (fixture site
`/files` through the real classifier, inspector, manager and RequestContextRules),
`download-coordinator.test.ts` (route, progress poll, refusals and fallback, resume, cancel,
remove, gone, restart), `download-manager.test.ts` (`#runFile`), `timestamps.test.ts`,
`media-manager.test.ts` (disguised segments and timestamp jumps with the real FFmpeg core), and
three end-to-end scenarios in Chrome for Testing: detection on `/files`, byte-for-byte downloads
next to an HLS stream with the Referer fallback, and cancel/retry/crash/quit on `/files/slow`
(a 6 MiB file served at 1 MiB/s). Coverage: 90 % of lines of `src/`.

## Version 0.4.0

### Live streams are not listed (Phase 2)

On a live page the Detected list and the badge used to grow to 99+: live manifests were listed
(tagged *Live*, download refused), and each reload with a changing query (LL-HLS
`_HLS_msn`/`_HLS_part`, `t=`, unknown tokens) got a new `dedupeKey`, so a new entry and a new
inspection, until `maxStreamsPerTab` (then 100) evicted real videos.

`DetectionManager` now drops a manifest whose inspection says live (HLS without
`#EXT-X-ENDLIST`, a master by its first variant; DASH `type="dynamic"`), from an inspection or a
content probe. It remembers its `liveKey` (host + exact path, query ignored) and those of a live
master's playlists in the tab's in-memory `liveKeys`, drops entries of those keys still `pending`
or in `error` (never `ready` ones: they are downloadable videos), and skips later candidates with
those keys before any fetch. An inspection waiting for a slot looks its entry up when its turn
comes and is applied before the slot is freed, so reloads queued behind the first one are not
fetched once it says live. `urlShape` is not used: its collapsed digits would also hide a VOD
such as `/hls/456/index.m3u8` next to a live `/hls/123/index.m3u8`. The keys are cleared with the
list (navigation, *Clear list*) and with the worker (the next reload is inspected once more). A
page that plays a VOD and a live lists the VOD, before and after any number of live reloads.

Trade-offs: a live whose path changes per reload is still fetched once per reload, but never
listed; an entry of the same path as a live, only by query, is not listed either (it is ignored
like a reload); a broken VOD playlist without `#EXT-X-ENDLIST` counts as live and is now hidden
(it could not be downloaded before either). End-to-end: the fixture site's `/live` page (a VOD
and 30 live reloads) lists the VOD only, badge 1, at most a few live fetches by the extension.
The popup's live guards (`selection.ts`, the card's
message) and the engine's refusals stay for a future live feature.

### Completed tab: Remove all, Remove missing (Phase 2)

The Completed tab's summary bar has *Remove all* (a confirmation dialog first:
`ConfirmDialog`, focus on Cancel, Tab kept inside, Escape or a click outside cancels) and, only
while files are missing, *Remove missing (N)*. Both send the existing `downloads/remove` with the
task IDs: entries go, files stay on disk. *Remove all* is named so on purpose: the Queue's
*Clear all* only hides finished tasks from the Queue.

### Merged files on disk: OPFS (Phase 3)

Until 0.4.0 a merge streamed into 32 MiB Blob parts (BlobSink), which Chrome keeps in its browser
process up to about 1–2 GB before paging to disk, so a multi-GB merge raised Chrome's memory by
that much until the save completed (Phase 1 spike: +0.5–1.0 GiB for 1 GiB). The media worker now
writes the merged file to the extension's origin private file system (`output-files.ts`):

- **Name.** `merges/<taskId>.<attempt>.mp4|mkv` (`mergeFileName`; attempt = MediaManager's clock
  and a counter in base 36): every attempt gets a new file, so a file whose blob: URL Chrome may
  still be reading is never written again. Chrome types the File from its extension
  (`video/mp4`, `video/matroska`); `mergeTask` slices it to `video/x-matroska` for MKV as before
  (slicing copies nothing).
- **Writing** (`FileSink`, `FfmpegSession`). FFmpeg's file calls are synchronous; synchronous
  access handles exist only in dedicated workers, and opening one is asynchronous. So the job
  names the file (`FfmpegJob.outputFiles`: output → file name), the session opens it (created or
  emptied) before `exec()`, and SinkFs creates the output's node on it: every write and read goes
  straight to the file (`write(data, { at })`), nothing is kept in memory, and a muxer may read
  back (MP4 `faststart` works on it; not used). After the command the handle is flushed and
  closed, and its File is the output; it reaches the offscreen document by `postMessage` (a
  reference, no copy) and is mounted again for the ffprobe check. The session deletes the file of
  a failed command. `FfmpegSession.run()` is asynchronous now (opening, reading back).
- **Failures.** A write the disk cannot hold (`QuotaExceededError`) becomes EIO for FFmpeg and a
  `disk` error for the task: "There is not enough disk space to write the merged file. Free up
  disk space, then press Retry; the downloaded segments are kept." The check before merging (2 ×
  the tracks + 256 MiB) is unchanged: `navigator.storage.estimate()` counts OPFS, and so does the
  popup's storage figure while a merged file exists. A file that cannot be opened (no OPFS)
  makes the output stream into Blob parts as before (`fileError`, logged by MediaManager).
- **Lifetime.** MediaManager holds the blob: URL and the file while Chrome saves, and deletes the
  file when the service worker drops the task (saved or interrupted) or on cancel, never sooner:
  a download Chrome has not started yet fails (`NETWORK_FAILED`) once its file is gone, one that
  has started completes (Phase 1). A merge that fails its check, is cancelled or is refused
  deletes its file at once; a file still open (its worker just terminated) is retried for 3 s.
  Whatever is left (the browser closed mid-merge, a deletion cut short by the document closing)
  goes with the coordinator's orphan cleanup (`#removeOrphanFiles`, at startup and whenever the
  engine closes): every file of `merges/` except those of `processing` tasks, skipping files
  still open. The service worker can list and delete OPFS files, not write them.
- **Tested.** Unit: FileSink (patches, reads past the end, full disk), real FFmpeg into a file
  byte for byte like MEMFS (MP4, Matroska) and MP4 faststart, the session's files (kept for the
  caller, deleted on failure, full disk → `disk`, fallback with its reason), `OpfsOutputFiles`
  against a fake OPFS (locks, retry, missing), MediaManager (a file per attempt, typed, deleted
  after the save, a failed check, cancel during the merge and while saving, a refused save) and
  the coordinator's cleanup. End-to-end: each of the three demo merges appears in OPFS as
  `<taskId>.*.mp4` with exactly the size Chrome saved, and `merges/` is empty afterwards (an
  orphan placed there first included).

Memory was measured in the Phase 1 spike with the same mechanism (Chrome's private bytes: OPFS
write of 4.5 GiB +13 MiB, saving it +3–12 MiB), and again with the extension on a multi-GB video
(2026-11-16, Chrome for Testing, Windows, 15 GB RAM; opt-in `tests/e2e/big-merge.e2e.ts`: a 2.9 GiB
DASH stream, 720p, 440 s; 80 s from start to saved): Chrome's private memory (all processes of the
profile) went from 350 MiB at rest to a peak of 892 MiB while FFmpeg merged. The browser process stayed
at 70–120 MiB throughout, where Blob parts would have added GBs there; the growth is the offscreen
document's FFmpeg heap (renderer 140 → 675 MiB, back to 218 MiB when done), not proportional to the
video. The saved MP4 (3.07 GB) was complete. Not tested: a disk that really fills up (the unit tests
cover the error paths with a fake disk; no VHD was made, to leave the test machine's disks alone).
Chrome 116 passed in 0.9.0.

### Downloads subfolder (Phase 2)

Setting *Save in a subfolder* (`downloadFolder`, default empty = Chrome's download folder as
before). `parseDownloadFolder` (`core/download/file-name.ts`) normalises what the user types:
trim, `\` → `/`, empty and `.` segments dropped, each segment cleaned with the file-name rules
(reserved characters, trailing dots/spaces, device names such as `CON`), at most 80 characters
(folder + name must stay under Windows' 260); `..` and absolute paths (`C:\…`, `\\server`) are
refused with a reason in the Settings field and never saved (Chrome throws "Invalid filename"
for them, checked in Chrome 157). The coordinator reads the setting when Chrome starts saving
(`#inFolder`, merged and progressive files alike) and passes `folder/name` to
`chrome.downloads.download`, which creates the folders and uniquifies per folder. Two failures
only a subfolder causes get their own message (`folderFailureMessage`): `FILE_FAILED` (a file has
the folder's name) and `USER_CANCELED` before Chrome chose a path (the full path is too long).
End-to-end: the real Settings field takes `StreamGrab\Phim Việt`, stores `StreamGrab/Phim Việt`,
and a WebM (Chrome's download) and a merged HLS video land in that folder; the real Completed
tab's *Remove all* then empties the list after its dialog, with every file still on disk.

## Version 0.6.0

### Range resume of engine-fetched files

A progressive file the engine fetches itself (the site needs the page's Referer, so Chrome's own
download cannot be used) is written to OPFS instead of Blob parts. `partial-files.ts` keeps
`files/<taskId>.<mp4|webm>` plus `<taskId>.json` (`{v:1, etag|lastModified, total}`);
`workers/file-worker.ts` writes it through a sync access handle (a main-thread `createWritable`
loses data on a crash), flushing every 64 MiB. `file-target.ts` holds `DiskTarget`, a
`MemoryTarget` fallback when OPFS fails, the validator choice (strong ETag, else Last-Modified;
none when the response is content-encoded or says `Accept-Ranges: none`) and the Content-Range
parser.

`#runFile` resumes at the stored size with `Range: bytes=N-` and `If-Range`: 206 continues, 200
truncates and restarts (applied on the first bytes, so a refused HTML page keeps the file), 416
with total equal to the size means complete, a wrong Content-Range starts over. No validator
means a restart from 0, as Chrome does. Resume works across in-run retries, a refreshed link, a
user Retry and an offscreen or browser restart (after a browser restart the request context is
lost: the first run fails with 403, then reopen the page and Retry). Up to one 8 MiB write part
is fetched again after a crash.

Chrome saves a blob: URL of the OPFS file. The service worker deletes the partial file after the
save completes (`#settleFile`), on cancel, on remove and in the orphan sweep (which keeps files of
tasks that keep their data); a failed Chrome save keeps it, so Retry saves without fetching.

### Save as MKV and early audio samples

A forced-MP4 task whose codecs MP4 cannot hold fails with `failureReason: 'mp4-unsupported'`
(`MEDIA_FAILURE_REASONS`, carried by `MediaFailure` through the media report) and keeps its
segments. The Queue shows *Save as MKV* instead of Retry; `saveAsMkv` in the coordinator sets
`output.format = 'mkv'` and calls the normal `retry`, which merges the stored segments without
downloading again. The MP4 setting itself stays a hard choice.

`samplesFirst` (`estimate.ts`) reorders the pending positions so the first three segments of
every track download first, so the size estimate includes audio early; the plan is unchanged.

## Version 0.7.0

### Subtitles

**Detection.** `TrackType` has `'subtitle'` and `ContainerFormat` `'webvtt'`. HLS `TYPE=SUBTITLES`
renditions become `subtitleTracks` of the manifest (their playlists are in `childUrls`; each
variant lists `subtitleTrackIds` through its `SUBTITLES` group); DASH text adaptation sets with
`text/vtt` are read from `mediaGroups.SUBTITLES` (fMP4 text, `codecs="wvtt"`/`stpp`, is skipped by
`isPlainWebVtt`). For progressive files the content script reports the `<video>`'s `<track src>`
elements (`findTrackSubtitles`, ids `track-N`); the detection manager keeps them per tab and
stores them with the stream (`domSubtitles`), so they survive a service-worker restart.

**Page subtitle files (0.7.2).** Many players fetch one WebVTT file on their own, outside the
manifest and without a `<track>`. `classifyResponse` answers `subtitle` for `text/vtt` or a
`.vtt`/`.webvtt` name, also with one suffix after it (`captions.zh.vtt.r20240612`); the network
monitor hands it to `DetectionManager.handleSubtitleFile`. Each file is fetched once per page
(`subtitle-inspector.ts`, ≤ 4 MB, with the request context): it must be WebVTT with cues of
text (a thumbnail track, `sprite.jpg#xywh=…`, is not) and without `X-TIMESTAMP-MAP` (that would
be a segment of a rendition, which comes with its manifest). A fetch failure is checked again
when the page loads the file again. Its language comes from a `Language:` header line or the file
name's last word when that is a known code (not an everyday word such as `my`, `id`, `it`); its
name from the language (`Intl.DisplayNames`) or the file name. Checked files get ids `page-N`
(never reused within a page), are kept per tab (`StoredTabDetections.subtitleFiles`, the newest
8, ≤ 30 checks per page or since the last new video, kept when the list is cleared, forgotten
on navigation) and are appended to every stream's `subtitleTracks` and every variant's
`subtitleTrackIds` (`#applySubtitles`). What the video already has is not offered again: a
progressive file's `<track>` of the same URL, a file in a language a manifest rendition has
(players often fetch the manifest's own file whole), and numbered files of one URL shape on a
page whose video has renditions (that rendition's segments).
A task keeps their `url`; for HLS/DASH the coordinator sends them as `EngineTaskSpec.pageSubtitles`,
for progressive files the service worker fetches them like `<track>` files.

Some players move a file's cues when they load it (a site added 4.56 s to every cue, kept in a
hidden `metadata` track): the file's own times are then not what the viewer sees. After a file is
accepted, the detection manager asks the content script of the frame that loaded it, then the top
frame (`content/getTextTracks`, the first cues of every `<video>` text track, any kind or mode),
after 1, 3, 8, 20 and 60 s, until a track holds the file's cues. `cueOffsetSec` pairs cues by
text (lines the file repeats are skipped; two pairs must agree within 50 ms) and the shift is
stored as `offsetSec` on the page file, the task's subtitle, `PageSubtitleFile` and the layout
(`TrackLayout.offsetSec`); it is added when cues are timed (`subtitle-files.ts`) or a progressive
file's subtitles are converted (`convertTrackFile`). A player that draws cues without text tracks
cannot be read: its files keep their own times.

**Download.** `getSegments({subtitleTrackIds})` adds `subtitle` segments; the engine stores them
like other tracks (`buildLayout` takes subtitle tracks for name and language). Page subtitle files
are appended as one-segment `subtitle` tracks (`pageSubtitleTracks`), marked `pageFile` in the
layout; an expired page-file link is skipped at once (no manifest refresh can renew it). A subtitle playlist or segment that fails is stored empty and never fails the video.

**Timing and joining** (`core/subtitles/webvtt.ts`, `core/media/subtitle-files.ts`). FFmpeg does not
move a subtitle input to 0 and `-itsoffset` adds, so cues are written on the merged file's
timeline: HLS `out = runStart + MPEGTS/90000 − LOCAL − runFirstPts + cue` from `X-TIMESTAMP-MAP`,
DASH and page subtitle files `out = runStart + cue` (period-relative; a page file is on the
player's timeline, 0 = the video's start); a run starts at the sum of the earlier runs'
durations. Repeated cues are removed, split cues joined, cues cut at the video's end (a later cue
lengthens the file). Joined files have no `STYLE` block (FFmpeg's WebVTT demuxer then drops every
cue). Multi-run files are probed run by run only when useful (≤ 100 runs).

**Output.** `subtitleMode` (`file` default, `embed`, `both`) and `subtitleFormat` (`srt` default,
`vtt`) are Settings. Embedding (`media-merge`/`merge-plan`): `-f webvtt -i` after the tracks, MKV
keeps WebVTT, MP4 `-c:s mov_text`, language and title (MKV) or `handler_name` (MP4), no default
disposition (FFmpeg's MP4 muxer still enables the first subtitle). A merge that fails with
subtitles is repeated without them (`MediaFailure` with `withSubtitles`), which then become files.
Files are saved by the service worker (`subtitle-saves.ts`) after the video has completed, named
`<final video name>.<lang>[.forced][.<name>].<ext>`, as `text/vtt` or `application/x-subrip`
(an untyped blob becomes `.txt`), from a blob: URL (merged tasks) or a data: URL (progressive
`<track>` files, ≤ 1.5 MB, fetched by the service worker with the request context). The task stays
*processing* until its subtitle saves settle; `output.subtitles` records each one.

**Popup.** `StreamChoice.subtitleTrackIds`; the default is one track per Settings language, in
order, never a forced one (`languageKey` maps ISO 639-2/B codes to /T, `pt-BR` takes `pt-BR` or
`pt`). A changed quality keeps the picks the new variant also offers.

## Version 1.2.0

### Preview spike (Phase 1)

Measured 2026-11-23 in Chrome for Testing 157 (H.264 / AAC media) and 116 (WebM VP8 / Opus:
Chrome for Testing 116 is built without H.264 and AAC; branded Chrome 116 has them). Harness:
`.cache/spike/preview-spike.mjs` (not in git); a 60 s, 640×360, 2.9 Mbit/s clip; pages and files
on two origins; a server throttled to 4 Mbit/s for the byte counts.

**The page's player, drawn by the content script.** The canvas follows the page's rules; host
permissions do not unlock it in the isolated world:

| `<video>` source | Canvas |
| --- | --- |
| File from the page's own site | Readable |
| File from another site, no `crossorigin` (even when the server sends `Access-Control-Allow-Origin`) | Locked (`SecurityError` on `getImageData` / `toBlob`) |
| File from another site with `crossorigin="anonymous"` and CORS | Readable |
| MSE player (`blob:`), segments from the same or another site | Readable |
| Video in a frame from another site | Readable by that frame's content script (`all_frames`) |
| Paused after loading (`preload="auto"`) | Readable (shows the loaded frame) |
| `preload="none"` with a `poster`, not played | `readyState` 0: no picture; `poster` is there |

A 104 × 104 WebP from the canvas is 1.4–1.7 KB (data URL about 2.3 KB), small enough for a
runtime message. So step 2 covers HLS / DASH players (MSE) and same-site files; files from a CDN
on another domain go to step 3.

**The offscreen document's hidden `<video>`** (extension origin, host permissions) is never
locked: with or without `crossorigin`, with or without CORS headers from the server. It needs no
`crossorigin` attribute. Its requests have resource type `media`: the request-context rule with
only `xmlhttprequest` leaves them without Referer; with `media` added every range request carries
the page's Referer (116 and 157). An Origin set by the rule is sent too.

**A frame at 10% of a file** (`preload="metadata"`, seek to `min(10% of length, 60 s)`, wait for
`seeked`, draw on an `OffscreenCanvas`, `convertToBlob` WebP). Removing `src` after the frame stops
the download (no more bytes are sent).

| File | Requests | Bytes until the frame | Time at 4 Mbit/s |
| --- | --- | --- | --- |
| MP4, index (`moov`) at the end, 21.6 MB | start, end (`moov`), 10% point | ~640 KB | ~1.0 s |
| MP4 with `+faststart` | start, 10% point | ~460 KB | ~0.7 s |
| WebM (Cues at the end), 1.6 MB | start, Cues, 10% point | ~290 KB | ~0.5 s |
| MP4, server without ranges (200) | one whole-file request | no metadata after 10 MB, timeout | — |

So a file frame is made only when the inspector saw range support (`acceptsRanges === true`), with
a timeout of a few seconds.

**A frame from fMP4 segments with MSE** (init segment + the segment at 10%, `addSourceBuffer`,
append both, seek to `buffered.start(0)`, draw): works for HLS fMP4 with muxed audio and video and
for a DASH video-only rendition (no audio needed); about 2 KB of init plus one segment.
`addSourceBuffer` needs a codecs string (`video/mp4` alone is unsupported in 116 and 157), and it
must name every track in the segment and the right codec family (a muxed segment given only
`avc1`, or VP8 given as `vp9`, fails on append); a wrong H.264 profile / level is accepted. The codecs come from
the HLS `CODECS` attribute or DASH `@codecs`, else from the init segment's sample entries.

**Page pictures**: a 1280 × 720 JPEG fetched in the offscreen document and shrunk to 104 × 104
WebP (`createImageBitmap` + `OffscreenCanvas`): 1.4 KB, 30–60 ms.

**Cache**: a WebP Blob put in IndexedDB by the offscreen document is read by the service worker
and by the popup (`URL.createObjectURL` in an `<img>`, allowed by the extension CSP) in 3–5 ms.

Testing notes: Puppeteer cannot evaluate in Chrome 116's service worker (calls never return), so
the harness drives an extension page; e2e fixtures for previews on Chrome 116 need WebM media, as
Chrome for Testing 116 cannot decode the H.264 fixtures.

### Preview core (Phase 2)

Wired by Phase 3 (below).

- **Page facts** (`content/page-metadata.ts`, checked again by `parseFrameMetadata`): each
  `<video>` now reports `src` (its `currentSrc`, else its `src` attribute; http(s) only, so an MSE
  player has none), up to 5 `<source>` URLs, `poster` and `hasPicture` (`readyState` ≥
  `HAVE_CURRENT_DATA` with a picture size); each frame reports its JSON-LD `VideoObject`s (name and
  first http(s) `thumbnailUrl`; only those with one of them, at most 10), `og:type` (lower case)
  and `og:image`. Picture URLs are http(s), at most 2048 characters; `data:`, `blob:`, empty and
  fragment-only references (`poster=""` would resolve to the page) are dropped, and a `<video>`'s
  `src` is never the page's own URL.
- **The player's frame** (`content/player-frame.ts`, message `content/getPlayerFrame` with the
  `<video>`'s index and `src`; without `src`, an MSE player, the element at that index counts
  only while it still has no http(s) source): the centred square drawn on a 104 × 104 canvas, a WebP data URL
  (JPEG if WebP cannot be encoded); `not-found`, `no-picture` or `locked` (a `SecurityError`).
  `core/preview/preview-image.ts` accepts only `data:image/webp|jpeg;base64,` of at most 32 KB
  whose first bytes are of the declared type.
- **Source order** (`core/preview/preview-sources.ts`, pure): the `<video>` playing the stream is
  the one whose `src` or a `<source>` equals the stream's URL or dedupe key, else the frame's only
  `<video>` when it has no http(s) source, else (only when the tab lists one video) the one
  `<video>` without an http(s) source that shows a picture: a Bradmax player puts an empty ad-slot
  `<video>` before its MSE `<video>`, which kept its HLS MPEG-TS streams at the icon. An ad playing
  its file has an http(s) source and is never taken; two such `<video>`s showing a picture give
  none. Then `poster`; `player` when it has a picture and the
  stream is not DRM / CENC (protected video draws black); `file-frame` for a ready file whose
  server took ranges; `segment-frame` for a ready, non-live HLS / DASH stream without DRM, clear
  or AES-128 (the maker gives up on MPEG-TS); `page-picture` from the stream's frame, else the top
  frame: its only `VideoObject`'s `thumbnailUrl`, or the one whose name equals the `<video>`
  element's own title (case and spaces ignored; not the stream's title, often the first
  `VideoObject`'s name, which would give every video of the page its picture), else `og:image` when `og:type` is `video.*` and the tab lists one
  video. A page picture equal to the poster is not tried twice.
- **Cache** (`core/preview/preview-cache.ts`, IndexedDB `streamgrab-previews`, store `previews`,
  index `bySavedAt`): keyed by stream id (derived from the dedupe key, kept by tasks). A record is
  a picture (`type`, `bytes` as an `ArrayBuffer`, `source`) or a failure with the kinds it
  `tried`. A failure is tried again when the sources offered now include a kind it did not try
  (the player now shows a picture, the stream became ready, a page with a poster); an attempt
  that was cancelled or timed out is not cached as a failure. `prune(keep)` drops the oldest records past 300, never a key in `keep` (tasks in Queue
  and Completed). Records are checked on read (type by first bytes, at most 32 KB).

### Preview makers and the popup (Phase 3)

- **Popup** (`popup/previews.ts`): a tile (`PosterTile` with `preview`) asks for its stream's
  picture once it is visible (IntersectionObserver). The popup reads the IndexedDB cache itself;
  only when no picture is there does it ask the service worker over one port
  (`streamgrab/previews`), and it reads the cache again on `ready`. A detected stream is asked
  again when its status changes (a stream that became ready offers a made frame); a task's tile
  asks with the task's stream id and tab. The picture is a `blob:` URL of the cached bytes; the
  popup never loads a page's image URL. With a picture the play triangle goes; the duration label,
  the tick and the lock / warning (on a scrim) stay.
- **Service worker** (`background/preview-host.ts`, `core/preview/preview-runner.ts`): at most two
  previews at a time for all popups; a popup closing disconnects its port, which cancels its
  previews (`preview/cancel` to the offscreen document) and prunes the cache (tasks' stream ids
  kept). The runner reads the cache, asks the stream's frame and the top frame for fresh metadata,
  builds the source list (`previewSources`), and skips kinds a cached failure already tried. The
  player frame comes from the content script (`content/getPlayerFrame`); everything else is a job
  for the offscreen document (`preview/make`: `picture`, `file-frame`, `segment-frame`). A content
  script gets 2 s to answer (a page stuck in a loop must not hold a preview slot). Not recorded as
  tried: a timeout, a cancel, an unreachable frame, a player with no picture at that moment
  (`not-found`, `no-picture`), and a failure that may pass (network error, HTTP 408 / 429 / 5xx;
  the maker answers `timeout`); recorded: `locked`, an invalid answer, a source that gives no
  picture. A stream asked again under a new revision while it is being made runs once more if
  the first run found nothing.
- **Offscreen document** (`offscreen/preview-maker.ts`): a page picture is fetched without cookies
  (at most 8 MB; its URL is the page's choice), its size read from the header (PNG, GIF, JPEG,
  WebP: more than 40 megapixels is refused before decoding, another format only up to 1 MB),
  decoded with `createImageBitmap` (the Content-Type is not trusted) and shrunk on an
  `OffscreenCanvas` to a 104 × 104 WebP (JPEG if WebP cannot be encoded). A file frame: a hidden,
  muted `<video preload="metadata">`, seek to `min(10%, 60 s)`, wait for a picture, draw; removing
  `src` stops the download. A segment frame: the manifest parsed with the download adapters, the
  lowest video quality this Chrome decodes (`MediaSource.isTypeSupported` on its codecs), its segments (no alternative audio), the init segment and the segment
  holding the frame time (`core/preview/frame-segments.ts`); fMP4 only (MPEG-TS, WebM segments and
  SAMPLE-AES give up; a segment whose bytes look like MPEG-TS too); AES-128 decrypted by the
  download `SegmentFetcher`; the MSE type names one codec per sample entry of the init segment
  (`encv` / `enca` = CENC: none), the manifest's codec string when it is of that family, else a
  default (Chrome accepts a wrong H.264 profile). Timeouts: 5 s for a picture, 8 s for a frame; the
  service worker gives up 2 s later if no answer comes.
- **Header rules**: the rule's resource types are `xmlhttprequest` and `media` (the hidden video).
  A preview has its own leases, named by its preview id (`preview/acquireContext`,
  `preview/releaseContext`); waiting more than 2 s behind another context's rule on the same host
  ends the attempt as a timeout. The service worker releases any lease of a finished attempt the
  maker did not release.
- **Offscreen lifetime**: a preview holds the document for its whole run, not each attempt
  (`holdOffscreenDocument`); `closeOffscreenDocument` does nothing while it is held (checked
  again after it looks for the document), and the last release, when a preview created or used
  the document, runs the download pump, which closes it if no download or merge needs it. A
  preview creates the document only after the coordinator's startup checks: the coordinator reads
  "the document exists" as "the engine survived the service worker's restart". The document's
  `justification` mentions previews.
- **End-to-end** (Phase 3b, `tests/fixtures/preview-routes.ts`, the fixture site's `/previews/*`):
  one page per source, each with its own stream, in Chrome for Testing 157 and 116. Each preview
  comes from the expected source (poster, player frame of an MSE player, also of one after an empty
  ad-slot `<video>` playing an HLS MPEG-TS stream whose master names two audio renditions alike,
  the page listing one video, file frame of a file from
  another site whose canvas is locked, segment frame of HLS fMP4 and DASH, page picture of a
  `VideoObject` and of a video page's `og:image`), is at most 104 × 104 and 32 KB and is not a
  blank frame; HLS MPEG-TS and an article's `og:image` give the icon (a cached failure). Page
  pictures and the hidden video's requests carry the page's Referer (the fixtures answer 403
  without it); a second ask is answered from the cache; the real popup (Chrome 127+) shows the
  picture in the Detected tile. Chrome 116 has no H.264: its pages play WebM, and fMP4 streams get
  the icon. No maker needed a fix.

## Version 1.2.1

A fix: after Back or Forward the list showed videos of the page before, and on a single-page
site it grew with every video watched in the tab. Only a main-frame response cleared it, and
three ways of moving to another page make none: a single-page site opening another page
(`history.pushState`), Back and Forward inside such a site, and Chrome showing a page again from
its back/forward cache. No new permission (`webNavigation` would add "Read your browsing history"
to the install warning and disable the extension on update until accepted).

- **Content script** (`content/page-changes.ts`, top frame only): the Navigation API's `navigate`
  event (also seen from the isolated world) gives `push` and `traverse` same-document
  navigations; one counts once the URL is the destination (right after the event, or at
  `navigatesuccess` for a site that commits it later), and carries the URL it leaves (`from`). A
  move to another `#fragment` of the same page is none. `pageshow` with `persisted` is a page
  back from the back/forward cache. Each change goes to the service worker as
  `content/pageChanged { kind, url, from, at }`, then the DOM watcher reports every `<video>`
  source again (`reportAgain`), so the new page's list gets them although they were reported
  before.
- **Replaced URLs.** A `replace` (`history.replaceState`, often a playback position such as
  `?t=45`) is the same page, but Back returns to the replaced URL, so the page's list must be
  found under it. It is reported as `replace { url, from }` at most every 2 s (trailing), at
  `pagehide` when one is waiting, and once at start when the URL changed while the page loaded
  (the navigation entry's URL differs). The service worker renames the list's page key; one told
  only at `pagehide`, after the next document's navigation, renames that page's remembered list.
- **Page loads answered by the site's own service worker.** `webRequest` does not see requests a
  page's service worker answers, page loads included, so on such a site (found on a real site:
  `PerformanceNavigationTiming.workerStart > 0`) no main-frame response ever cleared the list and
  every video of the session stayed. The content script now also reports its document as it
  starts (`load`, `at` = `performance.timeOrigin` + `activationStart`; a prerendered page only
  once shown, and the router ignores `documentLifecycle: 'prerender'` senders). The list keeps
  when it started (`listStartedAt`: the main-frame response's `timeStamp`, or a change's `at`).
  A `load` that started later than the list was not seen loading: the list starts anew as on a
  navigation (nothing remembered comes back; the streams it requested from `at` on stay). One
  that started earlier was seen: only the list's page key follows the URL the page has now.
- **Where a change starts** (`at`): what the tab finds from then on belongs to the new page. A
  traversal or restore starts with itself. A single-page site often loads the next video between
  the user's click and the URL change, so a `push` starts at the last `pointerdown`/`keydown` in
  the top frame when that was at most 5 s before (`PUSH_INPUT_WINDOW_MS`), else at itself. The
  key pressed and what was clicked are not read. The service worker bounds `at` to the last 60 s.
- **One list per page** (`DetectionManager.changePage`): the list it leaves is remembered under
  its page key (the URL without its `#fragment`, `listKey`), without what was first requested at
  or after `at`; the new page's list is the one remembered for it, else empty, plus the streams
  requested (first or again) at or after `at`, their page URL becoming the new page's. A stream
  requested before and again after `at` is in both lists, the remembered one as a copy. Page
  subtitle files go the same way by when the page requested them (kept in memory only; after a
  worker restart they count as the page before's). Removed-stream keys, probe and live state
  start over as on a navigation; `pending` streams are inspected again.
- **Work across a change** (`pageStart`): a probe, a subtitle check or a `getTabUrl` lookup still
  running when a change lands keeps its result for the new page when its request came at or
  after `at`, and drops it otherwise; a candidate requested before `at` and handled after the
  change is dropped (it belongs to the page before). A full navigation keeps the earlier rule:
  everything begun before it is dropped.
  A full navigation (`resetTab`) also remembers the list it leaves, so a page later shown from the
  back/forward cache gets its list back. Up to 8 pages per tab (Chrome keeps about as many in its
  back/forward cache), 30 streams each, stored so a worker restart keeps them (`listKey` in the
  tab's record; the pages under their own key `detectionPages:<tabId>` since 1.4.0, written only
  when they change, so the popup and every list change no longer read or write them); a closed
  tab forgets them.
- **Measured** (Chrome for Testing 157): with StreamGrab loaded, Chrome flushes the
  back/forward cache (`CacheFlushed`) after the extension checks a video, so a page is shown from
  the cache only when no video was checked after it was left (for example: a video page, a page
  without a video, Back). Without the extension the same pages are restored. Not changed in 1.2.1.
  Since 1.4.0 a check changes no rule unless the server refuses it without the page's headers
  (see "Network access, CORS and the request context"), so most pages keep the back/forward cache; a download or a preview still
  clears it.

Tests: unit (`page-changes.test.ts`: push, traverse, late commit, fragments, cancelled
navigations, the click before a push, replace reports and their throttle, `pagehide`, a URL
replaced while loading, `pageshow`; manager: Back/Forward lists, carried streams, a video in
both lists, Back to a replaced URL, a replace told after leaving, late candidates of the page
before, a probe and a subtitle check across a change, subtitle files by page, restore after a
full navigation, `pending` re-checked, 8 pages across a restart, a tab whose first navigation
was not seen; store: `listKey` and `pages`). End to end
(`/files/history/*`): a single-page site's second page, Back, Forward, then a page without a
video and Back from the back/forward cache, each listing only its page's video; it fails on 1.2.0.
A second (`/files/sw-site/*`): a site whose service worker passes its page loads on with `fetch`;
the next page's load (`workerStart > 0`) lists only its own video. It failed before the `load`
report.

## Version 1.2.4

### Preview timing and spikes (Phase 1)

Measured 2026-11-26. Plan: ROADMAP "v1.2.4: faster previews".

**Timing harness** (opt-in `tests/e2e/preview-timing.e2e.ts`, `STREAMGRAB_PREVIEW_TIMING=1`;
pages in `tests/fixtures/preview-timing-routes.ts` plus the 1.2.0 preview pages). Per case: an
empty preview cache, the page loaded until its streams are inspected (and it plays where it
should), 2 s more (`STREAMGRAB_PREVIEW_SETTLE_MS`, the time the extension has before the user
opens the popup), then the real popup (`chrome.action.openPopup()`, Chrome 127+), recording when
each tile shows its picture (ms from the popup's navigation start), then the popup again (from the
cache). Every answer of `/previews/*` waits 150 ms (`STREAMGRAB_PREVIEW_LATENCY_MS`, a CDN's round
trip). The report (`STREAMGRAB_PREVIEW_REPORT=<file.json>`) keeps every run; later phases rerun it
the same way.

**Baseline (1.2.3)**, Chrome for Testing 157, median of 3 runs; the list shows after 55–70 ms in
every case:

| Case | Picture after | Source |
| --- | --- | --- |
| A playing, with a poster | 302 ms | poster (fetched although the player shows a frame) |
| B playing, no poster (MSE) | 80 ms | player |
| C poster, not played | 286 ms | poster |
| D MP4 from another site, not played | 323 ms | file frame |
| E HLS fMP4 / DASH | 947 / 623 ms | segment frame |
| F MPEG-TS, no picture / locked cross-site file, playing | icon / 310 ms | — / file frame |
| Popup opened again (cache) | 68–93 ms | — |

Several videos (`/previews/timing/many`, list order): two HLS fMP4 streams on a slow server (each
segment 3 s) 3965 and 3971 ms; a quick HLS fMP4 4791 ms (964 ms in one run) and a poster 4123
ms (316 ms in one run), both waiting for the two slow ones to leave the two preview slots; the four
tiles below the fold (two posters, a TS stream, a quick HLS stream) got nothing, as tiles ask only
when visible. The offscreen document was never open when the popup opened (it closes after the
last preview). So: the shared limiter of 2 is the largest delay; the poster-first order costs
about 220 ms when the player already shows a frame; everything else waits for the popup.

**Spikes** (`.cache/spike/fast-preview-spike.mjs`, not in git; same results in Chrome for Testing
157 and 116):

- **WebP in the service worker**: `fetch` → `createImageBitmap(blob)` → `OffscreenCanvas` 2d →
  `convertToBlob({ type: 'image/webp' })` works in both: an 80 KB JPEG poster becomes a 104 × 59
  WebP of 1.8 KB in 63–84 ms (the first one; a 1920 × 1080 JPEG of 500 KB then takes 13–19 ms).
  `createImageBitmap` with `resizeWidth`/`resizeHeight` works too, no faster. `convertToBlob` on a
  canvas without a context throws `InvalidStateError`.
- **The page's HTTP cache is not shared**: after the page loaded a cacheable picture
  (`max-age=3600`, same site or another site), the worker's `fetch` of the same URL went to the
  server again, with default `cache` and with `force-cache`. The extension has its own cache (a
  second worker fetch of a URL is served from it), which the page does not use either. So every
  background picture is one more real request to the site: the PRIVACY.md line is needed.
- **Cookies**: a worker `fetch` with default credentials (`same-origin`) to a site the extension
  has host permission for **sends the site's cookies** (as `include` does); only `credentials:
  'omit'` sends none. No Referer and no Origin on these GETs. The background fetch must set
  `credentials: 'omit'` (the 1.2.0 picture fetch in the offscreen document already does).
- **`priority: 'low'`**: accepted by `fetch` in the worker; CDP shows `initialPriority` `Low`
  (default and `high`: `High`). `Request` has no readable `priority` property, so it cannot be
  checked from code: pass it and do not test for it.
- **`playing` listener** (one capture listener on `document` in the content script, run at
  `document_idle`, every frame): sees a same-site file, an MSE player and a player in a frame from
  another site (that frame's own content script); the frame 1.5 s later is a 1.7–1.9 KB WebP in
  5–10 ms (35 ms the first time). A locked cross-site file throws `SecurityError` as before. It
  does **not** see a `<video>` in a shadow root, open or closed (`playing` is not composed), and
  neither does today's `querySelectorAll('video')`. It fires again after a pause (keep one frame
  per element and src), and fires in a **background tab** (`visibilityState` `hidden`), so the
  hidden-tab check must be the script's own. In these pages the script ran before autoplay
  started; a video already playing at injection (a slow page) is missed by the listener, so the
  script also looks once at the videos playing when it starts.

### Popup lanes (Phase 2)

- **Two lanes instead of one limiter.** The 1.2.0 limiter of 2 wrapped a whole preview run, so two
  slow frames held every other tile. Now each *attempt* waits for a slot in its lane
  (`PreviewLanes` in `preview-runner.ts`, made in `service-worker.ts`): the **cheap lane**, 4 slots,
  for the player frame, the poster and the page picture (one small request or none), and the
  **heavy lane**, 2 slots, for file and segment frames (up to 8 s each, in the offscreen
  document). A stream's poster is never queued behind another stream's frame. Reading the cache,
  finding the stream and asking its frames for metadata run outside the lanes; tiles that ask the
  same frame at the same time share one `content/getMetadata` question (`PreviewHost`), so a popup
  scrolled through a long list does not queue dozens on the page's main thread. A run whose popup
  closed while the page answered stops there; an attempt whose popup closed while it waited for
  its slot gives up at once; neither caches anything.
- **The offscreen document is created early.** Once a run knows its sources, if any untried one
  other than the player frame will need the offscreen document (poster, page picture, made
  frame), the host starts creating it (`PreviewRunner` `warm` → `PreviewHost.#warm`) while the
  player frame is tried. The early creation holds the document (`holdOffscreenDocument`) until it
  exists, so a preview that ended meanwhile still lets it be closed when idle. With more callers
  asking at once, `ensureOffscreenDocument` now joins a creation in progress before checking
  whether a document exists, and takes Chrome's "only a single offscreen document" refusal as done
  when a document exists. A close skipped because previews hold the document is asked again when
  the last hold ends (before, only a preview that had used the document did that), so the engine's
  idle document is not left open.
- **The player frame before the poster once the video has played.** Frame metadata carries
  `played` (`video.played.length > 0`); for such a video with a picture, `previewSources` lists the
  player frame first: the poster no longer shows, and the frame costs no request (the poster
  stays as the next source). A video that has not played keeps the poster first: its frame is
  often black or the first frame, and the poster is what the page shows.

**Measured** (timing harness, Chrome for Testing 157, median of 3, same settings as the baseline;
report `.cache/timing/phase2-157.json`): A playing with a poster 302 → 88 ms (player frame now);
B 80 → 66; C 286 → 240; D 323 → 254; E HLS / DASH 947 / 623 → 893 / 580; F locked file 310 → 251;
popup reopened from the cache unchanged. Several videos: the poster tile 4123 → 301 ms (no longer
behind the slow frames); the two slow HLS streams unchanged (~3.9 s, their own segments); the quick
HLS stream still 4710 ms, as it needs the heavy lane both slow streams hold. The offscreen document
was still never open when the popup opened: it is created as the popup asks, not before (Phase 3
makes pictures before the popup opens).

### Pictures before the popup opens (Phase 3)

- **What** (`core/preview/background-previews.ts`, made in `service-worker.ts`): when a tab's list
  changes, the detection service hands the videos it shows (`onListChanged`, hidden ones left out)
  to `BackgroundPreviews`. A ready video it has not seen on that tab is queued; the queue is worked
  one video at a time for all tabs, and only once the tab's page has loaded (`chrome.tabs.get`
  status `complete`, looked at again every second, given up 60 s after it was queued; no
  `tabs.onUpdated` listener, which would wake the worker for every tab). For each video: skip it if a popup is
  making its preview (`PreviewHost.isMaking`), if the cache has its picture, if it is no longer
  listed or ready; ask its frame (and the top frame) for metadata and build the same source list as
  the popup (`previewSources`). A video that has played and shows a picture is left to the popup,
  which takes that frame for nothing. Otherwise the first poster or page picture a cached failure
  has not tried is fetched, and its preview cached as `ready` with that source. Frames made from
  the video (file, segments) are never made here.
- **Cost caps**: one request a video and at most 10 requests a page (`BACKGROUND_PER_PAGE`, counted
  per page URL, so a single-page site's next page has its own) for the tab's life: what each tab
  had (videos decided, requests per page) is kept in session storage (`backgroundPictures:<tab>`),
  so a worker woken again after its idle timeout does not ask again, nor does a page visited
  again. A video counts as decided once its page has answered (a request made, or none to make);
  one dropped before that (its tab still loading, a worker stopped meanwhile) is queued again on
  the next change of the list. At most 100 videos waiting. A tab whose list empties (a new page) drops what it queued; a
  closed tab drops everything and its record. A video skipped without a request (cached, played,
  no picture) costs nothing.
- **The request**: in the service worker, `fetch` with `credentials: 'omit'` (a worker fetch sends
  the site's cookies by default), `referrerPolicy: 'no-referrer'`, `priority: 'low'`, 5 s; no
  header rule of its own (a DNR rule change clears the back/forward cache of every tab). A rule
  held for the picture's host (or a parent domain, or that URL) sets its Referer and Origin on
  this request too (`set` wins over `no-referrer`). A rule of another page's context (a download,
  a preview) would send that page's address, so the picture waits while
  `RequestContextRules.appliesTo(url, stream context)` says one applies: looked at again every 5 s
  without asking the page, dropped after 60 s. A rule of the video's own context (its page's
  streams being inspected, common while the page loads) sets what the page itself sends and does
  not hold the picture back: waiting for it held every poster of the timing harness's `many` page
  past the popup's opening. A rule being removed counts until Chrome has removed it. Redirects
  are not followed (`redirect: 'manual'`): the new host is not checked, so a redirected picture
  is left to the popup. `cache: 'no-store'`: the service worker and the offscreen document
  share the extension's HTTP cache, and a 403 kept from this request (no Referer) must not be what
  the popup's retry with the Referer reads; the page's own cached copy is in another partition
  anyway. The picture code (`core/preview/picture.ts`: size checks, `createImageBitmap`,
  `OffscreenCanvas` to a 104 × 104 WebP) is shared with the offscreen document's picture maker. A
  refused request (a server that wants the page's Referer), a failure or a timeout caches nothing:
  the popup tries the same source again with its rule. `docs/PRIVACY.md` says so. A server that
  answers a request without Referer with a 200 "no hotlinking" picture gets that picture cached:
  a known limit.
- **With the popup**: the popup reads the cache first, so a picture made before it opens shows with
  no question to the service worker. A tile that asks while its picture is being made waits for it
  (`PreviewHost` `backgroundPending`, bounded by the popup's port) and then finds it in the cache;
  a picture the popup is making is never fetched in the background.
- **End-to-end** (`/previews/background/open` and `/guarded`, one video each, a cookie set by the
  page): the open poster is made without any ask, by one request without cookie or Referer, and the
  popup's ask is answered from the cache; the guarded poster (403 without Referer) is tried once in
  the background, nothing is cached, and the popup makes it with the page's Referer.

**Measured** (timing harness, Chrome for Testing 157, median of 3, same settings; reports
`.cache/timing/phase3-157.json`, `phase3b-157.json`): the poster tile of the `many` page 301 → 78
ms (from the cache: its picture is made in the 2 s before the popup opens), and the posters below
the fold are cached too, so they show as soon as they are scrolled to. The single-video cases are
unchanged within the run-to-run noise (±50 ms): C's poster answers 403 without Referer, so it is
still made by the popup, and the others have no poster. The quick HLS tile beside two slow ones
still waits for the heavy lane (~4.7 s; 0.9 s in a run where the list put it first). The
offscreen document is still never open when the popup opens.

### The frame of a video as it plays (Phase 4)

- **In the page** (`content/play-capture.ts`, started by the content script in every frame): one
  capture listener for `playing` on the document (it does not bubble), and a look at the videos
  already playing when the script starts (`document_idle` comes after many autoplays). A video
  that plays is looked at again after 1.5 s (`CAPTURE_AFTER_MS`): still the same `currentSrc`,
  still playing, the tab shown; then, at an idle moment (`requestIdleCallback`, 1 s at most), its
  frame is drawn as the popup's player frame is (`drawVideoFrame`, shared with
  `content/getPlayerFrame`) and sent as `content/playedFrame` with the frame's `<video>` elements
  as `content/getMetadata` lists them, the element's position and the start of its page (when the
  script started, or the `at` of the top frame's last move to another page: the clock the list's
  start is taken on). One frame per element and src
  (`playing` fires again after every pause and stall); at most five a page
  (`CAPTURES_PER_PAGE`; the top frame starts again on a single-page site's next page, not on a
  replaced URL, and drops the frames due for the page left, then looks again at the videos still
  playing). Not in a hidden tab (`playing` fires there): the video waits, with no timer, for
  `visibilitychange` and is looked at again if it still plays. A nearly black picture (fewer than
  2% of its pixels above level 24: a fade-in, a player between clips) counts as none, as does a
  video without a decoded frame yet: tried again after 2 s, three times at most. A video that seeks or has no current frame (`readyState` < 2: a short clip at its loop) is not a try: it is looked at again after 300 ms (`CAPTURE_SEEK_WAIT_MS`), 50 times at most. A locked canvas
  (a file from another site without CORS, DRM) is skipped for that src. Videos in a shadow root
  are not seen, as today.
- **In the service worker** (`core/preview/played-frames.ts`, `PlayedFrames`; the message is
  refused from extension pages and prerendered documents and checked by `parsePlayedFrame`: every
  element must parse, so positions hold, and the data URL is checked as a preview picture). The
  frame is matched to the tab's listed streams of the sender's frame with `playingVideo`, the
  popup's own rule for the player frame (an element pointing at the stream, the frame's only
  `<video>` playing no file, or the only one showing a picture next to empty ad slots while the
  tab lists one video), or an element pointing at the stream itself (a second element playing the
  same file, which `playingVideo` never returns). One match: cached as a `ready` preview with source `player`, unless the
  stream already has a ready picture (a poster made before the popup opened, a frame the popup
  made); a cached failure is replaced, and the popup's runner no longer writes a failure over a
  picture cached while it tried its sources. Several matches (two streams of one frame, nothing to tell
  them apart) or a protected stream: dropped. No match yet (the stream is still being found), or
  a stream still `pending` (it may turn out protected, whose frames are black): held in memory for
  the tab, at most five (`PLAYED_HOLD_PER_TAB`) for 5 minutes, and matched again on each change
  of the tab's list. A frame whose page started before the tab's list (`listStartedAt`, which the
  detection manager now gives with each change and on request) is of a page being left or left
  already: dropped when it comes and when the list changes, so a frame of the page being left (it
  plays until the next document commits) or of a single-page site's first video never becomes the
  next page's. A player frame kept across a single-page site's pages (its own document did not
  start again) is dropped too: the popup still takes its frame. Work per tab is chained, so a
  frame and a list change never interleave. A closed tab drops its frames and holds no later one;
  a restarted worker forgets them (the stream is listed by then in nearly every case).
- **Cost**: no request; one draw of a 104 × 104 canvas and one small message per video, at most
  five a page; the service worker wakes for it. The popup and the pictures made before it opens
  read the cache first, so a frame kept this way answers them with no question to the page.
- **Known limit**: a player that plays an ad and then the video in the same `<video>` (one MSE
  source for both) gives the ad's frame if the ad plays longer than 1.5 s, as the popup's player
  frame would while the ad shows.
- **End-to-end** (`/previews/played/*`, newest Chrome and 116): a single-page site's two videos each
  get their own frame and the second page lists only its own; a player in a frame from the other
  host gets its frame (frame id ≠ 0); after an ad from the junk filter's ad host plays 3 s in the
  player's ad slot (CORS, so its frame can be read), the video has no picture until it plays, then
  its own frame, and the ad is hidden; on a page of eight autoplaying previews (junk filter off)
  five frames are kept, and still five 4 s later. The test then waits until no header rule is
  left: a rule removed late cleared the back/forward cache of the next test once.

**Measured** (timing harness, Chrome for Testing 157, median of 3, same settings; report
`.cache/timing/phase4-157.json`): A and B (playing) 82–83 → 67 ms, now answered from the cache
(the frame kept as the video played) with no question to the page; the other cases unchanged
within the noise (C 292, D 313, E 924 / 623, F 305 ms); several videos unchanged (the quick HLS
tile still waits for the heavy lane).

## Version 1.3.0

### Recording spikes (Phase 1)

Measured 2026-12-03 in Chrome for Testing 157.0.8103.38 and 116.0.5845.96. Plan: ROADMAP "v1.3.0:
record from the player". Spike code in `.cache/spike/record/` (not in git): a plain-JS extension
whose manifest declares the hook (`"world": "MAIN"`, `document_start`, `all_frames`,
`match_about_blank`) and an isolated bridge (`document_start`); a fixture server (site.test and
media.test on 127.0.0.1) with a small seek-aware MSE player (H.264 + AAC fMP4 muxed in one
SourceBuffer, MPEG-TS, or VP8 + Vorbis WebM in two SourceBuffers for 116, which has no H.264) and
pages running hls.js 1.5.20 (two levels, VOD, or a live window whose older segments answer 404);
60 s of media in 2 s segments. "Record" in the spike = the bridge writes the mark into its
frame's `sessionStorage`, the service worker reloads the tab (`chrome.tabs.reload`, no
permission).

**Result: go.** The manifest hook armed by a mark and a reload works in both versions; the
captureStream fallback is not needed.

- **The hook runs before the player** (157 and 116): after the reload the hook runs first
  (`readyState` `loading`, no script in the document) and a player that keeps
  `SourceBuffer.prototype.appendBuffer` from a `<head>` script gets the wrapped one. Recorded from
  the first init segment and from 0: inline and external player scripts; a player in a
  cross-origin iframe (the mark in that frame's own `sessionStorage`, the top page reloaded); a
  player that takes `MediaSource` from a clean about:blank iframe (the `contentWindow` /
  `contentDocument` getter patch of the private edition; MediaSources of any realm are recognised
  by `Object.prototype.toString`, not `instanceof`); MPEG-TS (157); hls.js; a page CSP
  `default-src 'self'`. MSE in a worker: the hook sees `srcObject` set to a `MediaSourceHandle`
  and nothing else, so it is refused.
- **Asleep, it costs nothing measurable**: without a mark nothing is wrapped (`appendBuffer` stays
  native); the hook's own run is 0.2 ms (median, max 1.1). A plain page loads in 16.1 / 13.0 ms
  with / without the extension (157) and 12.3 / 11.6 ms (116), median of 15, both new scripts
  included: within the noise. The mark is removed when read and is valid 30 s; the next load
  sleeps again (checked after every case).
- **The same `<video>` after the reload**: the mark keeps the element's index among its frame's
  `<video>` elements. With a decoy file video and two MSE players, index 2 recorded the right
  player only (the other's appends counted, not kept). The element of a MediaSource comes from the
  wrapped `URL.createObjectURL` and the elements' `src`.
- **From the start**: the hook holds back the page's seeks of the target forward of the start by
  more than 3 s until playback has passed start + 3 s (or 20 s went by). A resume seek after
  `loadedmetadata` (fixture, and hls.js with `currentTime = 24`): held, recorded from 0; without
  holding the recording starts at 24 s. hls.js `startPosition: 24` and the fixture's "fetch
  first, seek later" fetch and append the 24 s fragment **before** their seek is held, then load
  from 0: captured media times 24, 0, 2, 4…, so the capture must be put in media-time order. A
  chosen start (10 or 30 s): the hook's own seek at `loadedmetadata`; the 0 s fragment was already
  appended, so media before the start must be dropped. An end time is seen by `timeupdate`. Small
  gap jumps must pass: MPEG-TS media starts at 1.4 s and a held jump left the player at 0, hence
  only seeks beyond start + 3 s are held. Same results in 116 (fixture).
- **Live after the reload**: a player that sets `duration` Infinity (the fixture, like Shaka,
  dash.js, video.js) seeks to its live edge and the hook lets it (never held when the element's
  duration is Infinity): recorded from the edge. hls.js keeps a finite, growing duration for live
  streams by default (16 → 22 s): its live-edge seek was held and it played from the start of its
  window, 6 s behind; with `live: true` in the mark it was not held. So the popup marks live
  (StreamGrab's own detection: HLS without `#EXT-X-ENDLIST`, dynamic DASH; or `duration` Infinity
  or growing), and the hook also gives way when a player asks for the same far seek again (a live
  player that falls out of its window).
- **Faster playback** (`playbackRate`; the isolated world can set it as well): with bandwidth to
  spare 2× and 4× keep up (1.98× / 3.96×, 116 3.98×); 8× was capped by the 60 s video. hls.js on a
  1.2 Mbit/s server (360p ≈ 0.55 Mbit/s): 1× stayed on 360p; 2× swung between 360p and 180p every
  2–4 s; 4× fell to 180p and stalled 3.6 s (`bufferStalledError`). Faster playback can cost
  quality, so the rate steps down (4 → 2 → 1) when the player stalls or appends a different init
  segment, and the popup says so. Never for live streams.
- **Transport** (64 MiB in 1 MiB chunks, 8 in flight, each stored in IndexedDB before its ack; 0
  ms of long tasks in the page in every run): a `blob:` URL made by the bridge and fetched by the
  service worker 1307–1318 Mbit/s (157) / 800–809 (116); fetched by an extension page 1127–1303 /
  627–639; a `runtime.connect` port with base64 360–552 / 361–519. The service worker can read a
  `blob:` URL the content script made for the page's origin in both versions (157 has blob URL
  partitioning) and under a strict page CSP. Real captures: bytes stored = bytes appended (4035
  KiB fMP4 in 157, 2771 KiB WebM in 116) on both paths. **Decided**: a `blob:` URL per append (no
  base64 work in the page's process), revoked after the ack; the port with base64 as the fallback
  when a fetch fails.
- **No new warning on update**: `chrome.management.getPermissionWarningsByManifest` gives the same
  three warnings for the 1.2.4 manifest and for it with the hook and a bridge added (same
  `matches` and YouTube exclusions, with `match_about_blank` or `match_origin_as_fallback`), in
  both versions: "Read and change all your data on all websites", "Display notifications",
  "Manage your downloads". Chrome disables an update only for new warnings, so 1.3.0 stays
  enabled. (`scripting` and `tabCapture` add no warning either.) The store's own review is only
  seen at upload.
- **Merging captures** with today's path (`trackRuns` + `buildMergeJob`, the FFmpeg core in Node;
  appends in order, one track per SourceBuffer; `.cache/spike/record/merge.spike.test.ts`): hls.js
  60.03 s, 1500 frames 640×360; fMP4 with a quality switch at 16 s (two runs) 60.10 s, 399 frames
  640×360 + 1100 frames 320×180, MP4 and MKV; MPEG-TS 60.05 s; VP8 + Vorbis (116) 60.02 s in MKV
  (MP4 refuses Vorbis: WebM sources keep their container choice). No decode errors. Runs that
  follow each other merge by concat; runs that do not (a chosen start, media appended out of
  order) need the private edition's anchored runs (`runStartsSec` from each run's first media
  time), which Phase 2 ports.
- **A covered window** (headful, throttling on, no visibility override and no timer shim; muted
  live player started by a click; nothing / recording / + resume / + Web Lock / + both / with
  sound; 12 minutes): **not measured yet**. The spike's windows opened behind the desktop app in
  front, so Windows reported them hidden from the start, and Chrome does not load the media of a
  page that has never been visible: no player started, in any condition. It needs a free screen
  (`CHROME=157 node .cache/spike/record/record-spike.mjs covered 12`, then 116). The private
  edition measured the same window in 157 with the override and the shim: the Web Lock alone
  stopped the freezing, timers not even throttled (742 s of 720 played). Web Locks need a secure
  context (https, as real sites are; the spike marks its test hosts secure). The same deferral
  matters for the feature: the page must be in front while it reloads and the player starts.

**Decided for Phase 2**

- Two new pieces in the manifest: the main-world hook (`document_start`, all frames,
  `match_about_blank`, the content script's `matches` and exclusions) and the isolated bridge.
  The spike's separate bridge at `document_start` costs nothing measurable; folding it into
  today's content script (`document_idle`) would need the hook to repeat its hello until answered
  and to queue the first appends (not measured).
- The mark: `{ at, frame, index, start, end, live, rate }` under one `sessionStorage` key, written
  by the bridge in the frame of the chosen video, removed by the hook when read, 30 s valid.
- Holding back seeks only for a video that is not live, only forward beyond start + 3 s, released
  after start + 3 s of playback, after 20 s, when the element's duration is Infinity, or when the
  same seek is asked again.
- Captured appends stored per SourceBuffer with their media time (fMP4 `tfdt`, WebM Cluster
  timecode, MPEG-TS PTS, plus `timestampOffset`); finalising puts each run's fragments in
  media-time order, drops duplicates and media before the chosen start, and places runs by their
  first media time (anchored runs).
- Faster playback steps down on a stall or a new init segment; off for live streams.

### Recording layout and anchored merge (Phase 2a)

Phase 2 runs in three sessions (ROADMAP): 2a the media core, 2b the engine, 2c the page. 2a is
pure code in `src/core/recording/` and the merge, with no Chrome API.

- **Journal** (`recording-journal.ts`): every stored append of a SourceBuffer is a segment at the
  next index (0, 1, 2…, initialization segments included), all of them, in append order; its
  completion marker will carry `{ source, init?, time?, offset? }` (MediaSource serial; start on
  the player's timeline = media time + `timestampOffset`; the offset). The plan's `recording`
  field holds the tracks (first video-or-muxed SourceBuffer → `main`, first audio-only →
  `audio`), the chosen start / end and why the recording ended (`stopped`, `ended`, `gone`,
  `limit`, `error`, `interrupted`). Signature `recording:<taskId>`.
- **Times** (`recording-times.ts`, ported from the private edition): fMP4 first `tfdt` ÷ the
  `mdhd` timescale of its `tkhd` track, WebM Cluster Timecode × TimecodeScale, MPEG-TS first PES
  time; an encrypted init (`encv`/`enca`/`pssh`, WebM ContentEncryption) is flagged. Checked on
  the Phase 1 captures: within 0.06 s of the player's own times (the muxed track's earliest
  stream), exact for MPEG-TS and WebM.
- **Layout** (`recordingLayout`), per track and per MediaSource: appends become units (a timed
  append plus the untimed pieces after it), each tied to the init segment its SourceBuffer had;
  fMP4 / WebM media before any init is left out. Units go in time order; two within
  `clamp(0.25 × typical append, 0.05 s, 1 s)` of the first of their group are the same media and
  the one appended last wins (what the SourceBuffer kept: a quality switch that flushed and
  fetched again keeps the new quality), unless the later one was appended right after the other
  with a later time (small parts of one fragment: 300 one-frame parts stay 300). The typical
  append is the median step between appends that follow each other. On the first MediaSource
  only (the player's after the reload), units ending at or before the chosen start, or starting
  at or after the chosen end, are dropped (the file starts at the fragment holding the start);
  when any track has an append without a time, no track is cut. A run starts at a
  new init, a new `timestampOffset`, a new MediaSource, or a jump over `max(2 s, 2.5 × typical)`.
  The layout lists its runs itself (`TrackLayout.runs`, init first; storage order is not play
  order) and each run's place (`runStartsSec`, `endSec`); the next MediaSource is placed where
  the previous one ends. A track with an append that has no time keeps append order, nothing is
  dropped, and no track is anchored; such runs are split again at the timestamp resets
  `prepareTrack` finds (storage order is play order there). An audio-only recording's track
  becomes `main`.
- **Anchored merge** (`merge-plan.ts`): when every track has one place per run, `-itsoffset`
  comes from the first places (not from probing), plus how much later than its place the probe saw
  the track's first picture (B-frame video: the place is the first decode time; under 1 s), each
  run in the ffconcat list gets `duration` = next place − its place (a seek forward stays a gap of
  its length; checked: 0–6 s and 14–20 s merge to a 20 s file, 300 frames) and `outpoint` = its
  own first decode time (`runMediaStartsSec`, before `timestampOffset`) + the same length, so a
  fragment of the old quality that reaches past a switch is cut there instead of squeezed
  (checked: 4 s 360p fragments 0–8 s then 2 s 180p from 6 s give 150 + 350 frames, 200 + 350
  without the cut), and the expected length is the latest `endSec` − the first place. Without places the runs are joined one after the other as before.
  `prepareTrack`'s timestamp resets only add discontinuities, which explicit runs ignore.
- **Checked** (real FFmpeg, `tests/unit/core/recording/recording-merge.test.ts`): a resume
  fragment appended first lands at its place (one 20 s file, 500 frames); a 360p → 180p switch
  that fetched 4–8 s again keeps 180p there (99–100 + 400 frames, in sync); start 9 s / end 15 s
  gives 8–16 s; a gap stays; the overlapping switch above. Reviewed before commit: the six issues
  found (parts of one fragment taken for re-appends, overlapping runs, resets in untimed runs, a
  negative length, the B-frame start, the window on a second MediaSource) are fixed with tests. The Phase 1 captures through the same path (local spike test): hls.js
  60.03 s, the quality switch 60.03 s (400 + 1100 frames), MPEG-TS 60.05 s, WebM (116) 60.02 s in
  MKV, hls.js from 30 s 30.08 s; no decode errors.

### Recording engine (Phase 2b)

The engine side of a recording, from the bridge's port to a task reported downloaded. The page
side (hook, bridge, mark + reload) is Phase 2c; the popup is Phase 3.

- **Task** (`TaskService.record`): protocol `player` (`TASK_PROTOCOLS`: a task protocol, never a
  detected stream's), `recording: { frameId, videoIndex, startSec?, endSec?, live?, rate? }`,
  the page URL as its link, variant `recording`, one recording per tab, blocked sites and
  non-web pages refused. The coordinator starts a queued recording at once without taking a
  download slot (the page is reloading for it), sends the engine `recording: { startSec,
  endSec }` and no request context, and marks its media job `recording: true`.
- **Transport** (`recording-protocol.ts`): the bridge opens a runtime port `sg-record:<taskId>`
  to the offscreen document (`RecordingPorts`: content scripts of this extension in the task's
  own tab only; a port that comes before its session waits 30 s, its messages buffered; a
  session waits 30 s for its page; a new run of the task takes ports again). The service worker
  leaves its own end of such a port alone (corrected in 2c: an explicit `disconnect()` by any
  receiver closes the whole channel, the bridge's end included; the engine's `disconnect()` is
  how the bridge learns the recording ended). Messages: `track {sb, source, mime}`; each append numbered from 0 (`seq`) with
  its `sb`, `timestampOffset` and `sequence` mode, as `blob {url, bytes}` (a `blob:` URL of the
  bridge frame's own origin, fetched by the engine) or `part {part, last, b64}`; `end {cause}`
  (`endOfStream`, `endTime`, `drm`, `worker`, `error`), `stopped`, `player {paused}`. The engine
  answers `ack {seq}` once the append is stored (the bridge revokes its URL), `resend {seq}`
  when a URL cannot be read (another origin, a failed fetch), and `stop`. Only the next `seq` is
  stored: an earlier one is a repeat, a later one comes again after a resend; after `resend` the
  bridge sends that append and every later unacknowledged one as base64 parts of up to 8 MiB.
  An `end` or `stopped` that arrives while appends are being sent again waits until they are
  stored (the port closing still ends the recording). A damaged or out-of-order part ends the
  recording with an error (kept) rather than skipping an append silently.
- **Writer** (`recording-writer.ts`): each append of a recorded SourceBuffer is a segment at the
  track's next index (all of them, in append order; the layout does the choosing), its parts
  as they come (a `blob:` append is one part, no copy), its marker with the journal entry
  `{source, init?, time?, offset?}` in the same transaction. The append's first 4 MiB are read
  for the init check and the time. An append holding an init segment and media
  (`ftyp`+`moov`+`moof`…, or a WebM Segment header and its first Cluster: `initLength`) is
  stored as two segments, init then media. An encrypted init refuses the recording. An append
  whose parts do not all arrive is deleted and its index used again, so a track's stored
  indexes never have a gap. A main-track init that differs from the previous one counts as a
  quality change.
- **Session** (`recording-session.ts`): writes the plan (`recording:<taskId>`, tracks as they
  appear, chosen start/end) before the first segment; messages are handled one at a time in
  order; the end is Stop (`stop` to the page, then its `stopped`, or 5 s), the page's end or the
  chosen end time (`ended`), the port closing (`gone`), a limit (`maxBytes` / `maxSeconds` of
  the spec, or the disk's reserve: `limit`), or a failure (`error`). What arrived before the end
  is still written. Every end finalises: incomplete writes deleted, `recordingLayout` saved with
  the plan, `segmentsTotal` = its segments, `endReason` set. DRM or a worker player before
  anything was stored: refused, nothing kept. A run that finds the task's recording plan
  (engine or browser restart) does not wait for a page: it finalises as `interrupted` (or the
  reason already stored), so Retry of a recording that failed later merges it again.
- **Progress**: `TaskProgress.recording { recordedSec, state: recording | stopping | finished,
  reason?, paused?, qualityChanges? }`; segments and bytes are the stored appends, `percent`
  0. `recordedSec` is the main track's timeline span per MediaSource.
- **Never discarded**: the manager fails a recording and deletes its data only when it is
  cancelled, refused, or recorded nothing; any later failure keeps it. Media processing never
  discards a recording's data, and its messages say the recording is kept and Retry merges it
  again (`recordingFailureMessage`). Stop: popup `downloads/stop` → coordinator →
  `engine/stopRecording`.
- **Checked** (`tests/unit/core/recording/recording-session.test.ts`): appends through the
  session with an init + media append split, merged by the real FFmpeg (8 s, audio + video);
  a failed `blob:` fetch resent as 3 base64 parts with a stale blob ignored; an `end` sent
  before the resent appends; a split init counted from a middle part; a damaged part; a URL of
  another origin refused; ports of another tab refused, Retry's port taken; Stop answered and unanswered; the page going away; DRM, a worker and an
  encrypted init refused; a size limit; quality changes and pauses; no page; a crash with a
  half-written append finalised as `interrupted`; the manager's Stop, cancel and refusal; the
  coordinator's slot rule; specs, reports and stored tasks parsed. Reviewed before commit: the
  six findings (an end overtaking a resend, a split init's commit lost in a middle part, a
  cancelled task's ports refused for good, the bridge never told of the engine's close, a
  damaged part skipped silently, ports of any tab) are fixed. Known: a storage failure in the
  middle of a recording ends it as recorded so far without telling the user why (Phase 3 shows
  the end reason); a recording interrupted by a restart shows no progress until the engine
  finalises it (it does so at once).

### Recording from the page (Phase 2c)

The page side of a recording and how it starts. Plan: ROADMAP v1.3.0 Phase 2c.

- **Manifest**: two more content scripts with the content script's `matches` and YouTube
  exclusions, before it: `content/record-hook.js` (`"world": "MAIN"`, `document_start`, all frames,
  `match_about_blank`) and `content/record-bridge.js` (isolated world, `document_start`, all
  frames). Each content script is its own IIFE build (`vite.content.config.ts` `contentConfig`,
  one per entry); `verify:dist` refuses extension APIs in the hook. No new permission.
- **Start** (`downloads/record` from an extension page: `tabId`, `frameId`, `videoIndex`, optional
  `fileName`, `startSec`, `endSec`, `live`, `rate` 2 / 4; `recording-arm.ts startRecording`): the
  page URL and title come from the tab; `TaskService.record` queues the task; the content script
  of that frame (`content/armRecording`) writes the mark `{at, taskId, frame, index, start?, end?,
  live?, rate?}` into the frame's `sessionStorage` (refused when the `<video>` is gone or storage
  is blocked; no content script: "Reload the page, then record again"); the coordinator starts
  the task (the offscreen document now exists and waits for the page); **then** the tab reloads.
  A page that cannot be armed leaves no task. The order matters: the bridge of the reloaded page
  connects at `document_start`, and a port opened before the offscreen document exists reaches
  only the service worker (seen in e2e). **Retry** of a recording that stored nothing arms its
  page the same way (its tab must still show the page), the reload after the coordinator's pump;
  only a player of the top frame (the frames of a page get new IDs when it reloads, and starting
  the recording reloaded it: one in a frame is recorded again from the popup), and one recording
  per tab, as when it starts (never while another recording of the tab is queued or running; of
  several retried together, the first). One that cannot be armed stays failed with the reason. A
  recording that stored something is merged again without its page.
- **Mark** (`record-mark.ts`): the hook takes it only for its own `origin + pathname + search`
  (another frame of the origin shares the storage and leaves a fresh mark alone; embeds of one
  provider often differ by their query only), removes it when read,
  ignores it after 30 s. Without one the hook wraps nothing (an about:blank child only asks an
  armed parent, through a `Symbol.for` key on the parent window, to wrap its realm).
- **Hook** (`player-hook.ts`, main world, before any page script): posts a hello with the task ID
  and a `MessagePort` on its window; wraps `URL.createObjectURL` (MediaSource to URL),
  `addSourceBuffer`, `appendBuffer`, `endOfStream`, `setMediaKeys`, `pause`, the `srcObject` and
  `currentTime` setters, and the iframe `contentWindow` / `contentDocument` getters (same-origin
  child realms). The chosen `<video>` is the element at the mark's index whose `src` is the
  MediaSource's object URL (known from the `src` setter too, for a `<video>` not in the page
  yet), found at an append; a SourceBuffer is decided once the chosen `<video>` is known (before,
  another element may hold its index for a while), and the last initialization segment of an
  undecided one is kept and sent first. Only its SourceBuffers are sent (`track` then each
  append, copied after the native append succeeded, with `timestampOffset` read
  before it and the `sequence` mode; transferred). Seeks of that video forward of start + 3 s
  are held until it played past start + 3 s, 20 s after it first played (a click-to-play player
  seeks to its resume position then), its duration is Infinity, or the same
  far seek comes again after 1 s; never for live. At `loadedmetadata` the hook seeks to the
  chosen start itself (native setter). Ends: `timeupdate` at the end time (`endTime`), the
  target's `endOfStream()` (`endOfStream`; `error` with an argument), `setMediaKeys` /
  `encrypted` (`drm`), a `MediaSourceHandle` in `srcObject` of the chosen index (`worker`).
  Faster: the rate is set on `playing` (only over 1x or its own rate, so a viewer's choice
  stays), one step down (4, 2, 1) on `waiting` (not seeking, 1.5 s after a seek or a rate change)
  and on another initialization segment of a video track (a quality going up steps down too:
  accepted, a faster recording is a bonus); `player {paused, rate}` on each change; back to 1x when it ends. A pause the page did not ask for (`pause()` not called) of a
  muted video in a hidden page is played again every second (up to 10 minutes). Stop: `stop`,
  nothing more recorded, `stopped`.
- **Bridge** (`recording-bridge.ts`, isolated world): takes the first hello only (registered
  before page scripts, it stops the event from reaching them), opens `sg-record:<taskId>`, holds
  a Web Lock `streamgrab-record-<taskId>` until the port closes (not measured in a covered window,
  see Phase 1), and sends everything through one promise chain, in order: appends as `blob:` URLs
  numbered from 0, revoked on `ack`; after `resend` every sent unacknowledged append from that one
  as base64 parts of up to 8 MiB, and every later append as parts. The engine closing the port
  tells the hook (`close`): it stops recording and the playback rate goes back to 1x. An append
  not acknowledged for 2 minutes counts as the engine gone (its document can close without
  closing the port, the service worker keeps its own end): the same close. Known, accepted: the
  bridge takes the first hello of any page, so a page can open a recording port of a task ID it
  read (the mark in its storage, the lock name) and feed or spoil a recording of its own
  content, nothing else.
- **Progress**: `recordedSec` counts only the first MediaSource's media inside the chosen start
  and end (a player's first fetch before the start no longer counts), `rate` while not 1. Layout:
  a step over 15 s between appends that follow each other is a seek, not the typical append
  length (one fragment kept after a seek to 40 s was given 40 s and failed the length check),
  unless there are several steps and all are longer (long HLS segments).
- **Chrome facts seen in e2e**: Chrome pauses a muted video of a hidden tab ("video-only
  background media was paused to save power"): the page must be in front while it reloads and
  plays; an explicit `port.disconnect()` by one receiver closes the opener's port.
- **Checked**: unit tests (`tests/unit/content/record-mark`, `player-hook`, `recording-bridge`;
  `recording-arm`, the coordinator's Retry, session and layout additions); e2e in the newest
  Chrome for Testing on `/record/player` (a seek-aware MSE player of the demo's DASH fMP4, a decoy
  `<video>` first, resuming at 24 s): from the start at 4x to 16 s (resume seek held, mark
  removed, a 15 to 17.5 s file with video and audio, rate back to 1x, next load asleep); from 40 s
  at 2x until Stop. Skipped without H.264 (116; the spikes recorded WebM players there).

### Recording in the popup (Phase 3)

- **Record from the page** (`RecordSection`, folded under the Detected list, shown on every http(s)
  page that is not blocked, also when nothing was detected: the players that hide their segments
  are the point). Opening it asks the service worker `recording/videos` (`recordable-videos.ts`):
  the `<video>` elements of the top frame and of the frames known to have shown a video, each
  as `{frameId, videoIndex, title, duration, size, live, active}`. Without `webNavigation` the
  frames of a tab cannot be listed, so the known frames are those of the tab's detected streams
  plus frames that sent `content/domSources` with a source or `content/playedFrame`
  (`VideoFrames`, `chrome.storage.session`, dropped with the tab). Videos smaller than 120 px
  (thumbnails) are left out, the watched one (played / has a picture) first, at most 12.
- **Live** = the element has no finite length, or the tab has a detected live manifest (hls.js
  keeps a finite length on a live stream). A live stream is sent as `live: true` and never
  faster; otherwise the Speed select (1× / 2× / 4×) sends `rate`. `downloads/record` answers once
  the task is queued, its page armed and the engine started (the reload follows); the popup then
  shows the Queue. A refusal (a recording already running in the tab, a blocked page, no
  content script) shows under the list.
- **Queue row** (`popup/recording.ts`): "Recording · 12:34 · 220 MB" (no percentage, no progress
  bar, not counted in "Downloading N videos"), status Recording / Stopping, notes Player paused,
  Quality changed (a warning), Playing at 2×, buttons Stop (`downloads/stop`: keeps and merges what was
  recorded) and Cancel (discards). While merging and in **Completed** the end reason is shown
  (`END_REASON_TEXT`: stopped, ended, gone, limit, error, interrupted). A quality change puts a small
  warning icon (`components/InfoTip.tsx`) next to the Quality changed chip and, once finished, next
  to the end reason; hovering or focusing it shows `QUALITY_CHANGE_TEXT` (selectable) (some players show
  the part after a picture-size change wrongly; the text names no cause and advises a fixed quality in the player).
- **Checked**: unit tests (`tests/unit/popup/recording-ui`, `recordable-videos`); e2e adds
  `recording/videos` listing the fixture player and the Queue tab text of a running recording.
  Not done: a start and end time in the popup (the message takes them), DRM / worker refusals
  need a page that plays one.

### Pictures for recordings (1.3.1)

- **Key.** A recording's `streamId` is `player:<taskId>` (`recordingStreamId`), unique per task, so
  pictures never mix and `keptStreamIds` keeps them through pruning. Tasks left from 1.3.0 keep
  the icon.
- **Frame.** `RecordingPorts` keeps each port's `sender.frameId` and `sender.documentId` and
  reports them as `progress.recording.frameId/documentId`: starting a recording reloads the page,
  so `task.recording.frameId` is stale for an iframe. The picture is asked of that document only
  (a tab that went on to another page must not give its picture).
- **Capture** (`core/preview/recording-pictures.ts`, called from `engine/report` in the message
  router): once media is stored, `content/getPlayerFrame` `{byPosition, rejectBlank}` goes to the
  frame (`sendToDocument`) at 1, 3, 7 and 15 s, once per run of the task (Retry seeks again). The
  video is found by position only, as any `<video>` can be recorded. The answer is checked
  (`parsePlayerFrame`) and stored with `readyPreview`; then `task.recording.previewAt` is set.
- **Popup.** `PosterTile` and `usePreview` are unchanged; `taskPreview(task)` uses `previewAt` as
  the tile's revision, so a popup opened before the picture existed asks again.
- **Checked**: unit tests (`recording-pictures`, `recording-session`, `player-frame`, `previews`);
  e2e: the top-frame recording and a player in a frame from another site, with the picture in
  the real popup's Queue tile (an extension page in a background tab never fires
  IntersectionObserver).
- **Known**: an ad `<video>` inserted before the recorded player later can give the ad's picture;
  a video dark for all 15 s gets no picture.

## Version 1.4.2

### Spikes: a DASH manifest sent as JSON (Phase 1)

Measured 2026-12-12 on a live video site whose player (version 4.46) stopped playing HLS, in the
app's browser. Plan: ROADMAP "v1.4.2: videos whose player loads its manifest as JSON". Eight
videos: a 2026 upload (AV1 + H.264, AAC + Opus, auto captions), two 4K HDR uploads, one without
audio, two older uploads and others. Code and docs name the site nowhere (user, 2026-12-12).

**Result: go.** The player loads one JSON manifest and plain fMP4 fragments; nothing is
encrypted, no header beyond what Chrome sends is needed, and the JSON maps onto the DASH
models.

- **The request.** One `GET` per page load (the site's own pages load it on page load with
  `preload=auto`; its embeddable player when Play is pressed), `xmlhttprequest`,
  `Content-Type: application/json`, `Cache-Control: no-store`, 7–90 KB on the wire (75–350 KB of
  JSON), from the site's CDN (two edge host names seen). Path
  `/<signature>/<clip uuid>/psid=<hex>/v2/playlist/av/primary[/prot/<b64>]/playlist.json`, query
  `pathsig`, `r`, `rh`, sometimes `qsr`, `pr`, and `omit`. The signature segment is
  `exp=<unix>~acl=…~hmac=…` on one CDN and `<unix>-0x<hex>` on the other.
- **`omit` is not signed.** The player picks `omit=h264-hevc` (AV1 only) when the browser plays
  AV1, `omit=av1-hevc` (H.264 only) otherwise. Removing `omit` or changing it gives 200 with the
  other codecs; changing `pathsig`, or `playlist.json` → `master.json` / `playlist.m3u8` /
  `playlist.mpd`, gives 403. `master.json` (an older name) is gone.
- **Shape.** `{clip_id, base_url, video[], audio[] | null}`; `clip_id` is always the first key, so
  the body starts with `{"clip_id":"`. Each stream: `id` (uuid; a remux audio can share its id
  with a remux video), `base_url`, `format` (`dash` or `mp42`), `mime_type`, `codecs` (RFC 6381),
  `bitrate`, `avg_bitrate`, `duration`, `width`/`height`/`framerate` or `channels`/`sample_rate`,
  `transfer_range` (`SDR` or `PQ`, video only, not always present), `init_segment` (base64 `ftyp`
  + `moov`, about 1 KB; `init_segment_url` is always ""), `index_segment` (`range/prot` streams
  only), `segments[]` of `{start, end, url, size}` in seconds, `audio_primary` (audio). No
  subtitles, no DRM fields.
- **Segment URL** = manifest URL + top `base_url` + stream `base_url` + segment `url`, each
  resolved as a relative URL. Two styles, mixed in one JSON:
  - `range/prot/`: `url` is `<b64 of "range=a-b">/avf/<stream id>.mp4?pathsig=…&r=…&range=a-b`.
    A plain GET returns exactly bytes a..b with 200 (no `Range` header needed; a `Range` header
    on top gives 206). `size` is b−a, one byte short of the body.
  - `remux/avf/<stream id>/`: `url` is `segment.m4s?pathsig=…&r=…&sid=<n>&st=video|audio`. The
    body is `sidx` + `moof` + `mdat`; `size` is only an estimate (±1%).
  `audio` is `null` for a clip without sound.
- **Media.** Each segment is a normal fragment: `tfdt` is absolute (segment 5 starts at 30.03 s),
  init + two segments in MSE buffer 0–12 s, for both styles. Codecs seen: `avc1` up to 2160p,
  `av01` (newer uploads), `hvc1` with `transfer_range: PQ` (HDR, 4K uploads), `mp4a.40.2`,
  `mp4a.40.5` (mono), `opus`. Several audio streams can be `audio_primary`.
- **Headers.** A segment loads with no `Referer` (`referrerPolicy: no-referrer`) and with the
  page's; the CDN checks only the URL signature.
- **Lifetime.** The player config says `expires` 3600–3632 s; `exp` in the URL is the config's
  timestamp + that. Segment paths and their `pathsig` are the same on every page load; only the
  signature segment and `psid` change. So a resume after an hour needs a fresh `playlist.json`
  URL from the page (reload), not new segment paths.
- **HLS is still served to some.** An A/B test of the player plays HLS on the two older uploads;
  those are already detected. The player config always has an HLS URL
  (`…/playlist.m3u8?…&sf=fmp4`, 200, with an `EXT-X-MEDIA` subtitle group), but the DASH player
  never requests it, and on the site's own pages the config is inline in the page, not a request.
- **Captions** are listed in the player config (a signed `.vtt` URL on the site's captions host),
  not in the JSON. A page fetch of that URL is refused by CORS; the player loads it as a text track
  when captions are turned on. Whether the 0.7.2 page-subtitle path sees it is checked in Phase 2.
- **Embeds.** An embed on another site is the same player frame as the one tested; its request
  comes from that frame. The site's own pages play inline (one same-origin `proxy.html` frame) and
  also fetch the owner's background-video config (`background=1`) without loading its
  `playlist.json`. An unlisted clip (hash link, `?h=`) was not tested (no link).
- **Fixtures**: `tests/fixtures/manifests/json-playlist/` `range.json` (AV1 + H.264, AAC + Opus),
  `remux.json` (remux + range, `audio: null`), `mixed.json` (4K: HEVC PQ + H.264, remux and range
  audio, two Opus). Three segments per stream, `pathsig=SIG`, `init_segment` cut to its first
  30 bytes (`ftyp` header).

### DASH manifests sent as JSON (Phase 2)

Code and docs name this case generically, not after the site it was found on (user, 2026-12-12).

- **Detection** (`manifest-detector.ts`). A `GET` by script (`xmlhttprequest` or `other`) whose
  last path segment is `playlist.json` or `master.json` is probed, on any host and whatever its
  Content-Type, before the rules that drop JSON. Other JSON is still ignored; a media element's
  request is never sniffed. For a URL of the known signed shape
  (`/<signature>/<video uuid>/psid=<session>/…`) the verdict carries the URL without its `omit`
  parameter (`withAllCodecs`: the rest of the query is kept byte for byte), and that URL is what is
  probed, listed and downloaded, so every codec is listed; any other URL is kept as it is (its
  server may sign the whole query). A probe costs one request per URL shape and counts against the
  page's 40 probes. A JSON answer that is not a manifest is final: `ManifestFetcher` does not ask
  again with the page's context (`not-manifest` with `json`), so another site's `playlist.json`
  installs no header rule and leaves the back/forward cache alone.
- **Sniffing** (`sniff.ts`). A body whose first non-space characters are `{"clip_id":` is DASH.
- **Parsing** (`dash/json-playlist.ts`). `parseDashManifest` in the DASH adapter hands such a body
  to `parseJsonPlaylist` and an MPD to `parseMpd`; both return `ParsedMpd`, whose representations
  are now an MPD's `MpdPlaylist` or a JSON stream (`JsonPlaylistRepresentation`: init URL and
  resolved segments). The JSON must parse to an object with a string `clip_id` and `base_url` and
  a `video` array. A stream without a usable codec, init segment or segment list is skipped; no
  usable video is MANIFEST_INVALID. The init segment becomes a `data:` URL of its base64 bytes
  (the segment fetcher reads it like any URL; leases and the plan signature do not use URLs);
  media segments carry no byte range (a `range=a-b` URL answers exactly those bytes).
- **Choice.** One quality per height: H.264, then AV1, then other codecs, HDR (PQ) last; the
  higher bitrate within one rank (user, 2026-12-12). Every audio stream is a track, main AAC first,
  then other main audio, then the rest, higher bitrate first; the first is the default. Track
  names are codec, channels (other than stereo) and bitrate ("AAC 196 kbps"). No subtitles.
- **Identity** (`dedupeKey`). A JSON playlist of the known signed shape is keyed from its UUID
  segment on, without `psid=…` segments, the `prot/<token>` pair, the query and the edge host's
  first label (an IP address stays whole; the port is kept): the same video on a later page load
  (new signature, session and query) is the same stream, so a task whose links expired finds the
  fresh URL (`freshSource`). Any other `playlist.json` is keyed like any URL.
- **Tests.** Unit (parser on the three fixtures, adapter segments, detector, sniff, URL helpers,
  network monitor), the download demo's `json` stream (`/download?stream=json`: the fMP4 demo media
  as `segment.m4s?sid=n` and as base64-named byte ranges, inline init, an AV1 copy that is listed
  only without `omit`) through the real engine (integration) and in Chrome (e2e). The fixture's
  `segment.m4s` fragments have no `sidx` box (the real ones do): merging those is checked by the
  live download in Phase 3.

## Version 1.5.0

### Translations: the foundation (Phase 1)

- **Files.** `src/_locales/<code>/messages.json` in Chrome's format (`message`, `description`,
  `placeholders`); the manifest plugin copies each to `dist/_locales/` (compact) and fails the build
  when a manifest `__MSG_name__` is missing from the default locale. The manifest has
  `default_locale: "en"` and takes `name`, `description` and `action.default_title` from
  `appName`, `appDesc` and `actionTitle`; `short_name` stays "StreamGrab". `verify:dist` allows
  `_locales/<code>/messages.json` (the one "_" name Chrome expects) and checks the default locale
  and the `__MSG_` names again on the built files.
- **Languages** (`shared/i18n/locales.ts`). `LOCALES` are the eleven planned codes with their own
  names (`LOCALE_NAMES`, never translated); `AVAILABLE_LOCALES` are the ones that ship a file
  (only `en` in Phase 1; each later phase adds its codes). `resolveLocale` keeps an explicit choice
  while its file ships, else matches Chrome's UI language: exact tag, then base language
  (`pt-PT` → `pt_BR`, `es-419` → `es`); Chinese only for Simplified (`zh-CN`, `zh-SG`, `zh-Hans`),
  Traditional and everything else → English.
- **Runtime** (`shared/i18n/i18n.ts`). `chrome.i18n.getMessage` always answers in Chrome's
  language, so the extension reads the files itself. English is bundled (imported JSON: ready at
  once, the fallback for every missing message, and what tests get); another language is fetched
  from the package (`_locales/<code>/messages.json`) once per context and cached; a file that
  cannot be read leaves English and is tried again on the next switch; when switches overlap the
  newest wins. `t(key, ...subs)` is typed by the English keys (`MessageKey`). Plurals: keys
  `<base>_<category>` (`streamCount_one`, `streamCount_other`); `tn(base, count, ...subs)` picks
  the form with `Intl.PluralRules` of the language, then `_other`, then English; `$1` is the count
  written with `Intl.NumberFormat` of the language ("1,234" in English). Placeholders follow
  Chrome's rules (`$name$` → content, `$1`…`$9` substitutions, `$$` → `$`), so the same files
  work for `__MSG_` and for `t()`.
- **Setting.** `Settings.language`: `auto` (the default, "Follow Chrome") or an available code;
  anything else normalizes to the fallback. Settings > Appearance lists it under Theme as a select
  (`w-48`): "Follow Chrome", then each available language in itself (`lang` on the option).
- **Contexts.** `startI18n(settingsStore)` loads the stored language and follows changes; the
  popup awaits it before its first render (top-level await in `popup.tsx`), so it never shows
  English first (a change heard while the stored value is read wins over that value, and the
  first render waits for it), and its root re-renders on each switch (`useLocale`, which also sets
  `<html lang>`), keeping every component's state. A component wrapped in `memo` must call
  `useLocale()` itself (`TaskRow` does). The service worker starts it at load; the notifier waits
  for `i18nReady()` before it builds a notification, since a worker woken by the end of a task may
  still be loading the file.
- **Moved in Phase 1:** the store name, summary and toolbar title, the notification texts, the
  Appearance section (Theme, its options and the new Language row) and the Detected count
  ("3 streams", the first plural). Everything else stays English until Phase 2a/2b.
- **Tests.** `tests/unit/shared/i18n.test.ts` (matching, placeholders, plurals with Russian forms,
  fallback per message, failed file, newest switch wins, start and follow the setting);
  `tests/unit/locale-files.test.ts` checks every shipped file against English: same keys, same
  placeholders (all defined, all used, no bare `$1`, no lone `$`: Chrome drops it, so a dollar
  sign is `$$`), the plural forms the language reaches with
  whole numbers (and no form it never uses), nothing empty, a description for every English
  message, store name ≤ 75 and summary ≤ 132 characters; a text much longer than English is
  reported as a test annotation, not failed. `tests/fakes/i18n.ts` installs message files for a
  test (`installLocales`, `switchLocale`, `resetLocales`).

### Translations: text saved by the background (Phase 2b)

Text made in the service worker or the engine and shown later in the popup (a task's
`statusMessage`, a subtitle file's `error`, a stream's `statusMessage`, an engine outcome's
`message`, an error sent back to the popup) is `Text = string | Note` (`shared/i18n/text.ts`).

- **Note.** `{ key, count?, args? }`: a message key with its substitutions; with `count` it is a
  plural (`key` is the base, `$1` the count, `args` from `$2`). An argument may be a note itself, so
  a sentence and what to do next are two messages joined by the language's own pattern
  (`twoSentences`, "$FIRST$ $SECOND$"; `errContentHint`, `errDiskFull` embed a hint the same way).
  `note()` and `pluralNote()` build them; the compiler checks the keys.
- **Showing.** `textOf(text)` in the language in effect, `englishOf(text)` in English; a plain
  string is shown as it is: a task saved before 1.5.0 keeps its English sentence, and text from
  the browser (an `Error` message of a failed fetch, Chrome's interrupt codes) stays untranslated.
  An unknown key shows the key. Storage and messages read text with `parseText` (strings cut at
  2000 characters; a note at most 4 levels deep with 9 arguments; anything else is dropped).
- **Errors.** `TextError` (`text-error.ts`) keeps the note in `text` and its English rendering in
  `message` (logs, tests, the English checks that match `HTTP 40x`). The error kinds users see
  extend it: `TaskFailure`, `MediaFailure`, `FfmpegError`, `RecordingRefusedError`, the segment
  errors of `retry-policy.ts`, `RequestError`. `errorText(error)` gives an error's note, else its
  message. `StreamGrabError` takes an optional `text` (`streamGrabError(note, code)` builds one);
  `serializeError` carries `text` across messages and `fromSerialized` restores it.
  `errors.ts` and `text.ts` do not import the message files: content scripts reach them through
  the messaging client.
- **Recordings.** A media failure is a problem and a next step (`twoSentences`); for a recording from
  the player `recordingFailureMessage` swaps the step by its key ("…; the downloaded segments are
  kept" → "The recording is kept", "download it again" → "press Retry to merge it again"), so no
  English text is rewritten.
- **Across contexts.** The media worker sends `SerializedFfmpegError.text` with its English
  `message`; a content script (arming a recording) throws a `StreamGrabError` with an English
  message and a `text` note, since it carries no message files. The popup shows any error through
  `describeError(error)` (`textOf(errorText(error))`); `StartDownloadsResult.failed[].message`,
  `parseDownloadFolder`'s reason and `MediaAnalysis.containerReason` are `Text` too.
- **Bundles.** The service worker, the offscreen document and the media worker carry the English
  catalog (`englishOf` builds an error's `message`); content scripts do not.
- **What stays English on purpose:** "Internal error: …" texts and the `INVALID_MESSAGE` errors of
  the message router (bug reports stay readable); technical faults of a manifest (malformed
  playlist or MPD, its limits, a variant or track no longer in it), which describe the file and
  are only useful in a bug report; preview errors (never shown); Chrome's interrupt codes, HTTP
  codes, FFmpeg's own lines and the browser's error messages inside a message; file, folder and
  codec names. Default track names ("Audio 2", "Subtitles 3") are data saved with the stream and
  stay English for now.

### Translations: Vietnamese and room for each language (Phase 3a)

- **Files.** `_locales/vi/messages.json` holds `message` and `placeholders` only (descriptions stay
  in English). A language with one plural form has only the `_other` keys. `AVAILABLE_LOCALES` is
  every language of `LOCALES` since Phase 3b.
- **The other nine (Phase 3b).** `es`, `pt_BR`, `fr`, `de`, `ru`, `id`, `ja`, `ko`, `zh_CN`, drafted
  by Claude from the English messages and their descriptions, checked by the locale-files test
  (same keys and placeholders, the plural forms of each language: `one`/`other`, Russian
  `one`/`few`/`many`/`other`, `other` alone in Indonesian, Japanese, Korean and Chinese) and by the
  overflow check below. Japanese and Chinese join two sentences with no space (`twoSentences`);
  French, German and Russian write "45,3 %". Cyrillic and CJK text uses the system font (the bundled
  font covers Latin and Vietnamese only).
- **Numbers and lists.** Sizes, decimals and lists follow the language in effect: `formatSize`
  ("5.0 MB" / "5,0 MB"), `formatDecimal`, `formatPercent` (message `percentValue`, so a language may
  write "45,3 %"), `joinNames` (message `listSeparator`: ", ", or "、" in Japanese and Chinese).
  `formatBytes` (shared) takes the decimal writer; the popup and the notifications use `formatSize`.
  A note saved by the background carries a size as `sizeArg(bytes)` (`{ size }`) and a list as
  `listArg(names)` (`{ list }`), written when the note is shown (`Intl.ListFormat`, conjunction:
  "Opus and VP9", "Opus và VP9"), never a formatted English string. Bitrates ("1.5 Mbps") and the
  Settings value of `subtitleLanguages` keep their English form.
- **Room.** Option pills (`Segmented`) sit on a grid of `minmax(max-content, 1fr)` columns with a least width
  (`min-w-48`): equal pills, each as wide as the longest label, so a longer language widens them
  instead of wrapping. Labels do not wrap.
- **Overflow check (e2e).** For each available language, the real popup (Chrome 127+) shows the
  demo page with a saved and a cancelled download; each tab is opened (Detected with every fold
  open) and the page reports any text that runs out of its box: the nearest box around each text
  (`scrollWidth` > `clientWidth`, or taller than a box that clips), skipping ellipsis, line clamps,
  scrolling boxes and screen-reader text; a button, tab or option pill whose text takes two lines;
  a select whose chosen option is wider than its room. `STREAMGRAB_SHOTS=<folder>` also saves a
  picture of every tab (and the end of a tab that scrolls) in the light and the dark theme.

### Rating tab (Phase 4)

- **Storage** (`shared/rating/rating-store.ts`, `chrome.storage.local`). Two keys with one writer
  each: `ratingDownloads`, written by the service worker, and `ratingAnswer` (`rated` or
  `dismissed`), written by the popup. A download ending while the user answers therefore cannot
  write an older state over the answer. The tab shows when the count is at least 5
  (`RATING_DOWNLOADS`) and there is no answer; nothing stores "shown". Counting stops at 5 or at
  an answer. Damaged values read as 0 and as no answer.
- **Counting.** `countingNotifier` wraps the coordinator's notifier: `completed` runs once, when a
  task turns `completed` (merged or progressive). Tasks with `recording` do not count. The count
  starts with the first download saved by 1.5.0; older tasks are not looked at.
- **Popup.** `useRating` follows the two keys, so the tab appears while the popup is open. `TabBar`
  adds it after Settings (`rate`), and the arrow keys wrap around the tabs shown. Either button
  stores the answer first, then goes to Detected and, for "Write a review", opens the store page
  with `chrome.tabs.create`: the new tab takes the focus, which closes the popup. If the answer
  comes from another window's popup while the page is open, Detected shows.
- **Room.** Tabs neither shrink nor wrap. After each render the bar is measured, and the rating
  label is hidden when the tabs overflow it (the star keeps its name in `aria-label` and
  `title`). The e2e overflow check shows the tab in every language and asks for 27 px of room
  beside the star alone, enough for a two-digit Queue count.
- **About.** "Rate StreamGrab" links to the same review page for good, above "Report a problem".

### Cancelling while the engine starts or closes (1.5.0)

- Chrome lists the offscreen document as soon as it starts to load, before its script listens, so a
  cancel sent right after a start could fail with "Receiving end does not exist" and skip the
  deletes and the pump that follow. `hasOffscreenDocument` now waits for a creation in progress.
- A document that closes between that check and the message is taken as no engine: the cancel goes
  on, and the pump after it removes what is left. Any other engine error is still reported.

## Known limitations

- **Subtitles.** fMP4 text (`wvtt`, `stpp`/TTML), CEA-608/708 captions inside the video, image and
  burned-in subtitles are not supported. A single MPEG-TS input whose PTS jumps without a
  discontinuity (FFmpeg corrects it itself) is timed by its first run. Progressive `<track>` files
  larger than 1.5 MB are not saved. `subtitleLanguages` is empty by default: nothing is ticked
  until the user ticks it or sets a language. Page subtitle files are offered with every video
  of the page (a page with several videos, or a single-page site moving from video to video,
  lists each file under each of them, until the page is reloaded), and only once the player has
  loaded them (usually when playback starts or the track is chosen). A page file in a language
  the manifest already has is not offered, even when its text differs. SRT, ASS and TTML files a
  player loads are not detected.
- **Progressive files.** Chrome's own downloads carry no Referer/Origin; the engine fallback
  needs the task's request context (lost after a browser restart until the video is played
  again), resumes with Range after a failure only when the server sends a strong ETag or Last-Modified (otherwise it starts over) and needs room for the file twice while
  Chrome saves it. Quitting Chrome normally cancels running downloads (Retry downloads again);
  resumption is Chrome's decision (server ranges and validators). Files show no resolution or
  codecs (no FFmpeg analysis). Audio-only files and Matroska/MOV are not
  listed (files fetched by script: see "Files loaded by script"); each candidate costs one 64 KiB request, so single-use links fail inspection; a server
  sending a decoy of exactly the detected size is not noticed; two links to the same file are listed
  twice when the server does not say its size.

- Merging is stream copy only: no re-encoding, so a forced MP4 of codecs MP4 cannot hold fails
  (after the download, keeping the data; since 0.6.0 the Queue offers
  Save as MKV, which merges the stored segments again). `auto` never has this problem.
- The pre-merge analysis reads where each track starts; the merge reads every packet, and the
  check after it only counts streams and compares the duration (it fails below half the expected
  length). Error pages sent with 200 instead of segments are refused while downloading
  (Phase 10); damaged media data inside a segment is not detected.
- Discontinuities are joined in time order by the concat demuxer; a codec or resolution change
  between runs is copied as is (MP4 and Matroska accept it, some players handle it badly).
  Recordings from the player meet it whenever the player changes quality, whether from the
  connection speed or the player's size: the file keeps one sample description (the first size) while the later
  frames carry their own (seen 2026-12-03 on Vimeo, AV1 1920×1080 then 1280×720: VLC draws the
  smaller frames in a corner of the first size). Kept as one file, not re-encoded (AV1 and the
  single-threaded FFmpeg rule that out) and not split; the popup warns instead (user, 2026-12-03).
  Packed-audio tracks (HLS `.aac` segments) carry their timestamps in ID3 tags that FFmpeg's
  demuxer ignores, so such a track starts at 0 and may be off by the video's start offset.
- MP4 files have their index at the end (no faststart): players that stream from a network
  need the whole file first; local playback is unaffected. The OPFS output could move it (it
  reads back fine); not done.
- **Memory while merging and saving a large video.** Since 0.4.0 the merged file is written to
  OPFS, on disk, and Chrome's memory hardly grows. Only when OPFS cannot be used does the output
  stream into Blob parts as before: Chrome keeps Blob data in its own (browser process) memory up
  to a limit that depends on the machine's RAM (on desktops about 1–2 GB) and pages the rest to
  disk, so such a merge raises Chrome's memory use by up to that much until the task is completed
  (blob URL revoked, FFmpeg worker ended after 10 s idle, offscreen document closed).
- FFmpeg's heap is 2 GiB, but the merge does not depend on it: outputs go to a file on disk (or
  stream into Blob parts). The disk needs room for the stored segments, the merged file while
  saving, and the saved copy at once, about three times the video's size at the peak (checked
  before merging). A 1.5 GB merge takes about 5 s in Chromium on a fast machine; slower disks
  and CPUs scale it.
- Saving uses the Downloads folder (Chrome's setting) or a subfolder of it (Settings, 0.4.0);
  a folder elsewhere cannot be chosen, and "Ask where to save each file" may still show a
  dialog. The subfolder is read when Chrome starts saving, so a change applies to saves that
  start afterwards.
- **Live streams** are not listed at all (0.4.0) until live download exists; a broken VOD
  playlist without `#EXT-X-ENDLIST` looks live and is hidden too. There is no "Open file" button: it needs the `downloads.open` permission.
- The merged file lives in the offscreen document until Chrome has saved it: a browser restart in
  that window means merging again (from the stored segments).
- The core is FFmpeg 5.1 from `@ffmpeg/core` 0.12.10, single-threaded, without SIMD; the
  project's last release dates from 2025. It is licensed GPL-2.0-or-later (it includes x264 and
  other GPL libraries): distributing the extension with it brings GPL obligations for the
  package, which is why StreamGrab itself is licensed GPL-3.0-or-later (compatible with both
  FFmpeg's GPL-2.0-or-later and the Apache-2.0 manifest parsers). It adds 32 MB to the extension.
- The end-to-end tests run the installed extension in Chrome for Testing, headless, against the
  local fixture site: notifications are not inspected, the Settings tab is checked by hand
  except its subfolder field (0.4.0; the Detected tab by component tests), and real sites are
  not part of any automated test.
- Size estimates are lower bounds (`+`) while a track has no samples: the audio tracks start
  after the video track, so for most of a download with separate audio its size is not
  included. Audio is usually a few percent of a video, but for low-bitrate video it can be a
  large share (about 40 % in the fixture site's demo). The download order is unchanged from 0.1.0.
- Estimates describe the downloaded data; the merged file is usually smaller (MPEG-TS overhead
  is dropped by the remux). The Completed tab shows the saved file's real size.
- A stall is noticed 8 s after the last report; a retry waiting in backoff shows as *Stalled*.
- Tasks downloaded before Phase 8 have no track layout: their processing fails asking for Retry,
  which reuses all their segments and then merges them.
- Orphaned data (a cancel cleanup that exceeded 15 s, a task removed while the engine was gone)
  is deleted when the service worker starts or the engine closes, not immediately.
- The disk-space check stops a download while 256 MiB are free; it does not estimate a
  download's size before starting (manifest bandwidths are peaks, too imprecise to refuse a
  download on). A download larger than the free space fails when it reaches the reserve, with
  its segments kept, and queued tasks that start meanwhile fail at their pre-check (one press of
  "Retry all failed" re-queues them). `navigator.storage.estimate()` counts the whole extension
  origin, and other programs can fill the disk between two checks; writes that fail then get the
  same disk-space message.
- A segment counts as complete by its marker and its part count, not by a checksum of its bytes.
  A Blob file damaged on disk would only show when merging. Chrome's IndexedDB uses relaxed
  durability: an OS crash can lose the last writes; resume verification then simply fetches the
  affected segments again.
- A failed task keeps its segments until it is retried or removed. Queuing the same video again
  as a new task (instead of Retry) downloads it from scratch; tasks do not share data.
- Streams whose segment list differs per request (server-side ad insertion) cannot resume: the
  plan signature differs on every run, so each run starts over (and a refresh mid-run fails
  with "The video changed on the server").
- After a browser restart the request context is gone by design. A site that needs the page's
  Referer fails with the restart message until the video is played again (in any tab) and the
  task retried; recovery is automatic only when a tab already lists the video when the task
  starts.
- Two tasks with different Referer/Origin contexts for the same host take turns: DNR rules are
  per host, so the second waits until the first ends. Tasks with the same context, or without
  one, run in parallel.
- Encrypted segments (AES-128) are held in memory whole while decrypted (max 256 MiB each);
  plain segments are streamed in 8 MiB parts.
- Selections and edited options live only while the popup is open (Chrome destroys the popup
  when it loses focus); queued tasks themselves are persistent.
- The file name typed by the user is cleaned by the service worker; the popup shows the
  cleaned name only afterwards, in the Queue tab.
- DASH details not handled: multiple Periods are joined only when their Representation ids
  match (a Period with new ids yields separate variants); per-Period changes of available
  representations, `Location` redirects of dynamic MPDs, XLink-resolved remote Periods, content
  steering and DVB fonts/events are ignored; SegmentBase files are split into fixed 16 MiB
  ranges rather than along their `sidx`; fMP4 subtitle adaptation sets are ignored (see Subtitles); for each audio
  adaptation set only its best bitrate is offered.
- The service-worker module graph is ~175 KB, mostly the manifest parsers and the XML parser
  `@xmldom/xmldom` needed by mpd-parser (no DOMParser exists in service workers). Rollup names
  that shared chunk after one of its modules (`chunks/engine-messages.js`).
- HLS details not handled yet: an `EXT-X-MAP` encrypted with AES-128 is not decrypted (rare;
  CMAF content uses SAMPLE-AES/cbcs); alternative
  video renditions (`TYPE=VIDEO`, multi-angle) are ignored; Low-Latency HLS partial segments are
  ignored in favour of full segments; the duration shown for a multivariant playlist comes from
  its first variant.
- SAMPLE-AES streams (identity key) are refused when queuing: their samples are encrypted inside
  the container. FFmpeg 5.1 can decrypt SAMPLE-AES only in its own HLS demuxer, which reads from
  the network, not from stored segments; supporting them is not planned.
- `chrome.runtime.reload()` of an extension that Puppeteer loaded is not tested: Chrome for
  Testing blocks the reloaded extension's pages in that setup. A real browser restart is tested
  instead (same effect on the engine and session storage).
- Manifests fetched by a page's own service worker reach the network with tabId −1 and are not
  attributed to a tab, so they are missed.
- Players that add `Authorization` or other custom headers to manifest requests are not
  replayed (by design: credentials are not captured). Such streams show HTTP 401/403.
- Single-use manifest URLs fail inspection because the extension requests them a second time.
- Two different videos whose URLs differ only in a token-like query parameter (e.g. `token=`)
  are merged into one entry.
- Single-page sites (1.2.1): a site that opens another page with `history.replaceState` keeps
  one list for both. A click inside a player's frame is not seen by the top frame, so for a
  `push` it caused, a video loaded between the click and the URL change stays with the page
  before. A player that keeps playing across page changes (a mini-player) leaves the list of
  each new page when its manifest is not requested again (MSE players show only `blob:` URLs).
  A page subtitle file's cue-offset checks stop at a page change and do not start again when the
  page comes back. Pages changed before the content script was injected (after install or
  update) are not seen until the tab is reloaded.
- When a frame has several `<video>` elements, script-loaded streams get the page title, not a
  per-element title (MSE players expose only `blob:` URLs, so the element cannot be matched).
- After install or update, tabs that were already open get the content script only after a
  reload. Network detection does not depend on it.
