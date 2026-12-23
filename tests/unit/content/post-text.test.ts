// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { describePost } from '@/content/post-text';

/** What the feeds measured on 2026-12-23 look like, reduced to what the rules read. */

const videos = () => [...document.querySelectorAll('video')];
const post = (index = 0, watched = false) => describePost(document, window, videos()[index]!, watched);
const markPlayed = (index: number) => {
  Object.defineProperty(videos()[index], 'played', { value: { length: 1 } });
};

const item = (author: string, caption: string) => `
  <div class="item"><div class="player"><video></video></div>
    <div class="texts"><div><span><a href="/${author}/clips/">${author}</a></span></div><span>·</span><div role="button">Follow</div>
      ${caption === '' ? '' : `<div role="button"><div><span style="display:block">${caption}</span><span style="display:block" aria-hidden="true">… more</span></div></div>`}
    </div><div>69.4K</div><div>1,460</div></div>`;

describe('describePost (1.6.0)', () => {
  beforeEach(() => {
    // As a browser lays them out; happy-dom names no display for them.
    document.head.innerHTML = '<style>a, span, br { display: inline }</style>';
    document.body.innerHTML = '';
  });

  it('reads the author and the caption of each video\'s own item', () => {
    document.body.innerHTML = `<section>${item('mia.films', 'A cat that opens the door 🐾')}${item('noah', '')}${item('lea', 'Nothing ever goes as planned')}</section>`;
    expect([0, 1, 2].map((index) => post(index))).toEqual([
      { author: 'mia.films', caption: 'A cat that opens the door 🐾' },
      { author: 'noah' },
      { author: 'lea', caption: 'Nothing ever goes as planned' },
    ]);
  });

  it('keeps mentions and tags in a caption, and leaves out dates, counts and controls', () => {
    document.body.innerHTML = `<ul><li><article>
      <div><a href="/SpaceOrg"></a><a href="/SpaceOrg"><span>Space Org</span></a> <a href="/SpaceOrg">@SpaceOrg</a> <a href="/SpaceOrg/status/21"><time>15h</time></a></div>
      <div>Dec 21, 2025</div>
      <div><span>First pictures of </span><!-- --><a href="/Telescope">@Telescope</a><span>, and some music.</span><br><span>Enjoy</span><button>Show more</button></div>
      <div><video></video><span>01:42</span></div><div>896K</div></article></li></ul>`;
    expect(post()).toEqual({ author: 'SpaceOrg', caption: 'First pictures of @Telescope, and some music. Enjoy' });
  });

  it('takes a label for the caption only when nothing much longer follows, and stops at the next name', () => {
    const page = (rest: string) => `<article><video></video><h3><a href="/@ann">Ann</a></h3><div>Replying to someone</div>${rest}</article>`;
    document.body.innerHTML = page('<div>This is what everybody asked me about after the last video of the series, here you go</div>');
    expect(post()?.caption).toMatch(/^This is what/);
    document.body.innerHTML = page('<div><div><a href="/@bob">Bob</a></div><div>A long comment by somebody else that says a lot more than the caption of the video does</div></div>');
    expect(post()).toEqual({ author: 'Ann', caption: 'Replying to someone' });
  });

  it('reads an author that is text only, not what is written before it', () => {
    document.body.innerHTML = `<div><video></video><div>What a funny comment flying over the picture</div>
      <div><span><span>@</span><span><span>听风剧场</span></span></span></div><div>· 2025年11月23日</div><div>分手当天，学姐和系统一起找上门 #ai</div></div>`;
    expect(post()).toEqual({ author: '听风剧场', caption: '分手当天，学姐和系统一起找上门 #ai' });
  });

  const PANEL = '<div class="panel"><a href="/@rei"></a><div><a href="/@rei"><p>Rei</p></a></div><div><span>A flower falls on the shoulder </span><a href="/tag/song">#song</a> <a href="/@friend">@friend</a></div><p>See translation</p></div>';
  const list = (count: number) => `<main><div><div>${'<article class="item"><video></video></article>'.repeat(count)}</div>${PANEL}</div></main>`;

  it('gives the names of a panel beside the list to the video being watched only, once it played', () => {
    document.body.innerHTML = list(2);
    markPlayed(0);
    expect(post(0, true)).toEqual({ author: 'Rei', caption: 'A flower falls on the shoulder #song @friend' });
    expect(post(0, false)).toBeUndefined();
    expect(post(1, true)).toBeUndefined();
  });

  it('does not give them to the next video, loaded beside a post without one', () => {
    document.body.innerHTML = list(2);
    videos()[0]!.remove();
    expect(post(0, true)).toBeUndefined();
  });

  it('names none when the text beside a list is of several people', () => {
    document.body.innerHTML = list(2).replace(PANEL, `${PANEL}<div><a href="/@zoe">Zoe</a></div>`);
    markPlayed(0);
    expect(post(0, true)).toBeUndefined();
  });

  it('takes no link of an ordinary page for the author: a related film, the site, a category', () => {
    const page = (rest: string) => {
      document.body.innerHTML = `<div>${rest}</div>`;
      markPlayed(0);
      return post(0, true);
    };
    expect(page('<main><div><video></video></div><h1>The film</h1><aside><h3><a href="/another-film">Another film</a></h3><p>Teaser of another film you may like</p></aside></main>')).toBeUndefined();
    expect(page('<header><h1><a href="/home">My Site</a></h1></header><div><video></video></div><p>A long text about the film</p>')).toBeUndefined();
    expect(page('<main><article class="post"><h1><a href="/my-film-page/">My film page</a></h1><div><video></video></div><p>The first paragraph of the text</p></article></main>')).toBeUndefined();
    expect(page('<div class="row"><video></video><h1>The film</h1><h3><a href="/another-film">Another film</a></h3></div><div class="row"><p>More of the page</p></div>')).toBeUndefined();
    expect(page('<div><video></video></div><a href="/动漫">动漫</a><p>A long text about the film</p>')).toBeUndefined();
  });

  it('takes nobody mentioned in the caption for the author', () => {
    document.body.innerHTML = `<article><header><a href="/@ann">ann</a></header><div><video></video><p>Dancing with <a href="/bob">@bob</a> in the rain tonight</p></div></article>`;
    expect(post()).toEqual({ author: 'ann', caption: 'Dancing with @bob in the rain tonight' });
  });

  it('gives no name when the first one is in a sentence, but knows a full name before its handle', () => {
    document.body.innerHTML = '<article><video></video><p>Video by <a href="/@ann">@ann</a></p><div><a href="/@bob">Bob</a></div><p>A comment that says quite a lot</p></article>';
    expect(post()).toBeUndefined();
    document.body.innerHTML = '<article><video></video><div><span>Ann Lee</span> <a href="/annlee">@annlee</a></div><p>A caption to read</p></article>';
    expect(post()).toEqual({ author: 'annlee', caption: 'A caption to read' });
  });

  it('takes a name inside a sentence for a mention, also when the words before it hold its letters', () => {
    for (const text of ['I danced with <a href="/@ed">@ed</a> tonight', 'Thanks Bob Smith <a href="/@bobsmith">@bobsmith</a> for the ride']) {
      document.body.innerHTML = `<article><header><a href="/@ann">ann</a></header><div><video></video><p>${text}</p></div></article>`;
      expect(post()?.author).toBe('ann');
    }
  });

  it('knows plain names in a feed that mixes pictures and videos, and beside a comment', () => {
    const entry = (name: string, inside: string) => `<article class="p"><div><a href="/${name}">${name}</a></div>${inside}</article>`;
    document.body.innerHTML = entry('ann', '<video></video><p>A caption to read</p>') + entry('bob', '<img>') + entry('zoe', '<img>');
    expect(post()).toEqual({ author: 'ann', caption: 'A caption to read' });
    document.body.innerHTML = entry('ann', '<video></video><p>A caption to read</p><div><a href="/kim">kim</a></div><p>What a very nice video this is, thank you for all of it</p>') + entry('bob', '<video></video>');
    expect(post()).toEqual({ author: 'ann', caption: 'A caption to read' });
  });

  it('reads a caption after or inside a link that names nobody', () => {
    const page = (rest: string) => `<article><video></video><div><a href="/@ann">Ann</a></div>${rest}</article>`;
    document.body.innerHTML = page('<p><a href="/video/123">My great clip about cats</a></p>');
    expect(post()?.caption).toBe('My great clip about cats');
    document.body.innerHTML = page('<p><a href="/watch/?v=123">My great clip about cats</a></p>');
    expect(post()?.caption).toBe('My great clip about cats');
    document.body.innerHTML = page('<div><a href="/login">Theo dõi</a></div><p>My great clip about cats</p>');
    expect(post()?.caption).toBe('My great clip about cats');
    document.body.innerHTML = page('<div><a href="/login">Follow</a></div><div><a href="/@ann/clips">Ann</a></div><p>My great clip about cats</p>');
    expect(post()?.caption).toBe('My great clip about cats');
  });

  it('leaves out a control at the end of the caption that is no <button>', () => {
    document.body.innerHTML = '<article><video></video><div><a href="/@ann">Ann</a></div><p>A long story that starts here… <span role="button">See more</span></p></article>';
    expect(post()?.caption).toBe('A long story that starts here…');
  });

  it('tells a date from a caption that starts with a number', () => {
    const caption = (first: string, second: string) => {
      document.body.innerHTML = `<article><video></video><div><a href="/@ann">Ann</a></div><p>${first}</p><p>${second}</p></article>`;
      return post()?.caption;
    };
    for (const text of ['10个让你惊讶的生活小技巧', '3 ingredients only', '10 tips for cats']) expect(caption(text, 'See translation')).toBe(text);
    for (const date of ['23 December 2025', '23 Dec 2025', 'December 23, 2025', '23 de diciembre de 2025', '11 months ago', 'vor 3 Wochen', '2025年11月23日', '10 tháng trước', '2025年11月23日 14:30', '10 ชั่วโมงที่ผ่านมา']) expect(caption(date, 'My new caption')).toBe('My new caption');
  });

  it('stops at a comment by someone whose link does not say it is a name', () => {
    const page = (caption: string, name: string) =>
      `<article><video></video><div><a href="/@ann">Ann</a></div>${caption}<div><div><a href="/user.7">${name}</a></div><div>A long comment that says a lot more than the caption of this video ever did</div></div></article>`;
    document.body.innerHTML = page('<div>My new caption</div>', 'Bob Smith');
    expect(post()).toEqual({ author: 'Ann', caption: 'My new caption' });
    document.body.innerHTML = page('', 'Jonathan Smith');
    expect(post()).toEqual({ author: 'Ann' });
  });

  it('tells profiles apart that share one page, and keeps a caption that starts with a number', () => {
    const profile = (id: number, name: string, text: string) => `<div><h3><a href="/profile.php?id=${id}&ref=x${id}">${name}</a></h3><p>${text}</p></div>`;
    const feed = (texts: string) => `<div class="item"><video></video>${texts}</div><div class="item"><video></video></div>`;
    document.body.innerHTML = feed(profile(1, 'Ann Lee', '10 tips for cats'));
    expect(post()).toEqual({ author: 'Ann Lee', caption: '10 tips for cats' });
    document.body.innerHTML = feed(profile(1, 'Ann Lee', 'A caption to read') + profile(2, 'Bob Ray', 'Another text to read'));
    expect(post()).toBeUndefined();
  });

  it('leaves an item without classes only at a list element', () => {
    document.body.innerHTML = `<ul><li><div><video></video></div><div><a href="/@ann">ann</a></div><div>A caption to read</div></li><li><p>Another</p></li></ul>`;
    expect(post()).toEqual({ author: 'ann', caption: 'A caption to read' });
    document.body.innerHTML = `<div><ul><li><video></video></li><li><p>Another</p></li></ul><a href="/ann">ann</a></div>`;
    expect(post()).toBeUndefined();
  });

  it('finds no author in the menu or the links of an ordinary page', () => {
    document.body.innerHTML = `<div><nav><a href="/@me">Profile</a></nav><main><h1>The film</h1><video></video>
      <a href="/explore">Explore</a><a href="https://other.example/@ann">@ann</a><a href="/films/2026/the-film">the-film</a><p>A long text about the film and those who made it.</p></main></div>`;
    markPlayed(0);
    expect(post(0, true)).toBeUndefined();
  });
});
