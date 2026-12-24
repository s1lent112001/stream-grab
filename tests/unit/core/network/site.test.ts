import { describe, expect, it } from 'vitest';
import { isSameSite, siteOf } from '@/core/network/site';

describe('siteOf (1.6.1)', () => {
  it('is the registrable domain, also under suffixes of several labels', () => {
    expect(siteOf('media-1.cdn.example.com')).toBe('example.com');
    expect(siteOf('example.com')).toBe('example.com');
    expect(siteOf('a.example.co.uk')).toBe('example.co.uk');
    expect(siteOf('b.example.com.vn')).toBe('example.com.vn');
  });

  it('keeps the customers of shared hosting apart', () => {
    for (const domain of ['github.io', 'cloudfront.net', 's3.amazonaws.com', 'akamaized.net', 'web.app', 'blob.core.windows.net', 'b-cdn.net', 'kxcdn.com', 'myqcloud.com']) {
      expect(siteOf(`one.${domain}`)).toBeDefined();
      expect(siteOf(`one.${domain}`)).not.toBe(siteOf(`two.${domain}`));
    }
  });

  it('is unknown for addresses, the local network, unknown domains and public suffixes', () => {
    for (const host of ['127.0.0.1', '10.0.0.8', '[::1]', '[fe80::1]', 'localhost', 'router', 'nas.local', 'files.internal', 'a.lan', 'co.uk', 'com', 'github.io', 'example.com.', '']) expect(siteOf(host)).toBeUndefined();
  });
});

describe('isSameSite (1.6.1)', () => {
  it('needs the same origin, or the same site over HTTPS on both sides', () => {
    expect(isSameSite('https://www.example.com', 'https://v1.example.com/a')).toBe(true);
    expect(isSameSite('https://www.example.com', 'https://example.org/a')).toBe(false);
    expect(isSameSite('http://www.example.com', 'https://v1.example.com/a')).toBe(false);
    expect(isSameSite('https://me.github.io', 'https://you.github.io/a')).toBe(false);
    expect(isSameSite('https://192.168.1.2', 'https://192.168.1.2/a')).toBe(true);
    expect(isSameSite('https://192.168.1.2', 'https://192.168.1.3/a')).toBe(false);
    // A sandboxed frame, or no origin at all.
    expect(isSameSite('null', 'https://v1.example.com/a')).toBe(false);
    expect(isSameSite(undefined, 'https://v1.example.com/a')).toBe(false);
  });
});
