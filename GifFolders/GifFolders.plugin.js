/**
 * @name GifFolders
 * @description Put your favorite GIFs in folders, right in Discord's GIF tab. Uses Discord's own (unreleased) GIF categories, so the folders are saved to your account and sync between devices. You can also give GIFs names or tags and search for those.
 * @version 1.11.0
 * @author Tomi
 */

// Discord already has GIF folders ("categories"), they're just hidden behind an experiment
// (2026-10-favorite-gif-categories). This turns them on, swaps the trending stuff on the GIF
// tab's front page for a "Categories" tile, and adds "Add to category" to right-click menus.

const { Webpack, Patcher, UI, Logger, React, Data } = BdApi;
const fs = require("fs");
const path = require("path");

const GATE_SOURCE = /name:"[^"]*favorite-gif-categor[^"]*"/;
const FAVORITES = "Favorites";            // what discord calls the favorites view
const CATEGORIES_VIEW = "GifFoldersCategories";
const CATEGORIES_LABEL = "Categories";
const BACKUP_NAME = /^gif-tags-[\d-]+\.json$/;
const KEEP_BACKUPS = 10;
const WORDS_FILE = "GifFolders.words.json"; // sits next to the plugin, only read when there's a new favorite

module.exports = class GifFolders {
  constructor(meta) {
    this.meta = meta;
    this.abort = null;
    this.pickerPatched = false;
    this.tileCache = { gifs: null, output: null };
    this.favCache = new WeakMap();
    this.gifMenuSafe = false;
    this.tags = {};
    this.missing = new Set();
  }

  start() {
    this.tags = Data.load(this.meta.name, "tags") ?? {};
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const fail = what => err => {
      if (!signal.aborted) this.broke(what, err);
    };
    // these are part of discord from the start, so after a minute they should all be there
    this.missing = new Set(["Folders", "The Categories tile", "Searching your tags"]);
    this.missingTimer = setTimeout(() => this.missing.forEach(what => this.broke(what)), 60 * 1000);

    Webpack.waitForModule(Webpack.Filters.bySource(GATE_SOURCE), { signal })
      .then(gate => this.patchGate(gate)).catch(fail("Folders"));

    this.protoStore = Webpack.getStore("UserSettingsProtoStore");
    const viewStore = Webpack.getStore("GIFPickerViewStore");
    if (viewStore) this.patchFrontPage(viewStore);
    else this.broke("The Categories tile", "GIFPickerViewStore not found");

    Webpack.waitForModule(Webpack.Filters.bySource("favoriteCategoryId", "renderHeaderContent"), { signal })
      .then(mod => this.patchPickerWrapper(mod)).catch(fail("The Categories tile"));

    Webpack.waitForModule(Webpack.Filters.bySource('"GIFPickerContextMenu"', "gif-picker-copy-link"), { signal, defaultExport: false })
      .then(mod => this.patchGifMenu(mod)).catch(fail("The right-click menu on GIFs"));

    Webpack.waitForModule(Webpack.Filters.bySource("favorite-gif-new-category"), { signal, defaultExport: false })
      .then(mod => this.patchFavoriteItem(mod)).catch(fail("The right-click menu on GIFs"));

    Webpack.waitForModule(Webpack.Filters.bySource('replace(/[-_ ]/g,"")', "giphy"), { signal, defaultExport: false })
      .then(mod => this.patchSearch(mod)).catch(fail("Searching your tags"));

    this.unpatchChatMenu = BdApi.ContextMenu.patch("message", (tree, props) => this.onMessageMenu(tree, props));
    this.backupSoon();
    this.watchFavorites();
  }

  stop() {
    for (const timer of [this.backupTimer, this.newTimer, this.missingTimer, this.menuTimer, this.brokenTimer]) clearTimeout(timer);
    this.hideBroken?.();
    if (this.onSettingsChange) this.protoStore.removeChangeListener(this.onSettingsChange);
    this.onSettingsChange = null;
    this.abort?.abort();
    this.abort = null;
    this.pickerPatched = false;
    this.gifMenuSafe = false;
    this.unpatchChatMenu?.();
    this.unpatchChatMenu = null;
    Patcher.unpatchAll(this.meta.name);
  }

  // the experiment has two checks: j() is a react hook, q() a normal function
  patchGate(gate) {
    this.missing.delete("Folders");
    if (typeof gate?.j !== "function" || typeof gate?.q !== "function") return this.broke("Folders", "the switch changed shape");
    // still call the original hook so react's hook order doesn't break.
    // the GIF picker right-click menu stays stock until patchGifMenu has run (see below)
    const enabled = location => location !== "GIFPickerContextMenu" || this.gifMenuSafe;
    Patcher.instead(this.meta.name, gate, "j", (_, args, original) => {
      const stock = original(...args);
      return enabled(args[0]) ? true : stock;
    });
    Patcher.instead(this.meta.name, gate, "q", (_, args, original) => enabled(args[0]) ? true : original(...args));
  }

  // Workaround for a BetterDiscord bug that crashed Discord when right-clicking a GIF in the
  // picker. BD's context menu patcher looks for the element with a navId by following
  // props.children, and discord's GIF menu passes the "Add to category" item as children
  // of a wrapper, so BD wraps that item and discord's Menu throws ("Menu API only allows
  // Items..."). Putting the navId on the top element makes BD stop there.
  //
  // The folder items only get turned on (gifMenuSafe) from inside this patch, so if discord
  // ever renders the menu without it, you just get the normal menu instead of a crash.

  patchGifMenu(mod) {
    this.menuFound = true;
    if (typeof mod?.default !== "function") return this.broke("The right-click menu on GIFs", "the menu changed shape");
    Patcher.after(this.meta.name, mod, "default", (_, __, element) => {
      if (!React.isValidElement(element)) return element;
      this.gifMenuSafe = true;
      if (element.props?.navId != null) return element;
      return React.cloneElement(element, { navId: "gif-picker" });
    });
  }

  // Right-click on a GIF in chat. Discord only adds its own favorite item for GIFs it
  // recognizes (tenor/klipy/giphy and uploads) and sticks it at the very bottom of the menu.
  // GIFs posted as plain .gif links get nothing. So: move discord's item to the top and call
  // it "Add to category", or build our own if discord didn't add one.

  onMessageMenu(tree, props) {
    const menu = tree?.props?.navId ? tree : tree?.props?.children?.props?.navId ? tree.props.children : null;
    const groups = menu?.props?.children;
    if (!Array.isArray(groups)) return;

    const isGifItem = el => el?.props?.id === "favorite-gif" || el?.props?.id === "favorite-gif-add-to-category";
    const native = takeFromTree(groups, isGifItem);
    let items = [];
    if (native) {
      items = [
        native.props.id === "favorite-gif" ? React.cloneElement(native, { label: "Add to category" }) : native,
        takeFromTree(groups, el => el?.props?.id === "gif-folders-name"),
      ];
    } else {
      try { items = this.buildGifItems(props); }
      catch (err) { Logger.error(this.meta.name, "Couldn't build the GIF menu items", err); }
    }
    items = items.filter(Boolean);
    if (!items.length) return;

    const first = groups.find(g => g != null && g !== false);
    const firstKids = [].concat(first?.props?.children ?? []);
    const quickReactsFirst = firstKids.some(k => String(k?.props?.id ?? "").startsWith("quickreact-"));
    const at = quickReactsFirst ? groups.indexOf(first) + 1 : 0;
    groups.splice(at, 0, React.createElement(BdApi.ContextMenu.Group, { key: "gif-folders-category" }, ...items));
  }

  // discord's own favorite functions. names are minified so we find them by their code:
  //   add(gif, categoryId?)        favorite a GIF, optionally straight into a category
  //   toggle(key, categoryId, on)  add/remove a favorited GIF to/from a category
  //   normalize(url)               the key discord saves a GIF under
  getFavActions() {
    if (this.favActions) return this.favActions;
    const fnIn = (m, re) => m && typeof m === "object" ? Object.values(m).find(v => typeof v === "function" && re.test(String(v))) : null;
    const ADD = /updateAsync\("favoriteGifs",(\w+)=>\w+\(\1,\w+,\w+\)/;
    const TOGGLE = /updateAsync\("favoriteGifs",(\w+)=>\w+\.\w+\(\1,\w+,\w+,\w+\)/;
    const owners = Webpack.getModule(m => !!fnIn(m, ADD) && !!fnIn(m, /toURLSafe/));
    const cats = Webpack.getModule(m => !!fnIn(m, TOGGLE));
    const add = fnIn(owners, ADD), toggle = fnIn(cats, TOGGLE), normalize = fnIn(owners, /toURLSafe/);
    if (!add || !toggle) return null;
    return (this.favActions = { add, toggle, normalize });
  }

  getNewCategoryOpener() {
    // only cache it if we found it, the module might not be loaded yet the first time
    if (!this.newCategoryOpener) this.newCategoryOpener = this.findNewCategoryOpener(this.findSource("favorite-gif-new-category"));
    return this.newCategoryOpener;
  }

  // the key a GIF is saved under in your favorites, null if it isn't one
  keyOf(url) {
    const gifs = this.getFavoriteGifs();
    return [url, safeCall(this.getFavActions()?.normalize, url)].find(k => k && gifs[k]) ?? null;
  }

  buildGifItems(props) {
    const fav = this.getFavActions();
    if (!fav || !props?.message) return [];
    const fg = this.protoStore?.frecencyWithoutFetchingLatest?.favoriteGifs;
    const gifs = fg?.gifs ?? {};
    const keyOf = url => this.keyOf(url);

    const gif = pickClickedGif(gifCandidates(props.message, url => keyOf(url) != null), collectTargetUrls(props.target));
    if (!gif) return [];
    const key = keyOf(gif.url);
    const asFavorite = { url: gif.url, src: gif.src, width: gif.width, height: gif.height, format: gif.format };
    const categories = [...(fg?.categories ?? [])].sort((a, b) => a.order - b.order);
    const { Item, CheckboxItem, Group } = BdApi.ContextMenu;
    const h = React.createElement;

    const opener = this.getNewCategoryOpener();
    const newCategory = opener ? h(Group, { key: "new" },
      h(Item, { id: "gif-folders-new-category-chat", label: "New category…", action: () => opener(key ? { gifKey: key } : { gif: asFavorite }) })) : null;

    let groups;
    if (key) {
      const inCats = gifs[key].categoryIds ?? [];
      groups = [
        categories.length ? h(Group, { key: "cats" }, categories.map(c => h(CheckboxItem, {
          key: c.id, id: `gif-folders-cat-${c.id}`, label: c.name, checked: inCats.includes(c.id),
          action: () => { fav.toggle(key, c.id, !inCats.includes(c.id)); BdApi.ContextMenu.close?.(); },
        }))) : null,
        newCategory,
      ];
    } else {
      groups = [
        h(Group, { key: "uncat" }, h(Item, { id: "gif-folders-uncategorized", label: "Uncategorized", action: () => fav.add(asFavorite) })),
        categories.length ? h(Group, { key: "cats" }, categories.map(c => h(Item, {
          key: c.id, id: `gif-folders-cat-${c.id}`, label: c.name, action: () => fav.add(asFavorite, c.id),
        }))) : null,
        newCategory,
      ];
    }
    return [h(Item, { id: "gif-folders-add-to-category", label: "Add to category" }, groups), key ? this.nameItem(key) : null];
  }

  // ---- names / tags ----
  // discord has nowhere to store these, so they're in the plugin's own settings file

  nameItem(key) {
    return React.createElement(BdApi.ContextMenu.Item, {
      id: "gif-folders-name",
      label: this.tags[key] ? "Edit name / tags" : "Add name / tags",
      action: () => this.openNameDialog(key),
    });
  }

  openNameDialog(key) {
    let text = this.tags[key] ?? "";
    UI.showConfirmationModal("Name / tags", React.createElement(NameInput, { start: text, onChange: v => { text = v; } }), {
      confirmText: "Save",
      cancelText: "Cancel",
      onConfirm: () => this.setTags(key, text),
    });
  }

  setTags(key, text) {
    text = text.trim();
    if (text) this.tags[key] = text;
    else delete this.tags[key];
    Data.save(this.meta.name, "tags", this.tags);
    this.backupSoon();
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

  // ---- new favorites ----
  // When you favorite a GIF this reads the words in its link (".../orange-cat-angry-gif-123"),
  // adds tags and puts it in the folders that fit. Discord numbers favorites in the order you
  // add them, so anything above the last number we saw is new. That also catches the ones you
  // added on your phone.

  watchFavorites() {
    if (!this.protoStore) return;
    let last = null;
    this.onSettingsChange = () => {
      const gifs = this.getFavoriteGifs();
      if (gifs === last) return; // this store updates all the time, mostly not because of favorites
      last = gifs;
      clearTimeout(this.newTimer);
      this.newTimer = setTimeout(() => {
        try { this.checkNewFavorites(); } catch (err) { this.broke("Tagging new favorites", err); }
      }, 3000);
    };
    this.protoStore.addChangeListener(this.onSettingsChange);
    this.onSettingsChange();
  }

  checkNewFavorites() {
    const all = Object.entries(this.getFavoriteGifs());
    if (!all.length) return; // not loaded yet
    const newest = all.reduce((max, [, gif]) => Math.max(max, gif.order), 0);
    const lastSeen = Data.load(this.meta.name, "lastOrder");
    if (newest !== lastSeen) Data.save(this.meta.name, "lastOrder", newest);
    if (lastSeen == null) return; // first run, leave the old favorites alone
    const fresh = all.filter(([, gif]) => gif.order > lastSeen);
    if (!fresh.length || fresh.length > 50) return; // that many at once is probably another account

    const words = this.loadWords();
    if (words) for (const [url, gif] of fresh) this.autoTag(url, gif, words);
  }

  loadWords() {
    const file = path.join(BdApi.Plugins.folder, WORDS_FILE);
    if (!fs.existsSync(file)) return null;
    const words = JSON.parse(fs.readFileSync(file, "utf8"));
    words.known = new Set(words.known);
    return words;
  }

  autoTag(url, gif, words) {
    const found = tagsFromLink(url, words);
    if (!found.length) return;
    const tagIt = this.option("autoTag") && !this.tags[url];
    if (tagIt) this.setTags(url, relatedTags(found, words).join(", "));

    // if you already picked a folder yourself, leave it at that
    let folders = [];
    if (this.option("autoFolders") && !gif.categoryIds?.length) {
      const toggle = this.getFavActions()?.toggle;
      const mine = this.protoStore.frecencyWithoutFetchingLatest?.favoriteGifs?.categories ?? [];
      const wanted = foldersFor(found, words).map(n => n.toLowerCase());
      if (toggle) folders = mine.filter(c => wanted.includes(c.name.toLowerCase())).slice(0, 3);
      for (const folder of folders) toggle(url, folder.id, true);
    }
    if (tagIt || folders.length) {
      UI.showToast(`GIF tagged: ${found.slice(0, 4).join(", ")}` + (folders.length ? ` (in ${folders.map(c => c.name).join(", ")})` : ""), { type: "success" });
    }
  }

  option(id) {
    return Data.load(this.meta.name, id) ?? true;
  }

  // ---- backups ----
  // tags only exist on this pc, so keep copies somewhere else: one file per day, last 10 days

  backupFolder() {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? BdApi.Plugins.folder;
    return Data.load(this.meta.name, "backupFolder") ?? path.join(home, "Documents", "GifFolders backups");
  }

  backupSoon() {
    clearTimeout(this.backupTimer);
    this.backupTimer = setTimeout(() => {
      try { this.backup(); } catch (err) { Logger.error(this.meta.name, "Couldn't back up the tags", err); }
    }, 60 * 1000);
  }

  // returns the file it wrote, or null if the last backup already has everything
  backup() {
    const count = Object.keys(this.tags).length;
    if (!count) return null;
    const folder = this.backupFolder();
    fs.mkdirSync(folder, { recursive: true });
    const read = name => fs.readFileSync(path.join(folder, name + ".json"), "utf8");
    const names = fs.readdirSync(folder).filter(n => BACKUP_NAME.test(n)).map(n => n.slice(0, -5)).sort();
    const text = JSON.stringify({ tags: this.tags }, null, 1);
    if (names.length && read(names.at(-1)) === text) return null;

    const now = new Date(), two = n => String(n).padStart(2, "0");
    let name = `gif-tags-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
    // if lots of tags are suddenly gone, don't write over the good copy from earlier today
    if (names.includes(name) && count < countTags(read(name)) / 2) name += `-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
    const file = path.join(folder, name + ".json");
    fs.writeFileSync(file, text);

    // clean up old ones, but always keep the one with the most tags
    const all = [...new Set([...names, name])].sort();
    const old = all.slice(0, -KEEP_BACKUPS);
    if (old.length) {
      const size = Object.fromEntries(all.map(n => [n, countTags(read(n))]));
      const biggest = all.reduce((a, b) => (size[b] >= size[a] ? b : a));
      for (const n of old) if (n !== biggest) fs.unlinkSync(path.join(folder, n + ".json"));
    }
    return file;
  }

  // tags from the file win, GIFs that aren't in the file keep what they have
  importTags(text) {
    const tags = readTags(text);
    const urls = Object.keys(tags);
    if (!urls.length) return UI.showToast("No GIF tags in that file", { type: "error" });
    const changed = urls.filter(u => this.tags[u] && this.tags[u] !== tags[u]).length;
    const added = urls.filter(u => !this.tags[u]).length;
    if (!changed && !added) return UI.showToast("You already have all of these tags", { type: "info" });
    UI.showConfirmationModal("Import tags", `This adds tags to ${added} GIFs and replaces the tags of ${changed} others. Everything else stays the same.`, {
      confirmText: "Import",
      cancelText: "Cancel",
      onConfirm: () => {
        Object.assign(this.tags, tags);
        Data.save(this.meta.name, "tags", this.tags);
        this.backupSoon();
        UI.showToast(`Imported tags for ${added + changed} GIFs`, { type: "success" });
      },
    });
  }

  getSettingsPanel() {
    const button = (id, name, note, label, run) => ({
      type: "button", id, name, note, children: label,
      onClick: async () => {
        try { await run(); } catch (err) {
          Logger.error(this.meta.name, name, err);
          UI.showToast("That didn't work, check the console (Ctrl+Shift+I)", { type: "error" });
        }
      },
    });
    const json = [{ name: "JSON", extensions: ["json"] }];
    return UI.buildSettingsPanel({
      settings: [
        { type: "switch", id: "autoTag", name: "Tag new favorites", note: "When you favorite a GIF, tags get added from the words in its link. Works for most Tenor and Klipy GIFs, not for uploads called image0.gif.", value: this.option("autoTag") },
        { type: "switch", id: "autoFolders", name: "Put new favorites in folders", note: "Uses the same words to pick up to 3 of your folders. Only if you didn't pick one yourself.", value: this.option("autoFolders") },
        button("backup", "Back up tags", `Happens by itself when tags change. The last ${KEEP_BACKUPS} days are kept in ${this.backupFolder()}`, "Back up now", () => {
          if (!Object.keys(this.tags).length) return UI.showToast("No tags to back up yet", { type: "info" });
          UI.showToast(this.backup() ? "Tags backed up" : "The last backup is already up to date", { type: "success" });
        }),
        button("folder", "Backup folder", "Best on another drive, so it survives a Windows reinstall. Close and open these settings to see the new folder.", "Change", async () => {
          const { canceled, filePaths } = await UI.openDialog({ mode: "open", openDirectory: true, openFile: false, defaultPath: this.backupFolder(), title: "Where should the backups go?" });
          if (canceled || !filePaths?.[0]) return;
          Data.save(this.meta.name, "backupFolder", filePaths[0]);
          this.backup();
          UI.showToast("Backups now go to " + filePaths[0], { type: "success" });
        }),
        button("export", "Export", "Save all your tags to a file you pick.", "Export", async () => {
          const { canceled, filePath } = await UI.openDialog({ mode: "save", defaultPath: "gif-tags.json", filters: json, title: "Export tags" });
          if (canceled || !filePath) return;
          fs.writeFileSync(filePath, JSON.stringify({ tags: this.tags }, null, 1));
          UI.showToast("Tags exported", { type: "success" });
        }),
        button("import", "Import", "Load tags from an export or a backup. It shows what will change before doing anything.", "Import", async () => {
          const { canceled, filePaths } = await UI.openDialog({ mode: "open", openFile: true, defaultPath: this.backupFolder(), filters: json, title: "Import tags" });
          if (canceled || !filePaths?.[0]) return;
          this.importTags(fs.readFileSync(filePaths[0], "utf8"));
        }),
      ],
      onChange: (_, id, value) => Data.save(this.meta.name, id, value),
    });
  }

  // discord's favorites search only looks at the link, so also check our names/tags.
  // all words have to match but the order doesn't matter. only the start of a word counts,
  // otherwise "oso" finds everything tagged "borroso"
  patchSearch(mod) {
    const key = Object.keys(mod ?? {}).find(k => typeof mod[k] === "function");
    this.missing.delete("Searching your tags");
    if (!key) return this.broke("Searching your tags", "the search changed shape");
    const cache = new Map();
    Patcher.instead(this.meta.name, mod, key, (_, args, original) => {
      const [list, query] = args;
      const found = original(...args);
      const words = toWords(query).split(" ").filter(Boolean);
      if (!words.length || !Array.isArray(list)) return found;
      const hits = new Set(found);
      return list.filter(gif => {
        if (hits.has(gif)) return true;
        const tags = this.tags[gif.url];
        if (!tags) return false;
        // this runs on every key press, so only clean up each text once
        let seen = cache.get(gif.url);
        if (seen?.tags !== tags) cache.set(gif.url, seen = { tags, text: toWords(tags + " " + gif.url) });
        return words.every(w => seen.text.includes(" " + w));
      });
    });
  }

  // Discord only shows the categories submenu under "Add to Favorites" once you have at
  // least one category, so with zero there's no way to make one from there. Add a
  // "New category..." that opens discord's own dialog (it creates it and favorites the GIF).

  patchFavoriteItem(mod) {
    const key = Object.keys(mod).find(k => typeof mod[k] === "function");
    if (!key) return this.broke("The right-click menu on GIFs", "the favorite item changed shape");
    const opener = this.getNewCategoryOpener();
    if (!opener) Logger.warn(this.meta.name, "Couldn't set up 'New category…' for GIFs without categories");
    const { Group, Item } = BdApi.ContextMenu;
    Patcher.after(this.meta.name, mod, key, (_, [gif], element) => {
      if (gif == null || !React.isValidElement(element)) return element;
      const saved = this.keyOf(gif.url);
      if (saved) return React.createElement(React.Fragment, null, element, this.nameItem(saved));
      if (!opener || element.props?.id !== "favorite-gif" || element.props.children != null) return element;
      return React.cloneElement(element, {},
        React.createElement(Group, null,
          React.createElement(Item, { id: "gif-folders-new-category", label: "New category…", action: () => opener({ gif }) })));
    });
  }

  findSource(needle) {
    const factories = Webpack.modules;
    const id = Object.keys(factories).find(k => String(factories[k]).includes(needle));
    return id ? String(factories[id]) : "";
  }

  // discord opens that dialog lazily (load chunk, then render the modal). The function isn't
  // exported, so we pull openModalLazy, the chunk id and the modal id out of the source.
  findNewCategoryOpener(src) {
    try {
      src = String(src ?? "");
      const m = src.match(/\(0,(\w+)\.(\w+)\)\(async\(\)=>\{let\{default:\w+\}=await \w+\.e\((\d+)\)\.then\(\w+\.bind\(\w+,(\d+)\)\)/);
      if (!m) return null;
      const [, v, exportKey, chunk, modalId] = m;
      const modalsId = src.match(new RegExp(`[,;\\s]${v}=\\w+\\((\\d+)\\)`))?.[1];
      const modals = modalsId && Webpack.getById?.(modalsId);
      const openModalLazy = modals?.[exportKey];
      if (typeof openModalLazy !== "function" || typeof BdApi.Utils.loadEntry !== "function") return null;
      const entry = `Promise.all([n.e("${chunk}")]).then(n.bind(n,${modalId}))`;
      // pass { gif } for a GIF that isn't a favorite yet, { gifKey } for one that is
      return extra => openModalLazy(async () => {
        const [modal] = await BdApi.Utils.loadEntry(entry);
        const Dialog = modal?.default;
        return props => React.createElement(Dialog, { ...props, ...extra });
      });
    } catch (err) {
      Logger.warn(this.meta.name, "Couldn't find Discord's New category dialog", err);
      return null;
    }
  }

  // ---- GIF tab front page ----

  getFavoriteGifs() {
    return this.protoStore?.frecencyWithoutFetchingLatest?.favoriteGifs?.gifs ?? {};
  }

  // picture for the Categories tile: newest GIF that's in a folder, otherwise newest favorite
  pickThumbnail(gifs) {
    let best = null, bestFiled = null;
    for (const gif of Object.values(gifs)) {
      if (!best || gif.order > best.order) best = gif;
      if (gif.categoryIds?.length && (!bestFiled || gif.order > bestFiled.order)) bestFiled = gif;
    }
    return bestFiled ?? best;
  }

  patchFrontPage(viewStore) {
    // the front page is the Favorites tile + this list (Trending GIFs, hello, lol...).
    // we replace the whole list with one Categories tile. bonus: since it's never empty,
    // discord doesn't bother fetching trending GIFs anymore
    Patcher.after(this.meta.name, viewStore, "getTrendingCategories", () => {
      const gifs = this.getFavoriteGifs();
      // return the same array if nothing changed, otherwise react re-renders for no reason
      if (this.tileCache.gifs === gifs && this.tileCache.output) return this.tileCache.output;

      const thumb = this.pickThumbnail(gifs);
      const output = [{
        type: CATEGORIES_VIEW,
        name: CATEGORIES_LABEL,
        src: thumb?.src ?? "",
        format: thumb?.format ?? 1,
      }];
      this.tileCache = { gifs, output };
      return output;
    });
  }

  // ---- Categories page ----

  patchPickerWrapper(mod) {
    // the picker class isn't exported, but this wrapper renders it, so grab it from there
    const key = Object.keys(mod).find(k => typeof mod[k] === "function");
    this.missing.delete("The Categories tile");
    if (!key) return this.broke("The Categories tile", "the picker changed shape");
    Patcher.after(this.meta.name, mod, key, (_, __, element) => {
      const Picker = element?.type;
      if (!this.pickerPatched && Picker?.prototype?.renderContent && Picker.prototype.renderHeaderContent) {
        this.pickerPatched = true;
        this.patchPickerClass(Picker);
        // the menu's code gets loaded together with the picker, so now it should show up too
        this.menuTimer = setTimeout(() => { if (!this.menuFound) this.broke("The right-click menu on GIFs"); }, 60 * 1000);
        setTimeout(() => this.preloadGifMenu(), 0);
      }
    });
  }

  // load the GIF right-click menu as soon as the picker opens, so the menu fix is already
  // there on the first right-click. loadEntry only understands quoted chunk ids, hence the replace
  preloadGifMenu() {
    try {
      if (typeof BdApi.Utils.loadEntry !== "function") return;
      const importer = Webpack.getModule(Webpack.Filters.bySource('"GIFPickerContextMenu"', "categoryTiles"), { raw: true });
      const src = importer && String(Webpack.modules[importer.id] ?? "");
      const at = src ? src.indexOf('"GIFPickerContextMenu"') : -1;
      if (at < 0) return;
      const entry = src.slice(at).match(/Promise\.all\(\[[^\]]*\]\)\.then\(\w\.bind\(\w,\d+\)\)/)?.[0];
      if (!entry) return;
      Promise.resolve(BdApi.Utils.loadEntry(entry.replace(/\.e\((\d+)\)/g, '.e("$1")')))
        .catch(err => Logger.warn(this.meta.name, "Preloading the GIF menu failed", err));
    } catch (err) {
      Logger.warn(this.meta.name, "Preloading the GIF menu failed", err);
    }
  }

  // favorites that are in at least one folder (cached per favorites array)
  filedFavorites(favorites) {
    const gifs = this.getFavoriteGifs();
    const hit = this.favCache.get(favorites);
    if (hit && hit.gifs === gifs) return hit.result;
    const result = favorites.filter(f => gifs[f.url]?.categoryIds?.length > 0);
    this.favCache.set(favorites, { gifs, result });
    return result;
  }

  // the normal GIF grid discord uses when there are no categories
  getResultsList() {
    if (this.resultsList) return this.resultsList;
    const mod = Webpack.getModule(Webpack.Filters.bySource('kind:"tiles"', "categoryTiles"), { defaultExport: false });
    this.resultsList = mod && Object.values(mod).find(v => typeof v === "function" && !v.prototype?.render && v.length === 1 && /\.\.\.\w+,\.\.\.\w+\}/.test(String(v)));
    return this.resultsList;
  }

  // Favorites page: just all your favorites, no category tiles and no "Manage categories"
  // link (those are on the Categories page)
  plainFavorites(tree) {
    const List = this.getResultsList();
    if (!List) return;
    replaceInTree(tree,
      el => el?.props && "onSelectCategory" in el.props && Array.isArray(el.props.favorites) && el.props.categoryId == null && !String(el.props.query ?? "").trim(),
      el => {
        const { favorites, categoryId, onSelectCategory, ...rest } = el.props;
        return React.createElement(List, { ...rest, data: favorites });
      });
    replaceInTree(tree, el => typeof el?.type === "function" && el.type.length === 0 && String(el.type).includes('"GIFPicker"'), () => null);
  }

  patchPickerClass(Picker) {
    const plugin = this;
    Patcher.instead(this.meta.name, Picker.prototype, "render", (picker, args, original) => {
      if (picker.state?.resultType === FAVORITES) {
        const tree = original.apply(picker, args);
        try { plugin.plainFavorites(tree); } catch (err) { Logger.error(plugin.meta.name, "Couldn't simplify Favorites", err); }
        return tree;
      }
      if (picker.state?.resultType !== CATEGORIES_VIEW) return original.apply(picker, args);

      // render it as if it was the Favorites page...
      const realState = picker.state;
      picker.state = { ...realState, resultType: FAVORITES };
      let tree;
      try {
        tree = original.apply(picker, args);
      } finally {
        picker.state = realState;
      }

      // ...then change the title and only pass the GIFs that are in a folder
      const folderOpen = picker.getOpenFavoriteCategory?.() != null;
      const hasFolders = (picker.props.favoriteCategories?.length ?? 0) > 0;

      if (!folderOpen) {
        replaceInTree(tree,
          el => el?.props?.variant === "heading-sm/semibold" && el.props.lineClamp === 1,
          el => React.cloneElement(el, {}, CATEGORIES_LABEL));
      }
      replaceInTree(tree,
        el => el?.props && "onSelectCategory" in el.props && Array.isArray(el.props.favorites),
        el => (!hasFolders && !folderOpen)
          ? React.createElement(EmptyCategories)
          : React.cloneElement(el, { favorites: plugin.filedFavorites(el.props.favorites) }));
      return tree;
    });
  }
};

function EmptyCategories() {
  return React.createElement("div", {
    style: { padding: "40px 24px", textAlign: "center", color: "var(--text-muted)", fontSize: "14px", lineHeight: "20px" },
  },
    React.createElement("div", { style: { fontWeight: 600, color: "var(--header-primary)", marginBottom: "6px" } }, "No categories yet"),
    "Click \"Manage categories\" above to make one, then right-click any GIF and pick \"Add to category\".");
}

// text box for the name dialog, a GIF can have a lot of tags
function NameInput({ start, onChange }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    // BD focuses the Save button when the dialog opens, so do this a bit later
    const timer = setTimeout(() => {
      const box = ref.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
      box.scrollTop = box.scrollHeight;
    }, 50);
    return () => clearTimeout(timer);
  }, []);
  return React.createElement("div", null,
    React.createElement("div", { style: { color: "var(--text-muted)", fontSize: "14px", marginBottom: "8px" } }, "Type anything you want to find this GIF by. Leave it empty to remove it."),
    React.createElement("textarea", {
      ref, rows: 6, defaultValue: start, placeholder: "cat, happy, monday",
      onChange: e => onChange(e.target.value),
      onKeyDown: e => {
        e.stopPropagation();
        if (e.key !== "Enter" || e.shiftKey) return;
        e.preventDefault();
        e.currentTarget.closest('[role="dialog"]')?.querySelector('button[type="submit"]')?.click();
      },
      style: {
        width: "100%", boxSizing: "border-box", padding: "10px", borderRadius: "8px", fontSize: "16px",
        fontFamily: "inherit", lineHeight: "20px", resize: "vertical",
        border: "1px solid var(--border-subtle, #4e5058)", background: "var(--input-background, #1e1f22)", color: "var(--text-default, #dbdee1)",
      },
    }));
}

// "tenor.com/view/angry-orange-cat-gif-123" -> ["angry", "orange cat", "cat"]
function tagsFromLink(url, { known, same }) {
  let last = "";
  try { last = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? ""); } catch {}
  const list = last.toLowerCase().replace(/\.\w+$/, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const found = new Set();
  for (let i = 0; i < list.length;) {
    let used = 1;
    for (let n = Math.min(4, list.length - i); n > 0; n--) {
      const phrase = list.slice(i, i + n).join(" ");
      const tag = Object.hasOwn(same, phrase) ? same[phrase] : phrase;
      if (!known.has(tag)) continue;
      found.add(tag);
      used = n;
      break;
    }
    i += used;
  }
  if ([...found].some(t => /\b(cat|cats|kittens?)\b/.test(t))) found.add("cat");
  return [...found];
}

// the found tags plus everything the word list has for them. "*cat" also matches "orange cat"
function relatedTags(found, { groups }) {
  const fits = on => found.some(t => (on[0] === "*" ? t.split(" ").includes(on.slice(1)) : t === on));
  return [...new Set([...found, ...groups.filter(g => g.on.some(fits)).flatMap(g => g.add)])];
}

// "cat+cute" means both
function foldersFor(found, { folders, leftovers }) {
  const pick = rules => Object.keys(rules).filter(name => rules[name].some(rule => rule.split("+").every(t => found.includes(t))));
  const names = pick(folders);
  return names.length ? names : pick(leftovers ?? {});
}

// { url: "some tags" } out of a backup/export file, skipping anything that doesn't look right
function readTags(text) {
  let data;
  try { data = JSON.parse(text); } catch { return {}; }
  return Object.fromEntries(Object.entries(data?.tags ?? data ?? {})
    .filter(([url, tags]) => /^https?:\/\//.test(url) && typeof tags === "string" && tags.trim()));
}

function countTags(text) {
  return Object.keys(readTags(text)).length;
}

// lowercase and without accents, so "cafe" finds "café"
function simplify(text) {
  return String(text ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

// just the words with a space before each one, "Don't, café!" -> " dont cafe "
function toWords(text) {
  text = String(text ?? "");
  // plain english text can skip the slow accent/alphabet stuff
  if (/^[\x00-\x7f]*$/.test(text)) return " " + text.toLowerCase().replace(/'/g, "").replace(/[^a-z0-9]+/g, " ");
  return " " + simplify(text).replace(/['’]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ");
}

// ---- figuring out which GIF you right-clicked in chat ----

const GIF_PATH = /\.gif(?:$|[?#])/i;

function safeCall(fn, arg) {
  try { return typeof fn === "function" ? fn(arg) : null; } catch { return null; }
}

// last 2 parts of the path, so a proxied url (images-ext-1.../https/media.discordapp.net/...)
// still matches the original link
function urlTail(url) {
  try {
    const parts = new URL(url, "https://x.invalid").pathname.split("/").filter(Boolean);
    return parts.slice(-2).join("/").toLowerCase();
  } catch {
    return "";
  }
}

// every GIF in a message: gifv embeds (tenor etc), image embeds of a .gif, and uploaded gifs.
// anything that's already a favorite counts too
function gifCandidates(message, isFavorite) {
  const out = [];
  for (const e of message?.embeds ?? []) {
    const media = e.type === "gifv" ? (e.video ?? e.thumbnail ?? e.image) : (e.image ?? e.thumbnail ?? e.video);
    const url = e.url ?? media?.url;
    if (!url) continue;
    const urls = [e.url, e.image?.url, e.image?.proxyURL, e.thumbnail?.url, e.thumbnail?.proxyURL, e.video?.url, e.video?.proxyURL].filter(Boolean);
    if (!(e.type === "gifv" || urls.some(u => GIF_PATH.test(u)) || isFavorite(url))) continue;
    const isVideo = e.type === "gifv" || (media === e.video && e.video != null);
    out.push({ url, src: media?.proxyURL ?? media?.url ?? url, width: media?.width ?? 0, height: media?.height ?? 0, format: isVideo ? 2 : 1, urls });
  }
  for (const a of message?.attachments ?? []) {
    const urls = [a.url, a.proxy_url].filter(Boolean);
    if (!urls.length) continue;
    const gifish = /image\/gif/i.test(a.content_type ?? "") || GIF_PATH.test(a.filename ?? "") || urls.some(u => GIF_PATH.test(u)) || isFavorite(a.url);
    if (!gifish) continue;
    out.push({ url: a.url, src: a.proxy_url ?? a.url, width: a.width ?? 0, height: a.height ?? 0, format: /^video\//i.test(a.content_type ?? "") ? 2 : 1, urls });
  }
  return out;
}

// the GIF that matches what you clicked, or the only GIF in the message
function pickClickedGif(candidates, clickedUrls) {
  const tails = new Set(clickedUrls.map(urlTail).filter(Boolean));
  return candidates.find(c => c.urls.some(u => tails.has(urlTail(u)))) ?? (candidates.length === 1 ? candidates[0] : null);
}

// grab every url around the clicked element. the click usually lands on an overlay on top
// of the img/video, so check the parents and the media next to it too
function collectTargetUrls(target) {
  const urls = new Set();
  const take = el => ["href", "src", "data-safe-src"].forEach(a => { const v = el?.getAttribute?.(a); if (v) urls.add(v); });
  for (let el = target, i = 0; el && i < 10; el = el.parentElement, i++) {
    take(el);
    if (String(el.id ?? "").startsWith("message-accessories-") || String(el.id ?? "").startsWith("chat-messages-")) break;
  }
  const box = target?.closest?.('[class*="imageWrapper"], [class*="mosaicItem"], [class*="embed"]') ?? target?.parentElement;
  box?.querySelectorAll?.("img, video, a[href], [data-safe-src]").forEach(take);
  return [...urls];
}

// finds a menu item (also inside groups), takes it out (leaves null) and returns it
function takeFromTree(list, test, depth = 0) {
  if (!Array.isArray(list) || depth > 6) return null;
  for (let i = 0; i < list.length; i++) {
    const el = list[i];
    if (test(el)) { list[i] = null; return el; }
    const kids = el?.props?.children;
    if (Array.isArray(kids)) {
      const found = takeFromTree(kids, test, depth + 1);
      if (found) return found;
    } else if (kids && typeof kids === "object" && test(kids)) {
      el.props.children = null;
      return kids;
    }
  }
  return null;
}

// replaces the first element in a react tree that matches test()
function replaceInTree(node, test, replace, depth = 0) {
  if (!node || typeof node !== "object" || depth > 30) return false;
  const kids = node.props?.children;
  if (kids == null) return false;
  if (Array.isArray(kids)) {
    for (let i = 0; i < kids.length; i++) {
      if (test(kids[i])) { kids[i] = replace(kids[i]); return true; }
      if (replaceInTree(kids[i], test, replace, depth + 1)) return true;
    }
    return false;
  }
  if (test(kids)) { node.props.children = replace(kids); return true; }
  return replaceInTree(kids, test, replace, depth + 1);
}
