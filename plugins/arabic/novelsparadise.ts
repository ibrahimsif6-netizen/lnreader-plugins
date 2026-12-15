import { load } from 'cheerio';
import * as fetchLib from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import { defaultCover } from '@libs/defaultCover';

/**
 * Novels Paradise: the site's "np-light" reader, read through the app's WebView
 * when Cloudflare stands in the way.
 *
 * The old lightnovelwp-theme routes are gone: https://novelsparadise.site/series/
 * answers 404 and the whole catalogue moved under /np-light/. The listing is now
 * `article.series-card`, the series page `article.series-page` with
 * `.chapter-list a.chapter-row`, and the chapter text `.chapter-content`.
 *
 * The site also sits behind a Cloudflare managed challenge: a plain HTTP request
 * is answered with 403 and the "Just a moment..." page. A plugin cannot solve
 * that challenge by itself. The app can: `fetchViaWebview` renders the URL in a
 * hidden same-origin WebView, which passes the check the way a browser does, and
 * the cf_clearance cookie it earns lands in the app's cookie jar (Android's
 * WebView CookieManager), so later plain fetches carry it too.
 *
 * `fetchViaWebview` is only injected by app builds that ship the hidden WebView
 * host, so it is feature-detected. It is asked for a plain Chrome-on-Android
 * user agent, because the app's default is the WebView's own agent and this
 * site's firewall refuses that. Once the WebView has read a page the plugin
 * keeps using it for the rest of the session: cf_clearance only counts for the
 * user agent that earned it, so the plain fetch stays blocked here.
 */
const SITE = 'https://novelsparadise.site';
const READER = '/np-light';

/** How long the hidden WebView may take to show a page (the reference plugins use 45s). */
const WEBVIEW_TIMEOUT_MS = 45000;
/** Let the page finish painting after the selector appears. */
const WEBVIEW_SETTLE_MS = 300;

/**
 * The user agent the hidden WebView presents. LNReader's default is the WebView's
 * own agent (`getUserAgentSync`, the string carrying the "; wv" token that marks
 * an embedded WebView), and this site's firewall refuses that. This is the
 * reduced form Chrome on Android sends itself, where the OS version and model are
 * frozen to "Android 10" and "K"; 159 is the current Chrome for Android stable.
 */
const WEBVIEW_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36';

/**
 * Cloudflare's own pages. Waiting on one of these as well as the parser's
 * selector ends the WebView wait at a block page instead of running the timeout
 * out and reporting a slow page.
 */
const BLOCK_PAGE = '#challenge-form, #cf-error-details, .cf-error-details';

/** Markers only Cloudflare's block and challenge pages carry. */
const BLOCK_PAGE_MARKERS = [
  'id="challenge-form"',
  'id="cf-error-details"',
  'class="cf-error-details',
  'id="challenge-body-text"',
  'Why have I been blocked',
];

/** The element the parser needs on each page type, used as the WebView wait. */
const LIST_READY = 'article.series-card';
const NOVEL_READY = 'article.series-page';
const CHAPTER_READY = '.chapter-content';

/** Titles Cloudflare serves instead of the site when it refuses a request. */
const CHALLENGE_TITLES = [
  'just a moment...',
  'one moment...',
  'attention required! | cloudflare',
  'sorry, you have been blocked',
  'checking your browser',
  'bot verification',
  'access denied',
  'redirecting...',
];

const NO_WEBVIEW_HINT =
  'Cloudflare is blocking Novels Paradise and this LNReader build has no WebView fetch. Update the app, then retry.';

const BLOCKED_HINT =
  'Cloudflare is blocking Novels Paradise inside the app WebView as well: it served its own block page, so the site is refusing this app rather than asking for a check to be passed.';

const TIMEOUT_HINT =
  'The app WebView loaded Novels Paradise but the page did not show the content the plugin reads in time.';

const WEBVIEW_HINT = 'The app WebView could not read Novels Paradise.';

type WebviewFetchOptions = {
  waitForSelector?: string;
  timeoutMs?: number;
  settleMs?: number;
  /** Honoured by the app's hidden WebView host; the plugins-repo type predates it. */
  userAgent?: string;
};

type WebviewFetchResult = {
  ok: boolean;
  url?: string;
  title?: string;
  html: string;
};

type WebviewFetch = (
  url: string,
  options?: WebviewFetchOptions,
) => Promise<WebviewFetchResult>;

/** A plain request either gave the page or did not, and says why. */
type DirectFetch =
  { ok: true; html: string } | { ok: false; blocked: boolean; reason: string };

/**
 * The app injects `fetchViaWebview` into `require('@libs/fetch')` in builds that
 * ship the hidden WebView host; older builds have no such export. It is read off
 * the module object rather than imported by name, so that this plugin still
 * loads (and this file still type-checks) where the export is missing.
 */
const getWebviewFetch = (): WebviewFetch | undefined => {
  const lib = fetchLib as unknown as { fetchViaWebview?: WebviewFetch };
  const candidate = lib.fetchViaWebview;
  return typeof candidate === 'function' ? candidate : undefined;
};

const reasonOf = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : String(error);

class NovelsParadise implements Plugin.PluginBase {
  id = 'novelsparadise';
  name = 'Novels Paradise';
  icon = 'multisrc/lightnovelwp/novelsparadise/icon.png';
  site = SITE + '/';
  version = '2.1.1';

  /**
   * Set once the hidden WebView has read a page from this site. From then on
   * pages go straight there: cf_clearance is tied to the user agent that earned
   * it, and the plain fetch carries the app's own agent, so it keeps getting 403.
   */
  private preferWebview = false;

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

  /** The <title> of a page, trimmed, or an empty string. */
  private pageTitle(html: string): string {
    return (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim();
  }

  private isChallenge(html: string, status: number, mitigated: string | null) {
    if (mitigated === 'challenge' || mitigated === 'block') return true;
    if (status === 403 || status === 503) return true;
    if (BLOCK_PAGE_MARKERS.some(marker => html.indexOf(marker) !== -1)) {
      return true;
    }
    const title = this.pageTitle(html).toLowerCase();
    if (!title) return false;
    return CHALLENGE_TITLES.some(name => title.includes(name));
  }

  /**
   * One plain request. A Cloudflare check is reported back instead of thrown so
   * the caller can retry the same URL in the WebView; every other failure is
   * thrown as before.
   */
  private async fetchDirect(url: string): Promise<DirectFetch> {
    let res: Response;
    try {
      res = await fetchLib.fetchApi(url);
    } catch (error) {
      return {
        ok: false,
        blocked: false,
        reason: 'the request failed (' + reasonOf(error) + ')',
      };
    }

    const html = await res.text();
    const mitigated = res.headers?.get ? res.headers.get('cf-mitigated') : null;
    if (this.isChallenge(html, res.status, mitigated)) {
      return {
        ok: false,
        blocked: true,
        reason: `Cloudflare answered ${res.status}`,
      };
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
    return { ok: true, html };
  }

  /**
   * The page at `url` as HTML. The plain fetch is only tried until the WebView
   * has shown it is the path that works here; after that pages are read in the
   * WebView directly, because the cf_clearance it earns does not cover the app's
   * own user agent.
   */
  private async fetchHtml(url: string, ready: string): Promise<string> {
    if (this.preferWebview) {
      return this.fetchInWebview(url, ready);
    }

    const direct = await this.fetchDirect(url);
    if (direct.ok) return direct.html;

    const html = await this.fetchInWebview(url, ready, direct);
    this.preferWebview = true;
    return html;
  }

  /**
   * The page at `url` rendered in the app's hidden WebView with the Chrome user
   * agent above and the parser's selector as the ready signal, which a Cloudflare
   * page also satisfies so the wait ends there. A block page, a timeout and an
   * empty page each get their own error, so the reader can tell them apart.
   */
  private async fetchInWebview(
    url: string,
    ready: string,
    plain?: { blocked: boolean; reason: string },
  ): Promise<string> {
    const viaWebview = getWebviewFetch();
    if (!viaWebview) {
      if (!plain) throw new Error(NO_WEBVIEW_HINT);
      throw new Error(
        plain.blocked
          ? `${NO_WEBVIEW_HINT} (${plain.reason}.)`
          : `Could not reach Novels Paradise: ${plain.reason}.`,
      );
    }

    const details = plain ? ` Plain request: ${plain.reason}.` : '';
    let result: WebviewFetchResult | undefined;
    try {
      result = await viaWebview(url, {
        waitForSelector: `${ready}, ${BLOCK_PAGE}`,
        timeoutMs: WEBVIEW_TIMEOUT_MS,
        settleMs: WEBVIEW_SETTLE_MS,
        userAgent: WEBVIEW_USER_AGENT,
      });
    } catch (error) {
      const reason = reasonOf(error);
      throw new Error(
        /timed out/i.test(reason)
          ? `${TIMEOUT_HINT} (nothing matched ${ready} within ${
              WEBVIEW_TIMEOUT_MS / 1000
            }s).${details}`
          : `${WEBVIEW_HINT} (${reason}).${details}`,
      );
    }

    const html = result && typeof result.html === 'string' ? result.html : '';
    if (!html) {
      throw new Error(
        `${WEBVIEW_HINT} (the WebView returned an empty page).${details}`,
      );
    }
    if (this.isChallenge(html, 200, null)) {
      throw new Error(
        `${BLOCKED_HINT} (page title: ${
          this.pageTitle(html) || 'none'
        }).${details}`,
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
      LIST_READY,
    );
    return this.parseCards(html);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const path = this.normalizePath(novelPath);
    const html = await this.fetchHtml(SITE + path, NOVEL_READY);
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
    const html = await this.fetchHtml(SITE + path, CHAPTER_READY);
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
      LIST_READY,
    );
    return this.parseCards(html);
  }
}

export default new NovelsParadise();
