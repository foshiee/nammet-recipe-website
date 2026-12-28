// All settings come from the environment. On the VM they are set in
// /etc/nammet/api.env, which systemd loads (see nammet-api.service).

const env = process.env;

const bool = (v, fallback) => (v === undefined || v === '' ? fallback : /^(1|true|yes|on)$/i.test(v));
const num = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);
const count = (v, fallback) => (v !== undefined && v !== '' && Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : fallback);

export const config = {
  host: env.HOST || '127.0.0.1',
  port: num(env.PORT, 3000),

  recipesDir: env.RECIPES_DIR || '/var/www/nammet/recipes',
  // Public folder for recipe photos uploaded through the site (see photos.js)
  photosDir: env.PHOTOS_DIR || '/var/www/nammet/photos',
  usersFile: env.USERS_FILE || '/var/lib/nammet/users.json',

  // Admin page settings (appearance, Claude key/model/effort), and the public folder
  // the service writes the generated theme.css, site.json and favicon into.
  settingsFile: env.SETTINGS_FILE || '/var/lib/nammet/settings.json',
  themeDir: env.THEME_DIR || '/var/www/nammet/theme',

  // TLS ends at Traefik, so the service can't tell whether the browser used HTTPS.
  // Keep this on in production; turn it off only for local testing over plain http.
  cookieSecure: bool(env.COOKIE_SECURE, true),
  sessionHours: num(env.SESSION_HOURS, 24 * 7),

  // Only trust X-Real-IP when the request comes from these addresses (nginx on the same host).
  trustedProxies: (env.TRUSTED_PROXIES || '127.0.0.1,::1,::ffff:127.0.0.1').split(',').map((s) => s.trim()),

  maxUploadBytes: num(env.MAX_UPLOAD_MB, 20) * 1024 * 1024,
  maxFetchBytes: num(env.MAX_FETCH_MB, 5) * 1024 * 1024,

  // Video imports. Captions are read from the video's page on every install. The optional
  // tools (see import/video-tools.js) are used when they're found in videoToolsDir, or on
  // the PATH for ffmpeg and whisper-cli. Never in demo mode: anyone could tie up the server.
  videoTools: bool(env.VIDEO_TOOLS, true) && !bool(env.DEMO_MODE, false),
  videoToolsDir: env.VIDEO_TOOLS_DIR || '/opt/nammet-tools',
  videoTmpDir: env.VIDEO_TMP_DIR || '',
  videoMaxMinutes: num(env.VIDEO_MAX_MINUTES, 20),
  videoTranscribeMinutes: num(env.VIDEO_TRANSCRIBE_MINUTES, 30),
  maxVideoBytes: num(env.MAX_VIDEO_UPLOAD_MB, 200) * 1024 * 1024,

  // Claude fallback for PDFs, photos, plain text and pages without recipe markup.
  // A key, model or effort set on the admin page overrides these (see settings.js).
  apiKey: env.ANTHROPIC_API_KEY || '',
  model: env.MODEL || 'claude-sonnet-5-5',
  effort: env.EFFORT || 'medium',
  aiFallbacks: bool(env.AI_FALLBACKS, true),

  // Public demo with a shared admin login: turns off the routes in demo.js. DEMO_HINT is
  // plain text shown on the sign-in screen (for example the demo login), so it's public.
  demo: bool(env.DEMO_MODE, false),
  demoHint: (env.DEMO_HINT || '').slice(0, 200),
  // In demo mode, imports that need Claude (PDFs, photos, plain text, pages without recipe
  // markup) are capped per visitor address and for the whole site, per 24 hours, so visitors
  // can't run up the API bill. 0 turns them off.
  demoAiImports: count(env.DEMO_AI_IMPORTS, 10),
  demoAiImportsTotal: count(env.DEMO_AI_IMPORTS_TOTAL, 100),

  // Local testing only: serve the static site from this folder as well, so no nginx is needed.
  devStaticRoot: env.DEV_STATIC_ROOT || ''
};
