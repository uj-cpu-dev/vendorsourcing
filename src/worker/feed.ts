import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

/**
 * RSS / Atom parsing.
 *
 * Pure functions, no network — so the awkward cases can be tested against
 * fixture strings rather than by hitting NAR's servers and hoping they publish
 * something malformed.
 *
 * Real feeds are messier than the specs suggest:
 *   - RSS 2.0 and Atom use entirely different element names for the same thing
 *   - a feed with ONE item parses as an object, not an array
 *   - titles arrive HTML-escaped, sometimes twice
 *   - <description> is often a full HTML article body
 *   - dates come as RFC-822, ISO-8601, or something invented on the day
 *   - images hide in <enclosure>, <media:content>, or inline <img> in the body
 */

export interface ParsedItem {
  guid: string;
  guidHash: string;
  title: string;
  summary: string | null;
  url: string;
  imageUrl: string | null;
  author: string | null;
  publishedAt: Date;
  topics: string[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  // CDATA is how publishers smuggle HTML through XML. Without this the
  // content silently disappears.
  cdataPropName: '#cdata',
  trimValues: true,
  // Never coerce: a title of "2024" must stay a string, and a guid of
  // "0012345" must not lose its leading zeros.
  parseTagValue: false,
  parseAttributeValue: false,
});

/** XML gives us string | object | array depending on the document. Flatten. */
function text(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === 'object') {
    const o = node as Record<string, unknown>;
    if ('#cdata' in o) return text(o['#cdata']);
    if ('#text' in o) return text(o['#text']);
  }
  return '';
}

/** One item or many — always give the caller an array. */
function list(node: unknown): unknown[] {
  if (node == null) return [];
  return Array.isArray(node) ? node : [node];
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
  mdash: '—', ndash: '–', hellip: '…',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, name: string) => {
    if (name.startsWith('#x') || name.startsWith('#X')) {
      const cp = parseInt(name.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : whole;
    }
    if (name.startsWith('#')) {
      const cp = parseInt(name.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : whole;
    }
    return ENTITIES[name] ?? whole;
  });
}

/**
 * HTML to plain text.
 *
 * Feed summaries are frequently a whole article body. We render this in the
 * browser as text, never as HTML, so stripping tags here is belt AND braces:
 * even if a future component got careless with dangerouslySetInnerHTML, there
 * would be no markup left to execute.
 */
export function stripHtml(html: string, maxLength = 400): string {
  const text = decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ').trim();

  if (text.length <= maxLength) return text;
  // Cut at a word boundary, not mid-word.
  const cut = text.slice(0, maxLength);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxLength * 0.6 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

/**
 * Dates.
 *
 * `new Date(string)` handles RFC-822 and ISO-8601, which covers essentially
 * every real feed. What it also does is return `Invalid Date` rather than
 * throwing — so the check is mandatory, and a missing or unparseable date
 * falls back to "now" rather than dropping the article. A wrong timestamp is
 * a smaller loss than a missing story.
 */
export function parseDate(raw: string, fallback = new Date()): Date {
  if (!raw) return fallback;
  const d = new Date(raw.trim());
  if (Number.isNaN(d.getTime())) return fallback;
  // A feed with a clock an hour fast should not pin itself to the top of the
  // page forever. Clamp anything implausibly future to now.
  if (d.getTime() > Date.now() + 3600_000) return fallback;
  return d;
}

/** Stable dedupe key. Prefer the publisher's guid; fall back to the URL. */
export function guidHash(guid: string, url: string): string {
  return createHash('sha256').update(guid || url).digest('hex').slice(0, 32);
}

/** Absolutise a relative link against the feed's own URL. */
function absolute(href: string, base: string): string {
  try { return new URL(href, base).toString(); } catch { return href; }
}

function findImage(entry: Record<string, unknown>, body: string, base: string): string | null {
  // 1. RSS <enclosure url="..." type="image/...">
  for (const enc of list(entry.enclosure)) {
    const e = enc as Record<string, unknown>;
    const type = String(e['@type'] ?? '');
    const url = String(e['@url'] ?? '');
    if (url && (type.startsWith('image/') || !type)) return absolute(url, base);
  }
  // 2. Media RSS
  for (const key of ['media:content', 'media:thumbnail']) {
    for (const m of list(entry[key])) {
      const url = String((m as Record<string, unknown>)['@url'] ?? '');
      if (url) return absolute(url, base);
    }
  }
  // 3. First <img> in the body — last resort, often a tracking pixel, so
  //    require a plausible extension.
  const img = /<img[^>]+src=["']([^"']+)["']/i.exec(body);
  if (img?.[1] && /\.(jpe?g|png|webp|avif)/i.test(img[1])) {
    return absolute(img[1], base);
  }
  return null;
}

function findLink(entry: Record<string, unknown>, base: string): string {
  // Atom: <link rel="alternate" href="..."/>, possibly several.
  for (const l of list(entry.link)) {
    if (typeof l === 'string' && l.trim()) return absolute(l.trim(), base);
    const o = l as Record<string, unknown>;
    const rel = String(o['@rel'] ?? 'alternate');
    const href = String(o['@href'] ?? '');
    if (href && rel === 'alternate') return absolute(href, base);
  }
  // RSS sometimes only has a guid, and it is often the URL.
  const guid = text(entry.guid);
  if (/^https?:\/\//i.test(guid)) return guid;
  return '';
}

export function parseFeed(xml: string, feedUrl: string): ParsedItem[] {
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml) as Record<string, unknown>;
  } catch {
    return [];
  }

  const rss = doc.rss as Record<string, unknown> | undefined;
  const channel = rss?.channel as Record<string, unknown> | undefined;
  const atom = doc.feed as Record<string, unknown> | undefined;

  const entries = channel ? list(channel.item) : atom ? list(atom.entry) : [];
  const items: ParsedItem[] = [];

  for (const raw of entries) {
    const e = raw as Record<string, unknown>;

    const title = decodeEntities(text(e.title)).trim();
    const url = findLink(e, feedUrl);
    // No title or no link means nothing we can render or link to. Skip rather
    // than storing a row that renders as a blank card.
    if (!title || !url) continue;

    const body = text(e['content:encoded']) || text(e.description)
      || text(e.summary) || text(e.content);

    const guid = text(e.guid) || text(e.id) || url;

    const category = list(e.category)
      .map((c) => (typeof c === 'string' ? c : text(c) || String((c as Record<string, unknown>)['@term'] ?? '')))
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 6);

    items.push({
      guid,
      guidHash: guidHash(guid, url),
      title,
      summary: body ? stripHtml(body) || null : null,
      url,
      imageUrl: findImage(e, body, feedUrl),
      author: (text(e['dc:creator']) || text(e.author) || text((e.author as Record<string, unknown>)?.name))
        .trim() || null,
      publishedAt: parseDate(
        text(e.pubDate) || text(e.published) || text(e.updated) || text(e['dc:date']),
      ),
      topics: [...new Set(category)],
    });
  }

  return items;
}
