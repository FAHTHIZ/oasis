// Renders ```mermaid blocks in the docs. Loaded only on pages that have one.
const blocks = document.querySelectorAll('pre.mermaid');
if (blocks.length) {
  try {
    const { default: mermaid } = await import('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs');
    const dark = document.documentElement.dataset.theme !== 'light';
    mermaid.initialize({ startOnLoad: false, theme: dark ? 'dark' : 'default', securityLevel: 'strict', fontFamily: 'Geist, system-ui, sans-serif' });
    await mermaid.run({ nodes: blocks });
  } catch {
    // Offline or blocked: the diagram source stays readable as text.
  }
}
