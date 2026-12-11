import { load as loadCheerio } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import { Filters, FilterTypes } from '@libs/filterInputs';

type ChapterJSON = {
  id: number;
  position: number;
  number: string;
  label: string;
  title: string;
  url: string;
  content_api?: string;
  date_iso: string;
};

type ChaptersIndex = {
  novel_id: number;
  total: number;
  chapters: ChapterJSON[];
};

type ChaptersManifest = {
  novel_id: number;
  total: number;
  pack_url: string;
  live_tail: ChapterJSON[];
};

type ChaptersPack = {
  novel_id: number;
  total: number;
  chapters: ChapterJSON[];
};

class GalaxyNovels implements Plugin.PluginBase {
  id = 'galaxynovels';
  name = 'Galaxy Novels';
  version = '1.1.5';
  icon = 'src/ar/galaxynovels/icon.png';
  site = 'https://galaxynovels.com/';

  filters = {
    sort: {
      label: 'Sort By',
      value: 'popular',
      options: [
        { label: 'Most Popular', value: 'popular' },
        { label: 'Newest', value: 'new' },
        { label: 'Recently Updated', value: 'recent' },
      ],
      type: FilterTypes.Picker,
    },
    period: {
      label: 'Period',
      value: 'month',
      options: [
        { label: 'Month', value: 'month' },
        { label: 'Week', value: 'week' },
        { label: 'All Time', value: 'all' },
      ],
      type: FilterTypes.Picker,
    },
  } satisfies Filters;

  private baseUrl = 'https://galaxynovels.com';

  private toChapterPath(url: string | undefined): string {
    if (!url) return '';
    return url.startsWith('http') ? new URL(url).pathname : url;
  }

  private toChapterItem(
    ch: ChapterJSON,
    novelPath: string,
  ): Plugin.ChapterItem {
    return {
      name: ch.label + (ch.title ? `: ${ch.title}` : ''),
      path: this.toChapterPath(ch.url) || `${novelPath}chapter-${ch.id}/`,
      chapterNumber: this.chapterNumber(ch) ?? undefined,
      releaseTime: ch.date_iso?.split('T')[0] || '',
    };
  }

  /**
   * The chapter number the site means, not the position it happens to store.
   * A live_tail entry can carry a position counted from the start of the tail
   * (1, 2, 3 …) instead of the chapter's real number, so the number in the
   * chapter URL comes first, then the `number` field, then the label, and the
   * position only for an entry that has nothing better.
   */
  private chapterNumber(ch: ChapterJSON): number | null {
    const fromUrl =
      typeof ch.url === 'string'
        ? ch.url.match(/\/chapter-(\d+)(?:\/|$)/)
        : null;
    if (fromUrl) {
      const number = Number(fromUrl[1]);
      if (Number.isFinite(number)) return number;
    }
    if (ch.number !== undefined && ch.number !== null && ch.number !== '') {
      const number = Number(ch.number);
      if (Number.isFinite(number)) return number;
    }
    const fromLabel =
      typeof ch.label === 'string' ? ch.label.match(/(\d+)\s*$/) : null;
    if (fromLabel) return Number(fromLabel[1]);
    if (typeof ch.position === 'number' && Number.isFinite(ch.position)) {
      return ch.position;
    }
    return null;
  }

  /**
   * The pack and the live tail as one list, oldest chapter first. Entries are
   * merged the way the site's own reader does it, except that the tail is
   * taken first: it holds the newest copy of a chapter, so a pack entry only
   * fills in chapters the tail does not already carry, whether it repeats the
   * same post id or the same chapter path under another id. The sort key is
   * the chapter number, never the stored position, so a tail whose positions
   * restart at 1 cannot scatter the newest chapters into the start of the
   * list.
   */
  private mergeChapters(
    packChapters: ChapterJSON[],
    liveTail: ChapterJSON[],
  ): ChapterJSON[] {
    const merged: ChapterJSON[] = [];
    const seenIds = new Set<number>();
    const seenPaths = new Set<string>();
    for (const ch of [...liveTail, ...packChapters]) {
      if (!ch || typeof ch.id !== 'number' || !ch.url) continue;
      const path = this.toChapterPath(ch.url);
      if (seenIds.has(ch.id) || seenPaths.has(path)) continue;
      seenIds.add(ch.id);
      seenPaths.add(path);
      merged.push(ch);
    }
    return merged.sort((a, b) => {
      const aNumber = this.chapterNumber(a);
      const bNumber = this.chapterNumber(b);
      if (aNumber === null || bNumber === null) {
        return aNumber === bNumber ? 0 : aNumber === null ? 1 : -1;
      }
      return aNumber - bNumber;
    });
  }

  // The novel page only renders the latest 30 chapters (data-per-page="30")
  // and the data-index-url endpoint is currently empty, so the full list is
  // read from the static chapter manifest instead: the manifest points at a
  // pack file holding every chapter, plus a live_tail with the newest ones.
  // The tail is merged with the pack the way the site's own reader does, so
  // chapters published after the pack was generated are included, and the
  // list is ordered by chapter number because a tail entry's position is not
  // always the chapter's real number (see chapterNumber). Anything missing or
  // malformed here returns null so parseNovel falls back to the page-derived
  // list instead of an empty chapter list.
  private async fetchManifestChapters(
    manifestUrl: string | undefined,
    novelPath: string,
  ): Promise<Plugin.ChapterItem[] | null> {
    if (!manifestUrl) return null;
    try {
      const manifestEndpoint = manifestUrl.startsWith('http')
        ? manifestUrl
        : `${this.baseUrl}${manifestUrl}`;
      const manifest = await this.fetchJson<ChaptersManifest>(manifestEndpoint);
      if (!manifest?.pack_url) return null;

      const packEndpoint = manifest.pack_url.startsWith('http')
        ? manifest.pack_url
        : `${this.baseUrl}${manifest.pack_url}`;
      const pack = await this.fetchJson<ChaptersPack>(packEndpoint);
      if (!pack || !Array.isArray(pack.chapters)) return null;

      const liveTail = Array.isArray(manifest.live_tail)
        ? manifest.live_tail
        : [];
      const merged = this.mergeChapters(pack.chapters, liveTail).filter(
        ch => this.chapterNumber(ch) !== null,
      );
      if (merged.length === 0) return null;

      return merged.map(ch => this.toChapterItem(ch, novelPath));
    } catch {
      return null;
    }
  }

  private async fetchHtml(url: string): Promise<string> {
    const res = await fetchApi(url);
    if (!res.ok) {
      throw new Error(`Could not reach site (${res.status})`);
    }
    return res.text();
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const res = await fetchApi(url);
    if (!res.ok) {
      throw new Error(`Could not reach site (${res.status})`);
    }
    return res.json() as Promise<T>;
  }

  async popularNovels(
    pageNo: number,
    {
      showLatestNovels,
      filters,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const sort = showLatestNovels ? 'new' : filters.sort.value;
    const period = filters.period.value;

    let url: string;
    if (sort === 'new') {
      url = `${this.baseUrl}/novels/?sort=new&page=${pageNo}`;
    } else if (sort === 'recent') {
      url = `${this.baseUrl}/recent/?page=${pageNo}`;
    } else {
      url = `${this.baseUrl}/novels/?sort=popular&period=${period}&page=${pageNo}`;
    }

    const html = await this.fetchHtml(url);
    const $ = loadCheerio(html);

    const novels: Plugin.NovelItem[] = [];
    $('article.wor-novel-card').each((_, el) => {
      const $el = $(el);
      const coverLink = $el.find('a.wor-novel-card__cover');
      const href = coverLink.attr('href');
      const img = $el.find('img.wor-cover-img');
      const cover = img.attr('data-src') || img.attr('src') || undefined;
      const title = $el.find('h3 a').text().trim();

      if (!href || !title) return;

      const path = new URL(href, this.site).pathname;

      novels.push({
        name: title,
        path,
        cover,
      });
    });

    return novels;
  }

  /**
   * Every chapter of a novel as the site's own manifest lists it, cached per
   * novel path so a session pays for it once. Only the chapter-path repair
   * below reads it.
   */
  private chapterLists = new Map<string, Promise<ChapterJSON[]>>();

  private fetchChapterList(novelPath: string): Promise<ChapterJSON[]> {
    const cached = this.chapterLists.get(novelPath);
    if (cached) return cached;
    const pending = (async () => {
      const html = await this.fetchHtml(`${this.baseUrl}${novelPath}`);
      const $ = loadCheerio(html);
      const manifestUrl = $('[data-wor-chapters-container]').attr(
        'data-manifest-url',
      );
      if (!manifestUrl) return [];
      const manifest = await this.fetchJson<ChaptersManifest>(
        manifestUrl.startsWith('http')
          ? manifestUrl
          : `${this.baseUrl}${manifestUrl}`,
      );
      if (!manifest?.pack_url) return [];
      const pack = await this.fetchJson<ChaptersPack>(
        manifest.pack_url.startsWith('http')
          ? manifest.pack_url
          : `${this.baseUrl}${manifest.pack_url}`,
      );
      if (!pack || !Array.isArray(pack.chapters)) return [];
      const liveTail = Array.isArray(manifest.live_tail)
        ? manifest.live_tail
        : [];
      return this.mergeChapters(pack.chapters, liveTail);
    })();
    this.chapterLists.set(novelPath, pending);
    pending.catch(() => this.chapterLists.delete(novelPath));
    return pending;
  }

  /**
   * The canonical path of the chapter a stored path points at. The app keeps
   * whatever path a plugin returned, and an earlier version of this plugin
   * returned `<novel>chapter-<post-id>/`, which the site answers with 404; a
   * path can also lose its slug. The post id is matched first, then the
   * chapter number, then the position.
   */
  private async resolveChapterPath(chapterPath: string): Promise<string> {
    const novelMatch = chapterPath.match(/^(.*\/novel\/[^/]+\/)/);
    const idMatch = chapterPath.match(/chapter-(\d+)/);
    if (!novelMatch || !idMatch) return '';
    const wanted = Number(idMatch[1]);
    const chapters = await this.fetchChapterList(novelMatch[1]);
    const hit =
      chapters.find(ch => ch.id === wanted) ||
      chapters.find(ch => Number(ch.number) === wanted) ||
      chapters.find(ch => ch.position === wanted);
    return hit ? this.toChapterPath(hit.url) : '';
  }

  /**
   * The chapter page, repairing the path once when the site answers 404: a
   * 404 means the stored path is not a chapter URL the site serves, so the
   * canonical path is looked up and fetched instead of failing the chapter.
   */
  private async fetchChapterHtml(chapterPath: string): Promise<string> {
    const res = await fetchApi(`${this.baseUrl}${chapterPath}`);
    if (res.ok) {
      return res.text();
    }
    if (res.status === 404) {
      const canonical = await this.resolveChapterPath(chapterPath).catch(
        () => '',
      );
      if (canonical && canonical !== chapterPath) {
        return this.fetchHtml(`${this.baseUrl}${canonical}`);
      }
    }
    throw new Error(`Could not reach site (${res.status})`);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const url = `${this.baseUrl}${novelPath}`;
    const html = await this.fetchHtml(url);
    const $ = loadCheerio(html);

    const title = $('h1').first().text().trim();
    const img = $('img.wor-cover-img').first();
    const cover = img.attr('data-src') || img.attr('src');
    const author = $('p.wor-single-hero__meta-text span').text().trim();
    const summary = $('.wor-single-summary__text').text().trim();

    const genres: string[] = [];
    $('a.wor-tag-pill').each((_, el) => {
      genres.push($(el).text().trim());
    });

    const statusText = $('span.wor-cover-status').text().trim();
    const statusMap: Record<string, string> = {
      'مستمرة': NovelStatus.Ongoing,
      'مكتملة': NovelStatus.Completed,
      'متوقفة': NovelStatus.OnHiatus,
    };
    const status = statusMap[statusText] || NovelStatus.Unknown;

    const chaptersContainer = $('[data-wor-chapters-container]');
    const chaptersIndexUrl = chaptersContainer.attr('data-index-url');
    const chaptersManifestUrl = chaptersContainer.attr('data-manifest-url');

    let chapters: Plugin.ChapterItem[] = [];

    const manifestChapters = await this.fetchManifestChapters(
      chaptersManifestUrl,
      novelPath,
    );
    if (manifestChapters && manifestChapters.length > 0) {
      chapters = manifestChapters;
    }

    if (chapters.length === 0 && chaptersIndexUrl) {
      try {
        const indexUrl = chaptersIndexUrl.startsWith('http')
          ? chaptersIndexUrl
          : `${this.baseUrl}${chaptersIndexUrl}`;
        const index = await this.fetchJson<ChaptersIndex>(indexUrl);

        chapters = index.chapters.map(ch => this.toChapterItem(ch, novelPath));
      } catch {
        // fallback to HTML parsing
      }
    }

    if (chapters.length === 0) {
      $('article.wor-novel-chapter-item').each((_, el) => {
        const $el = $(el);
        const chapterLink =
          $el.find('h3 a').attr('href') ||
          $el.find('a.wor-novel-chapter-item__num').attr('href');
        const chapterName =
          $el.find('h3 a').text().trim() ||
          $el.find('a.wor-novel-chapter-item__num').text().trim();
        const timeEl = $el.find('time');
        const releaseTime = timeEl.attr('datetime')?.split('T')[0] || '';

        if (!chapterLink) return;

        // Only the full permalink resolves on the site; the data-chapter-id
        // attribute holds the WordPress post id, and …/chapter-<post-id>/
        // answers 404.
        const path = this.toChapterPath(chapterLink);
        const numMatch = path.match(/chapter-(\d+)/);
        const chapterNumber = numMatch ? parseInt(numMatch[1]) : 0;

        chapters.push({
          name: chapterName,
          path,
          chapterNumber,
          releaseTime,
        });
      });
      // The page lists the newest chapter first (data-order="desc"), but the
      // app expects the oldest first.
      if (chaptersContainer.attr('data-order') === 'desc') chapters.reverse();
    }

    return {
      path: novelPath,
      name: title,
      cover,
      author: author || 'Unknown',
      genres: genres.join(', '),
      summary,
      status,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const html = await this.fetchChapterHtml(chapterPath);
    const $ = loadCheerio(html);
    // The page ships decoy and hidden elements that still carry text; drop
    // them first so a candidate that only has hidden text does not count as
    // the chapter body.
    $('[data-wor-decoy], [hidden]').remove();

    // The body is server-rendered inside the article marked up as
    // https://schema.org/Chapter, as the element with itemprop="text". Pick
    // the first candidate that actually carries text: a themed wrapper can be
    // present but empty, and cheerio selections are always truthy.
    for (const selector of [
      'article[itemtype*="Chapter"] [itemprop="text"]',
      '[itemprop="text"]',
      '[data-wor-reader-text]',
      '.wor-reader-text-surface',
    ]) {
      const candidate = $(selector);
      if (candidate.length && candidate.text().trim()) {
        return candidate.html() || '';
      }
    }

    // Throw rather than return placeholder text, which the reader would show
    // (and a download would save) as if it were the chapter.
    throw new Error('Chapter text not found on the page, open it in WebView.');
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const manifestUrl =
      'https://galaxynovels.com/wp-content/uploads/wor-reader-cache/search/manifest.json';
    const manifest = await this.fetchJson<{
      index: string;
    }>(manifestUrl);

    const searchIndex = await this.fetchJson<{
      items: {
        t: string;
        u: string;
        c: string;
        s: string;
      }[];
    }>(manifest.index);

    const term = searchTerm.toLowerCase();
    const filtered = searchIndex.items.filter(
      n => n.t.toLowerCase().includes(term) || n.s.toLowerCase().includes(term),
    );

    const limit = 20;
    const offset = (pageNo - 1) * limit;

    return filtered.slice(offset, offset + limit).map(novel => ({
      name: novel.t,
      path: novel.u,
      cover: novel.c.startsWith('http') ? novel.c : `${this.baseUrl}${novel.c}`,
    }));
  }
}

export default new GalaxyNovels();
