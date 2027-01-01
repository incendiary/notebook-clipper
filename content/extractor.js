/**
 * Notebook Clipper - source page extractor.
 *
 * Injected on demand into the active tab, after lib/turndown.js. The completion
 * value of this script is returned to background.js via scripting.executeScript,
 * so the file must end in an expression.
 *
 * Returns { title, markdown, sourceUrl } on success, or { error } on failure.
 */
(function extractPageAsMarkdown() {
  const LOG = '[NotebookClipper]';

  /** Site furniture, removed only when nothing better than `body` is found. */
  const CHROME_SELECTORS = [
    'nav',
    'header',
    'footer',
    'aside',
    '[role="navigation"]',
    '[role="banner"]',
    '[role="complementary"]',
    '.sidebar',
    '#sidebar',
  ].join(',');

  const NEVER_CONTENT = 'script,style,noscript,iframe';
  const HIDDEN_MARK = 'data-notebook-clipper-hidden';
  const INVISIBLE_MARK = 'data-notebook-clipper-invisible';
  const TABLE_ATTRIBUTES = ['href', 'src', 'alt', 'colspan', 'rowspan'];

  const MAIN_SELECTORS = ['main', 'article', '[role="main"]', '.content', '#content', 'body'];

  // ponytail: extraction catches display and visibility only. Transparent or
  // off-screen text still gets through, which is why the README says to review the
  // full text.
  function isInvisible(node) {
    const { visibility } = getComputedStyle(node);
    return visibility === 'hidden' || visibility === 'collapse';
  }

  function isShown(node) {
    for (let current = node; current; current = current.parentElement) {
      if (getComputedStyle(current).display === 'none') return false;
    }
    return true;
  }

  /** Makes relative URLs usable away from the page, and slims down tables. */
  function tidy(holder) {
    for (const node of holder.querySelectorAll('a[href], img[src]')) {
      const name = node.hasAttribute('href') ? 'href' : 'src';
      try {
        node.setAttribute(name, new URL(node.getAttribute(name), document.baseURI).href);
      } catch {
        // Not a URL: leave it as the page wrote it.
      }
    }

    // Inline image data would swamp the clip.
    for (const image of holder.querySelectorAll('table img')) {
      if (!isAbsolute(image.getAttribute('src'))) image.removeAttribute('src');
    }

    // Tables are passed through as HTML, so drop whatever the reader cannot see.
    for (const node of holder.querySelectorAll('table, table *')) {
      for (const { name } of [...node.attributes]) {
        if (!TABLE_ATTRIBUTES.includes(name)) node.removeAttribute(name);
      }
    }
    const comments = document.createTreeWalker(holder, NodeFilter.SHOW_COMMENT);
    const found = [];
    while (comments.nextNode()) found.push(comments.currentNode);
    found.forEach((node) => node.remove());
  }

  /**
   * An invisible element can still hold visible children, so it stays and loses
   * only what it shows itself.
   */
  function blank(node) {
    [...node.childNodes]
      .filter((child) => child.nodeType === Node.TEXT_NODE)
      .forEach((child) => child.remove());
    ['href', 'src', 'alt'].forEach((name) => node.removeAttribute(name));
    node.removeAttribute(INVISIBLE_MARK);
  }

  /**
   * Returns `copy()` of part of `root` without what the page does not render.
   * Styles can only be computed on the live page, so nodes are marked there first
   * and unmarked straight after copying.
   */
  function visibleCopy(root, copy, strip) {
    const marked = [];
    for (const node of [root, ...root.querySelectorAll('*')]) {
      const style = getComputedStyle(node);
      let mark = null;
      if (style.display === 'none') mark = HIDDEN_MARK;
      else if (isInvisible(node)) mark = INVISIBLE_MARK;
      if (!mark) continue;
      node.setAttribute(mark, '');
      marked.push([node, mark]);
    }
    try {
      const holder = copy();
      holder.querySelectorAll(`[${HIDDEN_MARK}],${strip}`).forEach((node) => node.remove());
      [holder, ...holder.querySelectorAll(`[${INVISIBLE_MARK}]`)]
        .filter((node) => node.hasAttribute(INVISIBLE_MARK))
        .forEach(blank);
      tidy(holder);
      return holder;
    } finally {
      marked.forEach(([node, mark]) => node.removeAttribute(mark));
    }
  }

  /** Re-creates the code block, list or table that a partial selection sat in. */
  function wrapSelection(ancestor, fragment) {
    const holder = document.createElement('div');
    const pre = ancestor.closest('pre');
    let shell = holder;
    if (pre) {
      shell = holder.appendChild(pre.cloneNode(false));
      const code = pre.querySelector('code');
      if (code) shell = shell.appendChild(code.cloneNode(false));
    } else if (ancestor.matches('ul, ol, table, thead, tbody, tfoot, tr')) {
      shell = holder.appendChild(ancestor.closest('ul, ol, table').cloneNode(false));
    }
    shell.appendChild(fragment);
    return holder;
  }

  function selectionHtml() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    if (selection.toString().trim().length === 0) return null;

    const range = selection.getRangeAt(0);
    let root = range.commonAncestorContainer;
    if (root.nodeType !== Node.ELEMENT_NODE) root = root.parentElement;
    const copy = () => {
      const fragment = range.cloneContents();
      // The mark on an invisible `root` is not copied with its contents.
      if (isInvisible(root)) {
        [...fragment.childNodes]
          .filter((child) => child.nodeType === Node.TEXT_NODE)
          .forEach((child) => child.remove());
      }
      return wrapSelection(root, fragment);
    };
    return visibleCopy(root, copy, NEVER_CONTENT).innerHTML;
  }

  function pageHtml() {
    for (const selector of MAIN_SELECTORS) {
      const found = document.querySelector(selector);
      if (!found || !isShown(found)) continue;
      const strip =
        selector === 'body' ? `${NEVER_CONTENT},${CHROME_SELECTORS}` : NEVER_CONTENT;
      const clone = visibleCopy(found, () => found.cloneNode(true), strip);
      if (clone.textContent.trim() || clone.querySelector('img')) return clone.innerHTML;
    }
    return null;
  }

  function isAbsolute(url) {
    return /^https?:\/\//i.test(url || '');
  }

  function buildTurndown() {
    const service = new TurndownService({
      headingStyle: 'atx',
      codeBlockStyle: 'fenced',
      bulletListMarker: '-',
    });

    service.addRule('images', {
      filter: 'img',
      replacement: (_content, node) => {
        const alt = node.getAttribute('alt') || '';
        const src = node.getAttribute('src') || '';
        return isAbsolute(src) ? `[Image: ${alt}](${src})` : `[Image: ${alt}]`;
      },
    });

    // Turndown only fences <pre><code>; highlighters often emit a bare <pre>.
    service.addRule('pre', {
      filter: 'pre',
      replacement: (_content, node) => {
        node.querySelectorAll('button').forEach((button) => button.remove());
        node.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
        // Some highlighters give each line its own element and no newline.
        node.querySelectorAll('div, li, p').forEach((line) => {
          const next = line.nextSibling;
          if (next && !line.textContent.endsWith('\n') && !next.textContent.startsWith('\n')) {
            line.append('\n');
          }
        });
        // A lone code element is the code, unless there is text beside it.
        const blocks = node.querySelectorAll(':scope > code');
        const loose = [...node.childNodes].some(
          (child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim()
        );
        const source = blocks.length === 1 && !loose ? blocks[0] : node;
        const code = source.textContent.replace(/\n$/, '');
        const inner = node.querySelector('code');
        const language = ((inner && inner.className.match(/language-(\S+)/)) || [])[1] || '';
        const runs = code.match(/^ {0,3}`{3,}/gm) || [];
        const fence = '`'.repeat(Math.max(3, ...runs.map((run) => run.trim().length + 1)));
        return `\n\n${fence}${language}\n${code}\n${fence}\n\n`;
      },
    });

    // A table holding headings, code or other tables is page layout: convert it.
    service.keep(
      (node) =>
        node.nodeName === 'TABLE' && !node.querySelector('table, pre, h1, h2, h3, h4, h5, h6')
    );

    return service;
  }

  try {
    if (typeof TurndownService === 'undefined') {
      return { error: 'Turndown was not injected before the extractor ran.' };
    }

    const html = selectionHtml() || pageHtml();
    if (!html || html.trim().length === 0) {
      return { error: 'Could not extract content from this page.' };
    }

    const markdown = buildTurndown().turndown(html).trim();
    if (markdown.length === 0) {
      return { error: 'Could not extract content from this page.' };
    }

    return { title: document.title, markdown, sourceUrl: location.href };
  } catch (err) {
    console.error(LOG, 'extraction failed', err);
    return { error: `Extraction failed: ${err && err.message ? err.message : String(err)}` };
  }
})();
