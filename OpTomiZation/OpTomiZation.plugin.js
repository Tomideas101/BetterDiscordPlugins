/**
 * @name OpTomiZation
 * @description A bunch of small tweaks that make Discord lighter on CPU, GPU and RAM. Every tweak has its own switch in the plugin settings.
 * @version 2.5.0
 * @author Tomi
 */

// Every feature is its own module with start/stop, so it can be switched on and off
// from the settings without reloading anything.

const { Webpack, Patcher, UI, Logger, DOM, Data } = BdApi;

const GAME_MODE_EXPERIMENT = /name:"\d{4}-\d{2}-game-mode"/;
const GAME_MODE_ON = Object.freeze({ enabled: true });
const TRACKING_PATH = /^\/?(science|metrics)(\/|\?|$)/;
const TRIM_AFTER = 2 * 60 * 1000;      // how long discord has to be in the background
const TRIM_EVERY = 10 * 60 * 1000;     // and not more often than this

const HIDE_COLLECTIBLES_CSS = `
img[src*="/collectibles-shop/"], video[src*="/collectibles-shop/"],
img[src*="avatar-decoration-presets"],
img[src*="profile_effects"], img[src*="profile-effects"], video[src*="profile_effects"] {
  display: none !important;
}`;

const MEMBER_LIST_CSS = `
.pb-ml-refresh {
  position: absolute; top: 10px; right: 14px; z-index: 5;
  width: 24px; height: 24px; padding: 0; border: none; border-radius: 50%;
  display: flex; align-items: center; justify-content: center; cursor: pointer;
  background: var(--background-secondary, #2b2d31); color: var(--interactive-normal, #b5bac1); opacity: .85;
}
.pb-ml-refresh:hover { color: var(--interactive-hover, #fff); opacity: 1; }
.pb-ml-refresh.pb-spin svg { animation: pb-spin .8s linear infinite; }
@keyframes pb-spin { to { transform: rotate(360deg); } }`;

const REFRESH_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 4a8 8 0 0 1 7.4 5H17a1 1 0 1 0 0 2h4a1 1 0 0 0 1-1V6a1 1 0 1 0-2 0v1.6A10 10 0 1 0 22 13a1 1 0 1 0-2 0 8 8 0 1 1-8-9Z"/></svg>`;

// [id, name, description, on by default]
const MODULES = [
  ["gameMode", "Game Mode", "Discord's own unreleased Game Mode. When you're not using Discord it drops to 10 fps and pauses GIFs, animated emojis and stickers.", true],
  ["noGameDetection", "No game detection", "Stops Discord from scanning your running programs. Friends won't see what you're playing anymore. Turning it back on needs a Discord restart.", true],
  ["stillAvatars", "Still avatars and icons", "Avatars, server icons and banners stop animating. Avatar decorations don't load at all.", true],
  ["hideCollectibles", "Hide nameplates and profile effects", "Hides nameplates, profile effects and avatar decorations (Shop previews too).", true],
  ["stillEmojis", "Still animated emojis", "Animated emojis show as still images. Doesn't touch your Discord settings.", true],
  ["noTracking", "Block tracking", "Discord's usage analytics and error reports don't get sent.", true],
  ["memoryTrim", "Free memory in the background", "Frees unused memory after Discord has been in the background for 2 minutes (max once every 10 minutes).", true],
  ["noIdleVoiceStats", "No idle voice stats", "Discord reports voice call statistics every second, even when you're not in a call. This stops it until you join one.", true],
  ["lightTyping", "Lighter typing dots on avatars", "The little typing dots on avatars are redrawn by code on every frame. This uses Discord's lighter version, the one the chat box already has.", true],
  ["lazyImages", "Load images when you get near them", "Images in chat load when you're about to scroll to them instead of all at once. Also something Discord built but hasn't turned on.", true],
  ["lazyTooltips", "Lighter server tooltips", "The popup with server info gets built when you hover a server icon, not before. Discord's own too.", true],
  ["calmPlayer", "Calmer video progress bar", "While a video plays, Discord animates its progress bar on every frame. This moves it about 10 times a second (more for very short clips). The video itself isn't touched.", true],
  ["fasterStart", "Faster start", "Discord throws away its code and graphics caches every time it starts. This lets it keep them. Works from the second start on.", true],
  ["noGiftButton", "No gift button", "Removes the gift button from the chat box.", true],
  ["memberListOnDemand", "Member list on demand", "Server member lists load once instead of updating all the time. Hit the refresh button at the top of the list to update it.", true],
];

// Some of these are things discord made itself but keeps behind an experiment. It has temporary
// overrides for testing those: they stay on this pc and are gone when discord closes.
const experiment = (...names) => ({
  experiments: names,
  start(caller) {
    if (!this.dispatcher) throw new Error("dispatcher not found");
    const turnOn = () => names.forEach(name => this.dispatcher.dispatch({ type: "APEX_EXPERIMENT_SESSION_OVERRIDE_CREATE", experimentName: name, variantId: 1 }));
    turnOn();
    // discord drops them when it reconnects, so set them again
    const again = this.onReconnect[caller] = () => setTimeout(() => { if (this.onReconnect[caller] === again) turnOn(); }, 0);
    this.dispatcher.subscribe("CONNECTION_OPEN", again);
  },
  stop(caller) {
    this.dispatcher.unsubscribe("CONNECTION_OPEN", this.onReconnect[caller]);
    delete this.onReconnect[caller];
    names.forEach(name => this.dispatcher.dispatch({ type: "APEX_EXPERIMENT_SESSION_OVERRIDE_DELETE", experimentName: name }));
  },
});

module.exports = class OpTomiZation {
  constructor(meta) {
    this.meta = meta;
    this.running = new Set();
    this.onReconnect = {};
  }

  start() {
    const defaults = Object.fromEntries(MODULES.map(([id, , , on]) => [id, on]));
    this.settings = { ...defaults, ...(Data.load(this.meta.name, "settings") ?? {}) };
    this.dispatcher = Webpack.getByKeys("dispatch", "subscribe", { searchExports: true });
    this.gameModeStore = Webpack.getStore("GameModeStore");
    for (const [id] of MODULES) if (this.settings[id]) this.startModule(id);
    this.experimentTimer = setTimeout(() => this.checkExperiments(), 60 * 1000);
  }

  stop() {
    clearTimeout(this.experimentTimer);
    clearTimeout(this.brokenTimer);
    this.hideBroken?.();
    for (const [id] of [...MODULES].reverse()) if (this.running.has(id)) this.stopModule(id);
  }

  caller(id) {
    return `${this.meta.name}:${id}`;
  }

  startModule(id) {
    if (this.running.has(id)) return;
    try {
      this.modules[id].start.call(this, this.caller(id));
      this.running.add(id);
    } catch (err) {
      this.broke(MODULES.find(m => m[0] === id)[1], err);
      Patcher.unpatchAll(this.caller(id));
    }
  }

  stopModule(id) {
    if (!this.running.has(id)) return;
    try { this.modules[id].stop.call(this, this.caller(id)); } catch (err) { Logger.error(this.meta.name, `Couldn't stop ${id}`, err); }
    Patcher.unpatchAll(this.caller(id));
    this.running.delete(id);
  }

  setModule(id, on) {
    this.settings[id] = on;
    Data.save(this.meta.name, "settings", this.settings);
    if (on) this.startModule(id); else this.stopModule(id);
    // game mode behaves differently with/without game detection, so restart it
    if (id === "noGameDetection" && this.running.has("gameMode")) { this.stopModule("gameMode"); this.startModule("gameMode"); }
  }

  getSettingsPanel() {
    return BdApi.UI.buildSettingsPanel({
      settings: MODULES.map(([id, name, note]) => ({ type: "switch", id, name, note, value: !!this.settings[id] })),
      onChange: (_, id, value) => this.setModule(id, value),
    });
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

  // switching on an experiment that doesn't exist anymore does nothing at all, so look for those
  checkExperiments() {
    const known = Webpack.getStore("ApexExperimentStore")?.getRegisteredExperiments?.();
    if (!known || !Object.keys(known).length) return;
    for (const [id, title] of MODULES) {
      const gone = this.running.has(id) && this.modules[id].experiments?.filter(name => !known[name]);
      if (gone?.length) this.broke(title, `Discord doesn't have ${gone.join(", ")} anymore. They either dropped it or turned it on for everyone.`);
    }
  }

  // game mode only re-checks itself when its store changes, so poke it
  kickGameMode() {
    const store = this.gameModeStore, d = this.dispatcher;
    if (!store || !d) return;
    const hovered = !!store.isDiscordHovered;
    d.dispatch({ type: "GAME_MODE_DISCORD_HOVER_CHANGE", hovered: !hovered });
    d.dispatch({ type: "GAME_MODE_DISCORD_HOVER_CHANGE", hovered });
  }

  modules = {
    // Game Mode is behind an experiment ("2026-08-game-mode") that's off for most people.
    // Returning a constant here also skips discord's slow experiment lookup, which it does
    // a lot while rendering.
    gameMode: {
      start(caller) {
        const mod = Webpack.getModule(Webpack.Filters.bySource(GAME_MODE_EXPERIMENT), { defaultExport: false });
        const key = mod && Object.keys(mod).find(k => typeof mod[k] === "function");
        if (!key) throw new Error("Game Mode experiment not found");
        Patcher.instead(caller, mod, key, () => GAME_MODE_ON);

        // with game detection off it never sees a game, so just pretend we're always playing
        const store = this.gameModeStore;
        if (store && this.settings.noGameDetection) {
          const desktop = !!window.DiscordNative;
          Object.defineProperty(store, "isActive", { configurable: true, get: () => desktop && store.getStoredEnabledChoice?.() !== false });
          Object.defineProperty(store, "hasRunningGame", { configurable: true, get: () => true });
        }
        this.kickGameMode();
      },
      stop(caller) {
        Patcher.unpatchAll(caller);
        if (this.gameModeStore) {
          delete this.gameModeStore.isActive;
          delete this.gameModeStore.hasRunningGame;
        }
        this.kickGameMode(); // removes the fps cap again
      },
    },

    // discord_utils (native) keeps scanning processes for known games, plus "candidates" that
    // might be games. Give it an empty list and drop the candidate scan.
    noGameDetection: {
      start(caller) {
        const bridge = Webpack.getModule(m => typeof m?.setObservedGamesCallback === "function" && typeof m?.setCandidateGamesCallback === "function", { searchExports: true });
        if (!bridge) throw new Error("game detection bridge not found");
        Patcher.instead(caller, bridge, "setObservedGamesCallback", (self, args, original) => original.call(self, [], args[1], args[2]));
        Patcher.instead(caller, bridge, "setCandidateGamesCallback", () => {});
        try { bridge.clearCandidateGamesCallback?.(); } catch {}
        try { bridge.setObservedGamesCallback([], () => {}); } catch {}

        // if a game was already detected it sticks around, so hide it from the store
        // and tell the activity store to rebuild ("Playing ..." goes away)
        const games = this.runningGameStore = Webpack.getStore("RunningGameStore");
        if (!games) return;
        const wasRunning = games.getRunningGames?.() ?? [];
        for (const key of ["getRunningGames", "getVisibleRunningGames", "getCandidateGames"]) {
          if (typeof games[key] === "function") Patcher.instead(caller, games, key, () => []);
        }
        if (typeof games.getVisibleGame === "function") Patcher.instead(caller, games, "getVisibleGame", () => null);
        this.dispatcher?.dispatch({ type: "RUNNING_GAMES_CHANGE", games: [], added: [], removed: [...wasRunning] });
      },
      stop(caller) {
        Patcher.unpatchAll(caller);
        const games = this.runningGameStore;
        if (games) this.dispatcher?.dispatch({ type: "RUNNING_GAMES_CHANGE", games: games.getRunningGames(), added: [], removed: [] });
        // the native scan only comes back after a restart
      },
    },

    stillAvatars: {
      start(caller) {
        const icons = Webpack.getByKeys("getUserAvatarURL", "getGuildIconURL");
        if (!icons) throw new Error("icon utils not found");
        // these take canAnimate as the 2nd argument...
        for (const key of ["getUserAvatarURL", "getUserAvatarSource", "getGuildMemberAvatarURL", "getGuildBannerURL"]) {
          if (typeof icons[key] === "function") Patcher.before(caller, icons, key, (_, args) => { args[1] = false; });
        }
        // ...and these inside an options object
        for (const key of ["getGuildMemberAvatarURLSimple", "getGuildIconURL", "getGuildIconSource", "getUserBannerURL", "getGuildMemberBannerURL"]) {
          if (typeof icons[key] !== "function") continue;
          Patcher.before(caller, icons, key, (_, args) => {
            if (args[0] && typeof args[0] === "object") args[0] = { ...args[0], canAnimate: false };
          });
        }
        // discord returns null itself when someone has no decoration, so this is safe
        if (typeof icons.getAvatarDecorationURL === "function") Patcher.instead(caller, icons, "getAvatarDecorationURL", () => null);
      },
      stop(caller) { Patcher.unpatchAll(caller); },
    },

    hideCollectibles: {
      start(caller) { DOM.addStyle(caller, HIDE_COLLECTIBLES_CSS); },
      stop(caller) { DOM.removeStyle(caller); },
    },

    // local override (same thing game mode uses), the user's real setting stays as it is
    stillEmojis: {
      start() {
        this.dispatcher?.dispatch({ type: "USER_SETTINGS_OVERRIDE_APPLY", settings: { animateEmoji: { value: false, reasonKey: "REDUCED_MOTION" } } });
      },
      stop() {
        const current = Webpack.getStore("UserSettingsOverridesStore")?.getOverride?.("animateEmoji");
        if (current?.reasonKey === "REDUCED_MOTION" && current.value === false) {
          this.dispatcher?.dispatch({ type: "USER_SETTINGS_OVERRIDE_CLEAR", settings: ["animateEmoji"] });
        }
      },
    },

    noTracking: {
      start(caller) {
        // sentry has its own "enabled" option, so just flip it
        const sentry = window.DiscordSentry?.getClient?.()?.getOptions?.();
        if (sentry && sentry.enabled !== false) { this.sentryOptions = sentry; sentry.enabled = false; }

        const http = Webpack.getModule(m => m && typeof m === "object" && ["get", "post", "put", "patch", "del"].every(k => typeof m[k] === "function"), { searchExports: true });
        if (!http) throw new Error("http module not found");
        Patcher.instead(caller, http, "post", (self, args, original) => {
          const url = typeof args[0] === "string" ? args[0] : args[0]?.url;
          const path = typeof url === "string" ? url.replace(/^https?:\/\/[^/]+/, "").replace(/^\/api\/v\d+/, "") : "";
          if (TRACKING_PATH.test(path)) return Promise.resolve({ ok: true, status: 204, body: null, headers: {} }); // pretend it went through
          return original.apply(self, args);
        });
      },
      stop(caller) {
        Patcher.unpatchAll(caller);
        if (this.sentryOptions) { this.sentryOptions.enabled = true; this.sentryOptions = null; }
      },
    },

    memoryTrim: {
      start() {
        const purge = window.DiscordNative?.processUtils?.purgeMemory;
        if (typeof purge !== "function") throw new Error("purgeMemory not available");
        let awaySince = null, lastTrim = 0;
        this.trimTimer = setInterval(() => {
          const away = document.visibilityState === "hidden" || !document.hasFocus();
          if (!away) { awaySince = null; return; }
          const now = Date.now();
          awaySince ??= now;
          if (now - awaySince >= TRIM_AFTER && now - lastTrim >= TRIM_EVERY) {
            lastTrim = now;
            Promise.resolve(purge()).catch(() => {});
          }
        }, 30 * 1000);
      },
      stop() { clearInterval(this.trimTimer); },
    },

    // the voice engine sends its list of connection stats through the whole app once a second.
    // without a call that list is empty, so drop those (the first empty one after a call still
    // goes through, in case something wants to know it ended)
    noIdleVoiceStats: {
      start(caller) {
        const engine = Webpack.getStore("MediaEngineStore")?.getMediaEngine?.();
        if (typeof engine?.emit !== "function") throw new Error("voice engine not found");
        let wasEmpty = false;
        Patcher.instead(caller, engine, "emit", (self, args, original) => {
          if (args[0] === "connection-stats") {
            const empty = !args[1]?.length;
            if (empty && wasEmpty) return false;
            wasEmpty = empty;
          }
          return original.apply(self, args);
        });
      },
      stop(caller) { Patcher.unpatchAll(caller); },
    },

    lightTyping: experiment("2026-07-typing-users-css-dots"),
    lazyImages: experiment("2026-02-lazy-load-all-images"),
    lazyTooltips: experiment("2026-10-guild-tooltip-lazy-content"),
    fasterStart: experiment("2026-04-desktop-tti-v8-cache", "2026-09-desktop-tti-shader-cache"),

    // The player runs handleUIUpdate on every frame while playing: it starts a new spring
    // animation for the bar, updates the time and hides the controls when the mouse is idle.
    // Same thing here, just less often and without the spring. Players that are already on
    // screen keep the old one until they load again.
    calmPlayer: {
      start(caller) {
        const isPlayer = v => typeof v === "function" && !!v.prototype?.updateControlsVisibility && !!v.prototype.updateValue && !!v.prototype.updateTime;
        const mod = Webpack.getModule(m => m && typeof m === "object" && Object.values(m).some(isPlayer), { defaultExport: false });
        const Player = mod && Object.values(mod).find(isPlayer);
        if (!Player) throw new Error("video player not found");
        Patcher.before(caller, Player.prototype, "componentDidMount", player => {
          const original = player.handleUIUpdate;
          if (typeof original !== "function") return;
          let timer;
          const update = () => {
            clearTimeout(timer);
            if (!this.running.has("calmPlayer")) return original(); // switched off in the meantime
            const media = player.mediaRef?.current;
            if (!media || player._unmounted) return;
            // also once right after pausing, so the bar stops in the right spot
            if (media.duration > 0) player.updateValue(media.currentTime / media.duration, false);
            if (!player.state.playing) return;
            player.updateTime(media.currentTime, media.duration);
            player.updateControlsVisibility();
            const wait = Math.min(100, Math.max(33, media.duration * 5 || 0));
            timer = setTimeout(() => requestAnimationFrame(update), wait); // the frame part pauses it while hidden
          };
          player.handleUIUpdate = update;
        });
      },
      stop(caller) { Patcher.unpatchAll(caller); },
    },

    // every chat box type has a config saying which buttons it gets
    noGiftButton: {
      start() {
        const isTable = v => v?.NORMAL && typeof v.NORMAL === "object" && "uploadLongMessages" in v.NORMAL;
        const mod = Webpack.getModule(m => m && typeof m === "object" && Object.values(m).some(isTable));
        const table = mod && Object.values(mod).find(isTable);
        if (!table) throw new Error("chat box configs not found");
        this.giftConfigs = [];
        for (const cfg of Object.values(table)) {
          if (!cfg || typeof cfg !== "object") continue;
          const key = Object.keys(cfg).find(k => /^gift/i.test(k) && cfg[k]?.button);
          if (!key) continue;
          this.giftConfigs.push([cfg, key, cfg[key]]);
          cfg[key] = { ...cfg[key], button: null }; // has to be null, discord only checks "!= null"
        }
        if (!this.giftConfigs.length) throw new Error("gift button setting not found");
      },
      stop() {
        for (const [cfg, key, old] of this.giftConfigs ?? []) cfg[key] = old;
        this.giftConfigs = null;
      },
    },

    // Discord subscribes to the visible part of the member list and the server keeps
    // streaming every status/activity change. We let each subscription through, wait for the
    // first snapshot (SYNC) and then unsubscribe again. The server replies to that with an
    // INVALIDATE that would blank the list, so we eat that one.
    memberListOnDemand: {
      start(caller) {
        const socket = Webpack.getStore("GatewayConnectionStore")?.getSocket?.();
        if (!socket?.updateGuildSubscriptions) throw new Error("gateway socket not found");
        const ml = this.ml = {
          caller, socket,
          send: subs => Object.getPrototypeOf(socket).updateGuildSubscriptions.call(socket, subs), // unpatched
          lastChannels: {}, awaiting: new Set(), paused: new Set(), expectInvalidate: new Set(), timers: {},
          guilds: Webpack.getStore("SelectedGuildStore"), channels: Webpack.getStore("SelectedChannelStore"),
        };

        Patcher.instead(caller, socket, "updateGuildSubscriptions", (self, args, original) => {
          for (const [g, s] of Object.entries(args[0] ?? {})) {
            if (s?.channels && Object.keys(s.channels).length) {
              ml.lastChannels[g] = { ...s.channels };
              ml.awaiting.add(g);
              ml.paused.delete(g);
            }
          }
          return original.apply(self, args);
        });

        ml.onUpdate = e => {
          const g = e.guildId;
          if (!ml.awaiting.has(g) || !e.ops?.some(o => o.op === "SYNC")) return;
          clearTimeout(ml.timers[g]);
          ml.timers[g] = setTimeout(() => this.pauseMemberList(g), 400); // small delay in case more ranges come in
        };
        ml.onSelect = () => setTimeout(() => this.ensureRefreshButton(), 300);
        ml.interceptor = e => {
          if (e.type !== "GUILD_MEMBER_LIST_UPDATE") return false;
          if (!ml.paused.has(e.guildId) && !ml.expectInvalidate.has(e.guildId)) return false;
          // a server can have several member lists and each one gets its own INVALIDATE
          return !!e.ops?.length && e.ops.every(o => o.op === "INVALIDATE"); // true = discord drops the action
        };
        this.dispatcher.subscribe("GUILD_MEMBER_LIST_UPDATE", ml.onUpdate);
        this.dispatcher.subscribe("CHANNEL_SELECT", ml.onSelect);
        this.dispatcher.addInterceptor(ml.interceptor);
        DOM.addStyle(caller, MEMBER_LIST_CSS);

        const current = ml.guilds?.getGuildId?.();
        if (current) this.pauseMemberList(current);
        this.ensureRefreshButton();
      },
      stop(caller) {
        const ml = this.ml;
        if (!ml) return;
        this.dispatcher.unsubscribe("GUILD_MEMBER_LIST_UPDATE", ml.onUpdate);
        this.dispatcher.unsubscribe("CHANNEL_SELECT", ml.onSelect);
        // there's no removeInterceptor, so take it out of the array ourselves
        const list = this.dispatcher._interceptors;
        if (Array.isArray(list) && list.includes(ml.interceptor)) list.splice(list.indexOf(ml.interceptor), 1);
        Object.values(ml.timers).forEach(clearTimeout);
        Patcher.unpatchAll(caller);
        // go back to live updates
        for (const g of ml.paused) {
          const channels = ml.lastChannels[g] ?? this.currentRanges(g);
          if (channels) ml.send({ [g]: { channels } });
        }
        document.querySelectorAll(".pb-ml-refresh").forEach(b => b.remove());
        DOM.removeStyle(caller);
        this.ml = null;
      },
    },
  };

  // fallback when we never saw discord's own subscription for this server
  currentRanges(guildId) {
    const channelId = this.ml?.channels?.getChannelId?.();
    return this.ml?.guilds?.getGuildId?.() === guildId && channelId ? { [channelId]: [[0, 99]] } : null;
  }

  pauseMemberList(guildId) {
    const ml = this.ml;
    if (!ml) return;
    ml.awaiting.delete(guildId);
    ml.expectInvalidate.add(guildId);
    setTimeout(() => ml.expectInvalidate.delete(guildId), 5000);
    ml.send({ [guildId]: { channels: {} } });
    ml.paused.add(guildId);
    document.querySelector(".pb-ml-refresh")?.classList.remove("pb-spin");
    this.ensureRefreshButton();
  }

  refreshMemberList() {
    const ml = this.ml;
    const guildId = ml?.guilds?.getGuildId?.();
    if (!guildId) return;
    // only the channel that's open, not every channel visited on this server
    const channelId = ml.channels?.getChannelId?.();
    const ranges = ml.lastChannels[guildId]?.[channelId];
    const channels = ranges?.length ? { [channelId]: ranges } : this.currentRanges(guildId);
    if (!channels) return;
    document.querySelector(".pb-ml-refresh")?.classList.add("pb-spin");
    ml.awaiting.add(guildId);
    ml.send({ [guildId]: { channels } });
    // give up if the server doesn't answer, otherwise it spins forever
    clearTimeout(ml.timers.refresh);
    ml.timers.refresh = setTimeout(() => { if (ml.awaiting.has(guildId)) this.pauseMemberList(guildId); }, 5000);
  }

  ensureRefreshButton() {
    if (!this.ml) return;
    const aside = document.querySelector('aside[class*="membersWrap"]');
    if (!aside || aside.querySelector(".pb-ml-refresh")) return;
    if (getComputedStyle(aside).position === "static") aside.style.position = "relative";
    const button = document.createElement("button");
    button.className = "pb-ml-refresh";
    button.title = "Refresh member list";
    button.setAttribute("aria-label", "Refresh member list");
    button.innerHTML = REFRESH_ICON;
    button.addEventListener("click", () => this.refreshMemberList());
    aside.append(button);
  }
};
