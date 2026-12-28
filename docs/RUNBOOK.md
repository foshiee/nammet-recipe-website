# Runbook

What to do when running a live site: check it, update it, undo an update, and back it up. To set a site up, see [install.md](install.md) or [docker.md](docker.md).

## Is it working?

| Check | On a server | In Docker |
|---|---|---|
| The service answers | `curl -s http://127.0.0.1:3000/api/me` | `docker inspect -f '{{.State.Health.Status}}' nammet` |
| The service's log | `journalctl -u nammet-api -e` | `docker logs nammet` |
| nginx's log | `sudo tail /var/log/nginx/error.log` | `docker logs nammet` |
| Is it running? | `systemctl status nammet-api nginx` | `docker ps` |

`/api/me` should answer with something starting `{"user":null`. In Docker, the health check asks for the same address through nginx every 30 seconds, and should say `healthy`.

For a fuller check, run the smoke test from a clone of the repo. It checks nginx, the recipe list, the service, the crawler block and the upload checks, and changes nothing on the site:

```sh
sh docker/smoke-test.sh http://127.0.0.1
```

Use port 8080 for the Docker examples in these docs. To check signing in as well, set `SMOKE_USER` and `SMOKE_PASSWORD`. The *recipe listing* check looks for `example-recipe.json`, so it fails on a site that has removed the example recipe.

**Monitoring.** The site sends no alerts of its own. Point an uptime monitor at two addresses: `/`, which only needs nginx, and `/api/me`, which also needs the service. If only `/api/me` fails, people can still browse and cook, but not sign in or import. Choose a monitor whose user agent isn't a crawler's or a scripting library's, because nginx answers those with a 403.

## Updating

Make a [backup](#backing-up) first, then follow [Updating on a server](install.md#day-to-day) or [Updating in Docker](docker.md#updating). Both keep the recipes, photos, users and settings, and both sign everyone out. Afterwards, run the checks above and sign in once.

## Undoing an update

Releases are tagged, for example `v2.12.0`, and listed by `git tag --sort=-creatordate`.

**On a server**, check out the version you want and run the installer again:

```sh
cd ~/nammet-recipe-website
git checkout v2.12.0
./install.sh
```

To go back to the latest version later, run `git switch master` before `git pull --ff-only`.

**In Docker**, put the version in the image's tag, for example `ghcr.io/foshiee/nammet-recipe-website:2.12.0` (or `2.12.0-video`), and run `docker compose up -d`.

Users, recipes and settings aren't rolled back. An older version ignores settings it doesn't know, and drops them the next time an admin saves something on the admin page. Restore the backup if you want the old ones back.

## Backing up

A backup holds password hashes and any saved API key, so keep it private.

**On a server:**

```sh
sudo sh -c 'umask 077 && tar --acls -czf /root/nammet-backup.tar.gz -C / \
  var/www/nammet/recipes var/www/nammet/photos \
  var/lib/nammet etc/nammet/api.env'
```

Then copy it to another machine. The `theme` folder isn't included because the service rebuilds it from the settings when it starts.

**In Docker**, see [Volumes and backups](docker.md#volumes-and-backups).

## Restoring a backup

On a new server, [install the site](install.md#quick-install-with-installsh) first and skip creating an admin. Then unpack the backup over it and run the installer again, which sets the folder permissions and restarts the service:

```sh
sudo tar --acls -xzpf /root/nammet-backup.tar.gz -C /
cd ~/nammet-recipe-website
./install.sh
```

Files in the backup replace those with the same name. Recipes added since the backup are kept.

## Common problems

| What you see | Where to look |
|---|---|
| *The import service isn't available on this server*, *Couldn't load the recipe list*, sign-in loops, failed imports or uploads | [Troubleshooting](install.md#troubleshooting) |
| *Too many failed sign-in attempts* for everyone | The proxy's address isn't set: [on a server](install.md#security-checklist-traefik-in-front), [in Docker](docker.md#behind-a-reverse-proxy) |
| Nobody can sign in as an admin | [Reset a password from the command line](install.md#day-to-day), or with [`add-user` in Docker](docker.md#logs-and-user-changes) |
| Video links suddenly fail | Update yt-dlp: `sudo systemctl start nammet-yt-dlp`, or restart the Docker container |
| The Anthropic API key has leaked | Revoke it in the [Anthropic console](https://console.anthropic.com), then save a new one on the admin page |

If none of that helps, [open an issue](https://github.com/foshiee/nammet-recipe-website/issues) with the version and the relevant log lines. Report security problems [privately](https://github.com/foshiee/nammet-recipe-website/security/advisories/new).

## Releasing a version

For the maintainer. Check that CI passed on `master`, then tag it:

```sh
git switch master && git pull --ff-only
git tag v2.13.0
git push origin v2.13.0
```

The tag runs every test again and publishes the images only if they pass. [Releasing](docker.md#releasing) lists the image tags it creates.
