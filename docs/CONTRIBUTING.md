# Contributing

Bug reports and pull requests are welcome. This is a one-person hobby project, so replies are best effort. For anything large, open an issue first so you don't spend time on something that won't fit.

Report security problems privately, as described in [SECURITY.md](https://github.com/foshiee/nammet-recipe-website/blob/master/SECURITY.md), not in a public issue.

## Setting up

You need Node.js 20 or newer and git. The site has no build step, so there's nothing to compile. You don't need nginx, Docker or an Anthropic API key: the service can serve the site itself, and the tests never call Claude.

Follow [Trying it locally](install.md#trying-it-locally) to run the site and the service on your own machine.

## Commands

<!-- AUTO-GENERATED from the scripts in opt/nammet-api/package.json and browser-tests/package.json -->

| Folder | Command | What it does |
|---|---|---|
| `opt/nammet-api` | `npm start` | Runs the service (`server.js`) with the settings in the environment |
| `opt/nammet-api` | `npm run add-user -- <name>` | Adds a user or resets a password. Set `USERS_FILE` first |
| `opt/nammet-api` | `npm test` | Tests the service and the front end |
| `browser-tests` | `npm test` | Tests the site and service together in Chromium |

<!-- /AUTO-GENERATED -->

A few settings aren't in [api.env.example](https://github.com/foshiee/nammet-recipe-website/blob/master/etc/nammet/api.env.example), because a normal install doesn't need them:

| Variable | Default | |
|---|---|---|
| `DEV_STATIC_ROOT` | empty | Local testing only: also serves the site from this folder, with nginx's JSON folder listing |
| `VIDEO_TMP_DIR` | the system's temporary folder | Where videos are kept while they're being read |
| `TRUSTED_PROXIES` | `127.0.0.1,::1,::ffff:127.0.0.1` | The addresses whose `X-Real-IP` header the service believes |

The API routes are listed at the top of [server.js](https://github.com/foshiee/nammet-recipe-website/blob/master/opt/nammet-api/server.js).

## Tests

**Service and front end.** These use Node's built-in test runner and need no network access:

```sh
cd opt/nammet-api
npm ci
npm test
```

The tests are in `opt/nammet-api/test/`. `frontend.test.js` runs the real `app.js` in a small pretend browser, so nothing in `app.js` is exported for testing. A test that needs its own settings or recipes points variables such as `SETTINGS_FILE` at a temporary folder *before* importing the service's code, because `config.js` reads the environment once.

**Browser.** These cover dialogs, focus, photo editing, and the import, edit and admin screens. Install the service's packages first, as above, then:

```sh
cd browser-tests
npm ci
npx playwright install --only-shell chromium
npm test
```

Use the `site` fixture from `browser-tests/tests/site.js` in new tests. It gives each test its own server and copy of the site, and fails the test on an uncaught error or a Content-Security-Policy violation. Answer `/api/import` with `page.route()` rather than calling Claude.

Video and web page imports, demo mode and pinch zoom have no browser tests, so try those by hand if you change them.

## Style

There's no linter or formatter for the JavaScript, so match the code around your change. Shell scripts must pass [shellcheck](https://www.shellcheck.net):

```sh
shellcheck install.sh docker/*.sh docker/add-user opt/nammet-api/tools/*.sh
```

- The front end stays free of dependencies: no packages, frameworks or bundlers. The service has two, and a third needs a good reason.
- Some code and settings are kept in two or more places on purpose, such as the recipe format and the unit names. [CLAUDE.md](https://github.com/foshiee/nammet-recipe-website/blob/master/CLAUDE.md) lists them under "Conventions", and explains how the code fits together.
- Changing an inline script in `index.html` means updating its hash in the nginx config. `npm test` fails until they match.

## Docs

The docs site is built from `docs/` with [Zensical](https://zensical.org). To check a change, run this in the repo's root folder and open the address it prints:

```sh
python3 -m venv .venv
.venv/bin/pip install zensical
.venv/bin/zensical serve
```

New pages also need adding to `nav` in `zensical.toml`.

## Before you open a pull request

- [ ] Work on a branch, and open the pull request against `master`.
- [ ] `npm test` passes in `opt/nammet-api`, and in `browser-tests` if you changed what people see or do on the site.
- [ ] A bug fix or new feature has a test, where the tests can reach it.
- [ ] The docs match what the code now does.
- [ ] No API keys, passwords, `dev-*.json` files or test recipes are included.
- [ ] The description says what changed, why, and what you couldn't test.

Every pull request also gets shellcheck, both sets of tests, a build and check of the Docker images, and a run of `install.sh` on Ubuntu.

Contributions are released under the project's [MIT License](https://github.com/foshiee/nammet-recipe-website/blob/master/LICENSE).
