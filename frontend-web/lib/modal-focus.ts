/**
 * Keyboard focus for every open window on the page (anything marked aria-modal="true"): it moves into the window when one
 * opens, Tab goes round inside it, and it goes back to what was used to open it when it closes. Installed once for the
 * whole app (components/ui/ModalFocus.tsx), so a new dialog needs only role="dialog" and aria-modal="true".
 */
const MODAL = '[aria-modal="true"]';
const FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, iframe, audio[controls], video[controls], [contenteditable="true"], [tabindex]';

const shown = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

/** What Tab stops at inside a window, in order. Of a radio group only the checked one (or all, when none is): Tab skips the rest. */
export function tabStops(modal: Element): HTMLElement[] {
  return [...modal.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => {
    if (el.tabIndex < 0 || !shown(el)) return false;
    if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || !el.name || el.checked) return true;
    return !modal.querySelector(`input[type="radio"][name="${CSS.escape(el.name)}"]:checked`);
  });
}

export function installModalFocus(doc: Document): () => void {
  /** The open windows, the last opened on top, each with what had the focus before it. */
  const open: Array<{ modal: HTMLElement; opener: HTMLElement | null }> = [];
  // What was last used outside a window opening now. A click is noted too: Safari does not focus a clicked button.
  let lastUsed: HTMLElement | null = null;
  let beforeThat: HTMLElement | null = null;
  const note = (el: HTMLElement | null) => {
    if (!el || el === lastUsed || el === doc.body) return;
    beforeThat = lastUsed;
    lastUsed = el;
  };
  const top = () => open[open.length - 1]?.modal ?? null;
  const focusIn = (modal: HTMLElement) => {
    if (!modal.hasAttribute('tabindex')) modal.setAttribute('tabindex', '-1');
    modal.style.outline = 'none';
    modal.focus({ preventScroll: true });
  };

  const sync = () => {
    const present = [...doc.querySelectorAll<HTMLElement>(MODAL)].filter(shown);
    let opener: HTMLElement | null = null;
    let closed = false;
    for (let i = open.length - 1; i >= 0; i -= 1) {
      if (present.includes(open[i].modal)) continue;
      opener = open[i].opener;
      closed = true;
      open.splice(i, 1);
    }
    for (const modal of present) {
      if (open.some((o) => o.modal === modal)) continue;
      // An autofocus inside the window has run already: what opened it is then the thing used before.
      const from = lastUsed && modal.contains(lastUsed) ? beforeThat : lastUsed;
      // One window replaced by another in the same step: the first one's opener is where to go back to.
      open.push({ modal, opener: closed && (!from || !from.isConnected) ? opener : from });
      if (!modal.contains(doc.activeElement)) focusIn(modal);
      closed = false;
    }
    if (!closed) return;
    const active = doc.activeElement;
    const modal = top();
    if (active && active !== doc.body && (!modal || modal.contains(active))) return; // the screen has put it somewhere already
    if (opener?.isConnected && shown(opener) && (!modal || modal.contains(opener))) opener.focus({ preventScroll: true });
    else if (modal) focusIn(modal);
  };

  const onFocusIn = (event: FocusEvent) => {
    const target = event.target as HTMLElement;
    const modal = top();
    if (modal?.isConnected && shown(modal) && !modal.contains(target)) {
      // A window that is opening now is not in the list yet: leave its own focus alone.
      const theirs = target.closest(MODAL);
      if (!theirs || open.some((o) => o.modal === theirs)) {
        focusIn(modal);
        return;
      }
    }
    note(target);
  };
  const onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>(FOCUSABLE) : null;
    const modal = top();
    if (!modal || (target && modal.contains(target))) note(target);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const modal = top();
    if (event.key !== 'Tab' || event.defaultPrevented || !modal?.isConnected) return;
    const stops = tabStops(modal);
    const at = doc.activeElement;
    const first = stops[0];
    const last = stops[stops.length - 1];
    const inside = at instanceof HTMLElement && at !== modal && modal.contains(at);
    const leaving = event.shiftKey ? !inside || at === first : !inside || at === last;
    if (!leaving) return;
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
    if (stops.length === 0) focusIn(modal);
  };

  doc.addEventListener('focusin', onFocusIn);
  doc.addEventListener('click', onClick, true);
  doc.addEventListener('keydown', onKeyDown);
  const observer = new MutationObserver(sync);
  observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal'] });
  sync();
  return () => {
    observer.disconnect();
    doc.removeEventListener('focusin', onFocusIn);
    doc.removeEventListener('click', onClick, true);
    doc.removeEventListener('keydown', onKeyDown);
  };
}
