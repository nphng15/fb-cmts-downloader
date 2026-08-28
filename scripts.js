// ==UserScript==
// @name         Facebook Comments -> Obsidian v7
// @namespace    local.fb.obsidian
// @version      7.0.0
// @description  Export Facebook comments/replies + images to Obsidian
//
// @match        https://www.facebook.com/*
// @match        https://facebook.com/*
//
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
//
// @connect      127.0.0.1
// @connect      localhost
// @connect      facebook.com
// @connect      www.facebook.com
// @connect      *.facebook.com
// @connect      fbcdn.net
// @connect      *.fbcdn.net
// @connect      xx.fbcdn.net
// @connect      *.xx.fbcdn.net
//
// @run-at       document-idle
// ==/UserScript==

(async () => {
  'use strict';

  // ============================================================
  // CONFIG
  // ============================================================

  const CONFIG = {
    OBSIDIAN_URL: 'https://127.0.0.1:27124',
    OBSIDIAN_KEY: '9ea83183252b0da45a64db7b731c7420f44a6cf5aa43761e50ffe4e2bd8e8d72',

    IMAGE_FOLDER: '01_Assets/Facebook/Images',

    IMAGE_CONCURRENCY: 3,

    // Reply expansion
    MAX_REPLY_CLICKS: 300,
    REPLY_CLICK_WAIT: 850,
    REPLY_EMPTY_WAIT: 600,
    REPLY_STABLE_ROUNDS: 4,

    // Lazy load
    COMMENT_SCROLL_WAIT: 150,
    PRELOAD_FINAL_WAIT: 800,

    // Viewer
    VIEWER_TIMEOUT: 20000,
    VIEWER_POLL: 350,
    VIEWER_MIN_WAIT: 3500,
    VIEWER_SETTLE: 1500,

    VIEWER_EARLY_WIDTH: 1600,
    VIEWER_EARLY_HEIGHT: 1000,

    MIN_ATTACHMENT_SIZE: 70,
    MIN_VIEWER_SIZE: 250,

    // Dedupe
    ENABLE_MANUAL_DEDUPE: true
  };

  const RESOLVER_PREFIX =
    'fb_obsidian_resolver_';

  let running = false;
  let statusEl = null;
  let lastMarkdown = '';

  // ============================================================
  // UTILS
  // ============================================================

  const sleep = ms =>
    new Promise(resolve => setTimeout(resolve, ms));

  const clean = value =>
    String(value || '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const normalizeFullText = value =>
    clean(value).toLowerCase();

  const pad = (value, length = 2) =>
    String(value).padStart(length, '0');

  function setStatus(text, type = 'info') {
    console.log('[FB->Obsidian]', text);

    if (!statusEl) return;

    statusEl.textContent = text;

    statusEl.style.background =
      {
        info: '#222',
        success: '#176b3a',
        warn: '#7c5b12',
        error: '#8b1e1e'
      }[type] || '#222';
  }

  function encodePath(path) {
    return String(path)
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/');
  }

  function makeId() {
    return (
      Date.now().toString(36) +
      '_' +
      Math.random()
        .toString(36)
        .slice(2)
    );
  }

  function extensionFromType(type) {
    const map = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/avif': 'avif'
    };

    return (
      map[
        String(type || '')
          .split(';')[0]
          .trim()
          .toLowerCase()
      ] || 'jpg'
    );
  }

  // ============================================================
  // FACEBOOK HELPERS
  // ============================================================

  function isFbImage(url) {
    try {
      const host =
        new URL(url).hostname.toLowerCase();

      return (
        host.startsWith('scontent') &&
        host.endsWith('.fbcdn.net')
      );
    } catch {
      return false;
    }
  }

  function isPhotoUrl(url) {
    try {
      const u = new URL(url);

      const host =
        u.hostname.toLowerCase();

      if (
        host !== 'facebook.com' &&
        host !== 'www.facebook.com'
      ) {
        return false;
      }

      return (
        /\/photo\.php/i.test(u.pathname) ||
        /\/photo\//i.test(u.pathname) ||
        /\/photos\//i.test(u.pathname) ||
        u.searchParams.has('fbid')
      );
    } catch {
      return false;
    }
  }

  function looksResized(url) {
    if (!url) return false;

    return (
      /[?&](?:stp|cstp|ctp)=/i.test(url) ||
      /(?:^|[_?&])s\d+x\d+/i.test(url) ||
      /(?:^|[_?&])p\d+x\d+/i.test(url) ||
      /mx\d+x\d+/i.test(url)
    );
  }

  // ============================================================
  // ARTICLE OWNERSHIP
  // ============================================================

  function belongsToArticle(element, article) {
    return (
      element &&
      element.closest('[role="article"]') === article
    );
  }

  // ============================================================
  // PARSE COMMENT LABEL
  // ============================================================

  function removeTimestamp(label) {
    return String(label || '')
      .replace(
        /\s+(?:about\s+)?(?:a|an|\d+)\s+(?:second|seconds|minute|minutes|hour|hours|day|days|week|weeks|month|months|year|years)\s+ago.*$/i,
        ''
      )
      .trim();
  }

  function parseArticle(article) {
    const label =
      removeTimestamp(
        article.getAttribute('aria-label')
      );

    let match =
      label.match(
        /^Reply by (.+?) to (.+?)'s (comment|reply)$/i
      );

    if (match) {
      return {
        type: 'reply',
        author: clean(match[1]),
        replyTo: clean(match[2])
      };
    }

    match =
      label.match(/^Comment by (.+)$/i);

    if (match) {
      return {
        type: 'comment',
        author: clean(match[1]),
        replyTo: ''
      };
    }

    return null;
  }

  // ============================================================
  // TEXT EXTRACTION
  // ============================================================

  function extractText(article) {
    const candidates = [];

    const containers = [
      article,
      ...article.querySelectorAll('div')
    ];

    for (const container of containers) {
      if (
        container !== article &&
        !belongsToArticle(container, article)
      ) {
        continue;
      }

      const parts = [];

      for (
        const child of
        container.children || []
      ) {
        if (
          child.tagName !== 'DIV' ||
          child.getAttribute('dir') !== 'auto'
        ) {
          continue;
        }

        if (
          !belongsToArticle(child, article)
        ) {
          continue;
        }

        const text =
          clean(child.innerText);

        if (text) {
          parts.push(text);
        }
      }

      if (parts.length) {
        candidates.push(
          clean(parts.join(' '))
        );
      }
    }

    candidates.sort(
      (a, b) => b.length - a.length
    );

    return candidates[0] || '';
  }

  // ============================================================
  // FULL TEXT FOR MANUAL DEDUPE
  // ============================================================

  function extractFullArticleText(article) {
    /*
     * Lấy full text của chính article.
     *
     * Cố tình giữ cả context bên trong article
     * để dùng riêng cho bước dedupe.
     */
    return clean(article.innerText || '');
  }

  // ============================================================
  // IMAGE HELPERS
  // ============================================================

  function isAvatar(img) {
    if (!img) return false;

    const alt =
      clean(img.alt).toLowerCase();

    return (
      alt.includes('profile picture') ||
      alt.includes('ảnh đại diện') ||
      alt.includes('avatar')
    );
  }

  // ============================================================
  // EXTRACT IMAGES
  // ============================================================

  function extractImages(article) {
    const result = [];
    const seen = new Set();

    // ----------------------------------------------------------
    // PHOTO LINKS
    // ----------------------------------------------------------

    for (
      const anchor of
      article.querySelectorAll('a[href]')
    ) {
      if (
        !belongsToArticle(anchor, article)
      ) {
        continue;
      }

      const photoUrl =
        anchor.href || '';

      if (!isPhotoUrl(photoUrl)) {
        continue;
      }

      const img =
        anchor.querySelector('img');

      if (
        img &&
        !belongsToArticle(img, article)
      ) {
        continue;
      }

      if (isAvatar(img)) {
        continue;
      }

      const rect =
        anchor.getBoundingClientRect();

      const width =
        Math.max(
          rect.width || 0,
          img?.naturalWidth || 0
        );

      const height =
        Math.max(
          rect.height || 0,
          img?.naturalHeight || 0
        );

      if (
        width < CONFIG.MIN_ATTACHMENT_SIZE &&
        height < CONFIG.MIN_ATTACHMENT_SIZE
      ) {
        continue;
      }

      if (seen.has(photoUrl)) {
        continue;
      }

      const src =
        img?.currentSrc ||
        img?.src ||
        '';

      seen.add(photoUrl);

      result.push({
        photoUrl,
        thumbnailUrl:
          isFbImage(src)
            ? src
            : ''
      });
    }

    // ----------------------------------------------------------
    // RAW IMG FALLBACK
    // ----------------------------------------------------------

    for (
      const img of
      article.querySelectorAll('img')
    ) {
      if (
        !belongsToArticle(img, article)
      ) {
        continue;
      }

      if (isAvatar(img)) {
        continue;
      }

      const src =
        img.currentSrc ||
        img.src ||
        '';

      if (!isFbImage(src)) {
        continue;
      }

      const rect =
        img.getBoundingClientRect();

      const width =
        Math.max(
          rect.width || 0,
          img.naturalWidth || 0
        );

      const height =
        Math.max(
          rect.height || 0,
          img.naturalHeight || 0
        );

      if (
        width < CONFIG.MIN_ATTACHMENT_SIZE ||
        height < CONFIG.MIN_ATTACHMENT_SIZE
      ) {
        continue;
      }

      const anchor =
        img.closest('a[href]');

      const photoUrl =
        anchor &&
        belongsToArticle(anchor, article) &&
        isPhotoUrl(anchor.href)
          ? anchor.href
          : '';

      const key =
        photoUrl || src;

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);

      result.push({
        photoUrl,
        thumbnailUrl: src
      });
    }

    return result;
  }

  // ============================================================
  // REPLY BUTTON DETECTION
  // ============================================================

  function isReplyButton(element) {
    const text =
      clean(
        element.innerText ||
        element.textContent
      ).toLowerCase();

    if (!text) {
      return false;
    }

    /*
     * Match:
     *
     * View 1 reply
     * View 2 replies
     * View more replies
     * View previous replies
     * See 1 reply
     * See replies
     */
    if (
      /\b(?:view|see)\b.*\brepl(?:y|ies)\b/i.test(text)
    ) {
      return true;
    }

    /*
     * Vietnamese:
     *
     * Xem phản hồi
     * Xem 1 phản hồi
     * Xem thêm phản hồi
     */
    if (
      /\bxem\b.*\bphản hồi\b/i.test(text)
    ) {
      return true;
    }

    return false;
  }

  function findReplyButtons() {
    return [
      ...document.querySelectorAll(
        'div[role="button"],span[role="button"],button,a'
      )
    ]
      .filter(element => {
        if (!element.isConnected) {
          return false;
        }

        if (!isReplyButton(element)) {
          return false;
        }

        const rect =
          element.getBoundingClientRect();

        return (
          rect.width > 0 &&
          rect.height > 0
        );
      })
      .sort((a, b) => {
        const ra =
          a.getBoundingClientRect();

        const rb =
          b.getBoundingClientRect();

        return (
          ra.top + window.scrollY -
          (rb.top + window.scrollY)
        );
      });
  }

  // ============================================================
  // EXPAND REPLIES
  // ============================================================

  async function expandReplies() {
    let clickCount = 0;
    let stableRounds = 0;

    while (
      clickCount <
      CONFIG.MAX_REPLY_CLICKS
    ) {
      const buttons =
        findReplyButtons();

      if (!buttons.length) {
        stableRounds++;

        console.log(
          '[FB->Obsidian] No reply buttons:',
          stableRounds,
          '/',
          CONFIG.REPLY_STABLE_ROUNDS
        );

        if (
          stableRounds >=
          CONFIG.REPLY_STABLE_ROUNDS
        ) {
          break;
        }

        await sleep(
          CONFIG.REPLY_EMPTY_WAIT
        );

        continue;
      }

      stableRounds = 0;

      /*
       * Chỉ click 1 button.
       *
       * Sau đó query DOM lại vì Facebook
       * có thể rerender toàn bộ subtree.
       */
      const button =
        buttons[0];

      const text =
        clean(
          button.innerText ||
          button.textContent
        );

      console.log(
        '[FB->Obsidian] Expand:',
        text
      );

      try {
        button.scrollIntoView({
          behavior: 'instant',
          block: 'center'
        });

        await sleep(120);

        if (!button.isConnected) {
          continue;
        }

        button.click();

        clickCount++;

        await sleep(
          CONFIG.REPLY_CLICK_WAIT
        );
      } catch (error) {
        console.warn(
          '[FB->Obsidian] Expand error:',
          error
        );

        await sleep(400);
      }
    }

    console.log(
      '[FB->Obsidian] Reply clicks:',
      clickCount
    );

    await sleep(800);
  }

  // ============================================================
  // PRELOAD COMMENTS
  // ============================================================

  async function preloadComments() {
    const articles =
      [
        ...document.querySelectorAll(
          '[role="article"]'
        )
      ].filter(parseArticle);

    for (
      let i = 0;
      i < articles.length;
      i++
    ) {
      setStatus(
        `Loading comments ${i + 1}/${articles.length}...`
      );

      try {
        articles[i].scrollIntoView({
          behavior: 'instant',
          block: 'center'
        });
      } catch {}

      await sleep(
        CONFIG.COMMENT_SCROLL_WAIT
      );
    }

    await sleep(
      CONFIG.PRELOAD_FINAL_WAIT
    );
  }

  // ============================================================
  // COLLECT COMMENTS
  // ============================================================

  function collectComments() {
    const result = [];

    const articles = [
      ...document.querySelectorAll(
        '[role="article"]'
      )
    ];

    for (
      let index = 0;
      index < articles.length;
      index++
    ) {
      const article =
        articles[index];

      const meta =
        parseArticle(article);

      if (!meta) {
        continue;
      }

      const content =
        extractText(article);

      const fullText =
        extractFullArticleText(article);

      const images =
        extractImages(article);

      if (
        !content &&
        images.length === 0
      ) {
        continue;
      }

      result.push({
        domIndex: index,

        ...meta,

        content,

        /*
         * Chỉ dùng cho dedupe.
         * Không đưa vào Markdown.
         */
        fullText,

        images,

        localImages:
          Array(images.length).fill(null)
      });
    }

    return result;
  }

  // ============================================================
  // MANUAL FULL-TEXT DEDUPE
  // ============================================================

  function removeDuplicateComments(items) {
      if (!CONFIG.ENABLE_MANUAL_DEDUPE) {
          return items;
      }

      const seen = new Set();
      const result = [];

      let removed = 0;

      for (const item of items) {
          /*
     * Chỉ đối chiếu dữ liệu cuối cùng đã extract,
     * KHÔNG dùng fullText / article.innerText.
     *
     * Root:
     *   type + author + content
     *
     * Reply:
     *   type + author + replyTo + content
     */
          const type =
                normalizeFullText(item.type);

          const author =
                normalizeFullText(item.author);

          const content =
                normalizeFullText(item.content);

          const replyTo =
                normalizeFullText(item.replyTo);

          const key =
                item.type === 'reply'
          ? [
              type,
              author,
              replyTo,
              content
          ].join('::')
          : [
              type,
              author,
              content
          ].join('::');

          /*
     * Đã gặp chính xác nội dung này trước đó
     * => Facebook render duplicate
     * => bỏ bản sau.
     */
          if (seen.has(key)) {
              removed++;

              console.warn(
                  '[FB->Obsidian] DUPLICATE REMOVED:',
                  {
                      type: item.type,
                      author: item.author,
                      replyTo: item.replyTo,
                      content: item.content
                  }
              );

              continue;
          }

          seen.add(key);
          result.push(item);
      }

      console.log(
          `[FB->Obsidian] Final dedupe: ` +
          `${items.length} -> ${result.length} ` +
          `(${removed} duplicates removed)`
      );

      return result;
  }

  // ============================================================
  // VIEWER SRCSET
  // ============================================================

  function largestSrcset(img) {
    const srcset =
      img.getAttribute('srcset');

    if (!srcset) {
      return null;
    }

    const candidates =
      srcset
        .split(',')
        .map(entry => {
          const match =
            entry
              .trim()
              .match(
                /^(.+?)\s+(\d+)w$/
              );

          if (!match) {
            return null;
          }

          return {
            url: match[1].trim(),
            width:
              Number(match[2])
          };
        })
        .filter(
          item =>
            item &&
            isFbImage(item.url)
        )
        .sort(
          (a, b) =>
            b.width - a.width
        );

    return candidates[0] || null;
  }

  // ============================================================
  // VIEWER IMAGE CANDIDATE
  // ============================================================

  function getViewerCandidate(img) {
    let src =
      img.currentSrc ||
      img.src ||
      '';

    if (!isFbImage(src)) {
      return null;
    }

    const rect =
      img.getBoundingClientRect();

    const srcset =
      largestSrcset(img);

    const naturalWidth =
      img.naturalWidth || 0;

    const naturalHeight =
      img.naturalHeight || 0;

    let width =
      Math.max(
        naturalWidth,
        rect.width || 0,
        srcset?.width || 0
      );

    const height =
      Math.max(
        naturalHeight,
        rect.height || 0
      );

    if (
      width < CONFIG.MIN_VIEWER_SIZE ||
      height < CONFIG.MIN_VIEWER_SIZE
    ) {
      return null;
    }

    if (
      srcset &&
      srcset.width >
        naturalWidth
    ) {
      src = srcset.url;
      width = Math.max(
        width,
        srcset.width
      );
    }

    const visible =
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < innerHeight &&
      rect.left < innerWidth;

    let score =
      width * height;

    if (visible) {
      score *= 2;
    }

    if (
      img.getAttribute(
        'data-visualcompletion'
      ) === 'media-vc-image'
    ) {
      score *= 5;
    }

    if (
      rect.width >
        innerWidth * 0.35 ||
      rect.height >
        innerHeight * 0.35
    ) {
      score *= 3;
    }

    const resized =
      looksResized(src);

    if (resized) {
      score *= 0.35;
    }

    return {
      src,
      width,
      height,
      resized,
      score
    };
  }

  function bestViewerImage() {
    const candidates = [];
    const seen = new Set();

    const dialogs = [
      ...document.querySelectorAll(
        '[role="dialog"]'
      )
    ];

    const roots =
      dialogs.length
        ? dialogs
        : [document];

    for (const root of roots) {
      for (
        const img of
        root.querySelectorAll(
          [
            'img[data-visualcompletion="media-vc-image"]',
            'img[srcset]',
            'img[src*="scontent"]'
          ].join(',')
        )
      ) {
        if (seen.has(img)) {
          continue;
        }

        seen.add(img);

        const candidate =
          getViewerCandidate(img);

        if (candidate) {
          candidates.push(
            candidate
          );
        }
      }
    }

    candidates.sort(
      (a, b) =>
        b.score - a.score
    );

    return candidates[0] || null;
  }

  // ============================================================
  // WAIT FOR VIEWER
  // ============================================================

  async function waitForViewerImage() {
    const started =
      Date.now();

    let firstSeenAt = 0;
    let lastUpgradeAt = 0;
    let best = null;

    while (
      Date.now() - started <
      CONFIG.VIEWER_TIMEOUT
    ) {
      const candidate =
        bestViewerImage();

      if (candidate) {
        const now =
          Date.now();

        if (!firstSeenAt) {
          firstSeenAt = now;
          lastUpgradeAt = now;
        }

        const candidateArea =
          candidate.width *
          candidate.height;

        const bestArea =
          best
            ? best.width *
              best.height
            : 0;

        const better =
          !best ||
          candidateArea > bestArea ||
          (
            candidateArea === bestArea &&
            !candidate.resized &&
            best.resized
          ) ||
          (
            candidateArea === bestArea &&
            candidate.src !== best.src
          );

        if (better) {
          best = {
            ...candidate
          };

          lastUpgradeAt =
            now;

          console.log(
            '[FB->Obsidian] Better image:',
            `${best.width}x${best.height}`,
            best.resized
              ? '[resized]'
              : '[full-ish]'
          );
        }

        const earlyEnough =
          best &&
          !best.resized &&
          (
            best.width >=
              CONFIG.VIEWER_EARLY_WIDTH ||
            best.height >=
              CONFIG.VIEWER_EARLY_HEIGHT
          ) &&
          now - firstSeenAt >= 1200;

        if (earlyEnough) {
          return best;
        }

        if (
          best &&
          now - firstSeenAt >=
            CONFIG.VIEWER_MIN_WAIT &&
          now - lastUpgradeAt >=
            CONFIG.VIEWER_SETTLE
        ) {
          return best;
        }
      }

      await sleep(
        CONFIG.VIEWER_POLL
      );
    }

    return best;
  }

  // ============================================================
  // RESOLVER TAB
  // ============================================================

  function getResolverId() {
    const match =
      location.hash.match(
        /fbobsidian=([^&]+)/i
      );

    return match
      ? decodeURIComponent(
          match[1]
        )
      : null;
  }

  function buildResolverUrl(
    photoUrl,
    id
  ) {
    const url =
      new URL(photoUrl);

    url.hash =
      `fbobsidian=${encodeURIComponent(id)}`;

    return url.href;
  }

  async function handleResolverTab() {
    const id =
      getResolverId();

    if (!id) {
      return false;
    }

    const key =
      RESOLVER_PREFIX + id;

    try {
      const image =
        await waitForViewerImage();

      if (!image) {
        throw new Error(
          'Không tìm thấy full image'
        );
      }

      await GM_setValue(
        key,
        {
          ok: true,
          url: image.src,
          width: image.width,
          height: image.height
        }
      );
    } catch (error) {
      await GM_setValue(
        key,
        {
          ok: false,
          error:
            error?.message ||
            String(error)
        }
      );
    }

    setTimeout(() => {
      try {
        window.close();
      } catch {}
    }, 500);

    return true;
  }

  function resolvePhoto(photoUrl) {
    return new Promise(
      async (resolve, reject) => {
        const id =
          makeId();

        const key =
          RESOLVER_PREFIX + id;

        await GM_deleteValue(key);

        let done = false;
        let listenerId = null;
        let tab = null;

        const cleanup =
          async () => {
            try {
              if (
                listenerId !== null
              ) {
                GM_removeValueChangeListener(
                  listenerId
                );
              }
            } catch {}

            try {
              await GM_deleteValue(key);
            } catch {}

            try {
              tab?.close();
            } catch {}
          };

        listenerId =
          GM_addValueChangeListener(
            key,
            async (
              name,
              oldValue,
              value
            ) => {
              if (
                done ||
                !value
              ) {
                return;
              }

              done = true;

              await cleanup();

              if (
                value.ok &&
                value.url
              ) {
                resolve(value.url);
              } else {
                reject(
                  new Error(
                    value.error ||
                    'Resolver failed'
                  )
                );
              }
            }
          );

        tab =
          GM_openInTab(
            buildResolverUrl(
              photoUrl,
              id
            ),
            {
              active: false,
              insert: true,
              setParent: true
            }
          );

        setTimeout(
          async () => {
            if (done) return;

            done = true;

            await cleanup();

            reject(
              new Error(
                'Resolver timeout'
              )
            );
          },
          CONFIG.VIEWER_TIMEOUT +
            4000
        );
      }
    );
  }

  // ============================================================
  // DOWNLOAD IMAGE
  // ============================================================

  function downloadImage(url) {
    return new Promise(
      (resolve, reject) => {
        if (!isFbImage(url)) {
          reject(
            new Error(
              `Invalid image URL: ${url}`
            )
          );
          return;
        }

        GM_xmlhttpRequest({
          method: 'GET',
          url,
          responseType: 'arraybuffer',

          headers: {
            Accept:
              'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
          },

          onload(response) {
            if (
              response.status < 200 ||
              response.status >= 300
            ) {
              reject(
                new Error(
                  `Image HTTP ${response.status}`
                )
              );
              return;
            }

            const match =
              (
                response.responseHeaders ||
                ''
              ).match(
                /content-type:\s*([^;\r\n]+)/i
              );

            const type =
              match?.[1]
                ?.trim()
                ?.toLowerCase() ||
              '';

            if (
              !type.startsWith(
                'image/'
              )
            ) {
              reject(
                new Error(
                  `Not image: ${type}`
                )
              );
              return;
            }

            const data =
              response.response;

            if (
              !data ||
              !(data instanceof ArrayBuffer) ||
              data.byteLength === 0
            ) {
              reject(
                new Error(
                  'Empty image'
                )
              );
              return;
            }

            resolve({
              data,
              type
            });
          },

          onerror(error) {
            reject(
              new Error(
                `Image network error: ${
                  error?.error ||
                  'unknown'
                }`
              )
            );
          }
        });
      }
    );
  }

  async function getBestImage(image) {
    if (image.photoUrl) {
      try {
        const fullUrl =
          await resolvePhoto(
            image.photoUrl
          );

        return await downloadImage(
          fullUrl
        );
      } catch (error) {
        console.warn(
          '[FB->Obsidian] Full image failed:',
          error
        );
      }
    }

    if (image.thumbnailUrl) {
      return await downloadImage(
        image.thumbnailUrl
      );
    }

    throw new Error(
      'No usable image'
    );
  }

  // ============================================================
  // OBSIDIAN API
  // ============================================================

  function obsidianRequest(
    method,
    path,
    options = {}
  ) {
    return new Promise(
      (resolve, reject) => {
        const base =
          CONFIG.OBSIDIAN_URL.replace(
            /\/+$/,
            ''
          );

        GM_xmlhttpRequest({
          method,

          url:
            `${base}/vault/${path}`,

          headers: {
            Authorization:
              `Bearer ${CONFIG.OBSIDIAN_KEY}`,
            ...(options.headers || {})
          },

          data:
            options.data,

          binary:
            options.binary,

          onload(response) {
            if (
              response.status >= 200 &&
              response.status < 300
            ) {
              resolve(response);
            } else {
              reject(
                new Error(
                  `Obsidian HTTP ${response.status}`
                )
              );
            }
          },

          onerror(error) {
            reject(
              new Error(
                `Obsidian network error: ${
                  error?.error ||
                  'unknown'
                }`
              )
            );
          }
        });
      }
    );
  }

  async function testObsidian() {
    await obsidianRequest(
      'GET',
      ''
    );
  }

  async function saveToObsidian(
    path,
    data,
    type
  ) {
    await obsidianRequest(
      'PUT',
      encodePath(path),
      {
        headers: {
          'Content-Type': type
        },
        data,
        binary: true
      }
    );
  }

  // ============================================================
  // POST ID
  // ============================================================

  function getPostId() {
    const patterns = [
      /\/posts\/(\d+)/i,
      /story_fbid=(\d+)/i,
      /fbid=(\d+)/i
    ];

    for (const regex of patterns) {
      const match =
        location.href.match(regex);

      if (match) {
        return match[1];
      }
    }

    const d = new Date();

    return (
      [
        d.getFullYear(),
        pad(d.getMonth() + 1),
        pad(d.getDate())
      ].join('') +
      '-' +
      [
        pad(d.getHours()),
        pad(d.getMinutes()),
        pad(d.getSeconds())
      ].join('')
    );
  }

  // ============================================================
  // CONCURRENT IMAGE SAVING
  // ============================================================

  async function saveImages(items) {
    const postId =
      getPostId();

    const jobs = [];

    for (
      let itemIndex = 0;
      itemIndex < items.length;
      itemIndex++
    ) {
      for (
        let imageIndex = 0;
        imageIndex <
        items[itemIndex].images.length;
        imageIndex++
      ) {
        jobs.push({
          itemIndex,
          imageIndex,
          image:
            items[itemIndex]
              .images[imageIndex]
        });
      }
    }

    if (!jobs.length) {
      return {
        saved: 0,
        failed: 0
      };
    }

    let nextJob = 0;
    let completed = 0;
    let saved = 0;
    let failed = 0;

    async function process(job) {
      const {
        itemIndex,
        imageIndex,
        image
      } = job;

      try {
        const downloaded =
          await getBestImage(
            image
          );

        const ext =
          extensionFromType(
            downloaded.type
          );

        const filename =
          `fb-${postId}-${pad(
            itemIndex + 1,
            3
          )}-${pad(
            imageIndex + 1,
            2
          )}.${ext}`;

        const path =
          `${CONFIG.IMAGE_FOLDER.replace(
            /\/+$/,
            ''
          )}/${filename}`;

        await saveToObsidian(
          path,
          downloaded.data,
          downloaded.type
        );

        items[itemIndex]
          .localImages[imageIndex] =
          path;

        saved++;

        console.log(
          '[FB->Obsidian] SAVED:',
          path
        );
      } catch (error) {
        failed++;

        console.error(
          '[FB->Obsidian] IMAGE FAILED:',
          items[itemIndex].author,
          error
        );
      } finally {
        completed++;

        setStatus(
          `Images ${completed}/${jobs.length} • ${saved} saved • ${failed} failed`,
          failed ? 'warn' : 'info'
        );
      }
    }

    async function worker(id) {
      while (true) {
        const index =
          nextJob++;

        if (
          index >= jobs.length
        ) {
          return;
        }

        console.log(
          `[FB->Obsidian] Worker ${id}: ${index + 1}/${jobs.length}`
        );

        await process(
          jobs[index]
        );
      }
    }

    const count =
      Math.min(
        CONFIG.IMAGE_CONCURRENCY,
        jobs.length
      );

    await Promise.all(
      Array.from(
        { length: count },
        (_, index) =>
          worker(index + 1)
      )
    );

    return {
      saved,
      failed
    };
  }

  // ============================================================
  // MARKDOWN
  // ============================================================

  function buildMarkdown(items) {
    const lines = [
      '# Post',
      '',
      '',
      '',
      '# Comments',
      ''
    ];

    for (
      let i = 0;
      i < items.length;
      i++
    ) {
      const item =
        items[i];

      const prefix =
        item.type === 'reply'
          ? '  ↳ '
          : '';

      const author =
        String(item.author)
          .replace(/`/g, "'");

      if (item.content) {
        lines.push(
          `${prefix}\`${author}\`: ${clean(
            item.content
          )}`
        );
      } else {
        lines.push(
          `${prefix}\`${author}\`:`
        );
      }

      for (
        let imageIndex = 0;
        imageIndex <
        item.images.length;
        imageIndex++
      ) {
        const path =
          item.localImages[
            imageIndex
          ];

        lines.push(
          path
            ? `${prefix}![[${path}]]`
            : `${prefix}[Image save failed]`
        );
      }

      const next =
        items[i + 1];

      if (
        !next ||
        next.type === 'comment'
      ) {
        lines.push('');
      }
    }

    return lines
      .join('\n')
      .trimEnd();
  }

  // ============================================================
  // MAIN
  // ============================================================

  async function run() {
    if (running) return;

    running = true;

    try {
      if (
        !CONFIG.OBSIDIAN_KEY ||
        CONFIG.OBSIDIAN_KEY ===
          'PASTE_YOUR_API_KEY_HERE'
      ) {
        throw new Error(
          'Chưa nhập Obsidian API key'
        );
      }

      setStatus(
        'Checking Obsidian...'
      );

      await testObsidian();

      // --------------------------------------------------------
      // PASS 1
      // --------------------------------------------------------

      setStatus(
        'Expanding replies...'
      );

      await expandReplies();

      // --------------------------------------------------------
      // FORCE LAZY LOAD
      // --------------------------------------------------------

      setStatus(
        'Preloading comments...'
      );

      await preloadComments();

      // --------------------------------------------------------
      // PASS 2
      //
      // Sau preload có thể xuất hiện thêm:
      // View 1 reply
      // View more replies
      // --------------------------------------------------------

      setStatus(
        'Checking hidden replies...'
      );

      await expandReplies();

      // --------------------------------------------------------
      // FINAL PRELOAD
      // --------------------------------------------------------

      setStatus(
        'Final preload...'
      );

      await preloadComments();

      // --------------------------------------------------------
      // EXTRACT
      // --------------------------------------------------------

      setStatus(
        'Extracting comments...'
      );

      const rawItems =
        collectComments();

      console.log(
        '[FB->Obsidian] Raw comments:',
        rawItems.length
      );

      // --------------------------------------------------------
      // MANUAL FULL-TEXT DEDUPE
      // --------------------------------------------------------

      const items =
        removeDuplicateComments(
          rawItems
        );

      console.log(
        '[FB->Obsidian] After dedupe:',
        items.length
      );

      if (!items.length) {
        throw new Error(
          'Không tìm thấy comment'
        );
      }

      console.table(
        items.map(
          (item, index) => ({
            '#': index + 1,
            type: item.type,
            author: item.author,
            replyTo: item.replyTo,
            text:
              item.content.slice(0, 100),
            images:
              item.images.length
          })
        )
      );

      // --------------------------------------------------------
      // IMAGES
      // --------------------------------------------------------

      const imageCount =
        items.reduce(
          (sum, item) =>
            sum +
            item.images.length,
          0
        );

      let result = {
        saved: 0,
        failed: 0
      };

      if (imageCount) {
        setStatus(
          `Saving ${imageCount} images with ${Math.min(
            CONFIG.IMAGE_CONCURRENCY,
            imageCount
          )} workers...`
        );

        result =
          await saveImages(
            items
          );
      }

      // --------------------------------------------------------
      // MARKDOWN
      // --------------------------------------------------------

      lastMarkdown =
        buildMarkdown(
          items
        );

      GM_setClipboard(
        lastMarkdown,
        'text'
      );

      setStatus(
        `Done • ${items.length} comments • ${result.saved}/${imageCount} images`,
        result.failed
          ? 'warn'
          : 'success'
      );

      console.log(
        '[FB->Obsidian] Markdown:\n',
        lastMarkdown
      );

    } catch (error) {
      console.error(
        '[FB->Obsidian] Fatal:',
        error
      );

      setStatus(
        error?.message ||
        String(error),
        'error'
      );
    } finally {
      running = false;
    }
  }

  // ============================================================
  // UI
  // ============================================================

  function createUI() {
    if (
      document.getElementById(
        'fb-obsidian-ui'
      )
    ) {
      return;
    }

    const box =
      document.createElement('div');

    box.id =
      'fb-obsidian-ui';

    const closeButton =
          document.createElement('button');

      closeButton.textContent = '×';

      Object.assign(
          closeButton.style,
          {
              position: 'absolute',
              top: '-10px',
              right: '-10px',
              width: '24px',
              height: '24px',
              padding: '0',
              border: '0',
              borderRadius: '50%',
              cursor: 'pointer',
              fontSize: '18px',
              lineHeight: '24px',
              fontWeight: '700',
              background: '#333',
              color: '#fff',
              boxShadow:
              '0 2px 6px rgba(0,0,0,.35)'
          }
      );

      closeButton.onclick = () => {
          box.remove();
      };

    Object.assign(
      box.style,
      {
        position: 'fixed',
        right: '20px',
        bottom: '20px',
        zIndex: '2147483647',
        display: 'flex',
        flexDirection: 'column',
        gap: '7px',
        fontFamily:
          'system-ui,sans-serif',
        fontSize: '13px'
      }
    );

    statusEl =
      document.createElement(
        'div'
      );

    statusEl.textContent =
      'FB → Obsidian ready';

    Object.assign(
      statusEl.style,
      {
        padding: '8px 10px',
        maxWidth: '400px',
        borderRadius: '8px',
        background: '#222',
        color: '#fff',
        boxShadow:
          '0 3px 12px rgba(0,0,0,.25)'
      }
    );

    const runButton =
      document.createElement(
        'button'
      );

    runButton.textContent =
      'FB → OBSIDIAN';

    Object.assign(
      runButton.style,
      {
        padding: '10px 14px',
        border: '0',
        borderRadius: '8px',
        cursor: 'pointer',
        fontWeight: '700',
        background: '#7c3aed',
        color: '#fff'
      }
    );

    runButton.onclick =
      run;

    const copyButton =
      document.createElement(
        'button'
      );

    copyButton.textContent =
      'COPY MARKDOWN';

    Object.assign(
      copyButton.style,
      {
        padding: '8px 14px',
        border: '0',
        borderRadius: '8px',
        cursor: 'pointer',
        background: '#444',
        color: '#fff'
      }
    );

    copyButton.onclick =
      () => {
        if (!lastMarkdown) {
          setStatus(
            'Chưa có Markdown',
            'warn'
          );

          return;
        }

        GM_setClipboard(
          lastMarkdown,
          'text'
        );

        setStatus(
          'Markdown copied',
          'success'
        );
      };

    box.append(
        closeButton,
        statusEl,
        runButton,
        copyButton
    );

    document.body.appendChild(
      box
    );
  }

  // ============================================================
  // BOOT
  // ============================================================

  if (
    await handleResolverTab()
  ) {
    return;
  }

  createUI();
})();
