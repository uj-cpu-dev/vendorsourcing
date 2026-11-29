/**
 * RSS / Atom parsing.
 *
 * Every case here is something real feeds actually do. The happy path works
 * however you write the parser; these are the ones that turn into a blank
 * news page at 6am on a Monday.
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';

let parseFeed, stripHtml, parseDate, guidHash;

before(async () => {
  ({ parseFeed, stripHtml, parseDate, guidHash } = await import('../dist/worker/feed.js'));
});

const rss = (items) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"
     xmlns:media="http://search.yahoo.com/mrss/">
  <channel><title>Test</title>${items}</channel>
</rss>`;

describe('RSS', () => {
  test('reads a plain item', () => {
    const items = parseFeed(rss(`
      <item>
        <title>Existing-home sales report</title>
        <link>https://example.com/a</link>
        <guid>tag:example.com,2026:1</guid>
        <pubDate>Mon, 25 Aug 2026 09:00:00 GMT</pubDate>
        <description>Sales moved this month.</description>
      </item>`), 'https://example.com/feed');

    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'Existing-home sales report');
    assert.equal(items[0].url, 'https://example.com/a');
    assert.equal(items[0].summary, 'Sales moved this month.');
    assert.equal(items[0].publishedAt.toISOString(), '2026-08-25T09:00:00.000Z');
  });

  test('a single-item feed is still an array', () => {
    // fast-xml-parser gives an OBJECT when there is one <item> and an ARRAY
    // when there are two. A parser that assumes array crashes on quiet days.
    const one = parseFeed(rss(
      `<item><title>Only</title><link>https://e.com/1</link></item>`), 'https://e.com/f');
    const two = parseFeed(rss(
      `<item><title>A</title><link>https://e.com/1</link></item>
       <item><title>B</title><link>https://e.com/2</link></item>`), 'https://e.com/f');
    assert.equal(one.length, 1);
    assert.equal(two.length, 2);
  });

  test('CDATA content survives', () => {
    const items = parseFeed(rss(`
      <item>
        <title><![CDATA[Prices & rents]]></title>
        <link>https://e.com/x</link>
        <description><![CDATA[<p>A <strong>bold</strong> claim.</p>]]></description>
      </item>`), 'https://e.com/f');
    assert.equal(items[0].title, 'Prices & rents');
    assert.equal(items[0].summary, 'A bold claim.');
  });

  test('HTML entities are decoded, including numeric', () => {
    const items = parseFeed(rss(`
      <item>
        <title>Buyers &amp; sellers &#8212; what&#39;s next</title>
        <link>https://e.com/y</link>
      </item>`), 'https://e.com/f');
    assert.equal(items[0].title, "Buyers & sellers — what's next");
  });

  test('an item with no title or no link is dropped', () => {
    const items = parseFeed(rss(`
      <item><link>https://e.com/no-title</link></item>
      <item><title>No link anywhere</title></item>
      <item><title>Good</title><link>https://e.com/ok</link></item>`), 'https://e.com/f');
    assert.equal(items.length, 1, 'a blank card is worse than a missing one');
    assert.equal(items[0].title, 'Good');
  });

  test('a guid that is a URL works as the link', () => {
    const items = parseFeed(rss(`
      <item><title>Guid only</title>
      <guid isPermaLink="true">https://e.com/from-guid</guid></item>`), 'https://e.com/f');
    assert.equal(items[0].url, 'https://e.com/from-guid');
  });

  test('relative links are made absolute against the feed URL', () => {
    const items = parseFeed(rss(`
      <item><title>Relative</title><link>/news/story</link></item>`),
      'https://example.com/rss/feed.xml');
    assert.equal(items[0].url, 'https://example.com/news/story');
  });

  test('images come from enclosure, media:content, or the body', () => {
    const enc = parseFeed(rss(`
      <item><title>A</title><link>https://e.com/1</link>
      <enclosure url="https://e.com/a.jpg" type="image/jpeg"/></item>`), 'https://e.com/f');
    assert.equal(enc[0].imageUrl, 'https://e.com/a.jpg');

    const media = parseFeed(rss(`
      <item><title>B</title><link>https://e.com/2</link>
      <media:content url="https://e.com/b.png"/></item>`), 'https://e.com/f');
    assert.equal(media[0].imageUrl, 'https://e.com/b.png');

    const inline = parseFeed(rss(`
      <item><title>C</title><link>https://e.com/3</link>
      <description><![CDATA[<img src="/img/c.webp"> text]]></description></item>`),
      'https://e.com/feed');
    assert.equal(inline[0].imageUrl, 'https://e.com/img/c.webp');
  });

  test('a tracking pixel is not treated as an image', () => {
    const items = parseFeed(rss(`
      <item><title>D</title><link>https://e.com/4</link>
      <description><![CDATA[<img src="https://track.example/p?id=1"> body]]></description>
      </item>`), 'https://e.com/f');
    assert.equal(items[0].imageUrl, null);
  });

  test('dc:creator is used as the author', () => {
    const items = parseFeed(rss(`
      <item><title>E</title><link>https://e.com/5</link>
      <dc:creator>Jane Roe</dc:creator></item>`), 'https://e.com/f');
    assert.equal(items[0].author, 'Jane Roe');
  });

  test('categories become lowercase, de-duplicated topics', () => {
    const items = parseFeed(rss(`
      <item><title>F</title><link>https://e.com/6</link>
      <category>Housing</category><category>housing</category>
      <category>Rates</category></item>`), 'https://e.com/f');
    assert.deepEqual(items[0].topics, ['housing', 'rates']);
  });
});

describe('Atom', () => {
  test('reads entries and the alternate link', () => {
    const items = parseFeed(`<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <title>Atom story</title>
          <link rel="edit" href="https://e.com/edit/1"/>
          <link rel="alternate" href="https://e.com/story/1"/>
          <id>urn:uuid:1</id>
          <published>2026-08-24T10:00:00Z</published>
          <summary>Short summary.</summary>
        </entry>
      </feed>`, 'https://e.com/atom');

    assert.equal(items.length, 1);
    assert.equal(items[0].url, 'https://e.com/story/1', 'not the edit link');
    assert.equal(items[0].summary, 'Short summary.');
  });
});

describe('robustness', () => {
  test('malformed XML returns nothing rather than throwing', () => {
    assert.deepEqual(parseFeed('<rss><channel><item>oh dear', 'https://e.com/f'), []);
    assert.deepEqual(parseFeed('', 'https://e.com/f'), []);
    assert.deepEqual(parseFeed('<html><body>Not a feed</body></html>', 'https://e.com/f'), []);
  });

  test('a missing date falls back to now, not to 1970', () => {
    const items = parseFeed(rss(`
      <item><title>Undated</title><link>https://e.com/u</link></item>`), 'https://e.com/f');
    const age = Date.now() - items[0].publishedAt.getTime();
    assert.ok(age < 5000, 'an undated item must not sort to the bottom forever');
  });

  test('an unparseable date falls back rather than dropping the article', () => {
    const d = parseDate('next Tuesday-ish');
    assert.ok(!Number.isNaN(d.getTime()));
  });

  test('a future date is clamped', () => {
    // A publisher with a fast clock should not pin itself to the top of the
    // page for the next two hours.
    const future = new Date(Date.now() + 6 * 3600_000).toISOString();
    const d = parseDate(future);
    assert.ok(d.getTime() <= Date.now() + 1000);
  });

  test('script and style content is stripped, not rendered', () => {
    const out = stripHtml('<script>alert(1)</script><p>Real text</p><style>p{}</style>');
    assert.equal(out, 'Real text');
    assert.ok(!out.includes('alert'));
  });

  test('long summaries truncate at a word boundary', () => {
    const long = 'word '.repeat(200);
    const out = stripHtml(long, 100);
    assert.ok(out.length <= 101);
    assert.ok(out.endsWith('…'));
    assert.ok(!out.includes('wor…'), 'must not cut mid-word');
  });

  test('the dedupe key is stable and prefers the guid', () => {
    // The same story fetched twice must hash identically, or every poll
    // would insert duplicates.
    assert.equal(guidHash('g1', 'https://a'), guidHash('g1', 'https://b'),
      'guid wins over url — publishers rewrite URLs, guids are stable');
    assert.notEqual(guidHash('g1', 'https://a'), guidHash('g2', 'https://a'));
    assert.equal(guidHash('', 'https://a'), guidHash('', 'https://a'));
  });
});
