// Renders the screenshots used by the backer claim guide (the Word file the
// Kickstarter Digital Backer Pull In generates) into public/guide-screens/.
//
// They are mockups built from the site's own design tokens and the markup
// of the real pages, so they stay stable as live data changes. They are
// deliberately generic (no campaign name, no real code): the guide's text
// carries the specifics. Re-run after a UI change that makes them wrong:
//
//   node scripts/render-guide-screens.cjs
//   CHROMIUM_PATH=/path/to/chromium node scripts/render-guide-screens.cjs
//
// Needs Playwright with Chromium (a dev machine or CI; not the server).
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "public", "guide-screens");
const FONTS = path.join(ROOT, "src", "app", "fonts");

const css = `
@font-face{font-family:Geist;src:url(file://${FONTS}/GeistVF.woff) format("woff");font-weight:100 900}
@font-face{font-family:GeistMono;src:url(file://${FONTS}/GeistMonoVF.woff) format("woff");font-weight:100 900}
:root{--bg:hsl(220 20% 6%);--card:hsl(220 15% 10%);--fg:#fafafa;--muted:#9aa3b2;--border:hsl(220 13% 18%);--primary:hsl(152 76% 42%);--amber:#f59e0b;--input:hsl(220 13% 14%)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font-family:Geist,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.header{height:64px;border-bottom:1px solid var(--border);display:flex;align-items:center;padding:0 32px;gap:32px;background:hsl(220 20% 7%)}
.brand{font-weight:800;font-size:19px;letter-spacing:-.02em}.brand b{color:var(--primary)}
.nav{display:flex;gap:22px;color:var(--muted);font-size:14px}
.header .right{margin-left:auto;display:flex;gap:10px;align-items:center}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:40px;padding:0 16px;border-radius:8px;font-weight:600;font-size:14px;border:1px solid transparent;white-space:nowrap}
.btn-primary{background:var(--primary);color:#06281a}.btn-outline{border-color:var(--border);color:var(--fg)}.btn-amber{background:var(--amber);color:#111}.btn-ghost{color:#e5e7eb}
.btn-sm{height:34px;padding:0 12px;font-size:13px;border-radius:7px}
.card{background:var(--card);border:1px solid var(--border);border-radius:16px}
.glass{background:hsl(220 15% 10% / .8)}
.label{font-size:13px;font-weight:600;margin-bottom:6px;display:block}
.input{height:42px;width:100%;border-radius:8px;border:1px solid var(--border);background:var(--input);color:var(--fg);padding:0 12px;font:inherit;font-size:14px}
.input::placeholder{color:#6b7280}.muted{color:var(--muted)}
.ring{outline:3px solid #ef4444;outline-offset:4px;border-radius:10px}
.callout{position:absolute;background:#ef4444;color:#fff;font-weight:700;font-size:13px;padding:4px 10px;border-radius:999px;white-space:nowrap}
.tabs{display:flex;gap:6px;flex-wrap:wrap;background:hsl(220 15% 9%);border:1px solid var(--border);border-radius:12px;padding:6px;width:max-content;max-width:100%}
.tab{display:inline-flex;align-items:center;gap:7px;border-radius:8px;padding:8px 12px;font-size:14px;font-weight:500;color:var(--muted)}
.tab.on{background:linear-gradient(90deg,#f59e0b,#f97316);color:#111}.tab.on-green{background:linear-gradient(90deg,#10b981,#06b6d4);color:#062b24}
.mono{font-family:GeistMono,monospace;letter-spacing:.08em}
.badge{display:inline-flex;align-items:center;font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:hsl(220 13% 18%);color:#cbd5e1}
.email{font-family:-apple-system,"Segoe UI",Roboto,sans-serif;color:#333;background:#fff}
`;

const svg = {
  key: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="#f59e0b"/></svg>`,
  lib: (s = 26, c = "#fbbf24") => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="${c}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 6 4 14"/><path d="M12 6v14"/><path d="M8 8v12"/><path d="M4 4v16"/></svg>`,
  down: (s = 16, c = "currentColor") => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="${c}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>`,
  check: `<svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="hsl(152 76% 42%)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>`,
  x: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`,
  bm: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/><line x1="12" x2="12" y1="7" y2="13"/><line x1="15" x2="9" y1="10" y2="10"/></svg>`,
  zo: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" x2="16.65" y1="21" y2="16.65"/><line x1="8" x2="14" y1="11" y2="11"/></svg>`,
  zi: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" x2="16.65" y1="21" y2="16.65"/><line x1="11" x2="11" y1="8" y2="14"/><line x1="8" x2="14" y1="11" y2="11"/></svg>`,
  full: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>`,
  file: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>`,
};

const BOOK = "Your Book";
const FILES = [
  { name: "Your Book — Digital PDF.pdf", size: "68 MB" },
  { name: "Your Book — Digital Deluxe PDF.pdf", size: "124 MB" },
];
const CODE = "YOUR-CODE";
const BACKER = "748";

const header = (user) => `<div class="header"><div class="brand">Indie<b>Crowdfund</b></div><div class="nav"><span>Discover</span><span>Start a Campaign</span><span>How It Works</span></div><div class="right">${user ? `<span class="muted" style="font-size:14px">${user}</span><div style="width:34px;height:34px;border-radius:999px;background:hsl(152 60% 30%)"></div>` : `<span class="btn btn-outline btn-sm">Sign in</span><span class="btn btn-primary btn-sm">Get started</span>`}</div></div>`;
const tabs = (active) => `<div class="tabs">${["Overview", "My Pledges", "Surveys", "Collections", "Following", "Addresses", "Downloads", "Digital Library"].map((t) => { const on = t === active; const cls = on ? (t === "Downloads" ? "tab on-green ring" : "tab on ring") : "tab"; const ic = on ? (t === "Downloads" ? svg.down(16, "#062b24") : svg.lib(16, "#111")) : ""; return `<span class="${cls}">${ic} ${t}</span>`; }).join("")}</div>`;
const codeBox = (value, ring, msg, backer) => `<div class="card glass" style="border-color:hsl(38 92% 50% / .35);padding:18px 22px;position:relative"><div style="display:flex;align-items:center;gap:18px;flex-wrap:wrap"><div style="display:flex;align-items:center;gap:12px;width:290px"><div style="padding:8px;border-radius:10px;background:hsl(38 92% 50% / .15)">${svg.key}</div><div><div style="font-weight:600">Have a code?</div><div class="muted" style="font-size:12px">Backed on Kickstarter? Enter the code from the creator, plus your Kickstarter backer # if they asked for it.</div></div></div><input class="input mono${ring ? " ring" : ""}" ${value ? `value="${value}"` : `placeholder="Enter your code"`} style="flex:3;min-width:200px;${ring ? "border-color:var(--amber)" : ""}"><input class="input mono${ring ? " ring" : ""}" ${backer ? `value="${backer}"` : `placeholder="Backer # (if asked)"`} style="flex:1.3;min-width:150px;${ring ? "border-color:var(--amber)" : ""}"><span class="btn btn-amber${ring ? " ring" : ""}">Redeem</span></div>${msg ? `<p style="margin:12px 0 0;font-size:14px;color:hsl(152 76% 52%)">${msg}</p>` : ""}${ring ? `<span class="callout" style="left:342px;top:-16px">1. Type the code</span><span class="callout" style="right:168px;top:-16px">2. Backer #</span><span class="callout" style="right:14px;top:-16px">3. Click Redeem</span>` : ""}</div>`;
const bookCard = (f, ring) => `<div style="padding:14px;border-radius:14px;background:hsl(220 15% 10% / .6);border:1px solid var(--border);${ring ? "outline:3px solid #ef4444;outline-offset:4px;" : ""}"><div style="height:150px;border-radius:10px;background:linear-gradient(135deg,#7c3aed,#db2777);display:flex;align-items:flex-end;padding:10px"><span class="badge" style="background:rgba(0,0,0,.45);color:#fff">PDF</span></div><div style="margin-top:10px;font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${f.name}</div><div class="muted" style="font-size:12px">${BOOK}</div><div style="display:flex;gap:6px;margin-top:8px"><span class="badge">Crowdfunding</span><span class="badge">${f.size}</span></div></div>`;
const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${body}</body></html>`;

const grid = `<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:14px">${FILES.map((f, i) => bookCard(f, i === 0)).join("")}</div>`;
const screens = {
  "01-register": [page(`${header(null)}<div style="display:flex;justify-content:center;padding:48px 16px"><div style="width:440px"><div class="card glass" style="padding:32px"><h1 style="text-align:center;font-size:24px;margin:0 0 6px">Create an account</h1><p class="muted" style="text-align:center;margin:0 0 24px;font-size:14px">Start funding or backing creative projects</p><label class="label">Full Name</label><input class="input" value="Jane Backer" style="margin-bottom:14px"><label class="label">Email</label><input class="input" value="jane@example.com" style="margin-bottom:14px"><label class="label">Password</label><input class="input" type="password" value="••••••••••" style="margin-bottom:8px"><p class="muted" style="font-size:12px;margin:0 0 18px">At least 8 characters</p><div class="btn btn-primary ring" style="width:100%;height:44px">Create account</div></div><p class="muted" style="text-align:center;font-size:14px;margin-top:18px">Already have an account? <span style="color:var(--primary);font-weight:600">Sign in</span></p></div></div>`), 1180, 640],
  "02-verify-email": [page(`<div class="email" style="padding:28px 32px;width:1180px;min-height:420px"><div style="font-size:13px;color:#666;border-bottom:1px solid #e5e7eb;padding-bottom:10px;margin-bottom:18px"><b>From:</b> IndieCrowdfund &lt;support@indiecrowdfund.com&gt;<br><b>Subject:</b> Verify your IndieCrowdfund email address</div><div style="max-width:600px;margin:0 auto"><h1 style="text-align:center;font-size:24px;margin:0 0 20px;color:#333">IndieCrowdfund</h1><div style="background:#f9f9f9;border-radius:8px;padding:30px"><h2 style="margin:0 0 10px;font-size:20px;color:#333">Verify Your Email Address</h2><p style="margin:0 0 6px">Hi Jane,</p><p style="margin:0 0 24px">Please click the button below to verify your email address and complete your registration.</p><div style="text-align:center"><span class="btn ring" style="background:#028858;color:#fff;padding:0 35px;height:48px;font-size:16px">Verify Email Address</span></div></div></div></div>`), 1180, 420],
  "03-verified": [page(`${header(null)}<div style="display:flex;justify-content:center;padding:56px 16px"><div class="card glass" style="width:480px;padding:36px;text-align:center"><div style="margin-bottom:12px">${svg.check}</div><h1 style="font-size:22px;margin:0 0 8px">Email verified</h1><p class="muted" style="font-size:14px;margin:0 0 22px">Your email is verified. Discover a project to back, or head to your dashboard.</p><div style="display:flex;gap:10px;justify-content:center"><span class="btn btn-outline">Discover projects</span><span class="btn btn-primary ring">Go to my dashboard</span></div></div></div>`), 1180, 400],
  "04-login": [page(`${header(null)}<div style="display:flex;justify-content:center;padding:48px 16px"><div style="width:440px"><div class="card glass" style="padding:32px"><h1 style="text-align:center;font-size:24px;margin:0 0 6px">Welcome back</h1><p class="muted" style="text-align:center;margin:0 0 24px;font-size:14px">Sign in to your account to continue</p><label class="label">Email</label><input class="input" value="jane@example.com" style="margin-bottom:14px"><div style="display:flex;justify-content:space-between;align-items:baseline"><label class="label">Password</label><span style="font-size:12px;color:var(--primary);font-weight:600" class="ring">Forgot password?</span></div><input class="input" type="password" value="••••••••••" style="margin-bottom:18px"><div class="btn btn-primary" style="width:100%;height:44px">Sign in</div></div></div></div>`), 1180, 560],
  "05-library-tab": [page(`${header("jane@example.com")}<div style="padding:28px 40px;max-width:1120px"><h1 style="font-size:26px;margin:0 0 4px">My Dashboard</h1><p class="muted" style="margin:0 0 18px;font-size:14px">Your pledges, rewards and digital library in one place.</p>${tabs("Digital Library")}<div style="height:22px"></div>${codeBox("", false, "", "")}<div style="height:18px"></div><div class="card glass" style="padding:48px;text-align:center"><div style="margin-bottom:12px">${svg.lib()}</div><h3 style="margin:0 0 8px;font-size:20px">Your Digital Library is Empty</h3><p class="muted" style="max-width:460px;margin:0 auto;font-size:14px">Books from your backed projects and marketplace purchases will appear here.</p></div></div>`), 1180, 600],
  "06-code-typed": [page(`${header("jane@example.com")}<div style="padding:28px 40px;max-width:1120px">${tabs("Digital Library")}<div style="height:30px"></div>${codeBox(CODE, true, "", BACKER)}</div>`), 1180, 300],
  "07-redeemed": [page(`${header("jane@example.com")}<div style="padding:28px 40px;max-width:1120px"><div style="display:flex;align-items:center;gap:12px;margin-bottom:18px"><div style="padding:10px;border-radius:12px;background:linear-gradient(135deg,hsl(38 92% 50% / .2),hsl(24 95% 53% / .2))">${svg.lib()}</div><div><div style="font-size:20px;font-weight:700">Digital Library</div><div class="muted" style="font-size:13px">2 items in your collection</div></div></div>${codeBox("", false, `2 files from "${BOOK}" added to your library.`, BACKER)}<div style="height:18px"></div>${grid}<p class="muted" style="font-size:12px;margin-top:10px">Click a book to open it.</p></div>`), 1180, 600],
  "08-reader": [page(`<div style="background:#0b0d12;height:600px;display:flex;flex-direction:column"><div style="height:56px;background:rgba(0,0,0,.85);display:flex;align-items:center;padding:0 16px;gap:14px;border-bottom:1px solid #222"><span class="ring" style="display:inline-flex;padding:4px">${svg.x}</span><div style="flex:1;min-width:0"><div style="font-weight:600;color:#fff;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${FILES[0].name}</div><div style="font-size:12px;color:rgba(255,255,255,.6)">${BOOK}</div></div><div style="display:flex;gap:14px;align-items:center">${svg.bm}${svg.zo}<span style="color:#fff;font-size:13px">100%</span>${svg.zi}${svg.full}</div></div><div style="flex:1;display:flex;align-items:center;justify-content:center;gap:24px"><span class="btn btn-ghost" style="border:1px solid #333">‹ Previous</span><div style="width:300px;height:400px;background:#fff;border-radius:4px;box-shadow:0 10px 40px rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;color:#999;font-size:13px">page preview</div><span class="btn btn-ghost" style="border:1px solid #333">Next ›</span></div><div style="height:44px;display:flex;align-items:center;justify-content:center;color:#fff;font-size:13px;background:rgba(0,0,0,.85)">Page 1 of 48</div></div>`), 1180, 600],
  "09-downloads": [page(`${header("jane@example.com")}<div style="padding:28px 40px;max-width:1120px">${tabs("Downloads")}<div style="height:22px"></div><div class="card glass" style="padding:20px 22px"><div style="font-weight:700;font-size:16px;margin-bottom:14px">${BOOK}</div>${FILES.map((f, i) => `<div style="display:flex;align-items:center;gap:14px;padding:14px;border-radius:12px;border:1px solid var(--border);background:hsl(220 15% 12%);margin-bottom:10px"><div style="padding:10px;border-radius:10px;background:hsl(152 76% 42% / .15)">${svg.file}</div><div style="flex:1;min-width:0"><div style="font-weight:600">${f.name}</div><div class="muted" style="font-size:12px">${f.size} · PDF</div></div><span class="badge" style="background:hsl(152 76% 42% / .2);color:#6ee7b7">New</span><span class="btn btn-primary btn-sm${i === 0 ? " ring" : ""}">${svg.down(16, "#06281a")} Download</span></div>`).join("")}</div></div>`), 1180, 420],
  "10-mobile": [page(`${header("jane@example.com").replace('class="header"', 'class="header" style="padding:0 16px;gap:12px"').replace('<div class="nav">', '<div class="nav" style="display:none">')}<div style="padding:16px"><div class="tabs" style="width:100%;gap:4px"><span class="tab" style="padding:6px 9px;font-size:12px">Downloads</span><span class="tab on" style="padding:6px 9px;font-size:12px">${svg.lib(14, "#111")} Digital Library</span></div><div style="height:14px"></div><div class="card glass" style="border-color:hsl(38 92% 50% / .35);padding:14px"><div style="display:flex;align-items:center;gap:10px"><div style="padding:8px;border-radius:10px;background:hsl(38 92% 50% / .15)">${svg.key}</div><div><div style="font-weight:600">Have a code?</div><div class="muted" style="font-size:12px">Enter the code from the creator to add your files.</div></div></div><input class="input mono" placeholder="Enter your code" style="margin-top:12px"><input class="input mono" placeholder="Backer # (if asked)" style="margin-top:8px"><span class="btn btn-amber" style="width:100%;margin-top:8px">Redeem</span></div></div>`), 390, 430],
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "guide-screens-"));
  // CHROMIUM_PATH points at a system Chromium when the Playwright version
  // installed with the project has no browser downloaded for it.
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const ctx = await browser.newContext({ deviceScaleFactor: 2 });
  const pg = await ctx.newPage();
  const sizes = {};
  for (const [name, [html, w, h]] of Object.entries(screens)) {
    const file = path.join(tmp, `${name}.html`);
    fs.writeFileSync(file, html);
    await pg.setViewportSize({ width: w, height: h });
    await pg.goto("file://" + file);
    await pg.waitForTimeout(120);
    await pg.screenshot({ path: path.join(OUT, `${name}.png`), clip: { x: 0, y: 0, width: w, height: h } });
    sizes[name] = [w * 2, h * 2];
  }
  fs.writeFileSync(path.join(OUT, "sizes.json"), JSON.stringify(sizes, null, 2) + "\n");
  await browser.close();
  console.log("rendered", Object.keys(sizes).length, "screens to", OUT);
})();
