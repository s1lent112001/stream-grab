# StreamGrab privacy policy

Last updated: 25 December 2026 (StreamGrab 1.6.2)

StreamGrab is a browser extension that saves the videos a web page plays. It runs entirely in
your browser. It has no server, no account and no analytics, and **it does not collect, sell or
share any data about you**.

## What StreamGrab reads

- **Network requests of the pages you visit.** StreamGrab looks at the address (URL), status,
  `Content-Type` and `Content-Length` of the requests your tabs make, to recognise video
  manifests (HLS `.m3u8`, DASH `.mpd`), video files (MP4, WebM) and subtitle files (WebVTT), and
  keeps the `Referer` and `Origin` of those media requests. It does not read the content of
  other requests or form data, and it does not keep or use cookies or any other header. Requests a
  page's script gave up before they were answered are kept in memory for about a minute, to find the
  sound file of a video whose picture was loaded.
- **The page itself, through a content script.** On every http(s) page it reads the page title
  and the page's title metadata (social and structured-data tags), the `<video>`, `<source>` and
  `<track>` elements with their labels, size and duration, the author's name and the caption shown
  with a video, and the subtitle cues a player holds,
  so a video can be listed with a useful name and the right subtitles. It notices when a page
  loads and when it moves to another address without loading a new page (Back, Forward, a site
  that changes pages itself), and when you last clicked or pressed a key there, only to tell
  which videos belong to which page. It does not read what you type or click, and it never runs code from the page.
- **The page's own data beside a playing video.** Many pages keep the links to the other
  qualities and the sound of a video in the data of the page elements around the player. When a video
  plays, and when you open the popup, a script that runs in the page's own context looks through that
  data, only around the video and only for links to media files, with their size, quality and length.
  It changes nothing in the page. The extension keeps only links that belong to a video the page really loaded, on
  the servers of that video; everything else is thrown away. They are kept with the tab's
  detected videos. When you open the popup, or retry a download whose link has expired, the extension asks those servers for the
  first bytes of the files, to check that they are the video before listing them. Your cookies go along
  only when the server is of the same site as the page, and an answer that sends on to another address is not followed.
- **A recorder script in the page, only when you press Record.** Two more content scripts are
  declared in the manifest: one runs in the page's own context and one relays to the extension.
  Apart from reading the data described above, they do nothing until you press "Record from the page" for a video: that
  writes a one-time mark (which video, optional times) in the page's `sessionStorage` and
  reloads the page. For that one load the script wraps the page's media buffers
  (`MediaSource`, `SourceBuffer`) and passes the video data the player receives to the
  extension, which saves it as a file on your computer. The mark is removed once used, so the
  next load of the page is untouched. The page can see the wrapped functions while recording.

YouTube sites are excluded: StreamGrab does not run on them and does not detect or download their
videos.

## What StreamGrab stores, and where

Everything stays on your computer, in the extension's own storage in your Chrome profile:

- the videos detected in each open tab, with the links to their files and, for a video file, its size and a
  checksum of its first bytes, so one file under two links is listed once (cleared when the tab closes or the
  browser restarts),
- your download tasks and the downloaded parts of each video, until the video is saved or you
  remove the task (a recording keeps the data the player received the same way, until it is
  saved or removed),
- the list of saved videos shown in the Completed tab (title, the page and the video's address,
  quality, size, and where and when the file was saved), until you remove it,
- small preview pictures of detected videos (about 100 pixels wide, kept for the videos of your
  tasks and the most recent ones),
- your settings,
- a count of your first five saved downloads, and whether you answered the request to rate
  StreamGrab, so that it is made only once.

Saved videos go to your Downloads folder through Chrome's own downloads. Removing the extension
deletes everything it stored; the saved video files stay where Chrome saved them.

## What StreamGrab sends, and to whom

StreamGrab only connects to the sites a page itself loads video from: to read a detected video's
manifest, small parts of a video file (its start, sometimes its end; also of the files the
page's player loads itself) or a subtitle file, so the video can be listed, a
picture the page gives for a video or a small part of the video to draw its preview (opening
the popup may do this), and to download the videos you pick. These requests carry the
browser's own cookies for that site, as the page's player does, and the page's Referer and Origin
when the site needs them, so the site serves them as it does to its own player (a video is
checked first without the page's Referer and Origin, and again with them only if the site refuses). One exception: so that previews show as soon as you open the popup, once
a page has loaded StreamGrab may fetch the poster or picture the page gives for a few of its
videos (at most about ten a page, one at a time) before you open the popup; these requests go
to the address the page names, without cookies, and without Referer or Origin unless StreamGrab
is checking that same page's videos on that server at the moment (then they carry that page's
address, as the page's own request does). Nothing about you or your browsing is sent to the developer or to any
third party.

The links in the popup (source code, Report a problem, What's new, Ko-fi) open in a new tab only
when you click them. Donating is voluntary and unlocks nothing.

## Permissions

Each permission the extension asks for, and why:

| Permission | Why |
|---|---|
| `webRequest` | Sees the URL, status, Content-Type and Content-Length of a tab's requests to recognise video manifests, video files and subtitles, and keeps the Referer and Origin of those media requests. Read only: requests are never blocked or changed. |
| `declarativeNetRequestWithHostAccess` | Adds the page's Referer and Origin to the extension's own requests for a video, since many video servers refuse requests without them. Requests of web pages are never changed. |
| `storage` | Keeps your settings, the videos detected in each tab and the download tasks. |
| `unlimitedStorage` | Keeps downloaded segments until they are merged; a long video can be several gigabytes. |
| `offscreen` | Runs the download engine and FFmpeg (WebAssembly) in an offscreen document, and draws small video previews. |
| `downloads` | Saves the finished video and its subtitles to your Downloads folder, shows them there, and looks up its own downloads to tell whether a saved file is still there. |
| `notifications` | Tells you when a video is saved or a download fails, and where a saved file is when Chrome no longer knows the download. |
| Host access to `http://*/*` and `https://*/*` | Any site can play a video: the extension must see a page's media requests and fetch the video from the site that hosts it. |
| Content script on http(s) pages | Reads the page title, the page's video, source and track elements, and the author and caption shown with a video, so detected videos get a name, a duration and the right subtitles, and notices when the page moves to another address without loading, so each page lists its own videos. It never runs page code and is not injected on YouTube. |
| Recorder content scripts (no extra permission) | Declared in the manifest like the content script above, so they need only the host access already listed. They read the media links the page keeps beside a playing video, and change nothing in the page until you press Record; then they pass the video data of that one page load to the extension. Not injected on YouTube; DRM-protected videos are refused. |

## Children

StreamGrab is a general-purpose tool and does not knowingly collect information from anyone,
including children.

## Changes

If this policy changes, the new version is published at this address with a new date, and the
change is noted in the [changelog](../CHANGELOG.md). A change that sends data anywhere would be
announced before it ships.

## Contact

Questions or concerns: open an issue at
[github.com/s1lent112001/stream-grab/issues](https://github.com/s1lent112001/stream-grab/issues).
