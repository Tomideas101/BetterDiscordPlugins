/**
 * @name ImageViewer
 * @description A better image viewer. Scroll to zoom, drag to move around, click the image to close, and it shows the file name, resolution and size.
 * @version 1.1.1
 * @author Tomi
 */

// Every image viewer in discord gets opened through one function, so we hook that and only
// do anything while a viewer is actually open. Zoom is just a css transform on the img.

const { Webpack, Patcher, UI, Logger, DOM, Data } = BdApi;

const ZOOM_STEP = 1.2;
const MAX_ZOOM = 25;
const KEY_PAN_PX = 100;
const WAIT_FOR_VIEWER_MS = 20000;
const VIEWER_KEY = "Media Viewer Modal"; // what discord calls the viewer in its list of open windows

const CSS = `
.iv-details {
  position: absolute; left: 16px; top: 44px;
  max-width: 60vw; padding: 5px 12px; border-radius: 8px;
  background: rgba(0, 0, 0, .65); color: #fff; font-size: 13px; line-height: 18px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  pointer-events: none; z-index: 1000;
}
.iv-zoomed { cursor: grab !important; }
.iv-dragging { cursor: grabbing !important; }`;

module.exports = class ImageViewer {
  constructor(meta) {
    this.meta = meta;
    this.sizeCache = new Map();
  }

  start() {
    this.abort = new AbortController();
    DOM.addStyle(this.meta.name, CSS);
    this.missingTimer = setTimeout(() => this.broke("The image viewer"), 60 * 1000); // cancelled once it's found
    Webpack.waitForModule(Webpack.Filters.bySource(`"${VIEWER_KEY}"`), { signal: this.abort.signal, defaultExport: false })
      .then(mod => {
        clearTimeout(this.missingTimer);
        const key = Object.keys(mod ?? {}).find(k => typeof mod[k] === "function");
        if (!key) return this.broke("The image viewer", "its code changed shape");
        Patcher.before(this.meta.name, mod, key, (_, args) => {
          const opts = args[0];
          if (!opts || !Array.isArray(opts.items)) return;
          const onClose = opts.onClose;
          args[0] = { ...opts, onClose: (...a) => { this.detach(); return onClose?.(...a); } };
          this.waitForViewer(opts.items);
        });
      })
      .catch(err => { if (!this.abort?.signal.aborted) this.broke("The image viewer", err); });
  }

  stop() {
    this.abort?.abort();
    clearTimeout(this.missingTimer);
    clearTimeout(this.brokenTimer);
    this.hideBroken?.();
    this.detach();
    Patcher.unpatchAll(this.meta.name);
    DOM.removeStyle(this.meta.name);
  }

  // ---- when a discord update breaks something ----

  broke(what, err) {
    Logger.error(this.meta.name, `${what} stopped working`, err ?? "");
    (this.broken ??= new Map()).set(what, String(err?.message ?? err ?? "couldn't find it"));
    clearTimeout(this.brokenTimer);
    this.brokenTimer = setTimeout(() => this.showBroken(), 5000); // there might be more coming
  }

  // a bar at the top of discord. once you click "Got it" it stays away until discord updates again
  showBroken() {
    const { name, version } = this.meta;
    const parts = [...this.broken.keys()].sort();
    const build = document.querySelector('script[src*="/assets/web."]')?.src.match(/web\.(\w+)\.js/)?.[1] ?? "unknown";
    const seen = Data.load(name, "brokenSeen");
    if (seen?.build === build && parts.every(p => seen.parts.includes(p))) return;
    const details = [`${name} ${version}, Discord build ${build}`, ...parts.map(p => `- ${p}: ${this.broken.get(p)}`)].join("\n");
    this.hideBroken?.(); // only one bar at a time
    this.hideBroken = UI.showNotice(`${name}: ${parts.join(", ")} stopped working, probably because of a Discord update.`, {
      type: "warning",
      buttons: [
        { label: "Copy details", onClick: () => { window.DiscordNative?.clipboard?.copy(details); UI.showToast("Copied", { type: "success" }); } },
        { label: "Got it", onClick: close => { Data.save(name, "brokenSeen", { build, parts }); close(); } },
      ],
    });
    if (!this.hideBroken) this.brokenTimer = setTimeout(() => this.showBroken(), 10 * 1000); // discord is still loading
  }

  // the first time, the viewer's code still has to load, so wait for it to show up
  waitForViewer(items) {
    this.detach();
    this.watchClosing();
    const tryAttach = () => {
      const modal = document.querySelector('[class*="carouselModal"]');
      const media = modal?.querySelector('[class*="mediaArea"] img, [class*="mediaArea"] video');
      if (!media) return false;
      this.attach(modal, items);
      return true;
    };
    if (tryAttach()) return;
    const obs = new MutationObserver(() => { if (tryAttach()) this.stopWaiting(); });
    obs.observe(document.body, { childList: true, subtree: true });
    this.waiting = { obs, timer: setTimeout(() => this.checkViewer(), WAIT_FOR_VIEWER_MS) };
  }

  // nothing showed up for a while. that's only a problem if the viewer is still open and we don't recognize it
  checkViewer() {
    if (!this.viewerOpen()) return this.detach();
    const stillLoading = document.querySelector('[class*="carouselModal"] [class*="mediaArea"], [role="dialog"] [class*="spinner"]');
    if (stillLoading) {
      this.waiting.timer = setTimeout(() => this.checkViewer(), WAIT_FOR_VIEWER_MS);
      return;
    }
    this.detach();
    this.broke("The image viewer", "it opened but looks different");
  }

  viewerOpen() {
    const open = this.windows?.getState();
    if (!open) return !!document.querySelector('[role="dialog"]'); // can't tell, so guess
    return !!open.default?.some(w => w.key === VIEWER_KEY);
  }

  // onClose covers the X, esc and clicking next to the image, but not closing it while it's
  // still loading or forwarding the image. so also check discord's list of open windows
  watchClosing() {
    this.windows ??= Object.values(Webpack.getByKeys("doesTopModalAllowNavigation") ?? {}).find(x => x?.getState && x.subscribe);
    if (!this.windows) return;
    let wasOpen = this.viewerOpen();
    this.unwatch = this.windows.subscribe(() => {
      const open = this.viewerOpen();
      if (wasOpen && !open) this.detach();
      wasOpen = open;
    });
  }

  stopWaiting() {
    if (!this.waiting) return;
    this.waiting.obs.disconnect();
    clearTimeout(this.waiting.timer);
    this.waiting = null;
  }

  attach(modal, items) {
    this.stopWaiting();
    const area = modal.querySelector('[class*="mediaArea"]') ?? modal;
    const details = document.createElement("div");
    details.className = "iv-details";
    modal.append(details);

    const v = this.viewer = { modal, area, items, details, img: null, s: 1, tx: 0, ty: 0, base: null, drag: null, suppressClick: false };
    v.obs = new MutationObserver(() => {
      if (!document.contains(modal)) return this.detach();
      this.onMediaChange();
    });
    v.obs.observe(area, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });

    // capture phase, so we get the mouse events before discord's own click-to-zoom does
    const on = (target, type, fn, opts) => { target.addEventListener(type, fn, opts); (v.off ??= []).push(() => target.removeEventListener(type, fn, opts)); };
    on(modal, "wheel", e => this.onWheel(e), { passive: false, capture: true });
    on(modal, "mousedown", e => this.onMouseDown(e), true);
    on(modal, "pointerdown", e => { if (this.onImage(e)) e.stopPropagation(); }, true);
    on(modal, "pointerup", e => { if (this.onImage(e)) e.stopPropagation(); }, true);
    on(modal, "mouseup", e => { if (this.onImage(e)) e.stopPropagation(); }, true);
    on(modal, "click", e => this.onClick(e), true);
    on(window, "keydown", e => this.onKeyDown(e), true);
    on(window, "resize", () => this.reset());

    this.onMediaChange();
  }

  detach() {
    this.unwatch?.();
    this.unwatch = null;
    this.stopWaiting();
    const v = this.viewer;
    if (!v) return;
    this.viewer = null;
    v.obs?.disconnect();
    v.off?.forEach(off => off());
    v.details.remove();
    v.overflow?.forEach(([el, prev]) => { el.style.overflow = prev; });
    if (v.img) this.clearTransform(v.img);
  }

  // runs when the viewer opens and when you flip to another image
  onMediaChange() {
    const v = this.viewer;
    if (!v) return;
    const media = v.area.querySelector("img, video");
    if (media === v.media && media?.currentSrc === v.mediaSrc) return;
    if (v.img && v.img !== media) this.clearTransform(v.img);
    if (v.img) this.setOverflow(false);
    v.media = media;
    v.mediaSrc = media?.currentSrc || media?.src;
    v.img = media instanceof HTMLImageElement ? media : null;
    v.s = 1; v.tx = 0; v.ty = 0; v.base = null; v.fullRes = false;
    this.updateDetails();
    if (media && !media.complete && media instanceof HTMLImageElement) media.addEventListener("load", () => this.updateDetails(), { once: true });
  }

  currentItem() {
    const v = this.viewer;
    const src = v?.media?.currentSrc || v?.media?.src || "";
    const tail = urlTail(src);
    return v.items.find(it => [it.url, it.original].some(u => u && urlTail(u) === tail)) ?? (v.items.length === 1 ? v.items[0] : null);
  }

  updateDetails() {
    const v = this.viewer;
    if (!v) return;
    const item = this.currentItem();
    const url = item?.original ?? item?.url ?? v.media?.currentSrc ?? "";
    const att = findAttachment(item?.sourceMetadata?.message, [item?.url, item?.original, v.media?.currentSrc]);
    const name = att?.filename ?? fileName(url);
    const w = att?.width ?? item?.width ?? v.img?.naturalWidth ?? v.media?.videoWidth;
    const h = att?.height ?? item?.height ?? v.img?.naturalHeight ?? v.media?.videoHeight;
    const size = att?.size ?? this.sizeCache.get(url);
    const parts = [name, w && h ? `${w}×${h}` : null, size ? formatBytes(size) : null].filter(Boolean);
    v.details.textContent = parts.join("  ·  ");
    v.details.style.display = parts.length ? "" : "none";
    if (size == null && url && !this.sizeCache.has(url)) this.fetchSize(url);
  }

  // embeds and avatars don't come with a size, so just ask the server (once per url)
  fetchSize(url) {
    this.sizeCache.set(url, null);
    const doFetch = BdApi.Net?.fetch ?? window.fetch;
    Promise.resolve(doFetch(url, { method: "HEAD" }))
      .then(r => {
        const len = Number(r?.headers?.get?.("content-length"));
        if (len > 0) { this.sizeCache.set(url, len); this.updateDetails(); }
      })
      .catch(() => {});
  }

  // ---- zoom / pan ----

  onWheel(e) {
    const v = this.viewer;
    if (!v?.img || e.ctrlKey) return;
    const delta = e.deltaY || e.deltaX;
    if (!delta) return;
    e.preventDefault();
    e.stopPropagation();
    this.zoomAt(e.clientX, e.clientY, delta < 0 ? v.s * ZOOM_STEP : v.s / ZOOM_STEP, true);
  }

  onImage(e) {
    const img = this.viewer?.img;
    return !!img && (img === e.target || img.contains(e.target));
  }

  // clicking the image closes the viewer, but not when you were just dragging it
  onClick(e) {
    const v = this.viewer;
    if (!v || !this.onImage(e)) return;
    e.stopPropagation();
    e.preventDefault();
    if (v.suppressClick) { v.suppressClick = false; return; }
    v.modal.querySelector('[class*="closeButton"]')?.click();
  }

  zoomAt(x, y, next, animate) {
    const v = this.viewer;
    if (!v?.img) return;
    if (next <= 1.001) return this.reset(animate);
    next = Math.min(next, MAX_ZOOM);
    if (v.s === 1) v.base = v.img.getBoundingClientRect();
    const b = v.base;
    // zoom towards the cursor, or the middle of the image if the cursor isn't on it
    const r = v.img.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) { x = r.left + r.width / 2; y = r.top + r.height / 2; }
    const lx = (x - b.left - v.tx) / v.s, ly = (y - b.top - v.ty) / v.s;
    v.tx = x - b.left - lx * next;
    v.ty = y - b.top - ly * next;
    v.s = next;
    this.clampPan();
    this.loadFullRes();
    this.apply(animate);
  }

  reset(animate) {
    const v = this.viewer;
    if (!v?.img) return;
    v.s = 1; v.tx = 0; v.ty = 0;
    this.apply(animate);
    v.base = null;
  }

  // don't let the image get dragged completely off screen (keep at least 25% visible)
  clampPan() {
    const v = this.viewer, b = v.base;
    const w = b.width * v.s, h = b.height * v.s;
    v.tx = Math.min(Math.max(v.tx, -(b.left + w * 0.75)), innerWidth - b.left - w * 0.25);
    v.ty = Math.min(Math.max(v.ty, -(b.top + h * 0.75)), innerHeight - b.top - h * 0.25);
  }

  // discord's image boxes cut off everything outside them, so open them up while zoomed
  setOverflow(visible) {
    const v = this.viewer;
    if (visible && !v.overflow) {
      v.overflow = [];
      for (let el = v.img.parentElement; el && el !== v.modal; el = el.parentElement) {
        v.overflow.push([el, el.style.overflow]);
        el.style.overflow = "visible";
      }
    } else if (!visible && v.overflow) {
      for (const [el, prev] of v.overflow) el.style.overflow = prev;
      v.overflow = null;
    }
  }

  apply(animate) {
    const v = this.viewer, img = v.img;
    this.setOverflow(v.s > 1);
    img.style.transformOrigin = "0 0";
    img.style.transition = animate ? "transform 120ms ease-out" : "none";
    img.style.transform = v.s === 1 ? "" : `translate(${v.tx}px, ${v.ty}px) scale(${v.s})`;
    img.classList.toggle("iv-zoomed", v.s > 1);
    img.style.willChange = v.s > 1 ? "transform" : "";
  }

  clearTransform(img) {
    img.style.transform = img.style.transformOrigin = img.style.transition = img.style.willChange = "";
    img.classList.remove("iv-zoomed", "iv-dragging");
  }

  // the viewer usually shows a resized version, load the full one only once you actually zoom
  loadFullRes() {
    const v = this.viewer;
    if (v.fullRes || !v.img) return;
    v.fullRes = true;
    try {
      const item = this.currentItem();
      const u = new URL(item?.original ?? v.img.currentSrc ?? v.img.src);
      u.searchParams.delete("width");
      u.searchParams.delete("height");
      const full = u.toString();
      if (full !== v.img.currentSrc && full !== v.img.src) {
        v.img.removeAttribute("srcset");
        v.img.src = full;
        v.mediaSrc = full;
      }
    } catch {}
  }

  onMouseDown(e) {
    const v = this.viewer;
    if (!v?.img || e.button !== 0 || !this.onImage(e)) return;
    if (v.s <= 1) { e.stopPropagation(); return; } // otherwise discord's own zoom kicks in
    e.preventDefault();
    e.stopPropagation();
    const start = { x: e.clientX, y: e.clientY, tx: v.tx, ty: v.ty };
    v.img.classList.add("iv-dragging");
    const move = ev => {
      v.tx = start.tx + (ev.clientX - start.x);
      v.ty = start.ty + (ev.clientY - start.y);
      this.clampPan();
      this.apply(false);
    };
    const up = ev => {
      window.removeEventListener("mousemove", move, true);
      window.removeEventListener("mouseup", up, true);
      v.img?.classList.remove("iv-dragging");
      if (Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y) > 3) v.suppressClick = true;
    };
    window.addEventListener("mousemove", move, true);
    window.addEventListener("mouseup", up, true);
  }

  // arrow keys move the image while zoomed in, otherwise discord uses them to switch images
  onKeyDown(e) {
    const v = this.viewer;
    if (!v?.img || v.s <= 1) return;
    const d = { ArrowLeft: [KEY_PAN_PX, 0], ArrowRight: [-KEY_PAN_PX, 0], ArrowUp: [0, KEY_PAN_PX], ArrowDown: [0, -KEY_PAN_PX] }[e.key];
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    v.tx += d[0]; v.ty += d[1];
    this.clampPan();
    this.apply(true);
  }
};

// last 2 parts of the path, so proxied urls still match the original
function urlTail(url) {
  try {
    const parts = new URL(url, "https://x.invalid").pathname.split("/").filter(Boolean);
    return parts.slice(-2).join("/").toLowerCase();
  } catch {
    return "";
  }
}

function findAttachment(message, urls) {
  const tails = new Set(urls.filter(Boolean).map(urlTail));
  return message?.attachments?.find(a => [a.url, a.proxy_url].some(u => u && tails.has(urlTail(u)))) ?? null;
}

function fileName(url) {
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    return decodeURIComponent(last);
  } catch {
    return "";
  }
}

function formatBytes(n) {
  if (!(n > 0)) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}
