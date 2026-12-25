// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  // Reported 2026-12-25: a home feed of pictures, texts and few videos, whose posts have two parts made the same way.
  const FEED = 'ref=feed&token=AZbC0123456789abcdefghijklmnopqrstuvwxyz';
  const unit = (id: number, name: string, text: string, inside: string, where: 'over' | 'part' = 'over') => {
    const heading = `<div><h4><a href="/profile.php?id=${id}&ref=x${id}"><strong>${name}</strong></a></h4></div>`;
    return `<div class="unit"><div>${where === 'over' ? heading : ''}<div class="part">${where === 'part' ? heading : ''}<div>${text}</div></div>
      <div class="part"><div>${inside}</div><a href="https://other.example/x">A link out of the site under the video</a></div></div></div>`;
  };
  const home = (...units: string[]) => `<div role="main"><div><div>${units.join('')}</div></div></div>`;
  const VIDEO = '<video></video>';

  it('reads the name over a video when two parts of its post look like a list', () => {
    for (const where of ['over', 'part'] as const) {
      for (const neighbour of [VIDEO, '<img>']) {
        document.body.innerHTML = home(unit(1, 'Ann Lee', 'A cat that opens every door', VIDEO, where), unit(2, 'Bob Ray', 'Pictures of the holiday', neighbour, where), unit(3, 'Cid Fox', 'More pictures of it', '<img>', where));
        expect(post(0, true)).toEqual({ author: 'Ann Lee', caption: 'A cat that opens every door' });
        expect(post(0, false)).toEqual({ author: 'Ann Lee', caption: 'A cat that opens every door' });
      }
    }
  });

  it('gives a post without a name none of its neighbours\'', () => {
    const nameless = `<div class="unit"><div><div class="part"><div>Suggested for you today</div></div><div class="part">${VIDEO}</div></div></div>`;
    document.body.innerHTML = home(unit(1, 'Ann Lee', 'A cat that opens every door', '<img>'), nameless, unit(2, 'Bob Ray', 'Pictures of the holiday', '<img>'));
    markPlayed(0);
    expect(post(0, true)).toBeUndefined();
    expect(post(0, false)).toBeUndefined();
  });

  it('gives it none either in a column or a week of posts by one person', () => {
    const nameless = `<div class="unit"><div>Suggested for you today</div>${VIDEO}</div>`;
    const column = (...inside: string[]) => `<div class="column">${inside.join('')}</div>`;
    const ann = unit(1, 'Ann Lee', 'My garden in the spring', '<img>');
    for (const others of [column(unit(2, 'Bob Ray', 'Pictures', '<img>'), unit(3, 'Cid Fox', 'More', '<img>')), column(ann, ann)]) {
      document.body.innerHTML = home(column(ann, nameless), others);
      markPlayed(0);
      expect(post(0, true)).toBeUndefined();
      expect(post(0, false)).toBeUndefined();
    }
  });

  it('takes no section or film for an author', () => {
    for (const tag of ['section', 'div']) {
      for (const paths of [['sports', 'politics'], ['sports?ref=home', 'politics?ref=home'], ['category.php?id=3', 'category.php?id=4'], ['watch?v=a1', 'watch?v=b2'], ['playlist?list=PLabcdefghijklmnopqrstuvwxyz012345', 'playlist?list=PLzbcdefghijklmnopqrstuvwxyz012345'], ['sports?utm_source=homepage&utm_medium=block&utm_campaign=top', 'politics?utm_source=homepage&utm_medium=block&utm_campaign=top']]) {
        const block = (path: string, name: string, inside: string) => `<${tag} class="block"><h2><a href="/${path}">${name}</a></h2><div><p>Final goes to extra time tonight</p>${inside}</div></${tag}>`;
        document.body.innerHTML = `<main><div>${block(paths[0]!, 'Sports', VIDEO)}${block(paths[1]!, 'Politics', '')}</div></main>`;
        expect(post(0, true)).toBeUndefined();
      }
    }
  });

  it('knows people by a page of their own too, by the parameters of a feed', () => {
    const named = (path: string, name: string, text: string, inside: string) => unit(1, name, text, inside).replace(/profile\.php[^"]*/, `${path}?${FEED}`);
    document.body.innerHTML = home(named('ann.lee', 'Ann Lee', 'A cat that opens every door', VIDEO), named('bob', 'Bob Ray', 'Pictures of the holiday', '<img>'));
    expect(post()).toEqual({ author: 'Ann Lee', caption: 'A cat that opens every door' });
  });

  it('knows a name of one word that is its page to the letter (1.6.1, reported)', () => {
    const named = (path: string, name: string, text: string, inside: string) => unit(1, name, text, inside).replace(/profile\.php[^"]*/, `${path}?${FEED}`);
    document.body.innerHTML = home(unit(2, 'Bob Ray', 'Another video', VIDEO), named('SportsOfTheWeek', 'SportsOfTheWeek', 'Every goal of last night', VIDEO), named('cooking', 'cooking', 'Pictures of a soup', '<img>'));
    markPlayed(1);
    expect(post(1, true)).toEqual({ author: 'SportsOfTheWeek', caption: 'Every goal of last night' });
    // Without the parameters of a feed it may be any page of the site.
    document.body.innerHTML = document.body.innerHTML.replaceAll(`?${FEED}`, '').replaceAll(`?${FEED.replace('&', '&amp;')}`, '');
    markPlayed(1);
    expect(post(1, true)).toBeUndefined();
  });

  it('takes a heading with two people for one post, and what it says of them for no caption (1.6.1)', () => {
    for (const [path, other] of [['kim', 'kim'], ['kim.doe', 'Kim Doe']] as const) {
      const both = (id: number, name: string, text: string, inside: string, where: 'over' | 'part') => unit(id, name, text, inside, where).replace('</a></h4>', `</a> is with <a href="/${path}?${FEED}">${other}</a></h4>`);
      for (const where of ['over', 'part'] as const) {
        document.body.innerHTML = home(both(2, 'Bob Ray', 'Pictures of the holiday', '<img>', where), unit(1, 'Ann Lee', 'A cat that opens every door', VIDEO, where), both(3, 'Cid Fox', 'More pictures of it', '<img>', where));
        expect(post(0, true)).toEqual({ author: 'Ann Lee', caption: 'A cat that opens every door' });
        document.body.innerHTML = home(both(1, 'Ann Lee', 'A cat that opens every door', VIDEO, where), unit(2, 'Bob Ray', 'Pictures of the holiday', '<img>', where));
        expect(post(0, true)).toEqual({ author: 'Ann Lee', caption: 'A cat that opens every door' });
      }
    }
  });

  describe('posts in groups (1.6.1)', () => {
    const inGroup = (line: string, text: string, inside: string) => `<div class="unit"><div><div><h4><a href="/groups/77?${FEED}"><b>Cooking At Home</b></a></h4>${line}</div>
      <div class="part"><div>${text}</div></div><div class="part"><div>${inside}</div></div></div></div>`;
    const member = (name: string, id = 5) => `<a href="/groups/77/user/${id}/?${FEED}"><span style="display:inline">${name}</span></a>`;
    const soup = 'A fish soup in ten minutes';

    it('are named after the member, not the group', () => {
      for (const line of [`<div>${member('Sam Hill')}</div><div>·</div><div>3 h</div>`, `<div>${member('Sam Hill')} · 3 h</div>`]) {
        for (const beside of [unit(1, 'Ann Lee', 'My garden', '<img>'), inGroup(`<div>${member('Kim Doe', 6)}</div>`, 'Pictures of a cake', '<img>')]) {
          document.body.innerHTML = home(inGroup(line, soup, VIDEO), beside);
          expect(post(0, true)).toEqual({ author: 'Sam Hill', caption: soup });
        }
      }
    });

    it('have no name when nobody is named under the heading', () => {
      const beside = unit(1, 'Ann Lee', 'My garden', '<img>');
      const nameless = '<div>Somebody of the group</div>';
      for (const text of [soup, `${member('Kim Doe', 6)} look at this soup`, `Thanks to ${member('Kim Doe', 6)}`]) {
        document.body.innerHTML = home(inGroup(nameless, text, VIDEO), beside);
        expect(post(0, true)).toBeUndefined();
      }
      // Somebody who left a comment.
      document.body.innerHTML = home(inGroup(nameless, soup, `${VIDEO}<div>${member('Kim Doe', 6)}</div>`), beside);
      expect(post(0, true)).toBeUndefined();
    });

    it('have a caption of their own, not a comment, a badge or a member tagged in an anonymous post', () => {
      const beside = unit(1, 'Ann Lee', 'My garden', '<img>');
      const read = (line: string, text: string, comment = '') => {
        document.body.innerHTML = home(inGroup(line, text, VIDEO + comment), beside).replaceAll('A link out of the site under the video', '');
        return post(0, true);
      };
      const sam = `<div>${member('Sam Hill')}</div>`;
      const comment = (text: string) => `<div><div>${member('Jonathan Smith', 6)}</div><div>${text}</div></div>`;
      const long = 'What a very nice video this is, I will cook it on Sunday with all of my family';
      expect(read(sam, 'My fish soup', comment(long))).toEqual({ author: 'Sam Hill', caption: 'My fish soup' });
      expect(read(sam, '', comment(long))).toEqual({ author: 'Sam Hill' });
      expect(read(sam, '', comment('Nice!'))).toEqual({ author: 'Sam Hill' });
      expect(read(`<div>${member('Sam Hill')} · Top contributor · 3 h</div>`, 'My fish soup')).toEqual({ author: 'Sam Hill', caption: 'My fish soup' });
      expect(read(`<div role="button">Join group</div><div>·</div>${sam}`, 'My fish soup')).toEqual({ author: 'Sam Hill', caption: 'My fish soup' });
      for (const nobody of ['Anonymous participant', '匿名成员']) {
        expect(read(`<div>${nobody}</div>`, `<div>${member('Kim Doe', 6)}</div><div>look at this fish soup</div>`)).toBeUndefined();
      }
    });

    it('count as posts beside a person\'s', () => {
      const other = inGroup(`<div>${member('Kim Doe', 6)}</div>`, 'Pictures of a cake', '<img>');
      document.body.innerHTML = home(other, unit(1, 'Ann Lee', 'A cat that opens every door', VIDEO), other);
      expect(post(0, true)).toEqual({ author: 'Ann Lee', caption: 'A cat that opens every door' });
    });

    it('leave a person named beside the group in the heading, whoever comments', () => {
      const both = unit(1, 'Ann Lee', soup, `${VIDEO}<div>${member('Kim Doe', 6)}</div>`).replace('</a></h4>', `</a> in <a href="/groups/77?${FEED}">Cooking At Home</a></h4>`);
      document.body.innerHTML = home(both, unit(2, 'Bob Ray', 'My garden', '<img>'));
      expect(post(0, true)).toEqual({ author: 'Ann Lee', caption: soup });
    });
  });

  it('does not let a heading nearer to the video win over the author further out', () => {
    const entry = (topic: string, name: string, inside: string) => `<article><div><h3><a href="/${topic}?${FEED}">All about ${topic}</a></h3>${inside}</div><div><a href="/@${name}">@${name}</a><p>A caption that says something</p></div></article>`;
    document.body.innerHTML = `<div role="main"><div><div>${entry('cooking', 'ann', VIDEO)}${entry('travel', 'bob', '')}</div></div></div>`;
    expect(post()).toEqual({ author: 'ann', caption: 'A caption that says something' });
  });

  it('names nobody for a post that shares somebody else\'s video, with the name under it', () => {
    const shared = `${VIDEO}<h4><a href="/profile.php?id=9">Zed Original</a></h4><div>I filmed my own cat today</div>`;
    document.body.innerHTML = home(unit(1, 'Ann Lee', 'Look at this one here', shared), unit(2, 'Bob Ray', 'Pictures of the holiday', '<img>'));
    expect(post(0, true)).toBeUndefined();
  });

  it('keeps the author the other rules find beside a name in a heading', () => {
    const entry = (path: string, name: string, inside: string) => `<article><h3><a href="/${path}?${FEED}">${name}</a></h3><span>@${path}</span><p>A caption that says something</p>${inside}</article>`;
    document.body.innerHTML = `<main><div>${entry('ann', 'Ann Lee', VIDEO)}${entry('bob', 'Bob Ray', '')}</div></main>`;
    expect(post()).toEqual({ author: 'ann', caption: 'A caption that says something' });
  });

  it('takes no heading under the player for a name, though the rows beside it have such headings', () => {
    const row = (inside: string, film: string) => `<div class="row">${inside}<h3><a href="/${film}?from=home&token=AZbC0123456789abcdefghijklmnopqrstuvwxyz">The film ${film}</a></h3><p>Teaser of another film you may like</p></div>`;
    document.body.innerHTML = `<main><div>${row(VIDEO, 'one')}${row('<img>', 'two')}${row('<img>', 'three')}</div></main>`;
    markPlayed(0);
    expect(post(0, true)).toBeUndefined();
  });

  it('takes no mixed-up date in a link to the front page for the caption', () => {
    const date = '<a href="/?ref=x"><span>w3S1opnse9tdo7rh5ac20f8u6gi4m</span></a>';
    for (const line of [date, `<div><span>${date}</span><span> · </span></div>`]) {
      document.body.innerHTML = home(unit(1, 'Ann Lee', `${line}<p>A cat that opens every door</p>`, VIDEO), unit(2, 'Bob Ray', 'Pictures of the holiday', '<img>'));
      expect(post(0, true)).toEqual({ author: 'Ann Lee', caption: 'A cat that opens every door' });
    }
    const linked = (text: string) => {
      document.body.innerHTML = `<main><ul><li><a href="/@ann">ann</a><p>${text}</p>${VIDEO}</li><li>x</li></ul></main>`;
      return post()?.caption;
    };
    expect(linked('<a href="/?p=12">2025年分手当天学姐和系统一起找上门</a>')).toBe('2025年分手当天学姐和系统一起找上门');
    expect(linked('Enjoy <a href="/?tag=1">#summer2025vibes4you2</a> with <a href="/?tag=2">summer2025vibes</a> and us')).toBe('Enjoy #summer2025vibes4you2 with summer2025vibes and us');
    expect(linked('<a href="/?v=12">VID_20251225_123456.mp4</a>')).toBe('VID_20251225_123456.mp4');
    for (const href of ['/?p=12', '/#/post/12', '?p=12', '']) {
      document.body.innerHTML = `<main><ul><li><a href="/@ann">ann</a><p><a href="${href}">A cat that opens every door</a></p>${VIDEO}</li><li>x</li></ul></main>`;
      expect(post()?.caption).toBe('A cat that opens every door');
    }
  });

  describe('an advertisement in the post (1.6.1, reported)', () => {
    const AD = 'Buy the new pan set today with free delivery all over the country and a second one for half the price until Sunday';
    const card = (text = AD) => `<a href="https://out.example/l?u=1"><div><div>${text}</div><div>shop.example</div></div></a>`;
    /** Where the lines stand, which happy-dom does not know: `data-y` is the top of a line 16 px high. */
    beforeEach(() => {
      vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
        const parent = this.startContainer.parentElement;
        return new DOMRect(0, Number(parent?.getAttribute('data-y') ?? -1000), 100, 16);
      });
    });
    const header = '<div><div data-y="20">Was live here for five hours</div><div data-y="20">·</div><div role="button" data-y="20">Someone else</div><div data-y="20">·</div><div aria-hidden="true">Shared with everybody</div><div data-y="20">·</div><svg><title>Everybody</title></svg></div>';
    const named = (text: string, inside: string) => {
      document.body.innerHTML = home(unit(1, 'Ann Lee', text, inside), unit(2, 'Bob Ray', 'Pictures of the holiday', '<img>'));
      return post(0, true);
    };

    it('takes no text of its card for the caption, however long, over or under the video', () => {
      expect(named('Cooking a fish soup', VIDEO + card())).toEqual({ author: 'Ann Lee', caption: 'Cooking a fish soup' });
      expect(named('Cooking a fish soup', card() + VIDEO)).toEqual({ author: 'Ann Lee', caption: 'Cooking a fish soup' });
      expect(named(`${header}<div>Cooking a fish soup</div>`, VIDEO + card())).toEqual({ author: 'Ann Lee', caption: 'Cooking a fish soup' });
    });

    it('takes neither the card nor what stands beside the name when there is no caption', () => {
      document.body.innerHTML = home(unit(1, 'Ann Lee', header, VIDEO + card()), unit(2, 'Bob Ray', 'Pictures', '<img>')).replaceAll('A link out of the site under the video', '');
      expect(post(0, true)).toEqual({ author: 'Ann Lee' });
    });

    it('keeps a caption that is such a link itself or has one, and a card of the site', () => {
      expect(named('<a href="https://out.example/l?u=1">Read how the soup is made</a>', VIDEO)?.caption).toBe('Read how the soup is made');
      expect(named('<a style="display:block" href="https://out.example/l?u=1">Read how the soup is made</a>', VIDEO)?.caption).toBe('Read how the soup is made');
      expect(named('<a style="display:block" href="https://out.example/l?u=1">Read <b style="display:inline">how</b> the soup is made</a>', VIDEO)?.caption).toBe('Read how the soup is made');
      expect(named('See <a href="https://out.example/l?u=1">how the soup is made</a> at home', VIDEO)?.caption).toBe('See how the soup is made at home');
      expect(named('<a href="/watch/1"><div>Cooking a fish soup</div></a>', VIDEO)?.caption).toBe('Cooking a fish soup');
    });

    it('keeps a caption with a dot somewhere below it', () => {
      const lines = '<div data-y="40">Cooking a fish soup</div><div data-y="60">•</div><div data-y="80">•</div><div data-y="100">#soup #fish #dinner</div>';
      expect(named(lines, VIDEO)?.caption).toBe('Cooking a fish soup');
      // The lines inside the element that holds the first one.
      expect(named('<div data-y="40">Cooking a fish soup<div data-y="60">•</div><div data-y="80">#soup #fish #dinner</div></div>', VIDEO)?.caption).toBe('Cooking a fish soup');
      for (const footer of ['<div data-y="400"><button>Like</button> · <button>Comment</button></div>', '<div data-y="400"><time>3 h</time> · <a href="/x/y/z">12 comments on this</a></div>']) {
        expect(named('<div data-y="40">Cooking a fish soup</div>', VIDEO + footer)?.caption).toBe('Cooking a fish soup');
      }
    });

    it('keeps a caption before a dot where the name is no heading', () => {
      document.body.innerHTML = `<ul><li><a href="/@ann">ann</a><div data-y="20">A cat that opens every door</div><div data-y="20">·</div><div>3 h</div>${VIDEO}</li><li>x</li></ul>`;
      expect(post()).toEqual({ author: 'ann', caption: 'A cat that opens every door' });
    });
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

  it('reads the member links of an element once, however many headings lead to a group (1.6.1)', () => {
    const feedLink = 't'.repeat(60);
    const headings = Array.from({ length: 50 }, (_, i) => `<h2><a href="/groups/${i}?t=${feedLink}">Group ${i}</a></h2>`).join('');
    const members = Array.from({ length: 50 }, (_, i) => `<a href="/groups/999/user/${i}/">Member ${i}</a>`).join('');
    document.body.innerHTML = `<div role="main"><div><div>${headings}<video></video>${members}</div></div></div>`;
    const read = [...document.querySelectorAll('a[href*="/user/"]')].map((link) => vi.spyOn(link, 'getAttribute'));
    expect(post()).toBeUndefined();
    const reads = read.reduce((sum, spy) => sum + spy.mock.calls.filter(([name]) => name === 'href').length, 0);
    // A few passes over each, at every level: not one for each heading.
    expect(reads).toBeLessThan(50 * 20);
  });
});
