import type { DownloadCoordinator } from '@/core/download/download-coordinator';
import { parseEngineReport, parseMediaReport, parseSaveRequest, parseTaskIds } from '@/core/download/engine-messages';
import { parseDownloadRequests, type TaskService } from '@/core/download/task-service';
import { OFFSCREEN_DOCUMENT_PATH } from '@/shared/constants';
import { createMessageRouter, type MessageSender } from '@/shared/messaging/router';
import { parsePageChange, parsePlayerStart } from '@/shared/types/page-change';
import { parsePageFilesReport } from '@/shared/types/page-files';
import { parseDomSources, parsePlayedFrame } from '@/shared/types/page-metadata';
import { StreamGrabError } from '@/shared/utils/errors';
import { isRecord } from '@/shared/utils/guards';
import type { RecordableVideo } from '@/core/recording/recordable-videos';
import type { PlayedFrames } from '@/core/preview/played-frames';
import type { RecordingPictures } from '@/core/preview/recording-pictures';
import type { DetectionService } from './detection-service';
import type { PreviewHost } from './preview-host';

export interface BackgroundContext {
  /** Epoch ms when this service-worker instance started. */
  startedAt: number;
  detection: DetectionService;
  tasks: TaskService;
  downloads: DownloadCoordinator;
  previews: PreviewHost;
  played: PlayedFrames;
  /** Pictures of recordings (1.3.1): told of each engine report. */
  recordingPictures: RecordingPictures;
  /** "Record this video" (1.3.0): creates the task, arms its page and reloads the tab. */
  startRecording(payload: unknown): Promise<{ taskId: string; baseName: string }>;
  /** The videos of a tab the popup offers to record (1.3.0). */
  recordableVideos(tabId: number): Promise<RecordableVideo[]>;
  /** The listed video of a tab being watched (1.6.0), when it is known for sure. */
  watchedStream(tabId: number): Promise<string | undefined>;
  /** Asks the tab's frames what their pages keep beside their videos (1.6.1). */
  readPage(tabId: number): Promise<void>;
  /** A frame of a tab showed a video or played: a candidate for "Record this video". */
  noteVideoFrame(tabId: number, frameId: number): void;
}

/** True for messages from extension pages (popup, offscreen document), false for content scripts. */
function isExtensionPage(sender: MessageSender): boolean {
  return sender.url?.startsWith(chrome.runtime.getURL('')) === true;
}

function requireExtensionPage(sender: MessageSender): void {
  if (!isExtensionPage(sender)) throw new StreamGrabError('Only extension pages may send this message', 'INVALID_MESSAGE');
}

/** Engine messages come only from the offscreen document. */
function requireEngine(sender: MessageSender): void {
  if (sender.url?.split('#')[0] !== chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)) {
    throw new StreamGrabError('Only the download engine may send this message', 'INVALID_MESSAGE');
  }
}

function tabIdOf(payload: unknown): number {
  const tabId = isRecord(payload) ? payload['tabId'] : undefined;
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) {
    throw new StreamGrabError('Invalid tabId', 'INVALID_MESSAGE');
  }
  return tabId;
}

function stringField(payload: unknown, key: string, max = 4096): string {
  const value = isRecord(payload) ? payload[key] : undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new StreamGrabError(`Invalid ${key}`, 'INVALID_MESSAGE');
  }
  return value;
}

/**
 * Registers the service worker's request handlers. Must be called synchronously
 * at service-worker startup so Chrome can wake the worker for queued messages.
 * Payloads are validated at runtime: types are compile-time only, and content
 * scripts run next to untrusted page code.
 */
export function registerMessageRouter(context: BackgroundContext): void {
  const { downloads } = context;
  chrome.runtime.onMessage.addListener(
    createMessageRouter('background', {
      'runtime/ping': () => ({
        version: chrome.runtime.getManifest().version,
        startedAt: context.startedAt,
      }),

      'detections/remove': async (payload, sender) => {
        requireExtensionPage(sender);
        const tabId = tabIdOf(payload);
        const streamId = isRecord(payload) ? payload['streamId'] : undefined;
        if (typeof streamId !== 'string' || streamId.length > 64) {
          throw new StreamGrabError('Invalid streamId', 'INVALID_MESSAGE');
        }
        return { removed: await context.detection.manager.removeStream(tabId, streamId) };
      },

      'detections/clear': async (payload, sender) => {
        requireExtensionPage(sender);
        await context.detection.manager.clearTab(tabIdOf(payload));
        return undefined;
      },

      'detections/watched': async (payload, sender) => {
        requireExtensionPage(sender);
        const streamId = await context.watchedStream(tabIdOf(payload));
        return streamId === undefined ? {} : { streamId };
      },

      'detections/readPage': async (payload, sender) => {
        requireExtensionPage(sender);
        await context.readPage(tabIdOf(payload));
        return undefined;
      },

      'content/pageFiles': async (payload, sender) => {
        // Location comes from the browser (sender), never from the payload.
        const tabId = sender.tab?.id;
        if (tabId === undefined || isExtensionPage(sender) || (sender.documentLifecycle !== undefined && sender.documentLifecycle !== 'active')) return undefined;
        const report = parsePageFilesReport(payload, Date.now());
        if (!report) throw new StreamGrabError('Invalid page files', 'INVALID_MESSAGE');
        await context.detection.handlePageFiles(tabId, sender.frameId ?? 0, sender.origin, report);
        return undefined;
      },

      'content/domSources': (payload, sender) => {
        // Location comes from the browser (sender), never from the payload.
        const tabId = sender.tab?.id;
        if (tabId === undefined || isExtensionPage(sender)) return undefined;
        const sources = parseDomSources(payload);
        context.detection.handleDomSources(tabId, sender.frameId ?? 0, sender.url, sources);
        if (sources.length > 0) context.noteVideoFrame(tabId, sender.frameId ?? 0);
        return undefined;
      },

      'content/pageChanged': async (payload, sender) => {
        const tabId = sender.tab?.id;
        // A prerendered page is not the tab's page yet (its content script waits until it is shown).
        if (tabId === undefined || isExtensionPage(sender) || sender.frameId !== 0 || sender.documentLifecycle === 'prerender') return undefined;
        const change = parsePageChange(payload, Date.now());
        if (!change) throw new StreamGrabError('Invalid page change', 'INVALID_MESSAGE');
        // Answered once the new page's list is in place: the content script then reports its sources again.
        await context.detection.manager.changePage(tabId, change);
        return undefined;
      },

      'content/playerStarted': async (payload, sender) => {
        const tabId = sender.tab?.id;
        if (tabId === undefined || isExtensionPage(sender) || sender.frameId !== 0 || sender.documentLifecycle === 'prerender') return undefined;
        const start = parsePlayerStart(payload);
        if (!start) throw new StreamGrabError('Invalid player start', 'INVALID_MESSAGE');
        await context.detection.manager.playerStarted(tabId, start);
        return undefined;
      },

      'content/playedFrame': (payload, sender) => {
        // Location comes from the browser (sender), never from the payload.
        const tabId = sender.tab?.id;
        if (tabId === undefined || isExtensionPage(sender) || sender.documentLifecycle === 'prerender') return undefined;
        const report = parsePlayedFrame(payload);
        if (!report) throw new StreamGrabError('Invalid played frame', 'INVALID_MESSAGE');
        context.played.offer(tabId, sender.frameId ?? 0, report);
        context.noteVideoFrame(tabId, sender.frameId ?? 0);
        return undefined;
      },

      'downloads/start': async (payload, sender) => {
        requireExtensionPage(sender);
        // Some may wait for the check of their sound (1.6.2): the others start meanwhile.
        return context.tasks.start(parseDownloadRequests(payload), () => void downloads.pump());
      },

      'downloads/remove': async (payload, sender) => {
        requireExtensionPage(sender);
        const taskIds = parseTaskIds(payload);
        // Partial files Chrome keeps for interrupted progressive downloads go with their tasks.
        await downloads.beforeRemove(taskIds);
        const removed = await context.tasks.remove(taskIds);
        await downloads.afterRemove(removed);
        return { removed: removed.length };
      },

      'downloads/cancel': async (payload, sender) => {
        requireExtensionPage(sender);
        return { cancelled: await downloads.cancel(parseTaskIds(payload)) };
      },

      'downloads/stop': async (payload, sender) => {
        requireExtensionPage(sender);
        return { stopped: await downloads.stopRecording(parseTaskIds(payload)) };
      },

      'downloads/record': async (payload, sender) => {
        requireExtensionPage(sender);
        return context.startRecording(payload);
      },

      'recording/videos': async (payload, sender) => {
        requireExtensionPage(sender);
        return { videos: await context.recordableVideos(tabIdOf(payload)) };
      },

      'downloads/retry': async (payload, sender) => {
        requireExtensionPage(sender);
        return { retried: await downloads.retry(parseTaskIds(payload)) };
      },

      'downloads/save-as-mkv': async (payload, sender) => {
        requireExtensionPage(sender);
        return { retried: await downloads.saveAsMkv(parseTaskIds(payload)) };
      },

      'downloads/dismiss': async (payload, sender) => {
        requireExtensionPage(sender);
        return { dismissed: await downloads.dismiss(parseTaskIds(payload)) };
      },

      'engine/report': async (payload, sender) => {
        requireEngine(sender);
        const report = parseEngineReport(payload);
        if (!report) throw new StreamGrabError('Invalid engine report', 'INVALID_MESSAGE');
        await downloads.handleReport(report);
        context.recordingPictures.report(report);
        return undefined;
      },

      'engine/mediaReport': async (payload, sender) => {
        requireEngine(sender);
        const report = parseMediaReport(payload);
        if (!report) throw new StreamGrabError('Invalid media report', 'INVALID_MESSAGE');
        await downloads.handleMediaReport(report);
        return undefined;
      },

      'engine/save': async (payload, sender) => {
        requireEngine(sender);
        const request = parseSaveRequest(payload, chrome.runtime.getURL(''));
        if (!request) throw new StreamGrabError('Invalid save request', 'INVALID_MESSAGE');
        return { accepted: await downloads.startSave(request) };
      },

      'engine/acquireContext': async (payload, sender) => {
        requireEngine(sender);
        return { leaseId: await downloads.acquireContext(stringField(payload, 'taskId', 64), stringField(payload, 'url')) };
      },

      'engine/releaseContext': async (payload, sender) => {
        requireEngine(sender);
        await downloads.releaseContext(stringField(payload, 'leaseId', 64));
        return undefined;
      },

      'engine/freshSource': (payload, sender) => {
        requireEngine(sender);
        return downloads.freshSource(stringField(payload, 'taskId', 64));
      },

      'preview/acquireContext': async (payload, sender) => {
        requireEngine(sender);
        return { leaseId: await context.previews.acquireContext(stringField(payload, 'previewId', 64), stringField(payload, 'url')) };
      },

      'preview/releaseContext': async (payload, sender) => {
        requireEngine(sender);
        await context.previews.releaseContext(stringField(payload, 'leaseId', 64));
        return undefined;
      },
    }),
  );
}
