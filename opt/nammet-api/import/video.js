// Reads a video's caption, subtitles and cover picture from its public page on YouTube,
// TikTok or Instagram. Nothing is downloaded beyond the page and its subtitles, so this
// works on every install; video-tools.js covers videos whose recipe is only spoken or shown.
//
// The platforms change their pages without notice. Everything here is read defensively:
// a page that no longer matches gives a VideoError, never a crash.

import { decodeEntities } from './text.js';
import { fetchUrl, FetchError } from './fetch-url.js';

// blocked: the platform wouldn't show us the video, so uploading it may still work
export class VideoError extends Error {
  constructor(message, { blocked = false } = {}) {
    super(message);
    this.blocked = blocked;
  }
}

export const PLATFORMS = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram' };

const MAX_PAGE_BYTES = 8 * 1024 * 1024; // YouTube pages run to 2-3 MB
const MAX_CAPTION_CHARS = 20_000;
const MAX_TRANSCRIPT_CHARS = 60_000;

const YT_HOST = /^(?:(?:www|m|music)\.)?youtube\.com$/;
const TT_HOST = /^(?:(?:www|m)\.)?tiktok\.com$/;
const TT_SHORT_HOST = /^(?:vm|vt)\.tiktok\.com$/;
const IG_HOST = /^(?:www\.)?instagram\.com$/;

// A video's platform, id and clean address, or null when the address isn't a video on a
// platform we know. Share links have no id yet: { platform, short } is followed first.
// Later steps only ever use the rebuilt address, never the text that was pasted.
export function parseVideoUrl(input) {
  let u;
  try {
    u = new URL(String(input).trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  const path = u.pathname;
  let m;

  if (host === 'youtu.be') m = path.match(/^\/([\w-]{11})\/?$/);
  else if (YT_HOST.test(host)) {
    m = path.match(/^\/(?:shorts|embed|live)\/([\w-]{11})\/?$/);
    if (!m && path === '/watch') m = (u.searchParams.get('v') || '').match(/^([\w-]{11})$/);
  }
  if (m) return { platform: 'youtube', id: m[1], url: `https://www.youtube.com/watch?v=${m[1]}` };

  if (TT_HOST.test(host)) {
    m = path.match(/^\/@([\w.-]*)\/video\/(\d{5,25})\/?$/);
    if (m) return { platform: 'tiktok', id: m[2], url: `https://www.tiktok.com/@${m[1]}/video/${m[2]}` };
    m = path.match(/^\/t\/([\w-]+)\/?$/);
    if (m) return { platform: 'tiktok', short: `https://www.tiktok.com/t/${m[1]}/` };
  }
  if (TT_SHORT_HOST.test(host) && (m = path.match(/^\/([\w-]+)\/?$/))) {
    return { platform: 'tiktok', short: `https://${host}/${m[1]}/` };
  }

  if (IG_HOST.test(host)) {
    m = path.match(/^\/share\/(?:(?:reel|p|tv)\/)?([\w-]+)\/?$/);
    if (m) return { platform: 'instagram', short: `https://www.instagram.com${path}` };
    m = path.match(/^\/(?:[\w.]+\/)?(?:reels?|p|tv)\/([\w-]{5,40})\/?$/);
    if (m) return { platform: 'instagram', id: m[1], url: `https://www.instagram.com/reel/${m[1]}/` };
  }
  return null;
}

/* ---------- reading the pages ---------- */

// The JSON object that starts at the first "{" after `marker`
export function objectAfter(text, marker) {
  const at = text.indexOf(marker);
  if (at < 0) return null;
  const start = text.indexOf('{', at + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

const str = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (Number(v) > 0 ? Number(v) : 0);

export function readYouTube(html) {
  const p = objectAfter(html, 'ytInitialPlayerResponse =');
  const d = p && p.videoDetails;
  if (!d) {
    const reason = str(p && p.playabilityStatus && p.playabilityStatus.reason);
    if (/unavailable|private|removed|deleted/i.test(reason)) throw new VideoError(`YouTube says: ${reason.replace(/\.$/, '')}.`);
    throw new VideoError("YouTube wouldn't let this site open the video.", { blocked: true });
  }
  const thumbs = (d.thumbnail && Array.isArray(d.thumbnail.thumbnails) && d.thumbnail.thumbnails) || [];
  const cover = thumbs.reduce((best, t) => (num(t.width) > num(best.width) ? t : best), {});
  return { title: str(d.title), author: str(d.author), caption: str(d.shortDescription), seconds: num(d.lengthSeconds), cover: str(cover.url), subtitles: '' };
}

export function readTikTok(html) {
  const m = html.match(/<script\b[^>]*\bid="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
  let detail;
  try {
    detail = JSON.parse(m[1]).__DEFAULT_SCOPE__['webapp.video-detail'];
  } catch { /* handled below */ }
  const item = detail && detail.itemInfo && detail.itemInfo.itemStruct;
  if (!item) {
    // 10204 = no such video, 10216/10222 = private
    if (detail && [10204, 10216, 10222].includes(detail.statusCode)) throw new VideoError('That TikTok video is private or no longer exists.');
    throw new VideoError("TikTok wouldn't let this site open the video.", { blocked: true });
  }
  const v = item.video || {};
  // What was said, in the original language: speech recognition ("ASR") or the creator's own
  // captions ("LC"). The rest are machine translations ("MT") of those.
  const tracks = (Array.isArray(v.subtitleInfos) ? v.subtitleInfos : []).filter((s) => s && str(s.Url));
  const track = tracks.find((s) => s.Source === 'ASR') || tracks.find((s) => s.Source === 'LC') || tracks[0];
  return {
    title: '',
    author: str(item.author && (item.author.nickname || item.author.uniqueId)),
    caption: str(item.desc),
    seconds: num(v.duration),
    cover: str(v.originCover) || str(v.cover),
    subtitles: track ? track.Url : ''
  };
}

// The page Instagram publishes for embedding a post in other sites
export function readInstagram(html) {
  const at = html.indexOf('class="Caption"');
  const img = html.match(/<img\b[^>]*\bclass="EmbeddedMediaImage"[^>]*>/);
  if (at < 0 && !img) throw new VideoError("Instagram wouldn't let this site open the video.", { blocked: true });
  let caption = '';
  let author = '';
  if (at >= 0) {
    let block = html.slice(html.indexOf('>', at) + 1);
    const end = block.search(/<div\b[^>]*class="CaptionComments"|<\/div>/);
    if (end >= 0) block = block.slice(0, end);
    const user = block.match(/<a\b[^>]*class="CaptionUsername"[^>]*>([^<]*)<\/a>/);
    if (user) {
      author = decodeEntities(user[1]).trim();
      block = block.replace(user[0], '');
    }
    caption = decodeEntities(block.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim();
  }
  const src = img && img[0].match(/\bsrc="([^"]+)"/);
  return { title: '', author, caption, seconds: 0, cover: src ? decodeEntities(src[1]) : '', subtitles: '' };
}

// TikTok's own caption format: { utterances: [{ text, start_time, … }] }. Null if it isn't that.
function utterances(text) {
  if (!text.startsWith('{')) return null;
  try {
    const list = JSON.parse(text).utterances;
    return Array.isArray(list) ? list.map((u) => str(u && u.text)).join('\n') : null;
  } catch {
    return null;
  }
}

// WebVTT, SRT or TikTok's JSON -> plain text. Rolling captions repeat lines, so repeats are dropped.
export function subtitleText(subtitles) {
  const text = String(subtitles).replace(/^\uFEFF/, '').trim();
  const out = [];
  for (const raw of (utterances(text) ?? text).split(/\r?\n/)) {
    const line = decodeEntities(raw.replace(/<[^>]+>/g, '')).trim();
    if (!line || /^(WEBVTT|NOTE\b|STYLE\b|Kind:|Language:)/.test(line) || line.includes('-->') || /^\d+$/.test(line)) continue;
    if (line !== out[out.length - 1]) out.push(line);
  }
  return out.join('\n');
}

const READERS = { youtube: readYouTube, tiktok: readTikTok, instagram: readInstagram };

function pageAddress(link) {
  return link.platform === 'instagram' ? `https://www.instagram.com/p/${link.id}/embed/captioned/` : link.url;
}

async function fetchPage(url, platform) {
  const opts = { maxBytes: MAX_PAGE_BYTES, timeoutMs: 20_000 };
  try {
    return await fetchUrl(url, opts);
  } catch (e) {
    if (!(e instanceof FetchError)) throw e;
    // These sites sometimes stall on the first request, so it's worth one more try
    try {
      return await fetchUrl(url, opts);
    } catch (again) {
      if (!(again instanceof FetchError)) throw again;
      throw new VideoError(`${PLATFORMS[platform]} wouldn't let this site open the video. ${again.message}`, { blocked: true });
    }
  }
}

// Share links redirect to the video. Only a link to a video on the same platform is accepted.
export async function resolveVideoLink(link) {
  if (link.id) return link;
  const { finalUrl } = await fetchPage(link.short, link.platform);
  const found = parseVideoUrl(finalUrl);
  if (found && found.id && found.platform === link.platform) return found;
  throw new VideoError(`That ${PLATFORMS[link.platform]} link didn't lead to a video. Open the video and copy its own link instead.`, { blocked: true });
}

// link: a resolved one, with an id
// -> { title, author, caption, seconds, cover, transcript }
export async function readVideoPage(link) {
  const page = await fetchPage(pageAddress(link), link.platform);
  const { subtitles, ...info } = READERS[link.platform](page.buffer.toString('utf8'));
  info.caption = info.caption.slice(0, MAX_CAPTION_CHARS);
  info.transcript = '';
  if (subtitles) {
    // A missing transcript isn't fatal: the caption may have everything
    const res = await fetchUrl(subtitles, { maxBytes: 1024 * 1024, timeoutMs: 10_000 }).catch(() => null);
    if (res) info.transcript = subtitleText(res.buffer.toString('utf8')).slice(0, MAX_TRANSCRIPT_CHARS);
  }
  return info;
}
