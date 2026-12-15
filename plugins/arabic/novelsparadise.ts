import { load } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import { defaultCover } from '@libs/defaultCover';

/**
 * Novels Paradise: rewritten for the site's "np-light" reader.
 *
 * The old lightnovelwp-theme routes are gone: https://novelsparadise.site/series/
 * answers 404 and the whole catalogue moved under /np-light/. The listing is now
 * `article.series-card`, the series page `article.series-page` with
 * `.chapter-list a.chapter-row`, and the chapter text `.chapter-content`.
 *
 * The site also sits behind a Cloudflare managed challenge: a plain HTTP request
 * gets 403 with the "Just a moment..." page. Nothing in a plugin can solve that
 * challenge. The app's WebView can, and LNReader's HTTP client shares Android's
 * WebView cookie jar (WebViewCookieJar.kt in the app), so opening the source
 * once in the WebView stores cf_clearance and later fetches carry it.
 */
const SITE = 'https://novelsparadise.site';
const READER = '/np-light';

/** Titles Cloudflare serves instead of the site when it refuses a request. */
const CHALLENGE_TITLES = [
  'just a moment...',
  'attention required! | cloudflare',
  'sorry, you have been blocked',
  'checking your browser',
  'bot verification',
  'access denied',
];

const CHALLENGE_HINT =
  'Cloudflare is blocking Novels Paradise (403). Open this source in the app WebView once, wait until the site itself loads, then come back and retry.';

class NovelsParadise implements Plugin.PluginBase {
  id = 'novelsparadise';
  name = 'Novels Paradise';
  icon = 'multisrc/lightnovelwp/novelsparadise/icon.png';
  site = SITE + '/';
  version = '2.0.0';

  /** Absolute URL for a src/href the site returned relative. */
  private absolute(url?: string): string {
    const value = (url || '').trim();
    if (!value) return '';
    if (/^https?:\/\//i.test(value)) return value;
    if (value.startsWith('//')) return 'https:' + value;
    return SITE + (value.startsWith('/') ? value : '/' + value);
  }

  /** Site path (leading slash, no host) for a link. */
  private pathOf(href?: string): string {
    let path = (href || '').trim();
    if (!path) return '';
    if (path.startsWith(SITE)) path = path.slice(SITE.length);
    if (!path.startsWith('/')) path = '/' + path;
    return path;
  }

  /**
   * Library entries saved by the old plugin point at /series/<slug>, which now
   * 404s. The slugs themselves are unchanged, so map the old path onto the new
   * reader instead of losing the entry.
   */
  private normalizePath(novelPath: string): string {
    let path = this.pathOf(novelPath);
    if (path.startsWith('/series/')) {
      path = READER + path;
    }
    if (!path.endsWith('/')) path += '/';
    return path;
  }

  private hostOf(url: string): string {
    return (url.split('://')[1] || '').split('/')[0].replace(/^www\./i, '');
  }

  private isChallenge(html: string, status: number, mitigated: string | null) {
    if (mitigated === 'challenge' || mitigated === 'block') return true;
    if (status === 403 || status === 503) return true;
    const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '')
      .trim()
      .toLowerCase();
    if (!title) return false;
    return CHALLENGE_TITLES.some(name => title.includes(name));
  }

  private async fetchHtml(url: string): Promise<string> {
    const res = await fetchApi(url);
    const html = await res.text();
    const mitigated = res.headers?.get ? res.headers.get('cf-mitigated') : null;
    if (this.isChallenge(html, res.status, mitigated)) {
      throw new Error(CHALLENGE_HINT);
    }
    if (!res.ok) {
      throw new Error(`Could not reach site (${res.status}).`);
    }
    // A redirect to another host means the site moved to a new domain.
    const finalUrl = res.url || url;
    if (this.hostOf(finalUrl) && this.hostOf(finalUrl) !== this.hostOf(url)) {
      throw new Error(
        `The site redirected to ${finalUrl}. Novels Paradise may have moved to a new domain.`,
      );
    }
    return html;
  }

  /**
   * Novel cards. The catalogue, search results and trending page all use
   * `article.series-card`; the home page mixes in poster cards, so the same
   * reader also accepts `article.web-poster-card` by taking any
   * /series/<slug>/ link inside an article.
   */
  private parseCards(html: string): Plugin.NovelItem[] {
    const $ = load(html);
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    $('a[href*="/series/"]').each((_, el) => {
      const link = $(el);
      const path = this.pathOf(link.attr('href'));
      // Series pages only: skip chapter links and list filters.
      if (!/^\/np-light\/series\/[^/]+\/?$/.test(path)) return;
      if (seen.has(path)) return;

      const card = link.closest('article');
      const img = (card.length ? card.find('img') : link.find('img')).first();
      const name = (
        card.find('h2').first().text() ||
        card.find('h3').first().text() ||
        link.text() ||
        img.attr('alt') ||
        ''
      ).trim();
      if (!name) return;

      seen.add(path);
      novels.push({
        name,
        path,
        cover:
          this.absolute(img.attr('src') || img.attr('data-src')) ||
          defaultCover,
      });
    });

    return novels;
  }

  async popularNovels(
    pageNo: number,
    { showLatestNovels }: Plugin.PopularNovelsOptions,
  ): Promise<Plugin.NovelItem[]> {
    // Trending = the site's own "رائجة" ranking; series-list = whole catalogue
    // in the site's default (newest first) order, which serves as "latest".
    const section = showLatestNovels ? '/series-list/' : '/trending/';
    const html = await this.fetchHtml(
      `${SITE}${READER}${section}?page=${pageNo}`,
    );
    return this.parseCards(html);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const path = this.normalizePath(novelPath);
    const html = await this.fetchHtml(SITE + path);
    const $ = load(html);

    const article = $('article.series-page').first();
    const page = article.length ? article : $('main');

    const novel: Plugin.SourceNovel = {
      path,
      name: (page.find('h1').first().text() || $('h1').first().text()).trim(),
      cover: '',
      genres: '',
      summary: '',
      author: '',
      status: NovelStatus.Unknown,
      chapters: [],
    };

    const cover =
      page.find('img.series-cover-poster').attr('src') ||
      page.find('img').first().attr('src');
    novel.cover = this.absolute(cover) || defaultCover;

    // <dl class="series-info-list"> holds the language, author and year.
    page.find('dl.series-info-list > div').each((_, row) => {
      const label = $(row).find('dt').first().text().trim();
      const value = $(row).find('dd').first().text().trim();
      if (/المؤلف|author/i.test(label) && value) novel.author = value;
    });

    // data-series-status carries the English status ("Ongoing").
    const statusText = (
      page.find('[data-series-status]').attr('data-series-status') ||
      page.find('.series-status-badge').first().text() ||
      ''
    )
      .trim()
      .toLowerCase();
    if (/ongoing|مستمرة/.test(statusText)) novel.status = NovelStatus.Ongoing;
    else if (/completed|مكتملة/.test(statusText))
      novel.status = NovelStatus.Completed;
    else if (/hiatus|متوقفة/.test(statusText))
      novel.status = NovelStatus.OnHiatus;

    novel.genres = page
      .find('.tag-list a')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .join(', ');

    const description = page.find('.description .description-full').first();
    const shortDescription = page
      .find('.description .description-short')
      .first();
    const summaryBlock = description.length ? description : shortDescription;
    if (summaryBlock.length) {
      const paragraphs: string[] = [];
      summaryBlock.find('p').each((_, el) => {
        const text = $(el).text().trim();
        if (text) paragraphs.push(text);
      });
      novel.summary = paragraphs.length
        ? paragraphs.join('\n\n')
        : summaryBlock.text().trim();
    }

    const chapters: Plugin.ChapterItem[] = [];
    const seen = new Set<string>();
    page.find('.chapter-list a.chapter-row').each((_, el) => {
      const row = $(el);
      const chapterPath = this.pathOf(row.attr('href'));
      if (!chapterPath || seen.has(chapterPath)) return;
      seen.add(chapterPath);

      const label = row.find('span').first().text().trim() || row.text().trim();
      const number =
        Number(row.attr('data-chapter-number')) ||
        Number((chapterPath.match(/chapter-([\d.]+)/) || [])[1]) ||
        0;
      const releaseTime = row.find('time').first().text().trim();

      chapters.push({
        name: label.replace(/^\s*[\d.]+\s*[-–]\s*/, '').trim() || label,
        path: chapterPath,
        chapterNumber: number,
        releaseTime: releaseTime ? releaseTime.replace(' ', 'T') : undefined,
      });
    });

    // The site lists newest first; the reader expects the first chapter first.
    chapters.sort((a, b) => (a.chapterNumber || 0) - (b.chapterNumber || 0));
    novel.chapters = chapters;

    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const path = this.pathOf(chapterPath);
    const html = await this.fetchHtml(SITE + path);
    const $ = load(html);

    // The text lives in `.chapter-content` inside `article.reader`. The rest of
    // the article is navigation, ads and comments, so take the block itself.
    const content = $('article.reader .chapter-content').first();
    if (!content.length) {
      throw new Error(
        'Chapter text not found on the page. The site layout may have changed.',
      );
    }

    content.find('script, style, noscript, iframe, ins, form').remove();

    const pageUrl = SITE + path;
    content.find('img').each((_, el) => {
      const img = $(el);
      let src = img.attr('src');
      if (!src || src.startsWith('data:')) {
        src = img.attr('data-lazy-src') || img.attr('data-src') || src;
      }
      if (!src) return;
      img.attr('src', this.absolute(src));
    });

    // The reader renders this HTML as is, so drop handlers and script URLs.
    content.find('*').each((_, el) => {
      const node = $(el);
      for (const name of Object.keys(el.attribs || {})) {
        if (/^on/i.test(name)) {
          node.removeAttr(name);
        } else if (name === 'href' || name === 'src') {
          const value = (el.attribs[name] || '')
            .split('')
            .filter(char => char.charCodeAt(0) > 32)
            .join('')
            .toLowerCase();
          if (
            /^(javascript|vbscript):/.test(value) ||
            (value.startsWith('data:') && !value.startsWith('data:image/'))
          ) {
            node.removeAttr(name);
          }
        }
      }
    });

    const blocks: string[] = [];
    content.find('p, img').each((_, el) => {
      const node = $(el);
      if (node.is('img')) {
        if (!node.parents('p').length) blocks.push($.html(node));
      } else if (node.text().trim() || node.find('img').length) {
        blocks.push($.html(node));
      }
    });

    if (!blocks.length) {
      throw new Error(
        'Chapter text is empty on the page. The site layout may have changed.',
      );
    }

    return blocks.join('\n');
  }

  async searchNovels(
    searchTerm: string,
    page: number,
  ): Promise<Plugin.NovelItem[]> {
    const html = await this.fetchHtml(
      `${SITE}${READER}/search/?q=${encodeURIComponent(
        searchTerm,
      )}&page=${page}`,
    );
    return this.parseCards(html);
  }
}

export default new NovelsParadise();
