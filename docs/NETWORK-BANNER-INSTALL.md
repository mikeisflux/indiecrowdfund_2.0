# Install the Divinity Comics network banner

Paste the section for this repo into its chat. The banner is served by
IndieCrowdfund; this site only drops in one tag.

## What it is

A strip of chips linking to every other site in the Divinity Comics network
(IndieCrowdfund, Divinity Comics, NSFWComix, LetterMyComic, Printing Comics,
ImpositionPDF, Comic Bistro, Divinity Payments, PlayTime, ForeverComicCon),
hosted at `https://indiecrowdfund.com/embed/network`.

- The loader script replaces itself with an iframe and keeps the iframe's
  height in step with the content, so nothing on this site has to size it.
- `data-exclude` leaves this site's own entry out; `data-from` tags every
  click with `utm_source` so this site shows up in the other sites' analytics.
- 18+ sites (NSFWComix, PlayTime) are hidden unless `data-adult="1"` is set.
- Other options: `data-layout="grid"` (cards with a blurb) or `"spotlight"`
  (a rotating 728×90), `data-theme="light"|"dark"`, `data-max-width="970px"`.
- To control where it renders in a React tree, put an empty
  `<div data-icf-network data-layout="strip" data-theme="…" data-exclude="…" data-from="…"></div>`
  where it should appear and load the script once (with no `data-*`
  attributes) from `index.html` or the root layout. The loader fills that
  div instead of replacing itself.
- Nothing else is needed: no CSS, no npm package, no API key. The iframe
  reads no cookies and every link opens on indiecrowdfund.com in a new tab.

Put it in the site footer, above the copyright line, on marketing pages.
Keep it off checkout flows, the 3D hall, and app screens.

---

## Divinity Comics (Shopify)

Online Store → Themes → Customize → Footer → Add block → **Custom Liquid**,
paste this. Or add it to `layout/theme.liquid` just before `</body>`.

```html
<script src="https://indiecrowdfund.com/embed/network.js" async
        data-layout="strip" data-theme="dark"
        data-exclude="divinitycomics" data-from="divinitycomics"></script>
```

---

## NSFWComix (repo: altcomix, Vite/React)

Add to `web/index.html` just before `</body>`. This is an 18+ site, so it
shows the whole network including PlayTime.

```html
<script src="https://indiecrowdfund.com/embed/network.js" async
        data-layout="strip" data-theme="dark" data-adult="1"
        data-exclude="nsfwcomix" data-from="nsfwcomix"></script>
```

If the footer is rendered by `AppShell.tsx`, instead place
`<div data-icf-network data-layout="strip" data-theme="dark" data-adult="1" data-exclude="nsfwcomix" data-from="nsfwcomix"></div>`
in that footer and keep a bare `<script src="https://indiecrowdfund.com/embed/network.js" async></script>` in `index.html`.

---

## LetterMyComic (repo: ComicLettering, Next.js)

In `src/app/(marketing)/layout.tsx`, inside the footer. Marketing pages only,
not the `/app` studio.

```tsx
import Script from "next/script";

<Script
  src="https://indiecrowdfund.com/embed/network.js"
  strategy="lazyOnload"
  data-layout="strip"
  data-theme="light"
  data-exclude="lettermycomic"
  data-from="lettermycomic"
/>
```

---

## Printing Comics (repo: printingcomics, Vite/React)

Add to `web/index.html` just before `</body>`, or as a `data-icf-network` div
in `web/src/components/StoreLayout.tsx`'s footer.

```html
<script src="https://indiecrowdfund.com/embed/network.js" async
        data-layout="strip" data-theme="light"
        data-exclude="printingcomics" data-from="printingcomics"></script>
```

---

## ImpositionPDF (repo: imppdf, Next.js)

In the site footer component (or `src/app/layout.tsx`).

```tsx
import Script from "next/script";

<Script
  src="https://indiecrowdfund.com/embed/network.js"
  strategy="lazyOnload"
  data-layout="strip"
  data-theme="dark"
  data-exclude="impositionpdf"
  data-from="impositionpdf"
/>
```

---

## Comic Bistro (repo: comicbistro, Vite/React)

Add to `web/index.html` just before `</body>`, or as a `data-icf-network` div
in `web/src/components/BistroLayout.tsx`'s footer. Public pages only, not the
publisher or shop portals.

```html
<script src="https://indiecrowdfund.com/embed/network.js" async
        data-layout="strip" data-theme="light"
        data-exclude="comicbistro" data-from="comicbistro"></script>
```

---

## Divinity Payments (repo: divinitycoin, Next.js)

In `src/app/layout.tsx` or the marketing footer. **Not** under `/checkout/*`:
the hosted checkout must stay a bare payment surface.

```tsx
import Script from "next/script";

<Script
  src="https://indiecrowdfund.com/embed/network.js"
  strategy="lazyOnload"
  data-layout="strip"
  data-theme="light"
  data-exclude="divinitypayments"
  data-from="divinitypayments"
/>
```

---

## PlayTime (repo: playtimetcg)

Just before `</body>` on the store pages, below the age gate. 18+ site, so it
shows the whole network including NSFWComix.

```html
<script src="https://indiecrowdfund.com/embed/network.js" async
        data-layout="strip" data-theme="dark" data-adult="1"
        data-exclude="playtime" data-from="playtime"></script>
```

---

## ForeverComicCon (repo: corematrix, Next.js)

In the marketing footer under `src/components/marketing/`. Keep it off the
`/app` hall pages.

```tsx
import Script from "next/script";

<Script
  src="https://indiecrowdfund.com/embed/network.js"
  strategy="lazyOnload"
  data-layout="strip"
  data-theme="dark"
  data-exclude="forevercomiccon"
  data-from="forevercomiccon"
/>
```

---

## IndieCrowdfund

Already renders the strip in its own footer. No tag needed.

---

## Checking it worked

Load the page: a "More from the Divinity Comics network" strip appears
where the tag was, without this site's own chip. Click a chip: it opens
`https://indiecrowdfund.com/go/<site>?from=<this site>` and lands on the
destination with `utm_source=<this site>&utm_medium=network-banner`.

If the strip does not appear, IndieCrowdfund may not have been deployed yet
with the banner; it ships in commit `6429bca6` on that repo.
