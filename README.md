# BetterDiscord plugins

Five plugins for BetterDiscord. They started out as things I wanted in my own Discord.

| Plugin | What it does |
|---|---|
| [GifFolders](GifFolders) | Folders for your favorite GIFs, plus tags you can search |
| [GifCaptions](GifCaptions) | Put a caption or a speech bubble on a GIF and send it |
| [ImageViewer](ImageViewer) | Zoom and drag images, with file name, resolution and size |
| [SplitMessages](SplitMessages) | Send messages that are too long, split into several |
| [OpTomiZation](OpTomiZation) | 15 small tweaks to make Discord lighter, each with its own switch |

## Installing

1. Get [BetterDiscord](https://betterdiscord.app) if you don't have it.
2. Download the `.plugin.js` file of the plugin you want.
3. In Discord, go to the BetterDiscord settings, open **Plugins** and click the folder button.
4. Put the file in that folder and switch the plugin on.

They don't update by themselves. To update, download the file again and replace the old one.

## The plugins

### GifFolders

Discord already has folders for favorite GIFs, they're just not released yet. This turns them on. They're saved to your account, so they sync between your devices.

- The GIF tab opens with just **Favorites** and **Categories**.
- Right-click a GIF, in chat or in the GIF tab, to put it in a folder or give it tags.
- Searching your favorites also finds your tags.
- Tags only exist on your PC, so they get backed up once a day when something changed. You can also export and import them.
- New favorites can tag themselves from the words in their link. For that, also download `GifFolders.words.json` and put it in the same folder. It works well with Tenor and Klipy, and not at all with a file called `image0.gif`. It can also put them in folders, if you have folders with the same names as in that file (like `Sad`, `Food` or `Gaming`).

### GifCaptions

Adds a **CC** button to the GIFs in the GIF tab and to images you're about to send.

- Captions on top, or a speech bubble with a tail you can aim. The bubble can also be see-through.
- It sends the GIF right away. There's a setting to only attach it.
- Captions use Impact. To use another font, put it in the plugins folder as `GifCaptions.font.otf`.
- It doesn't work on video files you attach.

### ImageViewer

Scroll to zoom, drag to move around, click the image to close it. Shows the file name, resolution and size.

### SplitMessages

Messages over Discord's limit get split at line breaks or spaces, and code blocks stay intact. Long pastes stay text instead of turning into `message.txt`.

### OpTomiZation

Everything is on by default and can be switched off in the settings. Some of it changes what you see, so have a look at the list:

- **Game Mode:** Discord drops to 10 fps and pauses GIFs when you're not using it.
- **No game detection:** stops Discord from scanning your programs. Friends won't see what you're playing.
- **Still avatars, icons and emojis**, and no nameplates or profile effects.
- **Member list on demand:** the member list loads once, and you refresh it with a button.
- **Faster start:** Discord keeps its caches instead of deleting them on every start. About 0.9 seconds faster on my PC.
- **Calmer video progress bar:** moves about 10 times a second instead of on every frame.
- Blocks Discord's usage tracking, frees memory while it's in the background, loads images when you get near them, hides the gift button, and a few more.

Game Mode, Faster start and some others are things Discord built but hasn't released. The plugin only switches them on.

## Good to know

- If a Discord update breaks something, a bar at the top tells you which part. Use **Copy details** and [open an issue](../../issues) with it.
- Discord's terms don't allow modified clients, and that includes BetterDiscord. Use it at your own risk.
- Not affiliated with Discord or BetterDiscord.
