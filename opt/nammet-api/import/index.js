// Turns an uploaded file, a web address or pasted text into a draft recipe.
// Structured inputs are converted directly; everything else goes to Claude.
//
// Result: { recipe, method: 'json' | 'jsonld' | 'claude', errors, warnings, slug, photo? }
// Videos (importVideoUrl, importVideoFile) give the same result, but can take minutes.
// photo = { mediaType, data (base64) }: the picture a web page publishes for the recipe.
// It isn't saved here; the browser shows it on the review screen and uploads it with the recipe.

import { extractJsonLdRecipe, findRecipeObject, imageFrom, mapJsonLdRecipe, pageImage } from './jsonld.js';
import { extractFromPhotos, extractFromVideo, extractWithClaude, LlmError, requireKey } from './llm.js';
import { declaredLanguage, LANGUAGES } from './languages.js';
import { fetchUrl, FetchError } from './fetch-url.js';
import { htmlToText } from './text.js';
import { validateRecipe } from './validate.js';
import * as videoPages from './video.js';
import * as videoTools from './video-tools.js';
import { slugify } from '../save.js';

const { parseVideoUrl, VideoError } = videoPages;

export class ImportError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}

// Decide what a file is from its first bytes, not its name
export function sniff(buffer) {
  const b = buffer;
  const ascii = (start, s) => b.length >= start + s.length && b.toString('latin1', start, start + s.length) === s;
  if (ascii(0, '%PDF-')) return { kind: 'pdf' };
  if (b.length > 8 && b[0] === 0x89 && ascii(1, 'PNG')) return { kind: 'image', mediaType: 'image/png' };
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'image', mediaType: 'image/jpeg' };
  if (ascii(0, 'GIF8')) return { kind: 'image', mediaType: 'image/gif' };
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return { kind: 'image', mediaType: 'image/webp' };
  if (ascii(4, 'ftyp') && /^(heic|heix|mif1|msf1)$/.test(b.toString('latin1', 8, 12))) return { kind: 'heic' };
  if (ascii(4, 'ftyp') && /^(iso[m2-9]|mp4[12]|avc1|qt  |M4V |MSNV|3g[p2]|dash)/.test(b.toString('latin1', 8, 12))) return { kind: 'video' };
  if (b.length > 4 && b.readUInt32BE(0) === 0x1a45dfa3) return { kind: 'video' }; // WebM, Matroska
  if (ascii(0, 'PK\u0003\u0004')) return { kind: 'zip' };

  // Text: no NUL bytes in the first few KB
  if (b.subarray(0, 8192).includes(0)) return { kind: 'binary' };
  const text = b.toString('utf8').replace(/^﻿/, '');
  const head = text.slice(0, 2048).trimStart();
  if (/^[{[]/.test(head)) return { kind: 'json', text };
  if (/^<(!doctype html|html|head|body|meta|div|script)/i.test(head) || /<html[\s>]/i.test(text.slice(0, 4096))) return { kind: 'html', text };
  return { kind: 'text', text };
}

function looksLikeOurFormat(o) {
  return o && typeof o === 'object' && !Array.isArray(o) && !o['@type'] && !o['@context'] &&
    (Array.isArray(o.ingredients) || Array.isArray(o.steps));
}

function finish(recipe, method, warnings = []) {
  const v = validateRecipe(recipe);
  return {
    recipe: v.recipe,
    method,
    errors: v.errors,
    warnings: [...warnings, ...v.warnings],
    slug: slugify(v.recipe && v.recipe.title)
  };
}

// Options for every import:
// language: a key of LANGUAGES to translate into, or '' to keep the source's language
// beforeClaude: called just before anything is sent to Claude, and may refuse by throwing
// (demo mode's allowance, see demo.js)
async function viaClaude(input, { beforeClaude, language } = {}) {
  if (beforeClaude) beforeClaude();
  try {
    return finish(await extractWithClaude({ ...input, language }), 'claude');
  } catch (e) {
    if (e instanceof LlmError) throw new ImportError(e.message, e.status);
    throw e;
  }
}

// Recipe data is read without Claude, so it's only sent there when it needs translating.
// If that fails, the original is still worth having.
async function translated(result, from, claude) {
  const { language } = claude;
  if (!language || from === language || result.errors.length) return result;
  const keep = (why) => ({ ...result, warnings: [...result.warnings, why] });
  if (!from) return keep(`The page doesn't say what language it's in, so it wasn't translated. If it isn't in ${LANGUAGES[language]}, copy the recipe into "Paste text".`);
  try {
    const { source, ...recipe } = result.recipe;
    const out = await viaClaude({ kind: 'text', text: JSON.stringify(recipe) }, claude);
    if (source) out.recipe.source = source;
    return out;
  } catch (e) {
    if (!e.status) throw e; // a bug, not a refusal
    return keep(`This wasn't translated. ${e.message}`);
  }
}

async function fromSniffed(s, buffer, { url, beforeClaude, language } = {}) {
  const claude = { beforeClaude, language };
  switch (s.kind) {
    case 'pdf':
      return viaClaude({ kind: 'pdf', buffer }, claude);
    case 'image':
      return viaClaude({ kind: 'image', buffer, mediaType: s.mediaType }, claude);
    case 'heic':
      throw new ImportError('HEIC photos (the iPhone default) aren\'t supported. Export the photo as JPEG, or take a screenshot of it, and try again.', 415);
    case 'zip':
      throw new ImportError('Word, Excel and other zipped documents aren\'t supported. Save it as a PDF and import that instead.', 415);
    case 'video':
      throw new ImportError("This site can't read video files here. Paste the video's caption instead, or upload a screenshot of the recipe.", 415);
    case 'binary':
      throw new ImportError("That file type isn't supported. Use a recipe .json file, a PDF, a photo, a web page or plain text.", 415);
    case 'json': {
      let data;
      try {
        data = JSON.parse(s.text);
      } catch (e) {
        throw new ImportError(`That JSON file has a syntax error: ${e.message}`);
      }
      if (looksLikeOurFormat(data)) return finish(data, 'json');
      const ld = findRecipeObject(data);
      if (ld) return { ...await translated(finish(mapJsonLdRecipe(ld, url), 'jsonld'), declaredLanguage(ld), claude), photoUrl: imageFrom(ld.image) };
      throw new ImportError("That JSON file isn't a recipe in this site's format or schema.org format.");
    }
    case 'html': {
      const ld = extractJsonLdRecipe(s.text);
      const photoUrl = (ld && imageFrom(ld.image)) || pageImage(s.text);
      if (ld) return { ...await translated(finish(mapJsonLdRecipe(ld, url), 'jsonld'), declaredLanguage(ld, s.text), claude), photoUrl };
      const result = await viaClaude({ kind: 'html', text: htmlToText(s.text), url }, claude);
      if (url && !result.recipe.source) result.recipe.source = url;
      return { ...result, photoUrl };
    }
    default:
      return viaClaude({ kind: 'text', text: s.text }, claude);
  }
}

// Photos are only fetched for web pages: a saved file's image addresses may not resolve
const withoutPhoto = ({ photoUrl, ...result }) => result;

export async function importFile(buffer, opts = {}) {
  if (!buffer || !buffer.length) throw new ImportError('The file is empty.');
  return withoutPhoto(await fromSniffed(sniff(buffer), buffer, opts));
}

export const MAX_PHOTOS = 6; // in one import. The same number is in app.js.

// Several photos of one recipe, in reading order
export async function importPhotos(buffers, { beforeClaude, language } = {}) {
  if (buffers.length > MAX_PHOTOS) throw new ImportError(`A recipe can have up to ${MAX_PHOTOS} photos.`, 413);
  const photos = buffers.map((buffer, i) => {
    const { kind, mediaType } = sniff(buffer);
    if (kind === 'heic') throw new ImportError(`Photo ${i + 1} is a HEIC photo (the iPhone default), which isn't supported. Export it as JPEG, or take a screenshot of it, and try again.`, 415);
    if (kind !== 'image') throw new ImportError('Only photos can be imported together. Import other files one at a time.', 415);
    return { buffer, mediaType };
  });
  if (beforeClaude) beforeClaude();
  try {
    const { recipe, separate } = await extractFromPhotos({ photos, language });
    return finish(recipe, 'claude', separate ? ['The photos seem to show different recipes, so only the first one was read. Import the others separately.'] : []);
  } catch (e) {
    if (e instanceof LlmError) throw new ImportError(e.message, e.status);
    throw e;
  }
}

export async function importText(text, opts = {}) {
  text = String(text || '').trim();
  if (!text) throw new ImportError('Paste some recipe text first.');
  const buffer = Buffer.from(text, 'utf8');
  return withoutPhoto(await fromSniffed(sniff(buffer), buffer, opts));
}

const MAX_PAGE_PHOTO_BYTES = 5 * 1024 * 1024;

// Browsers can turn any of these into the JPEG that's uploaded
export function photoType(b) {
  const s = sniff(b);
  if (s.kind === 'image') return s.mediaType;
  if (b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp' && /^avi[fs]$/.test(b.toString('latin1', 8, 12))) return 'image/avif';
  return null;
}

// Same protection as the page itself: public addresses only, size and time capped
async function fetchPhoto(src, pageUrl) {
  let url;
  try {
    url = new URL(src, pageUrl).toString();
  } catch {
    return null;
  }
  const res = await fetchUrl(url, { maxBytes: MAX_PAGE_PHOTO_BYTES, timeoutMs: 10000 });
  const mediaType = photoType(res.buffer);
  return mediaType ? { mediaType, data: res.buffer.toString('base64') } : null;
}

export async function importUrl(url, maxBytes, opts = {}) {
  let page;
  try {
    page = await fetchUrl(url, { maxBytes });
  } catch (e) {
    if (e instanceof FetchError) throw new ImportError(e.message, 422);
    throw e;
  }
  if (!page.buffer.length) throw new ImportError('The page was empty.');
  const { photoUrl, ...result } = await fromSniffed(sniff(page.buffer), page.buffer, { ...opts, url: page.finalUrl });
  if (photoUrl) {
    const photo = await fetchPhoto(photoUrl, page.finalUrl).catch(() => null);
    if (photo) result.photo = photo;
    else result.warnings.push("The page's photo couldn't be downloaded. You can add one below.");
  }
  return result;
}

/* ---------- videos ---------- */

export const isVideoUrl = (url) => parseVideoUrl(url) !== null;

const MIN_CAPTION = 60; // shorter than this can't hold a recipe, so don't pay to ask

async function askAboutVideo(material, { beforeClaude, onStage, language }) {
  if (beforeClaude) beforeClaude();
  onStage('converting');
  try {
    return await extractFromVideo({ ...material, language });
  } catch (e) {
    if (e instanceof LlmError) throw new ImportError(e.message, e.status);
    throw e;
  }
}

// What to try next when a video doesn't work out. Uploading only helps with the video tools.
const otherWays = (canUpload) => (canUpload
  ? 'You can save the video to your device and import it under "From a file", or paste its caption under "Paste text".'
  : 'You can paste its caption under "Paste text", or import a screenshot of the recipe under "From a file".');

// Ingredients the video named without an amount. "To taste" has a unit, so it isn't one.
function amountWarning(recipe) {
  const items = recipe.ingredients.flatMap((i) => (i.items ? i.items : [i]));
  const names = items.filter((i) => (i.amount === undefined || i.amount === null) && !i.unit).map((i) => i.name);
  if (!names.length) return [];
  const shown = names.slice(0, 8).join(', ') + (names.length > 8 ? ` and ${names.length - 8} more` : '');
  return [`No amounts were found for: ${shown}. Check the video in case they're shown on screen.`];
}

function finishVideo({ recipe, complete }, warnings = []) {
  // (a recipe with no steps or no ingredients already gets its own warning)
  if (!complete && recipe.steps.length && recipe.ingredients.length) warnings = [...warnings, 'The recipe looks incomplete. Check it against the video.'];
  return finish(recipe, 'claude', [...warnings, ...amountWarning(recipe)]);
}

// First the caption and subtitles, which is quick and works everywhere. The video itself is
// only downloaded when they don't hold a whole recipe and the tools are installed.
// `pages` and `tools` are replaced in tests.
export async function importVideoUrl(input, { beforeClaude, language, onStage = () => {}, pages = videoPages, tools = videoTools } = {}) {
  try { requireKey(); } catch (e) { throw new ImportError(e.message, e.status); }
  const opts = { beforeClaude, onStage, language };
  const can = await tools.findTools();
  let link;
  let info = null;
  let failure = null;
  try {
    link = await pages.resolveVideoLink(parseVideoUrl(input));
    info = await pages.readVideoPage(link);
  } catch (e) {
    if (!(e instanceof VideoError)) throw e;
    if (!link || !e.blocked || !can.link) throw new ImportError(e.blocked ? `${e.message} ${otherWays(can.upload)}` : e.message);
    failure = e;
  }

  const material = { url: link.url, ...info };
  let found = null;
  if (info && (info.caption.length >= MIN_CAPTION || info.transcript)) found = await askAboutVideo(material, opts);

  const warnings = [];
  if (!(found && found.complete) && can.link) {
    try {
      const { warning, seconds, ...seen } = await tools.readLinkedVideo(link, { onStage, transcript: material.transcript, seconds: material.seconds });
      for (const [k, v] of Object.entries(seen)) if (v && !(material[k] && material[k].length)) material[k] = v;
      if (warning) warnings.push(warning);
      const fuller = await askAboutVideo(material, opts);
      if (fuller.recipe) found = fuller;
    } catch (e) {
      // Whatever the caption gave is still worth reviewing
      if (found && found.recipe && (e instanceof VideoError || e instanceof ImportError)) {
        warnings.push(`${e.message} This comes from the caption only.`);
      } else if (e instanceof VideoError) failure = e;
      else throw e;
    }
  }

  if (!found || !found.recipe) {
    if (failure) throw new ImportError(failure.blocked ? `${failure.message} ${otherWays(can.upload)}` : failure.message);
    throw new ImportError(can.link ? "There doesn't seem to be a recipe in that video." : `There's no recipe in that video's caption. ${otherWays(can.upload)}`);
  }
  const result = finishVideo(found, warnings);
  result.recipe.source = link.url;
  if (material.cover) {
    const photo = await fetchPhoto(material.cover, link.url).catch(() => null);
    if (photo) result.photo = photo;
    else result.warnings.push("The video's cover picture couldn't be downloaded. You can add a photo below.");
  }
  return result;
}

// file: the upload, saved in the temporary folder `dir`
export async function importVideoFile(file, dir, { beforeClaude, language, onStage = () => {} } = {}) {
  try {
    requireKey();
    const { warning, seconds, ...material } = await videoTools.readUploadedVideo(file, dir, { onStage });
    const found = await askAboutVideo(material, { beforeClaude, onStage, language });
    if (!found.recipe) throw new ImportError("There doesn't seem to be a recipe in that video.");
    return finishVideo(found, warning ? [warning] : []);
  } catch (e) {
    if (e instanceof VideoError) throw new ImportError(e.message);
    if (e instanceof LlmError) throw new ImportError(e.message, e.status);
    throw e;
  }
}
