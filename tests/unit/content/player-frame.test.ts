// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { capturePlayerFrame, drawVideoFrame } from '@/content/player-frame';

const WEBP = 'data:image/webp;base64,UklGRhYAAABXRUJQVlA4IAoAAAAQAAAAAAAAAAAAAA==';

function showPicture(video: HTMLVideoElement, width = 640, height = 360): void {
  Object.defineProperties(video, {
    readyState: { value: 4 },
    videoWidth: { value: width },
    videoHeight: { value: height },
  });
}

describe('capturePlayerFrame', () => {
  const drawImage = vi.fn();
  let toDataURL: MockInstance<(type?: string, quality?: unknown) => string>;

  beforeEach(() => {
    document.body.innerHTML = '';
    drawImage.mockReset();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(WEBP);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('draws the centred square of the picture at preview size', () => {
    document.body.innerHTML = '<video></video>';
    showPicture(document.querySelector('video')!);
    expect(capturePlayerFrame(document, { index: 0 })).toEqual({ dataUrl: WEBP });
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 140, 0, 360, 360, 0, 0, 104, 104);
  });

  it('finds the video by its src when the page moved it', () => {
    document.body.innerHTML = '<video src="https://a.example/other.mp4"></video><video src="https://a.example/clip.mp4"></video>';
    const [, clip] = document.querySelectorAll('video');
    showPicture(clip!);
    expect(capturePlayerFrame(document, { index: 0, src: 'https://a.example/clip.mp4' })).toEqual({ dataUrl: WEBP });
    expect(capturePlayerFrame(document, { index: 0, src: 'https://a.example/gone.mp4' })).toEqual({ failure: 'not-found' });
    expect(capturePlayerFrame(document, { index: 5 })).toEqual({ failure: 'not-found' });
  });

  it('finds an MSE player by position only while it still has no http src', () => {
    document.body.innerHTML = '<video src="https://ads.example/ad.mp4"></video><video></video>';
    const [ad, player] = document.querySelectorAll('video');
    showPicture(ad!);
    showPicture(player!);
    // The ad was inserted before the player after its metadata was read: position 0 is now the ad.
    expect(capturePlayerFrame(document, { index: 0 })).toEqual({ failure: 'not-found' });
    expect(capturePlayerFrame(document, { index: 1 })).toEqual({ dataUrl: WEBP });
  });

  it('takes no MSE player that shows another video than it did (1.6.0)', () => {
    document.body.innerHTML = '<video></video>';
    const player = document.querySelector('video')!;
    showPicture(player);
    let duration = 31.1;
    Object.defineProperty(player, 'duration', { get: () => duration });
    expect(capturePlayerFrame(document, { index: 0, durationSec: 31 })).toEqual({ dataUrl: WEBP });
    for (duration of [48.2, Number.NaN, Number.POSITIVE_INFINITY]) expect(capturePlayerFrame(document, { index: 0, durationSec: 31 })).toEqual({ failure: 'not-found' });
  });

  it("finds a recording's video by position only, whatever it plays (1.3.1)", () => {
    document.body.innerHTML = '<video src="https://a.example/other.mp4"></video><video src="https://a.example/clip.mp4"></video>';
    const [, clip] = document.querySelectorAll('video');
    showPicture(clip!);
    // Without byPosition an element with an http src at that position is not an MSE player: not found.
    expect(capturePlayerFrame(document, { index: 1 })).toEqual({ failure: 'not-found' });
    expect(capturePlayerFrame(document, { index: 1, byPosition: true })).toEqual({ dataUrl: WEBP });
    expect(capturePlayerFrame(document, { index: 2, byPosition: true })).toEqual({ failure: 'not-found' });
  });

  it('has no picture before the video has a decoded frame', () => {
    document.body.innerHTML = '<video poster="https://a.example/p.jpg" preload="none"></video>';
    expect(capturePlayerFrame(document, { index: 0 })).toEqual({ failure: 'no-picture' });
    expect(drawImage).not.toHaveBeenCalled();
  });

  it('reports a locked canvas (a file from another site without CORS, DRM)', () => {
    document.body.innerHTML = '<video></video>';
    showPicture(document.querySelector('video')!);
    toDataURL.mockImplementation(() => {
      throw new DOMException('Tainted canvases may not be exported.', 'SecurityError');
    });
    expect(capturePlayerFrame(document, { index: 0 })).toEqual({ failure: 'locked' });
  });

  it('falls back to JPEG when WebP cannot be encoded', () => {
    document.body.innerHTML = '<video></video>';
    showPicture(document.querySelector('video')!);
    toDataURL.mockImplementation((type?: string) =>
      type === 'image/jpeg' ? 'data:image/jpeg;base64,/9j/4AAQ' : 'data:image/png;base64,iVBOR',
    );
    expect(capturePlayerFrame(document, { index: 0 })).toEqual({ dataUrl: 'data:image/jpeg;base64,/9j/4AAQ' });
  });

  describe('with rejectBlank (frames taken as a video plays, 1.2.4)', () => {
    /** Pixels of a 104 × 104 picture, `lit` of them bright. */
    const pixels = (lit: number) => {
      const data = new Uint8ClampedArray(104 * 104 * 4);
      for (let at = 0; at < lit; at += 1) data[at * 4 + 1] = 200;
      return { data };
    };

    it('takes a nearly black picture as none, and a lit one as a picture', () => {
      document.body.innerHTML = '<video></video>';
      const video = document.querySelector('video')!;
      showPicture(video);
      const getImageData = vi.fn().mockReturnValue(pixels(100));
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, getImageData } as unknown as CanvasRenderingContext2D);
      expect(drawVideoFrame(document, video, true)).toEqual({ failure: 'no-picture' });
      getImageData.mockReturnValue(pixels(2000));
      expect(drawVideoFrame(document, video, true)).toEqual({ dataUrl: WEBP });
      // The popup's player frame takes what the player shows, black or not.
      expect(drawVideoFrame(document, video)).toEqual({ dataUrl: WEBP });
      expect(getImageData).toHaveBeenCalledTimes(2);
      // A recording's picture (1.3.1) asks for it through the request.
      getImageData.mockReturnValue(pixels(100));
      expect(capturePlayerFrame(document, { index: 0, byPosition: true, rejectBlank: true })).toEqual({ failure: 'no-picture' });
      getImageData.mockReturnValue(pixels(2000));
      expect(capturePlayerFrame(document, { index: 0, byPosition: true, rejectBlank: true })).toEqual({ dataUrl: WEBP });
    });

    it('reports a locked canvas when its pixels may not be read', () => {
      document.body.innerHTML = '<video></video>';
      const video = document.querySelector('video')!;
      showPicture(video);
      const getImageData = vi.fn(() => {
        throw new DOMException('The canvas has been tainted by cross-origin data.', 'SecurityError');
      });
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, getImageData } as unknown as CanvasRenderingContext2D);
      expect(drawVideoFrame(document, video, true)).toEqual({ failure: 'locked' });
    });
  });
});
