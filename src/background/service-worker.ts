/**
 * Service-worker entry point.
 *
 * MV3 rules this file follows:
 *  - Every event listener is registered synchronously on the first turn of the
 *    event loop. Chrome only re-dispatches events that woke a suspended worker
 *    to listeners registered at that point.
 *  - No state lives only in module globals: the worker can be terminated at any
 *    time, so anything that must survive goes to chrome.storage (settings,
 *    detections, task metadata) or IndexedDB (segment data).
 *  - Long-running work (downloads) runs in the offscreen document; this worker
 *    coordinates and is restarted by Chrome whenever a message arrives.
 */
import type { FileRef } from '@/core/detection/video-files';
import { DownloadCoordinator } from '@/core/download/download-coordinator';
import { IndexedDbSegmentStorage } from '@/core/download/download-storage';
import { TaskService } from '@/core/download/task-service';
import { TaskStore } from '@/core/download/task-store';
import { OpfsOutputFiles } from '@/core/media/output-files';
import { PARTIAL_DIRECTORY } from '@/core/download/partial-files';
import { hasUnfinishedDownload } from '@/core/detection/eviction';
import { splitList } from '@/core/detection/feed';
import { listedStreams } from '@/core/detection/junk-filter';
import { printOf, type DownloadTask } from '@/core/models/download-task';
import { findWatchedStream } from '@/core/preview/watched-stream';
import { BackgroundPreviews, parseBackgroundTabRecord } from '@/core/preview/background-previews';
import { RECORDING_PORT_PREFIX } from '@/core/recording/recording-protocol';
import { listRecordableVideos, VideoFrames } from '@/core/recording/recordable-videos';
import { rearmRecordingPage, startRecording, type RecordingArmDeps } from '@/core/recording/recording-arm';
import { pictureFromResponse } from '@/core/preview/picture';
import { PlayedFrames } from '@/core/preview/played-frames';
import type { StreamName } from '@/core/preview/post-names';
import { IndexedDbPreviewCache } from '@/core/preview/preview-cache';
import { RecordingPictures } from '@/core/preview/recording-pictures';
import { sendToContent, sendToDocument, sendToOffscreen } from '@/shared/messaging/client';
import { parseFrameMetadata, type PlayerFrameRequest } from '@/shared/types/page-metadata';
import { pageKey } from '@/shared/types/page-change';
import { createLimiter } from '@/shared/utils/concurrency';
import { dedupeKey } from '@/shared/utils/url';
import { startI18n } from '@/shared/i18n/i18n';
import { getRatingStore } from '@/shared/rating/rating-store';
import { getSettingsStore } from '@/shared/settings/settings-store';
import { errorMessage } from '@/shared/utils/errors';
import { createLogger } from '@/shared/utils/logger';
import { startDetectionService } from './detection-service';
import { offscreenEngine } from './engine-channel';
import { chromeFileSaver } from './file-saver';
import { registerMessageRouter } from './message-router';
import { chromeNotifier, countingNotifier, openSavedFile, taskIdOfNotification } from './notifier';
import { ensureOffscreenDocumentForPreview, holdOffscreenDocument, onOffscreenReleased } from './offscreen-host';
import { PreviewHost } from './preview-host';

const log = createLogger('background');
const startedAt = Date.now();

// A promise nobody awaited failed: log it (redacted) instead of losing it.
self.addEventListener('unhandledrejection', (event) => {
  log.error('Unhandled error', { error: errorMessage(event.reason) });
});

const detection = startDetectionService({
  // Called after startup, once a tab's list is saved: `background` exists by then.
  onListChanged: (tabId, listed) => {
    background.listChanged(tabId, listed);
    played.listChanged(tabId);
  },
  onRemoved: (streamIds) => {
    previews.forget(streamIds);
  },
  keptStreams: async (tabId) => {
    const [watched, stored] = await Promise.all([
      findWatchedStream(tabId, { videos: tabVideos, frames: framesWithVideo, metadata: frameMetadata }).catch(() => undefined),
      taskStore.list(),
    ]);
    return (stream) => stream.id === watched || hasUnfinishedDownload(stream, stored);
  },
});
const taskStore = new TaskStore(chrome.storage.local, chrome.storage.session);
const getStream = (tabId: number, streamId: string) => detection.manager.getStream(tabId, streamId);
/** The same video in any open tab (tab IDs change after a browser restart; stream IDs do not). */
const findStreams = async (streamId: string, file?: FileRef) => {
  const tabs = await chrome.tabs.query({});
  return detection.manager.findStreams(
    streamId,
    tabs.flatMap((tab) => (tab.id === undefined ? [] : [tab.id])),
    file,
  );
};
const tasks = new TaskService({
  store: taskStore,
  getStream,
  soundChecked: (tabId, streamId) => detection.manager.soundChecked(tabId, streamId),
  protocols: detection.protocols,
  getSettings: () => getSettingsStore().load(),
});
/** Arming a recording's page (1.3.0): the mark in its frame, then the tab reloads. */
const recordingArm: RecordingArmDeps = {
  tabUrl: async (tabId) => (await chrome.tabs.get(tabId).catch(() => undefined))?.url,
  sendMark: async (tabId, frameId, request) => {
    await sendToContent(tabId, frameId, 'content/armRecording', request);
  },
  reload: (tabId) => chrome.tabs.reload(tabId),
};
const downloads = new DownloadCoordinator({
  armRecording: (task) => rearmRecordingPage(task, recordingArm),
  store: taskStore,
  storage: new IndexedDbSegmentStorage(),
  engine: offscreenEngine,
  acquireContext: (url, context) => detection.rules.acquire(url, context),
  getSettings: () => getSettingsStore().load(),
  getStream,
  findStreams,
  readPageAgain: (task) => readTaskPage(task),
  files: chromeFileSaver,
  // The service worker can list and delete OPFS files (not write them): orphaned merged files.
  mergeFiles: new OpfsOutputFiles(),
  // ...and progressive files the engine kept on disk for the next run (0.6.0).
  partialFiles: new OpfsOutputFiles(undefined, PARTIAL_DIRECTORY),
  notifier: countingNotifier(chromeNotifier, () => getRatingStore().countDownload()),
  logger: log,
});

/** Longest the service worker waits for a frame's content script while making a preview (ms). */
const CONTENT_TIMEOUT_MS = 2000;
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('The page did not answer'));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

const previewCache = new IndexedDbPreviewCache();
const frameMetadata = async (tabId: number, frameId: number) => {
  try {
    return parseFrameMetadata(await withTimeout(sendToContent(tabId, frameId, 'content/getMetadata'), CONTENT_TIMEOUT_MS));
  } catch {
    return null;
  }
};
// A page stuck in a loop (or paused in DevTools) never answers: it must not hold a preview slot.
const playerFrame = (tabId: number, frameId: number, request: PlayerFrameRequest) =>
  withTimeout(sendToContent(tabId, frameId, 'content/getPlayerFrame', request), CONTENT_TIMEOUT_MS);
const nameStreams = async (tabId: number, names: readonly StreamName[]) => {
  for (const { streamId, title, guess } of names) await detection.manager.nameStream(tabId, streamId, title, guess);
};
const tabVideos = async (tabId: number) => {
  const { hideJunk } = await getSettingsStore().load();
  // First: a check that ends before the list is read is then only waited for once more.
  const checking = await detection.manager.isCheckingFiles(tabId);
  const streams = await detection.manager.getStreams(tabId);
  const listed = listedStreams(streams, hideJunk);
  return { listed, hidden: streams.filter((stream) => !listed.includes(stream)), checking };
};
/** For the popup's pictures: a player may show a file still being checked, which a short wait makes known. */
const checkedVideos = async (tabId: number) => {
  await withTimeout(detection.manager.filesChecked(tabId), CONTENT_TIMEOUT_MS).catch(() => undefined);
  return tabVideos(tabId);
};

// Pictures made before the popup opens (1.2.4): posters and page pictures of listed videos, one at a time.
const backgroundKey = (tabId: number) => `backgroundPictures:${tabId}`;
const background: BackgroundPreviews = new BackgroundPreviews({
  cache: previewCache,
  // What each tab had, for its life: a restarted worker does not ask for the same pictures again.
  store: {
    load: async (tabId) => parseBackgroundTabRecord((await chrome.storage.session.get(backgroundKey(tabId)))[backgroundKey(tabId)]),
    save: (tabId, record) => chrome.storage.session.set({ [backgroundKey(tabId)]: record }),
    remove: (tabId) => chrome.storage.session.remove(backgroundKey(tabId)),
  },
  listedStream: async (tabId, streamId) => {
    const stream = await getStream(tabId, streamId).catch(() => undefined);
    if (!stream) return undefined;
    return listedStreams([stream], (await getSettingsStore().load()).hideJunk)[0];
  },
  frameMetadata,
  videos: checkedVideos,
  tabState: async (tabId) => {
    try {
      return (await chrome.tabs.get(tabId)).status === 'complete' ? 'loaded' : 'loading';
    } catch {
      return 'gone';
    }
  },
  busy: (streamId) => previews.isMaking(streamId),
  ruleApplies: (url, own) => detection.rules.appliesTo(url, own),
  picture: async (url, signal) => {
    // No cookies, no Referer, behind the page's own requests. `no-store`: an answer refused for want of
    // a Referer must not be what the popup's own request (with the Referer) reads from the cache.
    // `manual`: a redirect to another host is not checked for header rules: it is left to the popup.
    const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', priority: 'low', cache: 'no-store', redirect: 'manual', signal });
    if (response.type === 'opaqueredirect') throw new Error('Redirected');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return pictureFromResponse(response);
  },
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  logger: log,
});
// Frames of videos as they played (1.2.4), sent by the content scripts: kept as the previews of their streams.
const played: PlayedFrames = new PlayedFrames({
  cache: previewCache,
  videos: async (tabId) => ({
    ...(await tabVideos(tabId)),
    listStartedAt: await detection.manager.listStartedAt(tabId),
  }),
  filesChecked: (tabId) => detection.manager.filesChecked(tabId),
  named: nameStreams,
  now: () => Date.now(),
  logger: log,
});
chrome.tabs.onRemoved.addListener((tabId) => {
  background.dropTab(tabId);
  played.dropTab(tabId);
  void videoFrames.drop(tabId);
});

// Pictures of recordings (1.3.1): what the recorded player shows once it sends media, kept under the task's stream id.
const recordingPictures = new RecordingPictures({
  cache: previewCache,
  task: async (taskId) => (await taskStore.list()).find((task) => task.id === taskId),
  playerFrame: (tabId, { frameId, documentId }, request) =>
    documentId === undefined
      ? playerFrame(tabId, frameId, request)
      : withTimeout(sendToDocument(tabId, documentId, 'content/getPlayerFrame', request), CONTENT_TIMEOUT_MS),
  stored: async (taskId, at) => {
    await taskStore.update(taskId, (task) =>
      task.recording === undefined || task.recording.previewAt !== undefined ? task : { ...task, recording: { ...task.recording, previewAt: at } },
    );
  },
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  logger: log,
});

// Frames that showed a video, per tab (1.3.0): the candidates of "Record this video" besides the top frame.
const videoFramesKey = (tabId: number) => `videoFrames:${tabId}`;
const videoFrames = new VideoFrames({
  load: async (tabId) => {
    const raw: unknown = (await chrome.storage.session.get(videoFramesKey(tabId)))[videoFramesKey(tabId)];
    return Array.isArray(raw) ? raw.filter((id): id is number => Number.isSafeInteger(id) && id > 0) : [];
  },
  save: (tabId, frames) => chrome.storage.session.set({ [videoFramesKey(tabId)]: [...frames] }),
  remove: (tabId) => chrome.storage.session.remove(videoFramesKey(tabId)),
});

// Previews (1.2.0): asked by the open popup over a port, made by the content script or the offscreen document.
const previews: PreviewHost = new PreviewHost({
  cache: previewCache,
  // Cheap sources (player frame, poster, page picture) never wait behind frames made from the video (1.2.4).
  lanes: { cheap: createLimiter(4), heavy: createLimiter(2) },
  findStream: async (streamId, tabId) =>
    (tabId === undefined ? undefined : await getStream(tabId, streamId).catch(() => undefined)) ?? (await findStreams(streamId))[0],
  frameMetadata,
  videos: checkedVideos,
  playerFrame,
  acquireContext: (url, context) => detection.rules.acquire(url, context),
  holdOffscreen: holdOffscreenDocument,
  ensureOffscreen: async () => {
    // A document created before the coordinator's startup checks would read as "the engine survived".
    await startup;
    await ensureOffscreenDocumentForPreview();
  },
  sendMake: (previewId, job) => sendToOffscreen('preview/make', { previewId, job }),
  sendCancel: async (previewIds) => {
    await sendToOffscreen('preview/cancel', { previewIds });
  },
  backgroundPending: (streamId) => background.pending(streamId),
  keptStreamIds: async () => new Set((await taskStore.list()).map((task) => task.source.streamId)),
  extensionOrigin: chrome.runtime.getURL(''),
  now: () => Date.now(),
  logger: log,
});
chrome.runtime.onConnect.addListener((port) => {
  // A recording's port is the offscreen engine's (1.3.0): left alone. Never disconnect it here: an explicit
  // disconnect by any receiver closes the whole channel, the bridge's end included (checked in Chrome, e2e).
  // This end closing on its own (the worker suspended) leaves the engine's end open.
  if (port.name.startsWith(RECORDING_PORT_PREFIX)) return;
  previews.connect(port);
});
// The last preview let the offscreen document go: close it if no download or merge needs it.
onOffscreenReleased(() => {
  void downloads.pump();
});

/** Frames of a tab that may hold its player, besides the top frame. */
const framesWithVideo = async (tabId: number) => [
  ...new Set([...(await videoFrames.list(tabId)), ...(await detection.manager.getStreams(tabId)).map((stream) => stream.frameId)]),
];

/** Asks the tab's frames what their pages keep beside the videos on the screen (1.6.1). */
async function readPage(tabId: number): Promise<void> {
  const frames = new Set([0, ...(await framesWithVideo(tabId))]);
  // A frame that does not answer (gone, or its page stuck in a loop) says nothing.
  await Promise.allSettled([...frames].map((frameId) => withTimeout(sendToContent(tabId, frameId, 'content/readPageFiles'), CONTENT_TIMEOUT_MS)));
}

/** Tabs that may show a download's page, asked again when its links expired; and for how long (ms). */
const MAX_RENEWING_TABS = 3;
const RENEW_TIMEOUT_MS = 25_000;

/** Reads a download's page again (1.6.1): its own tab while that still lists the video, and tabs at its address. */
async function readTaskPage(task: DownloadTask): Promise<void> {
  const { tabId: own, streamId, pageUrl, manifestUrl } = task.source;
  const page = pageUrl === undefined ? undefined : pageKey(pageUrl);
  const stillThere = (await getStream(own, streamId).catch(() => undefined)) !== undefined;
  const tabs = (await chrome.tabs.query({})).flatMap(({ id, url }) =>
    id !== undefined && ((stillThere && id === own) || (page !== undefined && url !== undefined && pageKey(url) === page)) ? [id] : [],
  );
  const file: FileRef = { key: dedupeKey(manifestUrl), print: printOf(task) };
  await withTimeout(
    Promise.allSettled(
      tabs.slice(0, MAX_RENEWING_TABS).map(async (tabId) => {
        await readPage(tabId);
        await detection.manager.renewPageFiles(tabId, streamId, file, task.selection.durationSec);
      }),
    ),
    RENEW_TIMEOUT_MS,
  );
}

registerMessageRouter({
  startedAt,
  detection,
  tasks,
  downloads,
  previews,
  played,
  recordingPictures,
  recordableVideos: (tabId) =>
    listRecordableVideos(tabId, { frames: framesWithVideo, metadata: frameMetadata }),
  watchedStream: async (tabId) => {
    const find = () => findWatchedStream(tabId, { videos: tabVideos, frames: framesWithVideo, metadata: frameMetadata, named: nameStreams });
    const checking = await detection.manager.isCheckingFiles(tabId);
    const streamId = await find();
    // No name is given while files are being checked, and the popup does not ask again once it has its answer.
    if (checking) void detection.manager.filesChecked(tabId).then(find).catch(() => undefined);
    return streamId;
  },
  readPage: async (tabId) => {
    await readPage(tabId);
    // The files it names, for the rows the popup shows (1.6.1): the video being watched, then the others.
    const [{ listed }, watched] = await Promise.all([tabVideos(tabId), findWatchedStream(tabId, { videos: tabVideos, frames: framesWithVideo, metadata: frameMetadata }).catch(() => undefined)]);
    const { open } = splitList(listed, watched);
    await detection.manager.readPageFiles(tabId, open.map((stream) => stream.id), watched ?? (open.length === 1 ? open[0]?.id : undefined));
  },
  noteVideoFrame: (tabId, frameId) => {
    void videoFrames.note(tabId, frameId).catch(() => undefined);
  },
  startRecording: (payload) =>
    // One start at a time with Retries (1.4.0): the tab's check and its page's mark see the one before.
    downloads.startingRecordings(() => startRecording(payload, {
      ...recordingArm,
      tab: (tabId) => chrome.tabs.get(tabId).catch(() => undefined),
      record: (request) => tasks.record(request),
      task: async (taskId) => (await taskStore.list()).find((task) => task.id === taskId),
      remove: (taskIds) => tasks.remove(taskIds),
      cancel: (taskIds) => downloads.cancel(taskIds),
      start: () => downloads.pump(),
    })),
});

// Chrome finished (or gave up) saving a merged file: complete the task. Also wakes a suspended worker.
chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  if (state === 'complete' || state === 'interrupted') {
    downloads.handleFileChange(delta.id).catch((error: unknown) => {
      log.warn('Could not finish a saved file', { error: errorMessage(error) });
    });
  }
});

// A click on "Video saved" shows the file in its folder.
chrome.notifications.onClicked.addListener((notificationId) => {
  const taskId = taskIdOfNotification(notificationId);
  if (taskId === undefined) return;
  void chrome.notifications.clear(notificationId);
  taskStore
    .list()
    .then((list) => {
      const task = list.find((candidate) => candidate.id === taskId && candidate.status === 'completed');
      return task && openSavedFile(task);
    })
    .catch(() => undefined);
});

// Notifications speak the Language setting (1.5.0), loaded now and followed when it changes.
void startI18n(getSettingsStore());

// A change of "simultaneous downloads" may let queued tasks start.
getSettingsStore().subscribe(() => {
  void downloads.pump();
});

// Resume: tasks that were downloading when the worker (or the browser) stopped are handed to the engine
// again and continue from their stored segments; data no task needs any more is deleted.
const startup = downloads.onStartup().catch((error: unknown) => {
  log.error('Could not resume downloads', { error: errorMessage(error) });
});

chrome.runtime.onInstalled.addListener((details) => {
  getSettingsStore()
    .initialize()
    .then(
      () => {
        log.info('Extension installed or updated', { reason: details.reason });
      },
      (error: unknown) => {
        log.error('Could not initialise settings', { error });
      },
    );
});

log.debug('Service worker started');
