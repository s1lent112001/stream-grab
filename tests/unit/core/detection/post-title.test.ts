import { describe, expect, it } from 'vitest';
import { postTitle } from '@/core/detection/post-title';
import { defaultBaseName } from '@/core/download/file-name';

describe('postTitle (1.6.0)', () => {
  it('is the author and the caption, without links and the tags at the end', () => {
    expect(postTitle({ author: 'Rei', caption: 'A flower falls #song today #fyp #rei_09' })).toBe('Rei - A flower falls #song today');
    expect(postTitle({ author: 'Org', caption: 'The full version: site.example/VsuJ https://t.example/a?b=1 #space' })).toBe('Org - The full version');
    expect(postTitle({ author: 'Ann', caption: 'Dune: Part Two …' })).toBe('Ann - Dune: Part Two');
    expect(postTitle({ author: 'Ann', caption: 'Are we poor? . . . . #cats #reels' })).toBe('Ann - Are we poor?');
    expect(postTitle({ author: 'Ann', caption: 'Wait for it… boom' })).toBe('Ann - Wait for it… boom');
    expect(postTitle({ author: 'Ann', caption: 'What? No way! 🐾' })).toBe('Ann - What? No way! 🐾');
  });

  it('keeps the tags of a caption that has nothing else, and does without a caption', () => {
    expect(postTitle({ author: 'Ann', caption: '#cats #dogs' })).toBe('Ann - #cats #dogs');
    expect(postTitle({ author: 'Ann' })).toBe('Ann');
    expect(postTitle({ author: 'Ann', caption: 'https://t.example/a' })).toBe('Ann');
  });

  it('cuts a long caption, between two words where the script has spaces', () => {
    const long = postTitle({ author: 'Ann', caption: 'word '.repeat(60) });
    expect(long).toMatch(/^Ann - (?:word )+word…$/);
    expect(long.length).toBeLessThanOrEqual(127);
    expect([...postTitle({ author: 'Ann', caption: '長'.repeat(200) })]).toHaveLength(6 + 121);
  });

  it('makes a file name of any script', () => {
    expect(defaultBaseName(postTitle({ author: 'Ngọc Hà☘️', caption: 'Miên núi thì đã làm sao)) #fyp' }), '720p')).toBe('Ngọc_Hà_Miên_núi_thì_đã_làm_sao_720p');
  });
});
