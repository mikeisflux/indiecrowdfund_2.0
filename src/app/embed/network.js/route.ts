import { NextResponse } from "next/server";

/**
 * GET /embed/network.js — the one-line loader the other sites paste in.
 *
 *   <script src="https://indiecrowdfund.com/embed/network.js" async
 *           data-layout="strip" data-theme="dark"></script>
 *
 * It replaces itself (or a <div data-icf-network> it finds) with an iframe
 * of /embed/network carrying the data-* options as query params, and
 * keeps the iframe's height in step with the banner's own height
 * messages. The host site's own entry is left out automatically from the
 * page's hostname, so the same tag works on every site unchanged. Every
 * site shows, 18+ ones included; data-adult="0" leaves those out.
 *
 * Plain ES5-compatible JS, no dependencies: it has to run on a Shopify
 * theme, a WordPress page and a Vite app alike.
 */
export const dynamic = "force-static";
export const revalidate = 3600;

const LOADER = `(function(){
  var ORIGIN = __ORIGIN__;
  var scripts = document.querySelectorAll('script[src*="/embed/network.js"]');
  var holders = document.querySelectorAll('[data-icf-network]');
  var opts = ['layout','theme','exclude','only','adult','from','rotate','heading'];
  function qs(el){
    var p = [];
    for (var i = 0; i < opts.length; i++) {
      var v = el.getAttribute('data-' + opts[i]);
      if (v !== null && v !== '') p.push(opts[i] + '=' + encodeURIComponent(v));
    }
    if (!el.getAttribute('data-from')) p.push('from=' + encodeURIComponent(location.hostname.replace(/^www\\./, '')));
    return p.length ? '?' + p.join('&') : '';
  }
  function mount(el, replace){
    if (el.getAttribute('data-icf-mounted')) return;
    el.setAttribute('data-icf-mounted', '1');
    var layout = el.getAttribute('data-layout') || 'strip';
    var frame = document.createElement('iframe');
    frame.src = ORIGIN + '/embed/network' + qs(el);
    frame.title = 'More from the Divinity Comics network';
    frame.loading = 'lazy';
    frame.setAttribute('scrolling', 'no');
    frame.style.cssText = 'width:100%;max-width:' + (el.getAttribute('data-max-width') || '100%') + ';border:0;display:block;overflow:hidden;height:' + (layout === 'grid' ? '460px' : layout === 'spotlight' ? '92px' : '92px') + ';background:transparent;color-scheme:normal';
    frame.setAttribute('allowtransparency', 'true');
    var wrap = document.createElement('div');
    wrap.className = 'icf-network-banner';
    wrap.style.cssText = 'margin:0 auto;max-width:' + (el.getAttribute('data-max-width') || '100%');
    wrap.appendChild(frame);
    if (replace && el.parentNode) { el.parentNode.insertBefore(wrap, el); }
    else { el.appendChild(wrap); }
    frames.push(frame);
  }
  var frames = [];
  window.addEventListener('message', function(e){
    if (e.origin !== ORIGIN) return;
    var d = e.data;
    if (!d || d.type !== 'icf-embed-height' || typeof d.height !== 'number') return;
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].contentWindow === e.source) frames[i].style.height = Math.ceil(d.height) + 'px';
    }
  });
  var i;
  for (i = 0; i < holders.length; i++) mount(holders[i], false);
  if (!holders.length) for (i = 0; i < scripts.length; i++) mount(scripts[i], true);
})();`;

export async function GET() {
  const origin = (process.env.NEXT_PUBLIC_APP_URL || "https://indiecrowdfund.com").replace(/\/$/, "");
  const body = LOADER.replace("__ORIGIN__", JSON.stringify(origin));
  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
