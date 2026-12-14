import { createHash } from "node:crypto";
import { fieldsFor, isSupported, type AuthMethod } from "../auth/adapters.js";
import { pathPlaceholders } from "../recipes/request-builder.js";
import type { Recipe } from "../recipes/schema.js";
import { FONT_FACE_CSS } from "./fonts.generated.js";

/**
 * Server-rendered setup page (four screens: connect, permissions, key, connected).
 *  - Nothing is loaded from the internet: the two fonts are inside the page (fonts.generated.ts).
 *  - Every piece of recipe text is HTML-escaped.
 *  - The screens switch with plain links (#step-N), so the form works with scripts off.
 *  - One fixed inline script adds three conveniences (live countdown, show/hide key, permission counter).
 *    It contains no recipe or user text; the Content-Security-Policy allows exactly this script by its hash.
 */

export function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// ---------------------------------------------------------------------------------------------
// The one inline script and the policy that allows it

const SCRIPT = `(function(){
var d=document;
var left=d.querySelectorAll("[data-left]");
if(left.length){
var end=Date.now()+Number(left[0].getAttribute("data-left"))*1000;
var show=function(){var s=Math.max(0,Math.round((end-Date.now())/1000));var t=Math.floor(s/60)+":"+("0"+(s%60)).slice(-2);left.forEach(function(e){e.textContent=t;});};
show();setInterval(show,1000);
}
d.querySelectorAll("[data-eye]").forEach(function(b){
b.hidden=false;
b.addEventListener("click",function(){
var i=d.getElementById(b.getAttribute("aria-controls"));
if(!i)return;
var reveal=i.type==="password";
i.type=reveal?"text":"password";
b.setAttribute("aria-pressed",reveal?"true":"false");
b.setAttribute("aria-label",(reveal?"Hide ":"Show ")+(b.getAttribute("data-what")||"key"));
});
});
var boxes=d.querySelectorAll("input[name=scope]");
var n=d.querySelector("[data-n]");
var mode=d.querySelector("[data-mode]");
var count=function(){
var c=0,w=false;
boxes.forEach(function(x){if(x.checked){c++;if(x.hasAttribute("data-write"))w=true;}});
if(n)n.textContent=String(c);
if(mode)mode.textContent=w?"can change things":"read-only";
};
boxes.forEach(function(x){x.addEventListener("change",count);});
if(n)count();
})();`;

const SCRIPT_HASH = `'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`;

/** Policy for every page this tool serves: only its own inline script and inline fonts/styles. */
export const PAGE_CSP = `default-src 'none'; style-src 'unsafe-inline'; font-src data:; script-src ${SCRIPT_HASH}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;

// ---------------------------------------------------------------------------------------------
// Context: things the page shows that are not in the recipe

export interface StorageInfo {
  kind: "keyring" | "file" | "memory";
  platform?: NodeJS.Platform;
}

export interface PageContext {
  storage?: StorageInfo;
  /** Seconds until the wizard closes itself. */
  secondsLeft?: number;
  /** Profile name shown in the key screen. */
  profile?: string;
}

/** Where the key will be kept, named for the operating system it is running on. */
export function storageName(storage: StorageInfo = { kind: "keyring" }): string {
  if (storage.kind === "file") return "a plain file on this computer (the insecure store you chose)";
  if (storage.kind === "memory") return "memory only (test mode, nothing is kept)";
  switch (storage.platform ?? process.platform) {
    case "win32":
      return "Windows Credential Manager";
    case "darwin":
      return "the macOS Keychain";
    default:
      return "your system keyring (Secret Service)";
  }
}

export interface FormValues {
  method?: string;
  scopes?: string[];
  profile?: string;
  expires_on?: string;
  params?: Record<string, string>;
  /** Non-secret typed fields (like a client ID), by input name. Secrets are never put back. */
  fields?: Record<string, string>;
}

// ---------------------------------------------------------------------------------------------
// Style

const CSS = `
*{box-sizing:border-box}
[hidden]{display:none!important}
html{background:#EFEFF1}
body{margin:0;background:#EFEFF1;font-family:'Figtree',system-ui,-apple-system,'Segoe UI',sans-serif;color:#111;-webkit-font-smoothing:antialiased}
a{color:#111}a:hover{color:#000}
button,input{font:inherit}
code{font-family:'JetBrains Mono',monospace;font-size:.85em}
.page{min-height:100vh;padding:40px 24px 160px}
.wrap{max-width:820px;margin:0 auto;display:flex;flex-direction:column;gap:20px}
.top{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:10px}
.logo{width:36px;height:36px;border-radius:50%;background:#111;display:flex;align-items:center;justify-content:center}
.brand b{font-weight:700;font-size:16px}
.local{font-family:'JetBrains Mono',monospace;font-size:12px;color:#55555B;background:#E4E4E8;border-radius:999px;padding:5px 10px}
.timer,.badge{display:flex;align-items:center;gap:8px;background:#fff;border-radius:999px;padding:8px 14px 8px 10px;box-shadow:0 1px 2px rgba(0,0,0,.06);font-size:14px;color:#3A3A3F}
.badge{padding:10px 16px}
.back{width:52px;height:52px;border-radius:50%;background:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 1px 2px rgba(0,0,0,.06)}
.title{margin:28px 0 4px;font-size:clamp(44px,12vw,76px);line-height:1;font-weight:800;letter-spacing:-.04em;overflow-wrap:anywhere}
.title.small{font-size:clamp(34px,8vw,52px)}
.hero{display:flex;flex-wrap:wrap;background:#fff;border-radius:36px;overflow:hidden;box-shadow:0 1px 2px rgba(0,0,0,.05)}
.hero .art{flex:1 1 240px;min-height:280px;background:#111;display:flex;align-items:center;justify-content:center}
.hero.compact .art{flex-basis:220px;min-height:220px}
.hero.done .art{min-height:260px}
.hero .copy{flex:999 1 340px;padding:36px 40px;display:flex;flex-direction:column;gap:14px;min-width:0}
.hero.compact .copy{padding:32px 40px;gap:12px;justify-content:center}
.eyebrow{font-size:14px;color:#6A6A70;overflow-wrap:anywhere}
.hero h2{margin:0;font-size:32px;line-height:1.15;font-weight:700;letter-spacing:-.02em;overflow-wrap:anywhere}
.hero.compact h2{font-size:30px}
.lede{margin:0;font-size:17px;line-height:1.55;color:#55555B}
.actions{display:flex;justify-content:flex-end;margin-top:10px}
.btn{display:inline-flex;align-items:center;gap:12px;background:#111;color:#fff;text-decoration:none;border:0;border-radius:999px;padding:16px 26px;font-size:18px;font-weight:600;cursor:pointer}
.btn:hover{color:#fff;background:#000}
.btn:focus-visible,.back:focus-visible,.eye:focus-visible{outline:3px solid #111;outline-offset:3px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:20px}
.method{background:#fff;border-radius:32px;padding:28px 28px 32px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px;box-shadow:0 1px 2px rgba(0,0,0,.05);position:relative;cursor:pointer;min-width:0}
.method:has(input:checked){box-shadow:0 0 0 2px #111}
.method:has(input:focus-visible){outline:3px solid #111;outline-offset:3px}
.method.off{opacity:.55;cursor:default}
.method input{position:absolute;top:24px;right:24px;width:22px;height:22px;accent-color:#111;margin:0}
.disc{width:104px;height:104px;border-radius:50%;background:#111;display:flex;align-items:center;justify-content:center;margin-bottom:6px}
.method .tag{font-size:14px;color:#6A6A70}
.method .name{font-size:26px;font-weight:600;letter-spacing:-.01em;overflow-wrap:anywhere}
.method .desc{font-size:15px;line-height:1.5;color:#6A6A70;max-width:300px}
.list{background:#fff;border-radius:32px;padding:8px 28px;box-shadow:0 1px 2px rgba(0,0,0,.05)}
.row{display:flex;align-items:center;gap:18px;padding:20px 0;border-bottom:1px solid #EBEBEE;cursor:pointer}
.row:last-child{border-bottom:0}
.row input{width:22px;height:22px;accent-color:#111;margin:0;flex:none}
.row .t{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.row .what{font-size:18px;font-weight:600;overflow-wrap:anywhere}
.row .code{font-family:'JetBrains Mono',monospace;font-size:13px;color:#6A6A70;overflow-wrap:anywhere}
.risk{flex:none;font-size:13px;font-weight:600;background:#EFEFF1;color:#3A3A3F;border-radius:999px;padding:6px 12px}
.risk.medium{background:#fff;color:#111;box-shadow:inset 0 0 0 1.5px #111}
.risk.high{background:#111;color:#fff}
.foot{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:4px 8px 0}
.count{font-size:15px;color:#55555B}
.panel{background:#fff;border-radius:32px;padding:30px;display:flex;flex-direction:column;gap:18px;box-shadow:0 1px 2px rgba(0,0,0,.05);min-width:0}
.panel.form{gap:14px}
.sp>.panel{flex:1}
.ff,.sp{flex-direction:column}
.ff{gap:14px}
.lbl{font-size:14px;color:#6A6A70}
.lbl.gap{margin-top:6px}
.steps{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:16px}
.steps li{display:flex;gap:14px}
.steps .n{flex:none;width:30px;height:30px;border-radius:50%;background:#111;color:#fff;font-size:14px;font-weight:700;display:flex;align-items:center;justify-content:center}
.steps .s{font-size:16px;line-height:1.5;color:#3A3A3F;min-width:0;overflow-wrap:anywhere}
.steps a{font-weight:600}
.field{display:flex;align-items:center;gap:8px;background:#EFEFF1;border-radius:20px;padding:6px 6px 6px 18px}
.field:focus-within,.plain:focus{box-shadow:0 0 0 2px #111}
.field input{flex:1;min-width:0;border:0;background:transparent;font-family:'JetBrains Mono',monospace;font-size:16px;color:#111;padding:12px 0;outline:none}
.eye{flex:none;width:44px;height:44px;border-radius:50%;border:0;background:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer}
.plain{border:0;background:#EFEFF1;border-radius:20px;padding:18px;font-size:16px;color:#111;outline:none;width:100%}
.help{font-size:14px;line-height:1.5;color:#55555B}
.note{display:flex;gap:10px;align-items:flex-start;font-size:14px;line-height:1.5;color:#55555B}
.note svg{flex:none;margin-top:2px}
details.more{font-size:14px;color:#55555B}
details.more summary{cursor:pointer;color:#6A6A70;padding:4px 0}
details.more .plain{margin-top:8px}
.hosts{display:flex;flex-wrap:wrap;background:#fff;border-radius:32px;overflow:hidden;box-shadow:0 1px 2px rgba(0,0,0,.05)}
.hosts .art{flex:0 0 120px;min-height:120px;background:#111;display:flex;align-items:center;justify-content:center}
.hosts .copy{flex:999 1 320px;padding:22px 28px;display:flex;flex-direction:column;gap:8px;justify-content:center;min-width:0}
.hosts .lead{font-size:16px;font-weight:600}
.chips{display:flex;gap:8px;flex-wrap:wrap}
.chips.lead{margin-top:6px}
.chip.mono{font-family:'JetBrains Mono',monospace;font-size:13px;font-weight:500;background:#EFEFF1;border-radius:999px;padding:6px 12px;overflow-wrap:anywhere}
.chip{font-size:14px;font-weight:600;background:#EFEFF1;border-radius:999px;padding:8px 14px}
.confirm{display:flex;gap:12px;align-items:center;font-size:15px;margin-top:6px;cursor:pointer}
.confirm input{width:22px;height:22px;accent-color:#111;margin:0;flex:none}
.error{background:#fff;border-radius:24px;padding:16px 20px;box-shadow:0 0 0 2px #111;font-size:16px;line-height:1.5;display:flex;gap:12px;align-items:flex-start}
.error b{flex:none;width:26px;height:26px;border-radius:50%;background:#111;color:#fff;display:flex;align-items:center;justify-content:center;font-size:15px}
.test{background:#fff;border-radius:32px;padding:26px 28px 10px;box-shadow:0 1px 2px rgba(0,0,0,.05)}
.test .head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-bottom:10px}
.test .head b{font-size:18px;font-weight:600}
.test .head code{font-family:'JetBrains Mono',monospace;font-size:13px;color:#55555B}
.test .line{display:flex;align-items:center;gap:16px;padding:16px 0;border-top:1px solid #EBEBEE}
.test .line .k{flex:none;font-size:15px;color:#6A6A70;min-width:84px}
.test .line .v{flex:1;min-width:0;font-size:16px;font-weight:500;overflow-wrap:anywhere}
.nav{position:fixed;left:50%;bottom:32px;transform:translateX(-50%);display:flex;gap:4px;background:rgba(255,255,255,.92);border-radius:999px;padding:8px;box-shadow:0 6px 24px rgba(0,0,0,.08),0 0 0 1px rgba(0,0,0,.06)}
.nav span{display:flex;flex-direction:column;align-items:center;gap:4px;padding:10px 22px;border-radius:999px;font-size:14px;font-weight:500;color:#3A3A3F}
.nav span[aria-current]{background:#E4E4E8;font-weight:600;color:#111}
@media (max-width:520px){.page{padding:24px 14px 140px}.hero .copy{padding:28px 24px}.nav span{padding:10px 12px}.btn{padding:14px 22px}}
.screen{display:none}
.screen:target{display:block}
${[0, 1, 2, 3].map((i) => `.f[data-start="${i}"]:not(:has(.screen:target)) .s${i}{display:block}`).join("\n")}
.for{display:none}
`;

// ---------------------------------------------------------------------------------------------
// Icons (inline, decorative)

const svg = (size: number, body: string, stroke = "#fff", width = 2) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const KEY_BODY = `<circle cx="8" cy="15" r="4"></circle><path d="M10.8 12.2 20 3"></path><path d="m16 7 3 3"></path>`;

const ICON = {
  key: (size: number) => svg(size, KEY_BODY, "#fff", 2),
  clock: svg(18, `<circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path>`, "#111"),
  next: svg(16, `<path d="m9 5 7 7-7 7"></path>`, "#fff", 2.4),
  back: svg(20, `<path d="m15 5-7 7 7 7"></path>`, "#111", 2.2),
  lockBox: svg(52, `<rect x="4" y="9" width="16" height="11" rx="3"></rect><path d="M8 9V7a4 4 0 0 1 8 0v2"></path><path d="M12 13.5v2.5"></path>`, "#fff", 1.6),
  person: svg(52, `<circle cx="12" cy="8" r="3.5"></circle><path d="M5 20a7 7 0 0 1 14 0"></path>`, "#fff", 1.6),
  eye: svg(20, `<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"></path><circle cx="12" cy="12" r="3"></circle>`, "#111", 1.8),
  lockSmall: svg(18, `<rect x="4" y="10" width="16" height="10" rx="3"></rect><path d="M8 10V8a4 4 0 0 1 8 0v2"></path>`, "#111", 1.8),
  globe: svg(64, `<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"></path>`, "#fff", 1.4),
  compass: svg(22, `<circle cx="12" cy="12" r="9"></circle><path d="m15.5 8.5-2 5-5 2 2-5z"></path>`, "currentColor", 1.8),
  shield: svg(22, `<path d="M12 3 4 6v6c0 4.5 3.4 8 8 9 4.6-1 8-4.5 8-9V6z"></path>`, "currentColor", 1.8),
  keyNav: svg(22, KEY_BODY, "currentColor", 1.8),
  check: svg(22, `<path d="m5 12.5 4.5 4.5L19 7.5"></path>`, "currentColor", 1.8),
};

const ART = {
  connect: `<svg width="200" height="200" viewBox="0 0 200 200" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="26" y="70" width="74" height="60" rx="18"></rect><path d="M44 70V58a19 19 0 0 1 38 0v12"></path><circle cx="63" cy="98" r="7" fill="#fff"></circle><path d="M63 105v10"></path><path d="M112 100h22"></path><path d="M134 86v28"></path><rect x="134" y="80" width="36" height="40" rx="10" fill="#fff"></rect><path d="M170 92h14M170 108h14"></path><path d="M150 34l6 14M170 40l-4 14M134 42l10 10" stroke-width="4"></path></svg>`,
  shield: `<svg width="170" height="170" viewBox="0 0 200 200" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M100 28 48 48v40c0 34 22 60 52 70 30-10 52-36 52-70V48z"></path><path d="m78 94 16 16 30-32"></path><circle cx="160" cy="40" r="10" fill="#fff"></circle><path d="M30 150h20M40 140v20" stroke-width="4"></path></svg>`,
  done: `<svg width="190" height="190" viewBox="0 0 200 200" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="100" cy="100" r="58"></circle><path d="m74 100 18 18 36-38"></path><path d="M100 18v14M100 168v14M18 100h14M168 100h14M42 42l10 10M148 148l10 10M158 42l-10 10M42 158l10-10" stroke-width="4"></path></svg>`,
};

// ---------------------------------------------------------------------------------------------
// Pieces

function shell(title: string, body: string, extraCss = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${FONT_FACE_CSS}${CSS}${extraCss}</style></head><body>${body}<script>${SCRIPT}</script></body></html>`;
}

/** Text with https addresses turned into links. Everything else is escaped. */
function richText(text: string): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(/https:\/\/[A-Za-z0-9.-]+(?:[/?#][^\s"'<>`]*)?/g)) {
    const url = m[0].replace(/[.,;:)\]]+$/, "");
    out += esc(text.slice(last, m.index)) + `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
    last = m.index + url.length;
  }
  return out + esc(text.slice(last));
}

const baseName = (recipe: Recipe) => recipe.name.replace(/\s*\(.*$/, "").trim() || recipe.name;

function mmss(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const brandRow = (right: string) =>
  `<div class="top"><div class="brand"><div class="logo">${ICON.key(18)}</div><b>authorize-everything</b><span class="local">127.0.0.1 · local</span></div>${right}</div>`;

const timer = (ctx: PageContext) => {
  const left = ctx.secondsLeft ?? 600;
  return `<div class="timer">${ICON.clock}<span>This page closes in <span data-left="${Math.max(0, Math.round(left))}">${mmss(left)}</span></span></div>`;
};

const backRow = (href: string, ctx: PageContext) =>
  `<div class="top"><a class="back" href="${href}" aria-label="Back">${ICON.back}</a>${timer(ctx)}</div>`;

const stepLabels = (recipe: Recipe) => ((recipe.scopes ?? []).length ? ["Method", "Permissions", "Key", "Done"] : ["Method", "Key", "Done"]);

function nav(labels: string[], active: number): string {
  const icons = labels.length === 4 ? [ICON.compass, ICON.shield, ICON.keyNav, ICON.check] : [ICON.compass, ICON.keyNav, ICON.check];
  return `<nav class="nav" aria-label="Setup steps">${labels
    .map((l, i) => `<span${i === active ? ' aria-current="step"' : ""}>${icons[i]}${esc(l)}</span>`)
    .join("")}</nav>`;
}

const continueLink = (href: string) => `<a class="btn" href="${href}">Continue${ICON.next}</a>`;

const errorBox = (error?: string) =>
  error ? `<div class="error" role="alert"><b aria-hidden="true">!</b><span>${esc(error)}</span></div>` : "";

// ---------------------------------------------------------------------------------------------
// Screens

export function renderForm(
  recipe: Recipe,
  opts: { action: string; error?: string; values?: FormValues; page?: PageContext },
): string {
  const ctx = opts.page ?? {};
  const values = opts.values;
  const store = storageName(ctx.storage);
  const base = baseName(recipe);
  const methods = recipe.auth.methods;
  const supported = methods.filter(isSupported);
  const chosen = supported.find((m) => m.id === values?.method) ?? supported[0];
  const idx = new Map<AuthMethod, number>(methods.map((m, i) => [m, i]));

  const scopes = recipe.scopes ?? [];
  const hasScopes = scopes.length > 0;
  const hasWrite = scopes.some((s) => s.write);
  const labels = stepLabels(recipe);
  const stepPermissions = hasScopes ? 1 : -1;
  const stepKey = hasScopes ? 2 : 1;
  const href = (n: number) => `#step-${n}`;
  const start = opts.error ? stepKey : 0;

  // Per-method switching: the radio that is checked decides which panels show (CSS only, no script).
  const switchCss = supported
    .map((m) => {
      const i = idx.get(m)!;
      return `.f:has(#m-${i}:checked) .for-${i}{display:revert}\n.f:has(#m-${i}:checked) .for-${i}:is(.ff,.sp){display:flex}`;
    })
    .join("\n");

  // --- Screen 1: method
  const methodCards = methods
    .map((m, i) => {
      const icon = m.type === "oauth2_code" ? ICON.person : ICON.lockBox;
      const tag = m.tagline ?? (m.type === "oauth2_code" ? "Sign in through your browser" : "Paste a key");
      if (!isSupported(m)) {
        return `<div class="method off" aria-disabled="true"><div class="disc">${icon}</div><span class="tag">${esc(tag)}</span><span class="name">${esc(m.label)}</span><span class="desc">This sign-in method (<code>${esc(m.type)}</code>) is not supported yet.</span></div>`;
      }
      return `<label class="method" for="m-${i}"><input type="radio" id="m-${i}" name="method" value="${esc(m.id)}"${m === chosen ? " checked" : ""}><div class="disc">${icon}</div><span class="tag">${esc(tag)}</span><span class="name">${esc(m.label)}</span>${m.summary ? `<span class="desc">${esc(m.summary)}</span>` : ""}</label>`;
    })
    .join("");

  const screenMethod = `<section class="screen s0" id="step-0">
${brandRow(timer(ctx))}
<h1 class="title">connect.</h1>
<div class="hero"><div class="art">${ART.connect}</div><div class="copy">
<div class="eyebrow">${esc(recipe.name)}${recipe.api_version ? ` · API ${esc(recipe.api_version)}` : ""}</div>
<h2>Connect ${esc(base)}<br>to Claude Code</h2>
<p class="lede">Pick how you sign in. Your key goes into ${esc(store)} and never enters the chat. On any “Allow” screen, you are the one who clicks.</p>
<div class="actions">${supported.length ? continueLink(href(hasScopes ? stepPermissions : stepKey)) : ""}</div>
</div></div>
${supported.length ? "" : `<div class="error" role="alert"><b aria-hidden="true">!</b><span>None of this app's sign-in methods are supported yet.</span></div>`}
<div class="cards">${methodCards}</div>
${nav(labels, 0)}
</section>`;

  // --- Screen 2: permissions
  const defaults = new Set(recipe.default_scopes ?? []);
  const isOn = (name: string) => (values?.scopes ? values.scopes.includes(name) : defaults.has(name));
  const riskLabel = { low: "Low risk", medium: "Medium risk", high: "High risk" } as const;
  const scopeRows = scopes
    .map((s) => {
      const title = s.plain_tr && s.plain_en ? ` title="${esc(s.plain_tr)}"` : "";
      return `<label class="row"><input type="checkbox" name="scope" value="${esc(s.name)}"${s.write ? " data-write" : ""}${isOn(s.name) ? " checked" : ""}><span class="t"><span class="what"${title}>${esc(s.plain_en ?? s.plain_tr ?? s.name)}</span><span class="code">${esc(s.name)}${s.write ? " · write" : ""}</span></span><span class="risk ${esc(s.risk)}">${riskLabel[s.risk]}</span></label>`;
    })
    .join("");
  const initialOn = scopes.filter((s) => isOn(s.name));
  const permEyebrow = supported.map((m) => `<span class="for for-${idx.get(m)}">${esc(base)} · ${esc(m.label)}</span>`).join("");
  const permTail = supported
    .map(
      (m) =>
        `<span class="for for-${idx.get(m)}">${m.type === "oauth2_code" ? "You will be asked to allow exactly these on the provider's page." : "Select the same permissions when you create the key."}</span>`,
    )
    .join("");

  const screenPermissions = hasScopes
    ? `<section class="screen s${stepPermissions}" id="step-${stepPermissions}">
${backRow(href(0), ctx)}
<h1 class="title">permissions.</h1>
<div class="hero compact"><div class="art">${ART.shield}</div><div class="copy">
<div class="eyebrow">${permEyebrow}</div>
<h2>Only what you need</h2>
<p class="lede">${hasWrite ? "Read-only access is picked for you. Write permissions can change or delete things in your name, so leave them off unless you need them." : "Tick the permissions your key has."} ${permTail}</p>
</div></div>
<div class="list">${scopeRows}</div>
<div class="foot"><span class="count"><span data-n>${initialOn.length}</span> selected · <span data-mode>${initialOn.some((s) => s.write) ? "can change things" : "read-only"}</span></span>${continueLink(href(stepKey))}</div>
${nav(labels, 1)}
</section>`
    : "";

  // --- Screen 3: key
  const testOp = recipe.test_call ? recipe.operations.find((o) => o.id === recipe.test_call) : undefined;
  const params = testOp ? pathPlaceholders(testOp.path) : [];

  const stepsPanels = supported
    .map((m) => {
      const list = (m.type === "oauth2_code" ? m.setup_steps : m.steps) ?? [];
      if (!list.length) return "";
      const heading = m.type === "oauth2_code" ? "Set up your app" : "Get your key";
      return `<div class="for sp for-${idx.get(m)}"><div class="panel"><div class="lbl">${heading}</div><ol class="steps">${list
        .map((s, n) => `<li><span class="n">${n + 1}</span><span class="s">${richText(s)}</span></li>`)
        .join("")}</ol></div></div>`;
    })
    .join("");

  const fieldPanels = supported
    .map((m) => {
      const i = idx.get(m)!;
      const fields = fieldsFor(m)
        .map((f) => {
          const name = `secret__${m.id}__${f.name}`;
          const id = `f-${i}-${f.name}`;
          const lbl = `<label class="lbl" for="${id}">${esc(f.label)}${f.optional ? " (optional)" : ""}</label>`;
          const help = f.help ? `<span class="help">${esc(f.help)}</span>` : "";
          if (f.secret === false) {
            const prior = values?.fields?.[name];
            return `${lbl}<input class="plain" id="${id}" type="text" name="${esc(name)}" autocomplete="off" spellcheck="false"${prior ? ` value="${esc(prior)}"` : ""}>${help}`;
          }
          return `${lbl}<div class="field"><input id="${id}" type="password" name="${esc(name)}" autocomplete="off" spellcheck="false"><button class="eye" type="button" data-eye data-what="${esc(f.label.toLowerCase())}" aria-controls="${id}" aria-pressed="false" aria-label="Show ${esc(f.label.toLowerCase())}" hidden>${ICON.eye}</button></div>${help}`;
        })
        .join("");
      return `<div class="for ff for-${i}">${fields}</div>`;
    })
    .join("");

  const paramFields = params
    .map(
      (p) =>
        `<label class="lbl gap" for="p-${esc(p)}">Value for <code>{${esc(p)}}</code> (needed for the test call)</label><input class="plain" id="p-${esc(p)}" type="text" name="param__${esc(p)}" autocomplete="off"${values?.params?.[p] ? ` value="${esc(values.params[p])}"` : ""}>`,
    )
    .join("");

  const buttonLabels = supported
    .map(
      (m) =>
        `<span class="for for-${idx.get(m)}">${m.type === "oauth2_code" ? "Continue to sign in" : recipe.test_call ? "Save and test" : "Save"}</span>`,
    )
    .join("");

  const hostChips = recipe.hosts.map((h) => `<span class="chip mono">${esc(h)}</span>`).join("");

  const screenKey = `<section class="screen s${stepKey}" id="step-${stepKey}">
${backRow(href(hasScopes ? stepPermissions : 0), ctx)}
<h1 class="title">key.</h1>
${errorBox(opts.error)}
<div class="cards">
${stepsPanels}
<div class="panel form">
${fieldPanels}
<div class="note">${ICON.lockSmall}<span>Saved straight to ${esc(store)}. Claude never sees it.</span></div>
<label class="lbl gap" for="profile">Profile name</label>
<input class="plain" id="profile" type="text" name="profile" value="${esc(values?.profile ?? ctx.profile ?? "default")}" maxlength="32" pattern="[a-z0-9][a-z0-9_\\-]{0,31}" autocomplete="off" spellcheck="false">
${paramFields}
<details class="more"><summary>Key expiry date (optional)</summary><input class="plain" type="text" name="expires_on" placeholder="2027-02-11" aria-label="Key expiry date, YYYY-MM-DD" autocomplete="off"${values?.expires_on ? ` value="${esc(values.expires_on)}"` : ""}></details>
</div>
</div>
<div class="hosts"><div class="art">${ICON.globe}</div><div class="copy">
<span class="lead">This key will only be sent to</span>
<div class="chips">${hostChips}</div>
${recipe.base_path ? `<span class="help">API address prefix: <code>${esc(recipe.base_path)}</code></span>` : ""}
<label class="confirm"><input type="checkbox" name="confirm_hosts" value="on" required> I checked these hosts and they are correct</label>
</div></div>
<div class="actions"><button class="btn" type="submit">${buttonLabels}${ICON.next}</button></div>
${nav(labels, stepKey)}
</section>`;

  const body = `<div class="page"><div class="wrap">
<form class="f" data-start="${start}" method="post" action="${esc(opts.action)}" autocomplete="off">
${screenMethod}${screenPermissions}${screenKey}
</form></div></div>`;

  return shell(`Connect ${recipe.name}`, body, switchCss);
}

export function renderAuthorize(
  recipe: Recipe,
  opts: { authorizeUrl: string; manual: boolean; action: string; scopes: string[]; error?: string; page?: PageContext },
): string {
  const ctx = opts.page ?? {};
  const host = new URL(opts.authorizeUrl).host;
  const labels = stepLabels(recipe);
  const scopeList = opts.scopes.length ? opts.scopes.map((s) => `<span class="chip mono">${esc(s)}</span>`).join("") : "none listed";
  return shell(
    `Sign in to ${recipe.name}`,
    `<div class="page"><div class="wrap">
${brandRow(timer(ctx))}
<h1 class="title">sign in.</h1>
${errorBox(opts.error)}
<div class="hero"><div class="art">${ART.shield}</div><div class="copy">
<div class="eyebrow">${esc(recipe.name)}</div>
<h2>Allow access on ${esc(host)}</h2>
<p class="lede">The next page belongs to <strong>${esc(host)}</strong>, not to this tool. <strong>You</strong> decide there whether to press Allow. This tool never presses it for you.</p>
<div class="eyebrow">Permissions requested</div><div class="chips">${scopeList}</div>
<div class="actions"><a class="btn" href="${esc(opts.authorizeUrl)}" target="_blank" rel="noopener noreferrer">Open the provider's permission page${ICON.next}</a></div>
</div></div>
${
  opts.manual
    ? `<form class="panel" method="post" action="${esc(opts.action)}" autocomplete="off"><div class="lbl">Then paste the code</div>
<p class="help" style="margin:0">After you press Allow, the provider shows a code (or an address). Paste it here.</p>
<label class="lbl" for="code">Code</label><input class="plain" id="code" type="text" name="code" autocomplete="off" spellcheck="false">
<div class="actions"><button class="btn" type="submit">Finish${ICON.next}</button></div></form>`
    : `<p class="help">After you press Allow you come back automatically. This page can stay open; the result appears in the other tab and in your terminal.</p>`
}
</div>${nav(labels, labels.length - 2)}</div>`,
  );
}

export interface SuccessSummary {
  tested: boolean;
  shape?: string;
  writeEnabled: boolean;
  notes?: string[];
  profile?: string;
  testOperation?: string;
  httpStatus?: number;
  durationMs?: number;
  expiresAt?: string | null;
  /** Last characters of a typed key, shown only when the key is long enough that they reveal nothing useful. */
  keyHint?: string;
}

export function renderSuccess(recipe: Recipe, summary: SuccessSummary): string {
  const base = baseName(recipe);
  const labels = stepLabels(recipe);
  const chips = [
    summary.writeEnabled ? "Write access on" : "Read-only",
    summary.expiresAt ? `Expires: ${summary.expiresAt.slice(0, 10)}` : "Expiry: none recorded",
    ...(summary.keyHint ? [`Key ••••${summary.keyHint}`] : []),
  ]
    .map((c) => `<span class="chip">${esc(c)}</span>`)
    .join("");

  const ok = summary.httpStatus !== undefined && summary.httpStatus >= 200 && summary.httpStatus < 300;
  const secs = summary.durationMs === undefined ? "" : ` · ${(summary.durationMs / 1000).toFixed(1)} s`;
  const status = summary.httpStatus === undefined ? "" : ` · ${summary.httpStatus}${ok ? " OK" : ""}`;
  const testCard = summary.tested
    ? `<div class="test"><div class="head"><b>Test call</b><code>${esc(`${summary.testOperation ?? "test"}${status}${secs}`)}</code></div>
<div class="line"><span class="k">Response</span><span class="v">${esc(summary.shape ?? "ok")}</span></div></div>`
    : `<div class="test"><div class="head"><b>Test call</b><code>not run</code></div><div class="line"><span class="v">This recipe has no test call, so the key was not tested.</span></div></div>`;
  const notes = (summary.notes ?? []).length
    ? `<div class="test"><div class="head"><b>What the provider said</b></div>${(summary.notes ?? []).map((n) => `<div class="line"><span class="v">${esc(n)}</span></div>`).join("")}</div>`
    : "";

  return shell(
    "Connected",
    `<div class="page"><div class="wrap">
<div class="top"><div class="brand"><div class="logo">${ICON.key(18)}</div><b>authorize-everything</b></div><span class="badge">Setup finished · this page is closed</span></div>
<h1 class="title">connected.</h1>
<div class="hero done"><div class="art">${ART.done}</div><div class="copy">
<div class="eyebrow">${esc(base)} · profile “${esc(summary.profile ?? "default")}”</div>
<h2>Claude Code can now<br>${summary.writeEnabled ? "read and change" : "read"} your ${esc(base)}</h2>
<p class="lede">You can close this tab and go back to Claude Code. To see what is connected, run <code>/authorize-everything:keys</code>.</p>
<div class="chips lead">${chips}</div>
</div></div>
${testCard}${notes}
</div>${nav(labels, labels.length - 1)}</div>`,
  );
}

export function renderMessage(title: string, message: string): string {
  return shell(
    title,
    `<div class="page"><div class="wrap">
${brandRow("")}
<h1 class="title small">${esc(title)}</h1>
<div class="panel"><p class="lede" style="margin:0">${esc(message)}</p></div>
</div></div>`,
  );
}
