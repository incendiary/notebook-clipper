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
  const TABLE_ATTRIBUTES = ['href', 'src', 'alt', 'colspan', 'rowspan'];

  const MAIN_SELECTORS = ['main', 'article', '[role="main"]', '.content', '#content', 'body'];

  // ponytail: catches display and visibility only. Transparent or off-screen text
  // still gets through, which is why the README says to review the full text.
  function isHidden(node) {
    const style = getComputedStyle(node);
    return style.display === 'none' || style.visibility === 'hidden';
  }

  function isShown(node) {
    for (let current = node; current; current = current.parentElement) {
      if (isHidden(current)) return false;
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
   * Returns `copy()` of part of `root` without hidden elements. Visibility can
   * only be computed on the live page, so hidden nodes are marked there first and
   * unmarked straight after copying.
   */
  function visibleCopy(root, copy, strip) {
    const hidden = [...root.querySelectorAll('*')].filter(isHidden);
    hidden.forEach((node) => node.setAttribute(HIDDEN_MARK, ''));
    try {
      const holder = copy();
      holder.querySelectorAll(`[${HIDDEN_MARK}],${strip}`).forEach((node) => node.remove());
      tidy(holder);
      return holder;
    } finally {
      hidden.forEach((node) => node.removeAttribute(HIDDEN_MARK));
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
    return visibleCopy(root, () => wrapSelection(root, range.cloneContents()), NEVER_CONTENT)
      .innerHTML;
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
        node.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
        const code = node.textContent.replace(/\n$/, '');
        const inner = node.querySelector('code');
        const language = ((inner && inner.className.match(/language-(\S+)/)) || [])[1] || '';
        const runs = code.match(/^`{3,}/gm) || [];
        const fence = '`'.repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
        return `\n\n${fence}${language}\n${code}\n${fence}\n\n`;
      },
    });

    service.keep(['table']);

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
