// Runs inside the page, in an isolated world. Element ids stay attached to their
// element, so a multi-step plan stays valid while the page changes around it.
export function pageScript() {
  if (globalThis.__tl) return;
  const ids = new WeakMap(), els = new Map();
  let next = 1;
  const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox]';
  const clean = (s, n = 80) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const SECRET = /one-time-code|cc-|password/;
  const secret = (e) => e.type === 'password' || SECRET.test(e.autocomplete ?? '');

  function* walk(root) {
    for (const e of root.querySelectorAll('*')) {
      if (e.matches(SEL)) yield e;
      if (e.shadowRoot) yield* walk(e.shadowRoot);
    }
  }
  // Label text without the text of the control inside it (a select's options).
  const labelText = (l) => { const c = l.cloneNode(true); c.querySelectorAll('select,textarea,button').forEach((n) => n.remove()); return c.textContent; };
  function label(e) {
    const by = e.getAttribute('aria-labelledby')?.split(/\s+/).map((i) => document.getElementById(i)?.innerText).join(' ');
    const isField = /^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName);
    return clean(e.getAttribute('aria-label') || by || (isField && e.labels?.[0] && labelText(e.labels[0])) ||
      (isField ? (/^(submit|button|reset)$/.test(e.type) ? e.value : e.placeholder || e.name) : e.innerText) ||
      e.title || e.querySelector?.('img[alt]')?.alt);
  }
  function visible(e) {
    const r = e.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth &&
      e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }
  const kind = (e) => e.getAttribute('role') || ({ A: 'link', BUTTON: 'button', SELECT: 'select', TEXTAREA: 'text', SUMMARY: 'button' })[e.tagName] ||
    (e.tagName === 'INPUT' ? (/^(checkbox|radio|submit|button|file)$/.test(e.type) ? e.type : 'text') : 'text');
  function state(e) {
    if (secret(e)) return e.value ? '="[filled, hidden]"' : '="" (secret)';
    if (e.type === 'checkbox' || e.type === 'radio') return e.checked ? ' [on]' : ' [off]';
    if (e.tagName === 'SELECT') return `="${clean(e.selectedOptions[0]?.text)}" options: ${[...e.options].slice(0, 15).map((o) => clean(o.text, 30)).join(' | ')}`;
    if (e.tagName === 'TEXTAREA' || (e.tagName === 'INPUT' && kind(e) === 'text')) return `="${clean(e.value)}"`;
    const on = e.getAttribute('aria-checked') ?? e.getAttribute('aria-selected') ?? e.getAttribute('aria-expanded');
    return on === null ? '' : ` [${on}]`;
  }

  globalThis.__tl = {
    snapshot() {
      const items = [];
      for (const [id, e] of els) if (!e.isConnected) els.delete(id);
      for (const e of walk(document)) {
        if (items.length >= 120) break;
        if (!visible(e) || e.disabled) continue;
        if (!ids.has(e)) { ids.set(e, next); els.set(next++, e); }
        const id = ids.get(e); els.set(id, e);
        items.push({ id, kind: kind(e), label: label(e), state: state(e) });
      }
      const more = document.documentElement.scrollHeight > scrollY + innerHeight + 10;
      return { url: location.origin + location.pathname, title: clean(document.title), text: clean(document.body?.innerText, 1200), items, more, above: scrollY > 10 };
    },
    // Confirms the element is still what the model saw, and that nothing covers it.
    locate(id, expected) {
      const e = els.get(id);
      if (!e?.isConnected) return { error: 'gone' };
      if (label(e) !== expected) return { error: 'changed' };
      e.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      let hit = document.elementFromPoint(x, y);
      while (hit?.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
      if (!hit || !(e.contains(hit) || hit.contains(e) || [...(e.labels ?? [])].some((l) => l.contains(hit)))) return { error: 'covered' };
      const submits = !!e.form && (e.type === 'submit' || e.type === 'image');
      return { x, y, secret: secret(e), select: e.tagName === 'SELECT', on: e.checked ?? e.getAttribute('aria-checked') === 'true', submits };
    },
    prepare(id) {
      const e = els.get(id); e.focus();
      if (e.select) e.select(); else getSelection().selectAllChildren(e);
    },
    choose(id, text) {
      const e = els.get(id), want = text.trim().toLowerCase();
      const o = [...e.options].find((o) => o.text.trim().toLowerCase() === want) ?? [...e.options].find((o) => o.text.toLowerCase().includes(want));
      if (!o) return false;
      e.value = o.value;
      e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    // What pressing Enter would submit, so the approval gate covers it too.
    enterTarget() {
      const f = document.activeElement?.form;
      if (!f) return null;
      const b = f.querySelector('button:not([type=button]):not([type=reset]),input[type=submit]');
      return { label: b ? label(b) : '', search: !!f.querySelector('input[type=search]') || f.getAttribute('role') === 'search' };
    },
    scroll(dir) { scrollBy({ top: (dir === 'up' ? -1 : 1) * innerHeight * 0.8, behavior: 'instant' }); },
    settle(quiet, max) {
      return new Promise((resolve) => {
        let t; const end = () => { mo.disconnect(); clearTimeout(t); clearTimeout(cap); resolve(); };
        const bump = () => { clearTimeout(t); t = setTimeout(() => (document.readyState === 'loading' ? bump() : end()), quiet); };
        const mo = new MutationObserver(bump); const cap = setTimeout(end, max);
        mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); bump();
      });
    },
  };
}
