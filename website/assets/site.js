// Shared behaviour for every page: menu, theme, copy buttons, docs navigation.
(() => {
  const root = document.documentElement;
  const toggle = document.querySelector('.menu-toggle');
  const nav = document.getElementById('site-nav');
  if (toggle && nav) {
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
      nav.classList.toggle('open', open);
    });
  }
  const theme = document.querySelector('.theme-toggle');
  if (theme) {
    theme.addEventListener('click', () => {
      const next = root.dataset.theme === 'light' ? 'dark' : 'light';
      root.dataset.theme = next;
      try { localStorage.setItem('oasis-site-theme', next); } catch { /* private mode */ }
    });
  }
  async function copyText(text, button) {
    try { await navigator.clipboard.writeText(text); } catch {
      const area = document.createElement('textarea');
      area.value = text; document.body.append(area); area.select();
      try { document.execCommand('copy'); } catch { /* ignore */ }
      area.remove();
    }
    const label = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = label; }, 1400);
  }
  document.addEventListener('click', (event) => {
    const button = event.target.closest('.copy');
    if (!button) return;
    const source = button.dataset.copy ? document.querySelector(button.dataset.copy) : (button.closest('.code') || button.parentElement).querySelector('pre code, code, pre');
    if (source) copyText(button.dataset.text || source.textContent, button);
  });

  // Docs: filter the guide list, build "On this page", highlight the current heading.
  const filter = document.querySelector('[data-doc-filter]');
  const sidebar = document.querySelector('.doc-sidebar');
  if (filter && sidebar) {
    filter.addEventListener('focus', () => sidebar.classList.add('open'));
    filter.addEventListener('input', () => {
      const q = filter.value.trim().toLowerCase();
      sidebar.classList.add('open');
      for (const group of sidebar.querySelectorAll('.doc-group')) {
        let any = false;
        for (const link of group.querySelectorAll('a')) {
          const show = !q || link.textContent.toLowerCase().includes(q);
          link.hidden = !show; any ||= show;
        }
        group.hidden = !any;
      }
    });
  }
  const toc = document.querySelector('[data-toc]');
  const article = document.querySelector('.prose.doc');
  if (toc && article) {
    const heads = [...article.querySelectorAll('h2[id], h3[id]')];
    if (heads.length < 2) toc.parentElement.hidden = true;
    for (const h of heads) {
      const a = document.createElement('a');
      a.href = `#${h.id}`;
      a.textContent = h.textContent.replace(/^#/, '');
      a.className = `depth-${h.tagName.slice(1)}`;
      toc.append(a);
    }
    const links = [...toc.querySelectorAll('a')];
    const io = 'IntersectionObserver' in window && new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        for (const l of links) l.classList.toggle('active', l.getAttribute('href') === `#${entry.target.id}`);
      }
    }, { rootMargin: '-70px 0px -70% 0px' });
    if (io) heads.forEach((h) => io.observe(h));
  }

  // Systems page filter.
  const systemFilter = document.querySelector('[data-system-filter]');
  if (systemFilter) {
    const count = document.querySelector('[data-system-count]');
    const cards = [...document.querySelectorAll('.system')];
    systemFilter.addEventListener('input', () => {
      const q = systemFilter.value.trim().toLowerCase();
      let shown = 0;
      for (const card of cards) { const show = !q || card.dataset.filter.includes(q); card.hidden = !show; if (show) shown++; }
      if (count) count.textContent = `${shown} of ${cards.length}`;
    });
  }
})();
