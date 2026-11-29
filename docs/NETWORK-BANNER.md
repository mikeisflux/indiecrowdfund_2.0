# Network ad banner

One banner, hosted on IndieCrowdfund, that advertises every site in the
Divinity Comics network and can be dropped into any of them with one tag.

Sites: IndieCrowdfund, Divinity Comics, NSFWComix, LetterMyComic,
Printing Comics, ImpositionPDF, Comic Bistro, Divinity Payments, PlayTime,
ForeverComicCon. All of them show everywhere; `adult=0` is the opt-out.

## Paste this on a site

```html
<script src="https://indiecrowdfund.com/embed/network.js" async
        data-layout="strip" data-theme="dark"></script>
```

The tag replaces itself with an iframe of the banner and keeps the iframe's
height in step with the content. The host site's own entry is left out
automatically from the page's hostname; every other site shows, the 18+
ones included. Admin → Network Banner builds the
tag for any site, layout and theme, with a live preview.

Options (as `data-*` on the script tag, or query params on the iframe URL):

| Option | Values | Default |
| --- | --- | --- |
| `layout` | `strip` (footer bar), `grid` (cards with blurbs), `spotlight` (one site at a time, rotating, 728×90) | `strip` |
| `theme` | `dark`, `light` | `dark` |
| `exclude` | comma-separated site ids | the host site |
| `only` | comma-separated site ids, in that order | all |
| `adult` | `0` to leave out NSFWComix and PlayTime | all sites show |
| `from` | utm_source for clicks | the host site id or hostname |
| `rotate` | seconds per site in spotlight | `7` |
| `heading` | `0` to hide "More from the…" | shown |
| `max-width` | CSS width for the frame (script tag only) | `100%` |

To put the banner inside an existing element instead of where the script
sits, give the element `data-icf-network` and the same `data-*` options.

Places that strip scripts (page builders, Shopify sections):

```html
<iframe src="https://indiecrowdfund.com/embed/network?layout=strip&theme=dark&exclude=divinitycomics&from=divinitycomics"
        title="More from the Divinity Comics network" loading="lazy" scrolling="no"
        style="width:100%;border:0;height:92px"></iframe>
```

A site that wants to draw the banner in its own markup can read
`https://indiecrowdfund.com/api/network/sites` (JSON, CORS-open) and link
to each entry's `clickUrl`.

## How clicks are counted

Every link goes to `https://indiecrowdfund.com/go/<site>?from=<host>`, which
logs one line (`network click`, with site, from, referer, user agent) and
302s to the site with `utm_source=<host>&utm_medium=network-banner&utm_campaign=divinity-network`.
Count clicks from the pm2 log:

```
grep '"network click"' ~/.pm2/logs/indiecrowdfund-out*.log | jq -r '.site' | sort | uniq -c
```

## Editing the sites

Everything the banner knows lives in `src/lib/network/sites.ts`: name, URL,
tagline, blurb, audience, colours, monogram, 18+ label. Edit, deploy, and
the embed, the loader, the JSON, the redirect and our own footer strip all
update. Marks are drawn in `src/components/network/site-mark.tsx`:
LetterMyComic, ImpositionPDF and Comic Bistro are redrawn from their repo
logos; the rest are lettermarks on the brand accent.

Sources, for the record:

- **ForeverComicCon** – the corematrix repo (`claude/friendly-meitner-2f6eye` branch): colours, tagline and the "F" tile icon. The URL is the owner's.
- **Divinity Payments** – the divinitycoin repo (`claude/embed-checkout-theme` branch): primary blue, the "D" icon and the hero line. That site brands its marketing pages "DivinityCoin" and only the hosted checkout "Divinity Payments"; the banner uses the latter at the owner's request.
- **Divinity Comics** – live Shopify theme settings.
- **PlayTime**, **ImpositionPDF** – URLs confirmed by the owner; everything else from their repos.
- Everyone else – their repo's globals.css / metadata / icon.

`assumed` on an entry means a field still has no source; none are flagged at the time of writing.

## Where it runs on IndieCrowdfund itself

`src/components/footer.tsx` renders the strip above the copyright line in
the site's own theme tokens, leaving IndieCrowdfund out.

## Security

`/embed/*` already has `frame-ancestors *` and no `X-Frame-Options` (the
campaign widget needed the same). The banner reads no session, posts no
forms, and every link breaks out to our origin in a new tab, so there is
nothing on it worth clickjacking.
