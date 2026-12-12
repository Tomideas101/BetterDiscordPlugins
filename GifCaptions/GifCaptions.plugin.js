/**
 * @name GifCaptions
 * @description Put a caption or a speech bubble on a GIF and send it. Adds a CC button to the GIFs in the picker and to images you're about to send.
 * @version 1.0.0
 * @author Tomi
 */

// Chrome already knows how to read GIFs, webps and mp4s, so this only has to draw the caption on
// every frame and put the GIF back together. The GIF writing part is at the bottom, it runs in
// a worker so discord doesn't freeze.

const { Webpack, Patcher, UI, Logger, DOM, Data, React } = BdApi;
const fs = require("fs");
const path = require("path");

const FONT_FILE = "GifCaptions.font.otf"; // next to the plugin. without it captions use Impact
const FONT = "GifCaptionsFont, Impact, 'Arial Narrow', sans-serif";
const MB = 1024 * 1024;
const VIDEO_STEP = 0.04;    // 25 fps, GIFs can't do 30
const MAX_FRAMES = 400;

const CSS = `
.gcap-button { position: absolute; top: 4px; left: 4px; z-index: 10; padding: 2px 5px; border-radius: 4px; background: rgba(0, 0, 0, .6); color: #fff; font-size: 11px; font-weight: 700; line-height: 14px; opacity: .75; }
.gcap-button:hover { opacity: 1; background: #000; }
.gcap-tabs { display: flex; gap: 6px; margin-bottom: 10px; }
.gcap-tabs button { flex: 1; padding: 7px; border-radius: 6px; background: var(--background-mod-subtle, #3a3c43); color: var(--text-default, #dbdee1); font-size: 14px; }
.gcap-tabs button.gcap-on { background: var(--brand-500, #5865f2); color: #fff; }
.gcap-text { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border-subtle, #4e5058); background: var(--input-background, #1e1f22); color: var(--text-default, #dbdee1); font-size: 16px; line-height: 20px; font-family: inherit; resize: vertical; }
.gcap-row { display: flex; align-items: center; gap: 10px; margin: 10px 0; color: var(--text-default, #dbdee1); font-size: 14px; }
.gcap-row input[type=range] { flex: 1; }
.gcap-row label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
.gcap-stage { margin: 0 auto; }
.gcap-stage canvas, .gcap-stage img, .gcap-stage video { display: block; width: 100%; }
.gcap-media { position: relative; }
.gcap-media canvas { position: absolute; inset: 0; height: 100%; cursor: crosshair; }
.gcap-progress { position: fixed; left: 50%; bottom: 90px; transform: translateX(-50%); z-index: 10000; display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-radius: 8px; background: #111214; color: #fff; font-size: 14px; box-shadow: 0 4px 16px rgba(0, 0, 0, .5); }
.gcap-progress button { color: #f38688; background: none; padding: 0; font-size: 14px; }`;

module.exports = class GifCaptions {
  constructor(meta) {
    this.meta = meta;
  }

  start() {
    DOM.addStyle(this.meta.name, CSS);
    this.addPickerButton();
    this.addUploadButton();
    // better to find out now than after making the GIF
    if (!this.uploads() || !this.cloudUpload() || !Webpack.getByKeys("sendMessage", "editMessage")) this.broke("Sending the finished GIF");
  }

  stop() {
    Patcher.unpatchAll(this.meta.name);
    DOM.removeStyle(this.meta.name);
    clearTimeout(this.brokenTimer);
    this.hideBroken?.();
    this.cancel?.();
    if (this.font) document.fonts.delete(this.font);
    this.font = null;
  }

  // ---- buttons ----

  addPickerButton() {
    const isTile = v => typeof v === "function" && !!v.prototype?.renderGIF;
    const mod = Webpack.getModule(m => m && typeof m === "object" && Object.values(m).some(isTile), { defaultExport: false });
    const Tile = mod && Object.values(mod).find(isTile);
    if (!Tile) return this.broke("The CC button on GIFs");
    Patcher.after(this.meta.name, Tile.prototype, "render", (tile, _, tree) => {
      if (!tile.props?.src || !Array.isArray(tree?.props?.children)) return;
      tree.props.children.push(React.createElement("button", {
        key: "gcap", className: "gcap-button", type: "button", title: "Add a caption",
        onClick: e => { e.stopPropagation(); e.preventDefault(); this.open(bigVersion(tile.props.src), tile.props.src); },
      }, "CC"));
    });
  }

  // the little toolbar on a file in the chat box (spoiler, edit, remove)
  addUploadButton() {
    const bar = Webpack.getModule(Webpack.Filters.bySource(/spoiler:!\w{1,3}\.spoiler/), { defaultExport: false });
    const key = Object.keys(bar ?? {}).find(k => typeof bar[k] === "function");
    const Button = Webpack.getModule(Webpack.Filters.byStrings("stopPropagation(),", "onClick:", "dangerous"), { searchExports: true });
    if (!key || !Button) return this.broke("The CC button on uploads");
    Patcher.after(this.meta.name, bar, key, (_, [props], tree) => {
      const upload = props?.upload, file = upload?.item?.file;
      const buttons = tree?.props?.actions?.props;
      if (!file || !/^image\//.test(upload.mimeType ?? file.type) || !buttons) return;
      const where = { channelId: tree.props.channelId ?? props.channelId, id: upload.id, draftType: tree.props.draftType ?? props.draftType ?? 0 };
      buttons.children = [React.createElement(Button, {
        key: "gcap", tooltip: "Add a caption", onClick: () => this.openFile(file, where),
      }, React.createElement("b", { style: { fontSize: 12 } }, "CC")), ...[].concat(buttons.children)];
    });
  }

  // ---- opening the editor ----

  async open(...urls) {
    const channelId = Webpack.getStore("SelectedChannelStore").getCurrentlySelectedChannelId();
    try {
      let source = null, problem = null;
      for (const url of new Set(urls)) {
        try { source = await loadSource(await download(url)); break; } catch (err) { problem = err; }
      }
      if (!source) throw problem;
      this.edit(source, look => this.make(source, look, file => this.deliver(file, channelId)));
    } catch (err) {
      this.fail("Couldn't open that GIF", err);
    }
  }

  async openFile(file, { channelId, id, draftType }) {
    try {
      const source = await loadSource(file);
      this.edit(source, look => this.make(source, look, made => {
        const uploads = this.uploads();
        uploads.remove(channelId, id, draftType);
        uploads.addFiles({ files: [{ file: made, platform: 1 }], channelId, draftType });
      }));
    } catch (err) {
      this.fail("Couldn't open that image", err);
    }
  }

  edit(source, onDone) {
    this.loadFont();
    let look = null, done = false;
    const close = () => { if (!done) source.close(); };
    UI.showConfirmationModal("Caption", React.createElement(Editor, { source, name: this.meta.name, onChange: l => { look = l; } }), {
      confirmText: "Done",
      cancelText: "Cancel",
      onConfirm: () => {
        if (look.type === "caption" && !look.text.trim()) return;
        done = true;
        this.closePicker();
        onDone(look);
      },
      onCancel: close,
      onClose: close,
    });
  }

  loadFont() {
    if (this.font) return;
    const file = path.join(BdApi.Plugins.folder, FONT_FILE);
    if (!fs.existsSync(file)) return;
    const font = this.font = new FontFace("GifCaptionsFont", new Uint8Array(fs.readFileSync(file, null)).buffer);
    document.fonts.add(font);
    font.load().catch(err => Logger.warn(this.meta.name, "Couldn't load the caption font", err));
  }

  closePicker() {
    try {
      const mod = Webpack.getModule(Webpack.Filters.bySource("lastActiveView", "isSearchSuggestion"), { defaultExport: false });
      Object.values(mod).find(f => typeof f === "function" && String(f).includes("activeView:null"))();
    } catch {} // not a big deal if it stays open
  }

  // ---- making and sending it ----

  async make(source, look, onDone) {
    this.cancel?.();
    let cancelled = false;
    const cancel = this.cancel = () => { cancelled = true; };
    const bar = progressBar(cancel);
    try {
      await this.font?.loaded.catch(() => {});
      const file = await render(source, look, { limit: this.sizeLimit(), onProgress: bar.set, isCancelled: () => cancelled });
      if (file) await onDone(file);
    } catch (err) {
      this.fail("Couldn't make that GIF", err);
    } finally {
      bar.remove();
      source.close();
      if (this.cancel === cancel) this.cancel = null;
    }
  }

  sizeLimit() {
    try {
      const mod = Webpack.getModule(Webpack.Filters.bySource("getUserMaxFileSize", "reType"), { defaultExport: false });
      const getMax = Object.values(mod ?? {}).find(f => typeof f === "function" && String(f).includes("getUserMaxFileSize"));
      const max = getMax(Webpack.getStore("SelectedGuildStore").getGuildId());
      if (max > 0) return Math.min(max, 25 * MB);
    } catch {}
    return 10 * MB;
  }

  uploads() {
    return Webpack.getModule(m => typeof m?.addFiles === "function" && typeof m.setUploads === "function", { searchExports: true });
  }

  cloudUpload() {
    return Webpack.getModule(m => typeof m === "function" && typeof m.fromJson === "function" && !!m.prototype?.parseRangeHeader, { searchExports: true });
  }

  async deliver(file, channelId) {
    if (!(Data.load(this.meta.name, "sendNow") ?? true)) {
      return this.uploads().addFiles({ files: [{ file, platform: 1 }], channelId, draftType: 0 });
    }
    // same way discord sends a voice message: straight to the channel, whatever you were typing stays
    const CloudUpload = this.cloudUpload();
    const messages = Webpack.getByKeys("sendMessage", "editMessage");
    const reply = Webpack.getStore("PendingReplyStore")?.getPendingReply?.(channelId);
    const replyOptions = reply ? messages.getSendMessageOptionsForReply?.(reply) ?? {} : {};
    const upload = new CloudUpload({ file, isThumbnail: false, platform: 1 }, channelId);
    const sent = messages.sendMessage(channelId, { content: "", tts: false, invalidEmojis: [], validNonShortcutEmojis: [] }, undefined, {
      attachmentsToUpload: [upload],
      onAttachmentUploadError: (...info) => this.fail("Discord didn't accept the upload", info),
      ...replyOptions,
    });
    if (reply) Webpack.getByKeys("dispatch", "subscribe", { searchExports: true })?.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
    await sent;
  }

  fail(text, err) {
    Logger.error(this.meta.name, text, err);
    UI.showToast(`${this.meta.name}: ${text}`, { type: "error" });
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

  getSettingsPanel() {
    return UI.buildSettingsPanel({
      settings: [{ type: "switch", id: "sendNow", name: "Send right away", note: "Off: it only gets attached to your message, so you can look at it or add text first.", value: Data.load(this.meta.name, "sendNow") ?? true }],
      onChange: (_, id, value) => Data.save(this.meta.name, id, value),
    });
  }
};

// ---- editor ----

function Editor({ source, name, onChange }) {
  const h = React.createElement, { width, height } = source;
  const [look, setLook] = React.useState(() => ({
    type: Data.load(name, "tab") ?? "caption",
    text: "", size: Math.max(8, Math.round(width / 10)),
    tipX: width * 0.4, tipY: height * 0.45, tipAt: 0.3,
    seeThrough: Data.load(name, "seeThrough") ?? false,
  }));
  const captionRef = React.useRef(null), bubbleRef = React.useRef(null), textRef = React.useRef(null);
  const set = change => setLook(l => ({ ...l, ...change }));
  const isCaption = look.type === "caption";
  onChange(look);

  React.useEffect(() => {
    const timer = setTimeout(() => textRef.current?.focus(), 50);
    return () => clearTimeout(timer);
  }, [isCaption]);

  React.useEffect(() => {
    const draw = () => {
      const canvas = isCaption ? captionRef.current : bubbleRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      canvas.width = width;
      if (isCaption) {
        const shown = { ...look, text: look.text.trim() ? look.text : "Your caption" };
        canvas.height = captionHeight(ctx, shown, width);
        drawCaption(ctx, shown, width);
      } else {
        canvas.height = height;
        drawBubble(ctx, look, width, height, true);
      }
    };
    draw();
    let alive = true;
    document.fonts.ready.then(() => alive && draw()); // the font might still be loading the first time
    return () => { alive = false; };
  }, [look]);

  const moveTip = e => {
    if (e.type === "pointermove" && !(e.buttons & 1)) return;
    const box = e.currentTarget.getBoundingClientRect();
    set({ tipX: (e.clientX - box.left) / box.width * width, tipY: (e.clientY - box.top) / box.height * height });
  };
  const slider = (label, key, min, max, step) => h("div", { className: "gcap-row" }, label,
    h("input", { type: "range", min, max, step, value: look[key], onChange: e => set({ [key]: +e.target.value }) }));
  const tab = (id, label) => h("button", { type: "button", className: look.type === id ? "gcap-on" : "", onClick: () => { Data.save(name, "tab", id); set({ type: id }); } }, label);
  const media = source.isVideo
    ? h("video", { src: source.url, autoPlay: true, loop: true, muted: true })
    : h("img", { src: source.url, alt: "" });

  return h("div", null,
    h("div", { className: "gcap-tabs" }, tab("caption", "Caption"), tab("bubble", "Speech bubble")),
    isCaption
      ? h(React.Fragment, { key: "c" },
        h("textarea", {
          ref: textRef, className: "gcap-text", rows: 2, placeholder: "Your caption", value: look.text,
          onChange: e => set({ text: e.target.value }),
          onKeyDown: e => {
            e.stopPropagation();
            if (e.key !== "Enter" || e.shiftKey) return;
            e.preventDefault();
            e.currentTarget.closest('[role="dialog"]')?.querySelector('button[type="submit"]')?.click();
          },
        }),
        slider("Text size", "size", 8, Math.max(40, Math.round(width / 3)), 1))
      : h(React.Fragment, { key: "b" },
        slider("Tail position", "tipAt", 0.02, 0.8, 0.01),
        h("div", { className: "gcap-row" },
          h("label", null, h("input", { type: "checkbox", checked: look.seeThrough, onChange: e => { Data.save(name, "seeThrough", e.target.checked); set({ seeThrough: e.target.checked }); } }), "See-through"),
          h("span", { style: { color: "var(--text-muted)" } }, "Click or drag on the picture to aim the tail"))),
    // keep tall GIFs small enough to see the whole thing
    h("div", { className: "gcap-stage", style: { width: `min(100%, ${Math.round(50 * width / height)}vh)` } },
      isCaption && h("canvas", { ref: captionRef }),
      h("div", { className: "gcap-media" }, media,
        !isCaption && h("canvas", { ref: bubbleRef, onPointerDown: moveTip, onPointerMove: moveTip }))));
}

function progressBar(onCancel) {
  const el = document.createElement("div"), text = document.createElement("span"), button = document.createElement("button");
  el.className = "gcap-progress";
  text.textContent = "Making your GIF…";
  button.textContent = "Cancel";
  button.onclick = onCancel;
  el.append(text, button);
  document.body.append(el);
  return { set: done => { text.textContent = `Making your GIF… ${Math.round(done * 100)}%`; }, remove: () => el.remove() };
}

// ---- drawing ----

function captionLines(ctx, { text, size }, width) {
  ctx.font = `${size}px ${FONT}`;
  const lines = [], max = width * 0.96;
  for (const paragraph of text.trim().split("\n")) {
    let line = "";
    for (let word of paragraph.split(/\s+/)) {
      const longer = line ? `${line} ${word}` : word;
      if (ctx.measureText(longer).width <= max) { line = longer; continue; }
      if (line) lines.push(line);
      // a single word that's wider than the GIF
      while (word.length > 1 && ctx.measureText(word).width > max) {
        let n = word.length - 1;
        while (n > 1 && ctx.measureText(word.slice(0, n)).width > max) n--;
        lines.push(word.slice(0, n));
        word = word.slice(n);
      }
      line = word;
    }
    lines.push(line);
  }
  return lines;
}

function captionHeight(ctx, look, width) {
  return Math.round(captionLines(ctx, look, width).length * look.size + look.size * 0.4);
}

function drawCaption(ctx, look, width) {
  const lines = captionLines(ctx, look, width);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, captionHeight(ctx, look, width));
  ctx.fillStyle = "#000";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  lines.forEach((line, i) => ctx.fillText(line, width / 2, look.size * (i + 0.72)));
}

// a bubble hanging from the top edge, with the tail pointing at tipX/tipY
function drawBubble(ctx, look, width, height, isPreview) {
  const side = height * 0.1, dip = height * 0.15; // height of the bubble at the sides and in the middle
  const edge = t => [t * width, side + (dip - side) * 4 * t * (1 - t)];
  const tail = Math.min(0.18, 0.98 - look.tipAt);
  const line = [];
  for (let i = 0; i <= 30; i++) line.push(edge(look.tipAt * i / 30));
  line.push([look.tipX, look.tipY]);
  for (let i = 0; i <= 30; i++) line.push(edge(look.tipAt + tail + (1 - look.tipAt - tail) * i / 30));

  const shape = new Path2D(), border = new Path2D();
  shape.moveTo(0, 0);
  line.forEach(([x, y], i) => { shape.lineTo(x, y); i ? border.lineTo(x, y) : border.moveTo(x, y); });
  shape.lineTo(width, 0);
  shape.closePath();
  if (look.seeThrough && !isPreview) {
    ctx.globalCompositeOperation = "destination-out"; // cut it out
    ctx.fillStyle = "#000";
    ctx.fill(shape);
    ctx.globalCompositeOperation = "source-over";
    return;
  }
  ctx.fillStyle = look.seeThrough ? "#313338" : "#fff";
  ctx.fill(shape);
  if (look.seeThrough) return;
  ctx.strokeStyle = "#000";
  ctx.lineWidth = Math.max(2, width / 200);
  ctx.lineJoin = "round";
  ctx.stroke(border);
}

// ---- reading the original ----

// the link without the "make it smaller" options
function bigVersion(src) {
  const url = new URL(src, location.href);
  if (url.hostname === "media.discordapp.net") url.hostname = "cdn.discordapp.com";
  for (const option of ["format", "width", "height", "quality"]) url.searchParams.delete(option);
  if (url.pathname.endsWith(".webp")) url.searchParams.set("animated", "true");
  // tenor has the size in the last letters of the id: "AAAP1" is a small mp4, "AAAPo" the normal one
  if (url.hostname.endsWith("tenor.com")) url.pathname = url.pathname.replace(/AAAP[12w]\//, "AAAPo/");
  return url.toString();
}

async function download(url) {
  const res = await BdApi.Net.fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return new Blob([await res.arrayBuffer()]);
}

// what kind of file it is, from the first bytes. links and servers lie about this sometimes
function sniff(bytes) {
  const text = String.fromCharCode(...bytes.slice(0, 16));
  if (text.startsWith("GIF8")) return "image/gif";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
  if (text.startsWith("\x89PNG")) return "image/png";
  if (text.startsWith("\xff\xd8")) return "image/jpeg";
  if (text.startsWith("BM")) return "image/bmp";
  if (/^ftypavi[fs]/.test(text.slice(4))) return "image/avif";
  if (text.slice(4, 8) === "ftyp") return "video/mp4";
  if (text.startsWith("\x1a\x45\xdf\xa3")) return "video/webm";
  throw new Error("Not an image or a video");
}

// { isVideo, url, width, height, count, frames(), close() }, frames() gives you { picture, ms } one by one
async function loadSource(file) {
  const data = await file.arrayBuffer();
  const type = sniff(new Uint8Array(data, 0, Math.min(16, data.byteLength)));
  const url = URL.createObjectURL(new Blob([data], { type }));
  try {
    const source = type.startsWith("video/") ? await loadVideo(url) : await loadImage(data, type);
    return { ...source, url, close: () => { URL.revokeObjectURL(url); source.close(); } };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function loadImage(data, type) {
  const decoder = new ImageDecoder({ data, type });
  await decoder.tracks.ready;
  await decoder.completed;
  const count = decoder.tracks.selectedTrack.frameCount;
  const first = (await decoder.decode({ frameIndex: 0 })).image;
  const width = first.displayWidth, height = first.displayHeight;
  first.close();
  return {
    isVideo: false, width, height, count,
    async *frames() {
      for (let i = 0; i < count; i++) {
        const { image } = await decoder.decode({ frameIndex: i });
        // GIFs with a delay of 0 or 10 ms get played at 100 ms everywhere
        const ms = image.duration ? image.duration / 1000 : 100;
        yield { picture: image, ms: ms <= 10 ? 100 : ms };
        image.close();
      }
    },
    close: () => decoder.close(),
  };
}

async function loadVideo(url) {
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.src = url;
  await once(video, "loadeddata");
  if (!isFinite(video.duration)) { // some webms don't say how long they are until you jump to the end
    video.currentTime = 1e9;
    await once(video, "durationchange", () => isFinite(video.duration));
  }
  const { videoWidth: width, videoHeight: height, duration } = video;
  // long ones get fewer frames per second
  const step = [1, 1.5, 2, 2.5].map(x => x * VIDEO_STEP).find(s => duration / s <= 160) ?? Math.max(0.1, duration / MAX_FRAMES);
  const count = Math.max(1, Math.round(duration / step));
  return {
    isVideo: true, width, height, count,
    async *frames() {
      for (let i = 0; i < count; i++) {
        const seeked = once(video, "seeked");
        video.currentTime = Math.min(duration - 0.001, (i + 0.5) * step);
        await seeked;
        yield { picture: video, ms: step * 1000 };
      }
    },
    close: () => { video.removeAttribute("src"); video.load(); },
  };
}

function once(target, event, isReady = () => true) {
  return new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      clearTimeout(timer);
      target.removeEventListener(event, onEvent);
      target.removeEventListener("error", onError);
      fn(value);
    };
    const onEvent = () => { if (isReady()) finish(resolve); };
    const onError = () => finish(reject, new Error(`Couldn't read the video (${target.error?.message || target.error?.code || "unknown"})`));
    const timer = setTimeout(() => finish(reject, new Error(`Timed out waiting for ${event}`)), 15000);
    target.addEventListener(event, onEvent);
    target.addEventListener("error", onError);
  });
}

// ---- putting it together ----

async function render(source, look, { limit, onProgress = () => {}, isCancelled = () => false }) {
  if (source.count === 1) return renderPicture(source, look);
  // start with a guess for the size and go smaller if the file still ends up too big to send
  let scale = Math.min(1, Math.sqrt(limit * 3 / (source.width * source.height * source.count)));
  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await renderGif(source, look, scale, limit, onProgress, isCancelled);
    if (isCancelled()) return null;
    if (result.file) return result.file;
    scale *= Math.min(0.85, Math.sqrt(limit / result.expected) * 0.93);
  }
  throw new Error("It's too big even after making it smaller");
}

function layout(source, look, scale) {
  const width = Math.max(16, Math.round(source.width * scale)), height = Math.max(16, Math.round(source.height * scale));
  const ratio = width / source.width;
  const scaled = { ...look, size: look.size * ratio, tipX: look.tipX * ratio, tipY: look.tipY * ratio };
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const top = look.type === "caption" ? captionHeight(ctx, scaled, width) : 0;
  canvas.height = height + top; // this also clears it
  if (top) drawCaption(ctx, scaled, width);
  ctx.imageSmoothingQuality = "high";
  const draw = picture => {
    ctx.clearRect(0, top, width, height);
    ctx.drawImage(picture, 0, top, width, height);
    if (!top) drawBubble(ctx, scaled, width, height);
  };
  return { canvas, ctx, width, height: height + top, top, draw };
}

async function renderPicture(source, look) {
  const { canvas, draw } = layout(source, look, 1);
  for await (const { picture } of source.frames()) draw(picture);
  return new File([await canvas.convertToBlob({ type: "image/png" })], "caption.png", { type: "image/png" });
}

async function renderGif(source, look, scale, limit, onProgress, isCancelled) {
  const { ctx, width, height, top, draw } = layout(source, look, scale);
  const code = URL.createObjectURL(new Blob([`(${workerMain})(${gifWriter})`], { type: "text/javascript" }));
  const worker = new Worker(code);
  const ask = (message, transfer = []) => new Promise((resolve, reject) => {
    worker.onmessage = e => resolve(e.data);
    worker.onerror = e => reject(new Error(e.message || "The GIF worker crashed"));
    worker.postMessage(message, transfer);
  });
  try {
    let done = 0;
    for await (const { picture, ms } of source.frames()) {
      if (isCancelled()) return {};
      draw(picture);
      const { data } = ctx.getImageData(0, 0, width, height);
      // a GIF that's see-through itself needs every frame in full. the bubble's cutout doesn't count
      if (!done) await ask({ start: { width, height, fullFrames: hasHoles(source, look, data, width, top) } });
      const { size } = await ask({ frame: data.buffer, ms }, [data.buffer]);
      onProgress(++done / source.count);
      const expected = size / done * source.count;
      if (size > limit || (done > 10 && expected > limit * 1.3)) return { expected };
    }
    const { bytes } = await ask({ finish: true });
    return bytes.byteLength > limit ? { expected: bytes.byteLength } : { file: new File([bytes], "caption.gif", { type: "image/gif" }) };
  } finally {
    worker.terminate();
    URL.revokeObjectURL(code);
  }
}

function hasHoles(source, look, data, width, top) {
  if (source.isVideo) return false;
  // only the bubble's tail can reach the bottom half, so a few holes there are fine
  const rows = data.length / 4 / width;
  const from = Math.max(top, Math.floor(rows / 2)) * width * 4;
  let holes = 0;
  for (let i = from + 3; i < data.length; i += 4) if (data[i] < 128) holes++;
  return holes > (data.length - from) / 4 * (look.type === "bubble" && look.seeThrough ? 0.2 : 0.002);
}

// ---- GIF writer ----
// these two run inside the worker, so they can't use anything from up there

function workerMain(makeWriter) {
  let gif;
  onmessage = ({ data }) => {
    if (data.start) {
      gif = makeWriter(data.start);
      postMessage({});
    } else if (data.frame) {
      gif.add(new Uint8ClampedArray(data.frame), data.ms);
      postMessage({ size: gif.size() });
    } else {
      const bytes = gif.finish();
      postMessage({ bytes }, [bytes.buffer]);
    }
  };
}

// Every frame gets its own 255 colors plus a transparent one. Pixels that didn't really change since
// the last frame are written as transparent, that's what keeps the files small.
function gifWriter({ width, height, fullFrames = false }) {
  const CLOSE_ENOUGH = 6; // per color channel
  let out = new Uint8Array(1 << 20), n = 0;
  const byte = b => {
    if (n === out.length) { const bigger = new Uint8Array(n * 2); bigger.set(out); out = bigger; }
    out[n++] = b;
  };
  const short = v => { byte(v & 255); byte(v >> 8); };
  const text = s => { for (const c of s) byte(c.charCodeAt(0)); };

  text("GIF89a");
  short(width); short(height);
  byte(0x70); byte(0); byte(0);
  byte(0x21); byte(0xff); byte(11); text("NETSCAPE2.0"); byte(3); byte(1); short(0); byte(0); // loop forever

  const total = width * height;
  const shown = new Int16Array(total * 3).fill(-999); // what's on screen right now
  const wanted = new Uint8Array(total);
  const count = new Uint32Array(32768), sumR = new Float64Array(32768), sumG = new Float64Array(32768), sumB = new Float64Array(32768);
  const colorOf = new Uint8Array(32768);
  let clock = 0, written = 0, delayAt = -1; // clock in ms, written in hundredths of a second like GIFs use

  const nextDelay = ms => {
    clock += ms;
    const d = Math.max(2, Math.round(clock / 10) - written);
    written += d;
    return d;
  };

  function add(px, ms) {
    const delay = nextDelay(ms);
    // which pixels have to be drawn, and the box around them
    let left = width, right = -1, up = height, down = -1;
    for (let y = 0, p = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, p++, i += 4) {
        let draw = px[i + 3] >= 128;
        if (draw && !fullFrames) {
          const s = p * 3;
          draw = Math.abs(px[i] - shown[s]) > CLOSE_ENOUGH || Math.abs(px[i + 1] - shown[s + 1]) > CLOSE_ENOUGH || Math.abs(px[i + 2] - shown[s + 2]) > CLOSE_ENOUGH;
        }
        wanted[p] = draw ? 1 : 0;
        if (!draw) continue;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < up) up = y;
        down = y;
      }
    }
    if (fullFrames || delayAt < 0) { left = 0; up = 0; right = width - 1; down = height - 1; }
    if (right < 0) { // nothing changed, so just show the last frame longer
      const longer = Math.min(65535, (out[delayAt] | out[delayAt + 1] << 8) + delay);
      out[delayAt] = longer & 255;
      out[delayAt + 1] = longer >> 8;
      return;
    }

    const palette = pickColors(px);
    const w = right - left + 1, h = down - up + 1, clear = palette.length;
    const pixels = new Uint8Array(w * h);
    for (let y = 0, k = 0; y < h; y++) {
      let p = (up + y) * width + left;
      for (let x = 0; x < w; x++, p++, k++) {
        if (!wanted[p]) { pixels[k] = clear; continue; }
        const i = p * 4, c = colorOf[(px[i] >> 3) << 10 | (px[i + 1] >> 3) << 5 | px[i + 2] >> 3];
        pixels[k] = c;
        shown[p * 3] = palette[c][0]; shown[p * 3 + 1] = palette[c][1]; shown[p * 3 + 2] = palette[c][2];
      }
    }

    let bits = 1;
    while (1 << bits < clear + 1) bits++;
    byte(0x21); byte(0xf9); byte(4);
    byte((fullFrames ? 2 : 1) << 2 | 1); // clear it afterwards or leave it, and yes there's a transparent color
    delayAt = n;
    short(Math.min(65535, delay)); byte(clear); byte(0);
    byte(0x2c); short(left); short(up); short(w); short(h); byte(0x80 | bits - 1);
    for (let i = 0; i < 1 << bits; i++) for (let k = 0; k < 3; k++) byte(palette[i]?.[k] ?? 0);
    compress(pixels, Math.max(2, bits));
  }

  // median cut: start with one box with all the colors in it, keep splitting the one with the biggest spread
  function pickColors(px) {
    count.fill(0); sumR.fill(0); sumG.fill(0); sumB.fill(0);
    const used = [];
    for (let p = 0, i = 0; p < total; p++, i += 4) {
      if (!wanted[p]) continue;
      const bin = (px[i] >> 3) << 10 | (px[i + 1] >> 3) << 5 | px[i + 2] >> 3;
      if (!count[bin]++) used.push(bin);
      sumR[bin] += px[i]; sumG[bin] += px[i + 1]; sumB[bin] += px[i + 2];
    }
    if (!used.length) return [[0, 0, 0]];
    const mean = new Float32Array(used.length * 3);
    used.forEach((bin, i) => { mean[i * 3] = sumR[bin] / count[bin]; mean[i * 3 + 1] = sumG[bin] / count[bin]; mean[i * 3 + 2] = sumB[bin] / count[bin]; });

    const makeBox = items => {
      let size = 0;
      const s = [0, 0, 0], sq = [0, 0, 0];
      for (const i of items) {
        const c = count[used[i]];
        size += c;
        for (let k = 0; k < 3; k++) { const v = mean[i * 3 + k]; s[k] += v * c; sq[k] += v * v * c; }
      }
      const avg = s.map(v => v / size), spread = sq.map((v, k) => v - s[k] * avg[k]);
      const axis = spread.indexOf(Math.max(...spread));
      return { items, avg, axis, spread: items.length > 1 ? spread[axis] : 0 };
    };
    const boxes = [makeBox(used.map((_, i) => i))];
    while (boxes.length < 255) {
      let worst = 0;
      for (let i = 1; i < boxes.length; i++) if (boxes[i].spread > boxes[worst].spread) worst = i;
      const box = boxes[worst];
      if (box.spread < 1) break;
      const low = [], high = [];
      for (const i of box.items) (mean[i * 3 + box.axis] <= box.avg[box.axis] ? low : high).push(i);
      if (!low.length || !high.length) { box.spread = 0; continue; }
      boxes[worst] = makeBox(low);
      boxes.push(makeBox(high));
    }

    const palette = boxes.map(b => b.avg.map(Math.round));
    used.forEach((bin, i) => {
      const r = mean[i * 3], g = mean[i * 3 + 1], b = mean[i * 3 + 2];
      let best = 0, closest = Infinity;
      for (let c = 0; c < palette.length; c++) {
        const p = palette[c], d = (p[0] - r) ** 2 + (p[1] - g) ** 2 + (p[2] - b) ** 2;
        if (d < closest) { closest = d; best = c; }
      }
      colorOf[bin] = best;
    });
    return palette;
  }

  // LZW, the compression GIFs use
  const keys = new Int32Array(16384), codes = new Uint16Array(16384);
  function compress(pixels, minBits) {
    const CLEAR = 1 << minBits, END = CLEAR + 1;
    let next, bits, buffer = 0, held = 0, blockAt = 0;
    byte(minBits);
    const open = () => { blockAt = n; byte(0); };
    const put = b => {
      byte(b);
      if (++out[blockAt] === 255) open();
    };
    const emit = code => {
      buffer |= code << held;
      held += bits;
      while (held >= 8) { put(buffer & 255); buffer >>>= 8; held -= 8; }
    };
    const reset = () => { keys.fill(-1); next = END + 1; bits = minBits + 1; };
    open();
    reset();
    emit(CLEAR);
    let prefix = pixels[0];
    for (let i = 1; i < pixels.length; i++) {
      const key = prefix << 8 | pixels[i];
      let slot = key * 0x9e3779b1 >>> 18;
      while (keys[slot] !== -1 && keys[slot] !== key) slot = slot + 1 & 16383;
      if (keys[slot] === key) { prefix = codes[slot]; continue; }
      emit(prefix);
      if (next < 4096) {
        keys[slot] = key;
        codes[slot] = next;
        if (next++ === 1 << bits) bits++;
      } else {
        emit(CLEAR);
        reset();
      }
      prefix = pixels[i];
    }
    emit(prefix);
    emit(END);
    if (held) put(buffer & 255);
    if (out[blockAt]) byte(0); // an empty block ends the picture, might already be there
  }

  return {
    add,
    size: () => n,
    finish() { byte(0x3b); return out.slice(0, n); },
  };
}

module.exports.parts = { gifWriter, sniff, bigVersion, captionLines, render, loadSource };
