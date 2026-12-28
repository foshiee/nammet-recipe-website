# Using the import service

This page covers what the optional import service adds once it's running: signing in, importing and editing recipes, the admin page, roles and passwords. To set the service up, see [install.md](install.md) or [docker.md](docker.md).

The static site works without any of this. If the service is down, browsing and cooking are unaffected, and the site keeps its saved look; only the import and admin pages show an error.

## Signing in and what you can do

Visitors see no sign of the import feature apart from a small **Sign in** link at the bottom of every page, which opens `#/import` (you can bookmark it too). Once you're signed in, you stay signed in for 7 days by default, and can use:

- **Add recipe** (importers and admins), at the top right of the home page: import a recipe from a file, a web address, a video link or pasted text, or write one in a form, check the preview, edit it if needed, add a photo of the finished dish, and save it straight into the recipes folder. It appears on the site immediately. A web page's own recipe photo is offered automatically.
- **Edit recipe** (importers and admins), under the title of any recipe: change it in a form, or as the raw JSON file for those who prefer it (the browser remembers which). If someone else saves the recipe while you're editing, saving stops and asks whether to load their version or save yours over it. The file name, which is the recipe's address, can't be changed here. Admins also get **Delete recipe** on the same page, which removes the recipe and its photo after a confirmation, and can't be undone.
- **Add photo / Change photo / Remove photo** (importers and admins), under the title of any recipe.
- **Admin** (admins only), at the bottom of every page and at `#/admin`: change the site name and icon, pick a colour theme (each has light and dark colours, and two are designed for colour blindness: protanopia and deuteranopia, or tritanopia) and fine-tune its colours, choose the fonts and corner rounding, and show photos on the home page; add, test or remove the Anthropic API key and pick the model and effort; and add users, change their roles, reset passwords and remove them.

## Roles

There are two roles. **Admins** can do everything. **Importers** can only import and edit recipes and change their photos. Visitors don't need an account. The server checks the role on every request, so hidden buttons are not the only protection. The site always keeps at least one admin: the last one can't be removed or demoted.

## Demo mode

A server started with `DEMO_MODE=true` is a public demo with a shared admin login, so nothing a visitor writes is kept. Importing and editing work up to the preview (imports that need Claude are capped per visitor each day), the photo editor opens but its photo isn't kept, and the admin page's colours, fonts, corners and home-page photos switch are saved in the visitor's own browser only. Saving recipes and photos, the appearance, the site name and icon, users, passwords, the API key, the model and effort, and deleting recipes are turned off, and their buttons show as disabled. See [docker.md](docker.md#running-a-public-demo) for setting one up.

## Passwords

A password set for someone else, whether on the admin page or with the command-line tool, is temporary. At their first sign-in they're asked to choose their own, and they can't do anything else until they have. Anyone signed in can also change their password at any time with **Change password** next to **Sign out**.

There's no "forgot password" link: that would need some other way to prove who you are, such as email, so a forgotten password is reset by an admin, who hands over a new temporary one.

## How imports are converted

| Input | Method | Uses Claude? |
|---|---|---|
| Recipe `.json` in this site's format | Validated as is | No |
| Web address or saved `.html` page with schema.org recipe data (most recipe sites) | Read from the page's recipe data | No |
| Web page without recipe data, plain text, pasted text | Page text sent to Claude | Yes |
| PDF, or up to 6 photos or screenshots of one recipe (JPEG, PNG, WebP, GIF) | Sent to Claude | Yes |
| YouTube, TikTok or Instagram link | The video's caption and any subtitles sent to Claude, then the video itself if needed (see [Videos](#videos)) | Yes |
| Saved video (MP4, MOV, WebM), with the video tools | Transcript and still frames sent to Claude | Yes |

Every import is checked against [recipe-format.md](recipe-format.md) and shown for review before saving. Claude's results are labelled so you know to check them against the original.

Not supported: HEIC photos (export as JPEG or take a screenshot), Word and other Office files (save as PDF), and pages behind a login or paywall. Large photos are fine: the import page shrinks any over 5 MB before sending them, to about the size Claude reads them at.

### Recipes over several pages

If a recipe runs over more than one page, photograph each page and import the photos together under **From a file**. Choose them all at once, or one at a time with **Add another photo**, up to 6. They're listed with small previews: put them in reading order with the arrows, then select **Import photos**.

Claude joins them into one recipe, and includes anything that shows in two photos only once. A close-up of a hard-to-read part can therefore go in as an extra photo. Each import makes one recipe, so import different recipes separately. If the photos seem to show different ones, only the first is read and the review screen says so. Before saving, check that nothing went missing where one page runs into the next.

Together, the photos must fit the site's upload limit, 20 MB unless it's been changed. The import page shrinks them if they need it.

### Recipes in another language

Imports keep the recipe's own language unless you choose one under **Import recipes in**, at the top of the import page. Your browser remembers the choice. Claude then translates the title, ingredients, steps and notes, and leaves the amounts as they were.

- Recipe sites normally import without Claude. If the page says it's in a different language from the one you chose, it's sent to Claude to be translated, which needs an API key and costs about the same as a pasted recipe. Pages already in your language still import for free.
- If a page doesn't say what language it's in, it isn't translated and the review screen says so. Copy the recipe into **Paste text** instead.
- Recipe `.json` files in this site's format are never translated.

### Videos

Paste the link under **From a link**, the same as a web page. Share links work too. The video's cover picture is offered as the photo, and its address becomes the recipe's source.

1. **The caption comes first.** The service reads the caption, and TikTok's subtitles, from the video's public page. If they hold the whole recipe, the draft is ready in about 10 seconds.
2. **Then the video, if the site has the video tools.** When the caption is missing something, the service downloads the video, transcribes what's said on your own server, and sends Claude the transcript with up to 80 still frames, three for each second of a short video. This takes from under a minute to several, and the page shows how far it's got. One video is read at a time, up to 20 minutes long, and the download is deleted straight afterwards.

Without the video tools, you get whatever the caption had. An admin can add them: see [install.md](install.md#video-tools-optional) or [docker.md](docker.md#video-tools).

Claude is told not to guess, so an ingredient whose amount it can't find is left without one and listed under *Worth checking*. Text that's only on screen for a moment can still be missed, especially in fast-cut videos over half a minute long, so check those against the video.

**If a link is refused.** To a platform, the service is a visitor without an account, and it may be turned away even though the video is public. Cloud servers are refused more often than home connections, and a page change on their side can break importing for a while. Instead, you can:

- save the video to your device and import it under **From a file** (needs the video tools; 200 MB at most, unless your admin has changed the limit)
- copy the caption into **Paste text**
- import a screenshot of the recipe.

Private videos can't be imported by link. Downloading videos may be against a platform's terms, so check them, and keep other people's recipes for your own use.

Claude imports usually cost less than a cent each with the default model; see [Cost of Claude imports](install.md#cost-of-claude-imports).
