# OASIS website

Source for <https://fahthiz.github.io/oasis/>. `scripts/build-website.mjs` turns
these pages, the Markdown guides in `docs/`, `CHANGELOG.md` and the architecture
tables into a static site in `website/dist/` (ignored by git).

```bash
node scripts/build-website.mjs            # build into website/dist
python3 -m http.server -d website/dist    # preview at http://localhost:8000
```

- `pages/` hand-written pages. A leading `<!-- key: value -->` comment sets the
  title, description, active nav item, `wide` layout and extra scripts.
  Tokens such as `{{version}}`, `{{modules}}` and `{{systemCards}}` are filled in
  from the repository at build time.
- `assets/site.css`, `assets/site.js` shared styles and behaviour (theme, menu,
  copy buttons, docs filter and contents).
- `assets/playground.js` the in-browser chat app and agent loop. Visitors paste
  a key; `assets/playground-models.js` detects the provider from its prefix
  (APInex, OpenRouter, OpenAI, Groq, Gemini, xAI, Cerebras), loads its model list
  and turns each model into a card (family, maker, free, fast, strongest,
  reasoning, vision). Chats are saved in localStorage with search, rename,
  delete, export and import. With no key, the free Pollinations model works.
  Requests go straight from the browser to the provider; no key ships with the site.
- `assets/playground.css` the playground's layout, model cards and dialogs.

`.github/workflows/pages.yml` rebuilds and deploys the site on pushes to `main`
that touch the site, the docs or the changelog. `test/website-build.test.mjs`
builds the site and checks that every internal link and anchor resolves.
