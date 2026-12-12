/**
 * @name SplitMessages
 * @description Lets you send messages over Discord's character limit. They get split into multiple messages (at line breaks or spaces, code blocks stay intact) and long pastes don't turn into message.txt.
 * @version 1.2.0
 * @author Tomi
 */

// Discord checks the length before sending, so we let long text through that check, then
// split it up when it actually gets sent. Same idea as SplitLargeMessages, just without BDFDB.

const { Webpack, Patcher, UI, Logger, Data } = BdApi;

const PAUSE_MS = 700;      // wait between parts so we don't get rate limited
const FENCE_RESERVE = 16;  // leave room to close/reopen a ``` block
const CHAT_BOX_TYPES = ["NORMAL", "SIDEBAR"];
const CHAT_BOX_CHANGES = {
  uploadLongMessages: false,  // long paste turns into message.txt
  showCharacterCount: false,  // the characters left counter
  upsellLongMessages: null,   // the nitro "send longer messages" thing
};

module.exports = class SplitMessages {
  constructor(meta) {
    this.meta = meta;
  }

  start() {
    this.abort = new AbortController();
    this.users = Webpack.getStore("UserStore");
    this.premium = Webpack.getModule(m => typeof m?.canUseIncreasedMessageLength === "function", { searchExports: true });
    this.missingTimer = setTimeout(() => this.broke("Sending long messages"), 60 * 1000); // cancelled once it's found

    Webpack.waitForModule(Webpack.Filters.bySource('"Message Too Long Alert"'), { signal: this.abort.signal, defaultExport: false })
      .then(mod => this.patchValidator(mod))
      .catch(err => { if (!this.abort?.signal.aborted) this.broke("Sending long messages", err); });

    const actions = Webpack.getByKeys("sendMessage", "editMessage");
    if (actions) this.patchSend(actions);
    else this.broke("Splitting long messages", "sendMessage not found");

    this.adjustChatBoxes();
  }

  stop() {
    this.abort?.abort();
    clearTimeout(this.missingTimer);
    clearTimeout(this.brokenTimer);
    this.hideBroken?.();
    Patcher.unpatchAll(this.meta.name);
    for (const [cfg, key, prev] of this.configChanged ?? []) cfg[key] = prev;
    this.configChanged = null;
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

  limit() {
    try {
      return this.premium?.canUseIncreasedMessageLength(this.users?.getCurrentUser()) ? 4000 : 2000;
    } catch {
      return 2000;
    }
  }

  // only validate the first part, so slowmode, the @everyone warning etc. still work.
  // uploads/stickers go a different way, so leave those alone
  patchValidator(mod) {
    clearTimeout(this.missingTimer);
    const key = Object.keys(mod ?? {}).find(k => typeof mod[k] === "function");
    if (!key) return this.broke("Sending long messages", "the length check changed shape");
    Patcher.instead(this.meta.name, mod, key, (self, args, original) => {
      const o = args[0];
      const limit = this.limit();
      if (!o || typeof o.content !== "string" || o.content.length <= limit || o.hasAttachments || o.hasStickers || o.hasComponents) {
        return original.apply(self, args);
      }
      return original.call(self, { ...o, content: splitMessage(o.content, limit)[0] });
    });
  }

  // first part keeps the original options (reply etc), the rest go out one by one after it
  patchSend(actions) {
    Patcher.instead(this.meta.name, actions, "sendMessage", (self, args, original) => {
      const [channelId, message, waitForReady, options] = args;
      const limit = this.limit();
      if (!message || typeof message.content !== "string" || message.content.length <= limit) return original.apply(self, args);

      const parts = splitMessage(message.content, limit);
      const first = original.call(self, channelId, { ...message, content: parts[0] }, waitForReady, options ?? {});
      (async () => {
        try { await first; } catch { return; } // if the first one failed don't send the rest
        for (const content of parts.slice(1)) {
          await sleep(PAUSE_MS);
          try {
            await original.call(self, channelId, { content, tts: false, invalidEmojis: [], validNonShortcutEmojis: [] }, waitForReady, {});
          } catch (err) {
            Logger.error(this.meta.name, "A split part failed to send; stopping", err);
            UI.showToast("SplitMessages: a part of your long message failed to send.", { type: "error" });
            return;
          }
        }
      })();
      return first;
    });
  }

  // normal chat + thread panel: no message.txt on long pastes, no counter, no nitro upsell.
  // none of that makes sense anymore when long messages just get split
  adjustChatBoxes() {
    const holder = Webpack.getModule(m => m && typeof m === "object" && Object.values(m).some(isTypeTable));
    const table = holder && Object.values(holder).find(isTypeTable);
    if (!table) return this.broke("Keeping long pastes as text", "chat box settings not found");
    this.configChanged = [];
    for (const type of CHAT_BOX_TYPES) {
      const cfg = table[type];
      if (!cfg) continue;
      for (const [key, value] of Object.entries(CHAT_BOX_CHANGES)) {
        if (!(key in cfg) || cfg[key] === value) continue;
        this.configChanged.push([cfg, key, cfg[key]]);
        cfg[key] = value;
      }
    }
  }
};

function isTypeTable(v) {
  return v && typeof v === "object" && v.NORMAL && typeof v.NORMAL === "object" && "uploadLongMessages" in v.NORMAL;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// cuts text into parts of max `limit` chars. prefers a line break, then a space, and only cuts
// mid-word if it has to (but never in the middle of an emoji). if a part ends inside a ```
// block it gets closed there and reopened in the next part
function splitMessage(text, limit) {
  if (text.length <= limit) return [text];
  const size = Math.max(limit - FENCE_RESERVE, 100);
  const raw = [];
  let rest = text;
  while (rest.length > size) {
    const win = rest.slice(0, size + 1);
    let cut = win.lastIndexOf("\n");
    if (cut < size / 2) {
      const sp = win.lastIndexOf(" ");
      if (sp > cut) cut = sp;
    }
    if (cut <= 0) {
      cut = size;
      const c = rest.charCodeAt(cut - 1);
      if (c >= 0xd800 && c <= 0xdbff) cut--;
    }
    raw.push(rest.slice(0, cut).replace(/[ \t]+$/, ""));
    rest = rest.slice(cut).replace(/^[ \t]*\n?/, "");
  }
  if (rest.length) raw.push(rest);

  // keep code blocks intact across parts
  const out = [];
  let openLang = null;
  for (let part of raw) {
    if (openLang !== null) part = "```" + openLang + "\n" + part;
    const fences = part.match(/```[^\n`]*/g) ?? [];
    let inside = false, lang = "";
    for (const f of fences) {
      if (!inside) { inside = true; lang = f.slice(3).trim(); } else inside = false;
    }
    openLang = inside ? lang : null;
    if (inside) part += "\n```";
    if (part.trim()) out.push(part);
  }
  return out.length ? out : [text.slice(0, limit)];
}

module.exports.splitMessage = splitMessage;
