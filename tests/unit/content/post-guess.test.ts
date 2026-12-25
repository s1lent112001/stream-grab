// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { collectFrameMetadata } from '@/content/page-metadata';
import { guessPost, isSiteTitleOnly } from '@/content/post-guess';

const LONG = 't'.repeat(130);
const VIDEO = '<video></video>';
const CAPTION = 'The whole match of last night';
const person = (id: number) => `/profile.php?id=${id}&t=${LONG}`;
const heading = (href: string, name: string, tag = 'h2') => `<${tag}><span><a href="${href}"><span>${name}</span></a></span></${tag}>`;
const guess = () => guessPost(document, window, document.querySelector('video')!);

/** As a feed that shows one video at a time was measured (2026-12-25): the text under the player, in alike items filled later. */
const player = (texts: string, next = '') => {
  const item = (inside: string) => `<div class="item"><div>${inside}</div></div>`;
  document.body.innerHTML = `<div role="banner"><a href="/">Home</a></div><div role="main"><div>${item(`<div>${VIDEO}<div>${texts}</div></div>`)}${item(next)}${item('')}${item('')}</div></div>`;
};
const group = heading(`/groups/7?t=${LONG}`, 'Cooking At Home');
const member = (id: number, name: string) => `<div><div style="display:block"><a href="/groups/7/user/${id}/?t=${LONG}">${name}</a></div><div>· <span>19 December</span></div></div>`;

const post = (name: string, text: string, media: string, after = '') => `<div class="post"><div>${name}</div><div>${text}</div><div>${media}</div>${after}</div>`;
const comment = `<div><div><a href="/bob.7">Bob Ray</a></div><div>A long comment about this match, the best one of the year</div></div>`;
const pictures = (name: string) => post(name, 'Pictures of the holiday', '<img>');
const feed = (...posts: string[]) => {
  document.body.innerHTML = `<div role="main"><div>${posts.join('')}</div></div>`;
};

describe('guessPost (1.6.1)', () => {
  beforeEach(() => {
    document.head.innerHTML = '<style>a, span, b, br { display: inline }</style>';
    document.body.innerHTML = '';
  });

  it('names a video after the member who posted it in a group, with the text under the player (reported)', () => {
    for (const next of [VIDEO, '']) {
      player(group + member(5, 'SamHillTheCook1') + `<div>${CAPTION}</div>`, next);
      expect(guess()).toEqual({ author: 'SamHillTheCook1', caption: CAPTION, guess: true });
    }
  });

  it('names the member though the group’s own name is longer than a name may be', () => {
    const long = 'Home Cooking Recipes and Kitchen Tips for Busy Families in Europe';
    expect(long.length).toBeGreaterThan(60);
    player(heading(`/groups/7?t=${LONG}`, long) + member(5, 'Ann Lee') + `<div>${CAPTION}</div>`);
    expect(guess()).toEqual({ author: 'Ann Lee', caption: CAPTION, guess: true });
  });

  it('names an anonymous post after its group, not after a member it tags', () => {
    const anonymous = `${group}<div><span>Anonymous member</span><span>·</span></div>`;
    player(`${anonymous}<div><a href="/groups/7/user/6/">Bob Ray</a> look at all of this</div>`, VIDEO);
    expect(guess()).toEqual({ author: 'Cooking At Home', guess: true });
    player(`${anonymous}<div>${CAPTION}</div>`, VIDEO);
    expect(guess()).toEqual({ author: 'Cooking At Home', caption: CAPTION, guess: true });
  });

  it('takes no line about the post or its author for the caption', () => {
    const own = heading('/people/ann/1', 'Ann Lee');
    for (const about of ['Anonymous member · 19 December', 'Posted by admin · 3 h', 'Cooking club · 12 members', 'Anonymous member ·', '12,345 followers']) {
      player(`${own}<div>${about}</div><div>${CAPTION}</div>`, VIDEO);
      expect(guess()).toEqual({ author: 'Ann Lee', caption: CAPTION, guess: true });
      player(`${own}<div>${about}</div>`, VIDEO);
      expect(guess()).toEqual({ author: 'Ann Lee', guess: true });
    }
  });

  it('gives the author alone when several lines could be the caption', () => {
    const own = heading('/people/ann/1', 'Ann Lee');
    for (const about of ['Marketing Director at Acme', 'Posted by admin in News']) {
      player(`${own}<div>${about}</div><div>${CAPTION}</div>`, VIDEO);
      expect(guess()).toEqual({ author: 'Ann Lee', guess: true });
    }
    const long = `${CAPTION}, with every goal and every save of both of the teams that played there`;
    player(`${own}<div>Posted by admin in News</div><div>${long}</div>`, VIDEO);
    expect(guess()).toEqual({ author: 'Ann Lee', caption: long, guess: true });
  });

  it('takes a heading too long for a name for the caption, not a name cut short', () => {
    const headline = 'Storm closes the harbour and the ferries stay in port until Sunday';
    expect(headline.length).toBeGreaterThan(60);
    feed(cid, post(heading('/2026/12/storm', headline, 'h4'), '', VIDEO), dan);
    expect(guess()).toEqual({ caption: headline, guess: true });
    // A byline under such a headline takes nothing from it.
    const longer = `${headline}, the office of the harbour master said on Friday evening`;
    feed(cid, post(heading('/2026/12/storm', longer, 'h4'), '<a href="/ann.lee">Ann Lee</a> · 3 h', VIDEO), dan);
    expect(guess()).toEqual({ caption: longer, guess: true });
  });

  it('reads the text under the player before the next video is there, by whatever link', () => {
    for (const href of [person(1), '/ann.lee/reels/', '/people/Ann-Lee/99', '/ann.lee']) {
      player(`${heading(href, 'Ann Lee')}<div role="button">Follow</div><div>${CAPTION}</div>`);
      expect(guess()).toEqual({ author: 'Ann Lee', caption: CAPTION, guess: true });
    }
  });

  it('knows a post of a feed without long parameters, with headings by their role, and its text without headings', () => {
    const own = post(heading('/ann.lee', 'Ann Lee', 'h4'), CAPTION, VIDEO, comment);
    const beside = [pictures(heading('/cid.fox', 'Cid Fox', 'h4')), pictures(heading('/dan.poe', 'Dan Poe', 'h4')), pictures(heading('/eve.kim', 'Eve Kim', 'h4'))] as const;
    const expected = { author: 'Ann Lee', caption: CAPTION, guess: true };
    feed(beside[0], own, beside[1], beside[2]);
    expect(guess()).toEqual(expected);
    const html = document.body.innerHTML;
    document.body.innerHTML = html.replace(/<(\/?)h4/g, '<$1div');
    expect(guess()).toEqual({ caption: CAPTION, guess: true });
    document.body.innerHTML = html.replace(/<h4/g, '<div role="heading"').replace(/<\/h4/g, '</div');
    expect(guess()).toEqual(expected);
  });

  const cid = pictures(heading(person(3), 'Cid Fox', 'h4'));
  const dan = pictures(heading(person(4), 'Dan Poe', 'h4'));

  it('gives the caption alone when nobody is named, but no label', () => {
    feed(cid, post('', CAPTION, VIDEO), dan);
    expect(guess()).toEqual({ caption: CAPTION, guess: true });
    for (const over of ['Suggested for you', '12,345,678 views', '3 weeks ago']) {
      feed(cid, post('', over, VIDEO), dan);
      expect(guess()).toBeUndefined();
    }
    feed(cid, post('Suggested for you, because you watch', '<div>By somebody, not named here</div>', VIDEO), dan);
    expect(guess()).toBeUndefined();
  });

  it('never gives a neighbour\'s name', () => {
    const next = `${heading('/in/cid', 'Cid Fox')}<p>Pictures of the holiday</p>`;
    for (const own of ['', `<div><a href="/in/ann">Ann Lee</a></div><div>${CAPTION}</div>`]) {
      player(own, next);
      expect(guess()).toBeUndefined();
    }
    // Alike or not: classes of their own, none, or other elements.
    for (const text of ['', CAPTION]) {
      feed(cid, post('', text, VIDEO));
      const html = document.body.innerHTML;
      for (const other of [html, html.replace(/ class="post"/g, ''), html.replace('class="post"', 'class="post first"')]) {
        document.body.innerHTML = other;
        expect(guess()?.author).toBeUndefined();
      }
      document.body.innerHTML = `<main><article class="post-1">${heading('/people/cid/1', 'Cid Fox', 'h4')}<p>Pictures</p></article><article class="post-2"><p>${text}</p>${VIDEO}</article></main>`;
      expect(guess()?.author).toBeUndefined();
    }
  });

  it('has no answer when two names could be it', () => {
    player(`${heading(person(1), 'Ann Lee')}${heading(person(2), 'Bob Ray')}<div>${CAPTION}</div>`, VIDEO);
    expect(guess()).toBeUndefined();
    feed(cid, post(`<h4>Welcome <a href="${person(1)}">Ann Lee</a> to the team</h4>`, CAPTION, VIDEO), dan);
    expect(guess()).toBeUndefined();
    // Somebody shares somebody else's.
    feed(cid, post(heading(person(1), 'Ann Lee', 'h4') + heading(person(2), 'Bob Ray', 'h4'), CAPTION, VIDEO), dan);
    expect(guess()).toBeUndefined();
    const ann = '<div><a href="/in/ann-lee">Ann Lee</a></div>';
    for (const over of [`${heading('/people/bob/1', 'Bob Ray', 'h4')}${ann}`, `<h4><a href="/people/bob/1">Bob Ray</a> shared a post</h4>${ann}`, `<h4><a href="/people/bob/1">Bob Ray</a> shared a post</h4><div><a href="/in/ann-lee">Ann Lee</a> · 3 h</div>`, `${heading('/people/bob/1', 'Bob Ray', 'h4')}${heading('/people/ann/1', 'Ann Lee', 'h5')}`]) {
      feed(cid, post(over, CAPTION, VIDEO), dan);
      expect(guess()).toBeUndefined();
    }
  });

  it('takes no comment, label or other film under the player for the post', () => {
    const headed = `<h3><a href="/people/bob/1">Bob Ray</a></h3><div>What a great match that was</div>`;
    for (const under of [`<div>${CAPTION}</div>${headed}`, comment, `<h3>Comments</h3>${comment}`, comment.replace('/bob.7', '/people/bob/2'), `<div>${CAPTION}</div>${comment}`, '<a href="/follow/9">Follow</a>', '<a href="/p/abc">View all 12 comments</a>', '<a href="/films/other">Another film to see</a>', '<div>12,345 likes</div>', '<h3>More like this</h3>']) {
      feed(cid, post('', '', VIDEO, under), dan);
      expect(guess()).toBeUndefined();
    }
    for (const href of ['/bob.7', '/people/bob/2']) {
      feed(cid, post(heading('/people/ann/1', 'Ann Lee', 'h4'), '', VIDEO, comment.replace('/bob.7', href)), dan);
      expect(guess()).toEqual({ author: 'Ann Lee', guess: true });
      feed(cid, post(heading('/people/ann/1', 'Ann Lee', 'h4'), 'Good morning', VIDEO, comment.replace('/bob.7', href)), dan);
      expect(guess()).toEqual({ author: 'Ann Lee', caption: 'Good morning', guess: true });
    }
  });

  it('knows a name from a label over the player, and takes no link for a name', () => {
    const labels = ['<h2>Feed post number 2</h2>', '<h3>Suggested for you</h3>'];
    const links = ['<div><a href="/ads/about">Sponsored</a></div>', '<div><a href="/explore/new-york">New York</a></div>'];
    for (const label of labels) {
      feed(cid, post(label + heading('/in/ann-lee', 'Ann Lee', 'h4'), CAPTION, VIDEO), dan);
      expect(guess()).toEqual({ author: 'Ann Lee', caption: CAPTION, guess: true });
    }
    for (const label of [...labels, ...links]) {
      feed(cid, post(label, CAPTION, VIDEO), dan);
      expect(guess()?.author).toBeUndefined();
    }
  });

  it('leaves out a heading only screen readers see', () => {
    feed(cid, post(`<h2 class="tiny"><a href="/feed/2">Feed post number 2</a></h2>${heading('/in/ann-lee', 'Ann Lee', 'h4')}`, CAPTION, VIDEO), dan);
    document.querySelector<HTMLElement>('.tiny')!.getBoundingClientRect = () => ({ width: 1, height: 1 }) as DOMRect;
    expect(guess()).toEqual({ author: 'Ann Lee', caption: CAPTION, guess: true });
  });

  it('keeps a mention that begins the caption', () => {
    feed(cid, post(heading('/people/ann/1', 'Ann Lee', 'h4'), '<a href="/bob.7">Bob Ray</a> look at all of this', VIDEO), dan);
    expect(guess()).toEqual({ author: 'Ann Lee', caption: 'Bob Ray look at all of this', guess: true });
  });

  it('takes no comment or count for the caption under a name under the player', () => {
    const own = heading('/people/ann/1', 'Ann Lee');
    const long = '<div><a href="/bob.7">Bob Ray</a> what a great match that was, the best one of the year</div>';
    player(`${own}<div>Good morning</div>${long}`, VIDEO);
    expect(guess()).toEqual({ author: 'Ann Lee', caption: 'Good morning', guess: true });
    for (const after of [long, '<div>12,345 likes 230 comments</div>', '<div>12.3K views · 230 comments</div>']) {
      player(own + after, VIDEO);
      expect(guess()).toEqual({ author: 'Ann Lee', guess: true });
    }
    player(`${own}<div>10 tips for cats at home</div>`, VIDEO);
    expect(guess()?.caption).toBe('10 tips for cats at home');
  });

  it('takes nothing under the player for the caption of a post named over it', () => {
    for (const under of ['<div><a href="/bob.7">Bob Ray</a> what a great match that was</div>', '<b style="display:block">Bob Ray</b><div>What a great match that was</div>', '<div>12,345 likes 230 comments</div>', '<div>Be the first to comment on this</div>']) {
      feed(cid, post(heading('/people/ann/1', 'Ann Lee', 'h4'), '', VIDEO, under), dan);
      expect(guess()).toEqual({ author: 'Ann Lee', guess: true });
    }
  });

  it('reads nothing outside a list, or beside or over the content', () => {
    for (const body of [
      `<main><div><div>${VIDEO}<h1>The film</h1></div><h3><a href="/other">Other film</a></h3></div></main>`,
      `<main><section>${VIDEO}</section><section><h2>Our products</h2></section><section><h2>Contact us</h2></section></main>`,
      `<div><div><h2><a href="/login">Log in to continue</a></h2></div><div><div>${VIDEO}</div><p>${CAPTION}</p></div></div>`,
      `<main><div class="s">${VIDEO}<h3><a href="/other">Other film</a></h3></div><div class="s"></div></main>`,
      `<main><section><h2><a href="/reels">Suggested for you</a></h2><div><div>${VIDEO}</div></div></section><section><h2>Other</h2></section></main>`,
      `<main><div class="shelf"><h2><a href="/reels">Suggested for you</a></h2><div><div class="card">${VIDEO}</div>${'<div class="card"><img></div>'.repeat(3)}</div></div><div class="shelf"><h2>Other</h2></div></main>`,
      `<main><div><h2>Comments</h2>${comment}</div><div>${VIDEO}</div></main>`,
    ]) {
      document.body.innerHTML = body;
      expect(guess()).toBeUndefined();
    }
    feed(cid, post(`<div role="dialog">${heading(person(9), 'Log in to continue')}</div>`, CAPTION, VIDEO), dan);
    expect(guess()).toEqual({ caption: CAPTION, guess: true });
  });

  it('reads the headline of a card', () => {
    const card = (media: string, title: string) => `<article>${media}<a href="/world">World</a><h3><a href="/2026/12/${title.length}">${title}</a></h3><p>Ferries stay in port until the wind drops</p></article>`;
    document.body.innerHTML = `<main>${card(VIDEO, 'Storm closes the harbour')}${card('<img>', 'Another story')}</main>`;
    expect(guess()).toEqual({ author: 'Storm closes the harbour', caption: 'Ferries stay in port until the wind drops', guess: true });
    const long = 'Storm closes the harbour for a second day and the ferries stay in port until the wind drops on Sunday evening';
    document.body.innerHTML = `<main>${card(VIDEO, long)}${card('<img>', 'Another story')}</main>`;
    expect(guess()).toEqual({ caption: long, guess: true });
  });
});

describe('where a guess is allowed (1.6.1)', () => {
  const at = (url: string, title: string, titles: string[] = []) => {
    const doc = { URL: url, title } as unknown as Document;
    return isSiteTitleOnly(doc, titles);
  };

  it('is a page whose titles only say which site it is', () => {
    expect(at('https://www.site.com/reel/9', 'Site')).toBe(true);
    expect(at('https://m.site.co.uk/', '(20+) Site')).toBe(true);
    expect(at('https://site.com/', 'site.com')).toBe(true);
    expect(at('https://my-films.example/', 'My Films')).toBe(true);
    expect(at('https://site.com/', 'Site', ['Site', 'Video'])).toBe(true);
    for (const title of ['', 'A cat at home', 'A cat | Site', 'Com', 'Watch']) expect(at('https://www.site.com/', title)).toBe(false);
    expect(at('https://site.com/', 'Site', ['A cat at home'])).toBe(false);
  });

  it('leaves the titles of other pages, and of a video\'s own element', () => {
    const page = (title: string, attributes = '') => {
      document.head.innerHTML = `<title>${title}</title>`;
      const item = (media: string) => `<div class="post">${heading('/people/ann/1', 'Ann Lee')}<p>${CAPTION}</p>${media}</div>`;
      document.body.innerHTML = `<main>${item(`<video ${attributes}></video>`)}${item('<img>')}</main>`;
      Object.defineProperty(document.querySelector('video'), 'duration', { value: 12 });
      return collectFrameMetadata(document, window).videos[0]?.post;
    };
    const site = window.location.hostname.split('.')[0]!;
    expect(page(site)).toEqual({ author: 'Ann Lee', caption: CAPTION, guess: true });
    expect(page('The best films')).toBeUndefined();
    expect(page(site, 'title="The clip"')).toBeUndefined();
  });
});
