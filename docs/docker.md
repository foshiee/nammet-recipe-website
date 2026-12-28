# Running the site with Docker

The image `ghcr.io/foshiee/nammet-recipe-website` holds the whole site: nginx, the static front end and the import service, set up the same way as the VM install in [install.md](install.md). It runs on amd64 and arm64.

Like the VM install, it serves plain HTTP and expects an HTTPS reverse proxy, such as Traefik, in front of it. Signing in only works over HTTPS.

## Quick start

With Docker Compose, copy [docker-compose.yml](https://github.com/foshiee/nammet-recipe-website/blob/master/docker-compose.yml) from the repo into an empty folder, then:

```sh
docker compose up -d
docker compose exec nammet add-user yourname --role admin
```

Or with plain `docker run`:

```sh
docker run -d --name nammet --restart unless-stopped -p 8080:80 \
  -v nammet-recipes:/var/www/nammet/recipes \
  -v nammet-photos:/var/www/nammet/photos \
  -v nammet-data:/var/lib/nammet \
  ghcr.io/foshiee/nammet-recipe-website:latest
docker exec -it nammet add-user yourname --role admin
```

`add-user` asks for a password of at least 12 characters, with a lowercase letter, an uppercase letter, a number and a symbol. It's temporary: you'll choose your own the first time you sign in. Add `--permanent` to skip that. Everyone else can be added from the admin page.

The site is now on port 8080. Point your reverse proxy at it, then work through the [security checklist](install.md#security-checklist-traefik-in-front); the parts about the real-IP lines are handled by `REAL_IP_FROM` below.

## Video tools

Links to YouTube, TikTok and Instagram videos import from their captions with the normal image. A second image adds ffmpeg, whisper.cpp and yt-dlp, so the service can also read videos whose recipe is only spoken or shown, and videos you've saved. It's about 700 MB larger. To use it, add `-video` to the tag:

```
ghcr.io/foshiee/nammet-recipe-website:latest-video
```

You can switch between the two at any time, as they use the same volumes. The container updates yt-dlp when it starts and then weekly, since an old one stops working when the platforms change; set `YT_DLP_AUTO_UPDATE=false` to turn that off. Give it 2 cores and 4 GB of memory. See [Videos](using-the-service.md#videos) for how it works and [install.md](install.md#video-tools-optional) for speed and large uploads. The tools aren't used in demo mode.

## Trying it locally

Over plain `http://localhost:8080` the browser won't keep the session cookie, so signing in fails. For a local trial only, turn the secure cookie off:

```sh
docker run -d --name nammet-test -p 8080:80 -e COOKIE_SECURE=false \
  ghcr.io/foshiee/nammet-recipe-website:latest
docker exec -it nammet-test add-user tester --role admin --permanent
```

Never use `COOKIE_SECURE=false` on a site other people can reach.

## Volumes and backups

| Path in the container | Holds |
|---|---|
| `/var/www/nammet/recipes` | The recipe files |
| `/var/www/nammet/photos` | The recipe photos |
| `/var/lib/nammet` | `users.json` and `settings.json` (the admin page's settings, including the site icon and an API key saved there) |

A new named volume starts with the example recipe. A bind-mounted host folder starts as it is, so you can point the recipes volume at a folder of recipes you already have:

```sh
-v /srv/recipes:/var/www/nammet/recipes
```

The container makes each of the three folders writable by the service (user `node`, uid 1000) when it starts. Files already inside keep their owners, and nginx needs to be able to read them (`chmod 644`).

The site's look (`theme/`) needs no volume: the service writes it from `settings.json` each time it starts.

To back up, copy the three volumes. For example, for named volumes:

```sh
docker run --rm -v nammet-recipes:/r -v nammet-photos:/p -v nammet-data:/d \
  -v "$PWD":/backup alpine tar czf /backup/nammet-backup.tar.gz /r /p /d
```

## Settings

Set these with `-e` or under `environment:` in the compose file.

| Variable | Default | |
|---|---|---|
| `ANTHROPIC_API_KEY` | empty | Needed only for PDF, photo, text and video imports, and for translating recipes. You can add it on the admin page instead, which takes priority. |
| `MODEL`, `EFFORT` | `claude-haiku-5-5`, `medium` | Also settable on the admin page. See [what imports cost](install.md#cost-of-claude-imports). |
| `AI_FALLBACKS` | `true` | Retries a refused import on another model. Skipped for Haiku models (the default), which don't support it. |
| `REAL_IP_FROM` | empty | The reverse proxy's addresses or CIDR ranges, comma-separated. See below. |
| `COOKIE_SECURE` | `true` | Keep it on. Turn it off only for a local trial. |
| `SESSION_HOURS` | `168` | How long a sign-in lasts. |
| `MAX_UPLOAD_MB`, `MAX_FETCH_MB` | `20`, `5` | Size limits for uploads and fetched web pages. `MAX_UPLOAD_MB` can go up to about 95, because nginx refuses anything over 100 MB. Uploads are held in memory, up to four at a time. |
| `VIDEO_MAX_MINUTES`, `VIDEO_TRANSCRIBE_MINUTES` | `20`, `30` | With the `-video` image: the longest video to read, and the longest to spend transcribing one. |
| `VIDEO_TOOLS` | `true` | `false` stops the `-video` image using its tools. |
| `MAX_VIDEO_UPLOAD_MB` | `200` | With the `-video` image: the size limit for saved videos. It can go up to about 2000, because nginx refuses anything over 2 GB. |
| `DEMO_MODE` | `false` | For a public demo with a shared admin login. See [below](#running-a-public-demo). |
| `DEMO_HINT` | empty | Text shown on the sign-in screen, such as the demo login. Up to 200 characters, and public. |
| `DEMO_AI_IMPORTS`, `DEMO_AI_IMPORTS_TOTAL` | `10`, `100` | In demo mode, how many imports that need Claude each visitor address and the whole site get per 24 hours. `0` turns them off. |

The other variables in [api.env.example](https://github.com/foshiee/nammet-recipe-website/blob/master/etc/nammet/api.env.example) are set by the image and shouldn't need changing.

## Behind a reverse proxy

Docker's published port hides the visitor's address: nginx in the container sees every request coming from the proxy, or from Docker's gateway. The login rate limit and the recipe rate limit then count all visitors as one, so a few wrong passwords from anyone lock everyone out for 15 minutes.

Set `REAL_IP_FROM` to the address the proxy's requests arrive from, so nginx trusts the `X-Forwarded-For` header it sends, and only from there:

- **Traefik in Docker on the same host**, on a shared network: that network's subnet, such as `172.18.0.0/16` (`docker network inspect <network>` shows it).
- **Traefik on the host or another machine**, through the published port: Docker's gateway for this container's network, usually `172.17.0.1` or `172.18.0.1`. Often the subnet is simpler.

To check, run `docker logs -f nammet` while loading the site. With `REAL_IP_FROM` right, the first column shows your own address rather than the proxy's.

**Behind Cloudflare** as well, add Cloudflare's ranges (from [cloudflare.com/ips](https://www.cloudflare.com/ips/)) to `REAL_IP_FROM`, separated by commas.

Don't publish the container's port anywhere but to the proxy. Docker's published ports go around host firewalls such as firewalld and ufw, so publish it on an address only the proxy can reach (for example `-p 127.0.0.1:8080:80` when the proxy runs on the host), or leave out `-p` and put the container on the proxy's Docker network.

## Running a public demo

`DEMO_MODE=true` makes it safe to hand out an admin login. Visitors can try everything: importing a recipe, editing it in the form or as JSON, and restyling the site. Nothing they write reaches anyone else, though. Imports only ever produce a draft in their browser, and the service refuses to save recipes or photos, change the appearance or site icon, manage users or passwords, set the API key, model or effort, or delete recipes. The photo editor still opens, but the photo isn't kept. Colours, fonts, corners and the home-page photos switch can be saved, but only in the visitor's own browser. The site shows the refused controls disabled.

1. Set `DEMO_MODE=true`, and `DEMO_HINT` to the login you're handing out, for example `Demo login: demo / Demo-pass-1234`.
2. Create the demo user with a permanent password, since it can't be changed from the site: `docker exec -it nammet add-user demo --role admin --permanent`. The password can be piped in on stdin for a script.
3. Leave `ANTHROPIC_API_KEY` empty, or use a key with a low spend limit set in the Anthropic console. Without a key, recipe files and most recipe sites still import. With one, imports that need Claude (PDFs, photos, plain text, video captions and pages without recipe markup) are capped at `DEMO_AI_IMPORTS` per visitor address and `DEMO_AI_IMPORTS_TOTAL` for the whole site per 24 hours, 10 and 100 by default. Lowering `MAX_UPLOAD_MB` helps too.
4. Reset the site on a schedule, for example a nightly cron job that removes the container and its three volumes, starts it again and re-runs `add-user`. This puts back the look visitors changed and the recipes you want to show.

Add the demo's recipes and photos before turning `DEMO_MODE` on, or copy them into the volumes, since the site can't save them once it's on.

## Updating

```sh
docker compose pull && docker compose up -d
```

Or, with `docker run`, pull the image, remove the container and run it again with the same volumes. The recipes, photos, users and settings live in the volumes, so they're kept. Restarting signs everyone out, because sessions are kept in memory.

## Logs and user changes

- `docker logs -f nammet` shows nginx's access and error logs and the service's log together. Each import logs who imported what.
- `docker exec -it nammet add-user <name> [--role admin|importer] [--permanent]` adds a user or resets a password, `--remove` removes one and `--list` lists them. Changes reach sessions that are already open only after they expire or the container restarts.

## Building it yourself

```sh
git clone https://github.com/foshiee/nammet-recipe-website.git
cd nammet-recipe-website
docker build -t nammet .
docker build -t nammet:video --target video .   # with the video tools
```

In the compose file, swap `image:` for `build: .`.

## Releasing

Pushing a tag such as `v1.2.0` runs the tests, then builds the image for amd64 and arm64 and publishes it as `1.2.0`, `1.2`, `1` and `latest`, and the image with the video tools under the same tags ending in `-video`. The workflow is `.github/workflows/docker.yml`. GitHub makes a new package private, so after the first release, set its visibility to public in the package's settings.
