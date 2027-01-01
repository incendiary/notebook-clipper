/**
 * Notebook Clipper - NotebookLM injector.
 *
 * Injected into notebooklm.google.com. The payload is placed on the isolated
 * world's global by background.js before this file runs, because
 * scripting.executeScript only supports `args` alongside `func`, not `files`.
 *
 * NotebookLM is an SPA with generated class names, so every step matches on
 * visible text and ARIA attributes and reports which step timed out.
 */
(function injectIntoNotebookLM() {
  const LOG = '[NotebookClipper]';
  const PASTE_LIMIT = 500000;
  const TRUNCATION_NOTE = '\n\n[TRUNCATED — content exceeded NotebookLM paste limit]';

  const DIALOGS = '[role="dialog"], mat-dialog-container, dialog';
  const CHOOSERS = `${DIALOGS}, [role="menu"], [role="listbox"]`;
  const ALERTS = '[role="alert"], [role="status"], snack-bar-container';
  const TEXT_BOXES = 'textarea, [contenteditable="true"]';
  const CONFIRM_TIMEOUT_MS = 30000;

  const payload = window.__notebookClipperPayload;
  let truncated = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Polls `probe` until it returns something truthy, or throws after `timeout`. */
  async function waitFor(step, probe, timeout) {
    const deadline = Date.now() + timeout;
    for (;;) {
      let found = null;
      try {
        found = probe();
      } catch (err) {
        console.error(LOG, `probe threw during: ${step}`, err);
      }
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${timeout / 1000}s at step: ${step}`);
      }
      await sleep(200);
    }
  }

  function labelOf(node) {
    return `${node.getAttribute('aria-label') || ''} ${node.textContent || ''}`
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function isVisible(node) {
    return node.offsetParent !== null || node.getClientRects().length > 0;
  }

  /** Visible elements under `root` that match `selector`. */
  function visible(selector, root = document) {
    return [...root.querySelectorAll(selector)].filter(isVisible);
  }

  /** First visible clickable element whose label matches any of `patterns`. */
  function findClickable(patterns, root = document) {
    const candidates = root.querySelectorAll(
      'button, [role="button"], [role="menuitem"], [role="option"], a'
    );
    for (const node of candidates) {
      if (!isVisible(node)) continue;
      if (node.disabled) continue;
      const label = labelOf(node);
      if (patterns.some((pattern) => label.includes(pattern))) return node;
    }
    return null;
  }

  function click(node) {
    node.scrollIntoView({ block: 'center' });
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      node.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window }));
    }
  }

  /**
   * Types `value` into a native input/textarea or a contenteditable, using the
   * events an Angular or React binding listens for. Setting `.value` directly is
   * not enough: the framework's own setter must be invoked so its change
   * detection fires.
   */
  function setFieldValue(field, value) {
    field.focus();
    field.dispatchEvent(new FocusEvent('focus', { bubbles: true }));

    if (field.isContentEditable) {
      field.textContent = value;
    } else {
      const proto =
        field instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(field, value);
    }

    field.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Unidentified' }));
    field.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
  }

  /** Text boxes in any open dialog. */
  function dialogTextBoxes() {
    return visible(DIALOGS).flatMap((dialog) => visible(TEXT_BOXES, dialog));
  }

  /** Throws unless the tab is on exactly the notebook the clip is meant for. */
  function assertOnNotebook() {
    const current = (location.pathname.match(/\/notebook\/([^/]+)/) || [])[1];
    if (current !== payload.notebookId) {
      throw new Error(`Tab is not on notebook ${payload.notebookId}; nothing was inserted.`);
    }
  }

  function findSourcesPanel() {
    const headings = document.querySelectorAll('h1, h2, h3, [role="heading"], [aria-label]');
    for (const node of headings) {
      if (isVisible(node) && labelOf(node).includes('source')) return node;
    }
    return null;
  }

  /** Text of the alerts and status messages on show. */
  function alertTexts() {
    return visible(ALERTS)
      .map((node) => node.textContent.trim())
      .filter(Boolean);
  }

  function report(success, error) {
    if (error) console.error(LOG, error);
    chrome.runtime.sendMessage({
      type: 'NOTEBOOKLM_RESULT',
      success,
      error: error || null,
      clipId: payload && payload.clipId,
      truncated,
    });
  }

  async function run() {
    if (!payload || !payload.notebookId) {
      throw new Error('No payload was provided to the injector.');
    }

    // Step 1: confirm we are on the right notebook. background.js navigates the
    // tab before injecting, because navigating from here would unload this script.
    assertOnNotebook();
    await waitFor('waiting for the Sources panel', findSourcesPanel, 10000);

    // Step 2: open the source picker.
    const addSource = await waitFor(
      'finding the "Add source" button',
      () => findClickable(['add source', 'add sources', 'new source']),
      5000
    );
    click(addSource);

    // Steps 3-4: choose the pasted-text source type. Only look inside the picker:
    // an existing source can carry the same label.
    const pasteOption = await waitFor(
      'finding the "Copied text" option',
      () =>
        visible(CHOOSERS)
          .map((chooser) =>
            findClickable(['copied text', 'paste text', 'pasted text'], chooser)
          )
          .find(Boolean),
      5000
    );
    // The picker may have a search box of its own, so wait for a new text box.
    const before = new Set(dialogTextBoxes());
    click(pasteOption);

    // Step 5: wait for the paste dialog.
    const bodyField = await waitFor(
      'waiting for the paste dialog',
      () => dialogTextBoxes().find((box) => !before.has(box)),
      5000
    );
    const dialog = bodyField.closest(DIALOGS);

    // Steps 6-7: fill the title and the body.
    const [titleField] = visible('input[type="text"], input:not([type])', dialog);
    if (titleField && payload.title) {
      setFieldValue(titleField, payload.title);
    }

    let { markdown } = payload;
    truncated = markdown.length > PASTE_LIMIT;
    if (truncated) {
      markdown = markdown.slice(0, PASTE_LIMIT - TRUNCATION_NOTE.length) + TRUNCATION_NOTE;
    }
    setFieldValue(bodyField, markdown);

    // Step 8: submit.
    const submit = await waitFor(
      'finding the Insert button',
      () =>
        visible('button, [role="button"]', dialog).find(
          (node) =>
            !node.disabled &&
            ['insert', 'add', 'save', 'submit'].some((word) => labelOf(node).includes(word))
        ),
      5000
    );
    assertOnNotebook();
    const earlier = new Set(alertTexts());
    click(submit);

    // Step 9: only the dialog closing counts. A new alert while it stays open is
    // usually NotebookLM saying why it refused, and may not stay up for long.
    let refusal;
    try {
      await waitFor(
        'waiting for the paste dialog to close',
        () => {
          refusal = alertTexts().find((text) => !earlier.has(text)) || refusal;
          return !dialog.isConnected || !isVisible(dialog);
        },
        CONFIRM_TIMEOUT_MS
      );
    } catch (err) {
      if (!refusal) throw err;
      throw new Error(`NotebookLM did not accept the source: ${refusal.slice(0, 200)}`);
    }

    return true;
  }

  // Two runs in one tab would type into each other's dialog.
  if (window.__notebookClipperBusy) {
    report(false, 'An earlier clip is still being added in that tab. Send again shortly.');
    return;
  }
  window.__notebookClipperBusy = true;

  run()
    .then(() => report(true, null))
    .catch((err) => report(false, err && err.message ? err.message : String(err)))
    .finally(() => {
      window.__notebookClipperBusy = false;
    });
})();
