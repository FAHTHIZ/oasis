// Image support for multimodal models: read_file on an image attaches it to the
// conversation, and provider converters turn attachments into image blocks.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { resolveWorkspacePath } from './tools.mjs';
import { catalogImageInput } from './model-catalog.mjs';
import { imageSize } from 'image-size';

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
export const MAX_IMAGE_BYTES = 3_750_000; // ~5 MB once base64-encoded (Anthropic's per-image limit).
// Images resent with each request. Four dropped a fifth screenshot in a
// normal debugging session, and every drop rewrote an earlier message, which
// also broke the provider's prompt cache from that point on. The limits now
// follow the APIs: Anthropic allows 100 images (20 before it shrinks their
// size) in a request of at most 32 MB, so keep up to 20 images and 24 MiB
// of base64 data, newest first.
export const MAX_IMAGES_IN_REQUEST = 20;
export const MAX_IMAGE_REQUEST_BYTES = 24 * 1024 * 1024;
// Larger sources are accepted and downscaled with sharp (libvips) before upload.
export const MAX_SOURCE_IMAGE_BYTES = 50 * 1024 * 1024;
// Long-edge cap applied before upload. Claude Code downscales to 2000 px and
// Codex to 2048 px; Anthropic rejects images over 2000 px once a request carries
// many images, and rejects oversized computer/browser-use screenshots outright.
const DEFAULT_IMAGE_MAX_EDGE = 2000;

export function imageMediaType(file) {
  return IMAGE_TYPES[path.extname(String(file || '')).toLowerCase()] || null;
}

export function visionEnabled(config = {}, env = process.env) {
  const flag = String(env.OASIS_VISION || '').toLowerCase();
  if (['0', 'off', 'false', 'no'].includes(flag)) return false;
  return config.vision !== false;
}

/**
 * Best-effort, tri-state capability check. A provider name alone does not prove
 * that the selected model accepts images. Recognized model families are hints,
 * not a substitute for the actual provider response.
 */
export function imageInputCapability(config = {}, env = process.env) {
  if (!visionEnabled(config, env)) {
    return { status: 'unsupported', reason: 'Image input is disabled by OASIS_VISION or the provider vision setting.' };
  }
  const override = String(env.OASIS_MODEL_VISION || '').trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(override)) {
    return { status: 'unsupported', reason: 'OASIS_MODEL_VISION explicitly marks the active model as text-only.' };
  }
  if (['1', 'true', 'on', 'yes'].includes(override) || config.visionCapability === true) {
    return { status: 'supported', reason: 'Image support was explicitly declared for the active model.' };
  }

  const model = String(config.model || env.OASIS_MODEL || '').trim().toLowerCase();
  if (!model) return { status: 'unknown', reason: 'No active model ID is available to assess image support.' };
  const listed = catalogImageInput(model, { baseURL: config.baseURL, provider: config.catalogProvider, env });
  if (listed === true) return { status: 'supported', reason: 'The models.dev catalog lists image input for this model; an API rejection overrides this.' };
  if (listed === false) return { status: 'unsupported', reason: 'The models.dev catalog lists this model as text-only. Set OASIS_MODEL_VISION=1 if your deployment accepts images.' };
  // Fallback for models the catalog does not list (local and self-hosted models).
  const knownVision = [
    /(?:^|[/:_-])gpt-(?:4o(?:-mini)?|4\.1(?:-mini|-nano)?|4\.5|5(?:\.\d+)?|4-turbo|4-vision)(?:$|[/:_-])/,
    /(?:^|[/:_-])o[134](?:-mini|-pro)?(?:$|[/:_-])/,
    /claude-(?:3(?:\.\d+)?|4(?:\.\d+)?|sonnet|opus|haiku)(?:$|[/:_-])/,
    /gemini-(?:1\.5|2(?:\.\d+)?|3)(?:$|[/:_-])/,
    /(?:^|[/:_-])(?:llava|bakllava|moondream|minicpm-v|qwen2(?:\.5)?-vl|qwen3-vl|llama3\.2-vision|gemma3)(?:$|[/:_-])/
  ];
  if (knownVision.some((pattern) => pattern.test(model))) {
    return { status: 'supported', reason: 'The model ID matches a recognized image-capable family; an API rejection overrides this hint.' };
  }
  const knownTextOnly = [
    /gpt-3\.5(?:$|[/:_-])/,
    /text-davinci|text-embedding|embedding-/,
    /claude-instant|claude-2(?:$|[/:_-])/,
    /(?:^|[/:_-])(?:llama3?\.1|gemma2)(?:$|[/:_-])/
  ];
  if (knownTextOnly.some((pattern) => pattern.test(model))) {
    return { status: 'unsupported', reason: 'The model ID matches a recognized text-only family.' };
  }
  return { status: 'unknown', reason: 'Image support cannot be verified from the configured model ID.' };
}

// Strict signature check for the four formats every vision provider accepts.
// image-size's own validators are looser (its PNG check skips the first byte),
// so it is only used to read dimensions, and only when it agrees on the type.
export function sniffImageType(buffer) {
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

// image-size type names for the sniffed media types. Only its public entry point
// is used: the per-format readers under image-size/types are internal and their
// calling convention changed in 2.4 (they take a byte view, not a Buffer).
const SIZE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

function dimensions(buffer, type) {
  if (!SIZE_TYPES[type]) return {};
  try {
    const { width, height, type: detected } = imageSize(buffer);
    if (detected === SIZE_TYPES[type] && width > 0 && height > 0) return { width, height };
  } catch {}
  return {};
}

export function imageMaxEdge(env = process.env) {
  const value = Number(env.OASIS_IMAGE_MAX_EDGE);
  return Number.isFinite(value) && value >= 200 ? Math.min(8000, Math.floor(value)) : DEFAULT_IMAGE_MAX_EDGE;
}

let sharpModule;
// sharp is an optional native dependency; without it oversized images are refused.
function loadSharp() {
  if (!sharpModule) sharpModule = import('sharp').then((module) => module.default || module).catch(() => null);
  return sharpModule;
}

/**
 * Fits an image within the long-edge cap and the per-image byte limit. Images
 * already within both pass through without decoding. Returns
 * { mediaType, data (base64), width, height, resizedFrom? } or { error }.
 */
export async function fitImage(image, { env = process.env, sharp } = {}) {
  const input = Buffer.isBuffer(image.buffer) ? image.buffer : Buffer.from(String(image.data || ''), 'base64');
  const mediaType = sniffImageType(input) || image.mediaType;
  const size = dimensions(input, mediaType);
  const maxEdge = imageMaxEdge(env);
  const known = size.width > 0 && size.height > 0;
  if (known && Math.max(size.width, size.height) <= maxEdge && input.length <= MAX_IMAGE_BYTES) {
    return { mediaType, data: image.data && !image.buffer ? image.data : input.toString('base64'), ...size };
  }
  const lib = sharp === false ? null : sharp || await loadSharp();
  if (!lib) {
    if (input.length <= MAX_IMAGE_BYTES) return { mediaType, data: input.toString('base64'), ...size };
    return { error: 'Image is larger than ' + Math.round(MAX_IMAGE_BYTES / 1e6 * 10) / 10 + ' MB and the optional sharp component that downscales images is not installed.' };
  }
  try {
    const meta = await lib(input, { animated: false }).metadata();
    const from = { width: meta.autoOrient ? meta.autoOrient.width : meta.width, height: meta.autoOrient ? meta.autoOrient.height : meta.height };
    const base = () => lib(input, { animated: false }).rotate().resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
    const keepJpeg = mediaType === 'image/jpeg';
    let out = await (keepJpeg ? base().jpeg({ quality: 85, mozjpeg: true }) : mediaType === 'image/webp' ? base().webp({ quality: 85 }) : base().png({ compressionLevel: 9 })).toBuffer({ resolveWithObject: true });
    let type = keepJpeg ? 'image/jpeg' : mediaType === 'image/webp' ? 'image/webp' : 'image/png';
    // Screenshots with photos can stay large as PNG; fall back to JPEG.
    for (const quality of [80, 60]) {
      if (out.data.length <= MAX_IMAGE_BYTES) break;
      out = await base().flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true }).toBuffer({ resolveWithObject: true });
      type = 'image/jpeg';
    }
    if (out.data.length > MAX_IMAGE_BYTES) return { error: 'Image is still larger than ' + Math.round(MAX_IMAGE_BYTES / 1e6 * 10) / 10 + ' MB after downscaling.' };
    const result = { mediaType: type, data: out.data.toString('base64'), width: out.info.width, height: out.info.height };
    if (from.width && (from.width !== out.info.width || from.height !== out.info.height)) result.resizedFrom = from.width + 'x' + from.height;
    return result;
  } catch (error) {
    if (input.length <= MAX_IMAGE_BYTES) return { mediaType, data: input.toString('base64'), ...size };
    return { error: 'Image could not be decoded for downscaling: ' + String(error.message || error).slice(0, 160) };
  }
}

// Fits a list of message images; failures become notes for the conversation.
export async function fitImages(images, options = {}) {
  const fitted = [];
  const notes = [];
  for (const image of images || []) {
    const result = await fitImage(image, options);
    if (result.error) notes.push((image.path ? image.path + ': ' : '') + result.error);
    else fitted.push({ mediaType: result.mediaType, data: result.data, ...(result.width ? { width: result.width, height: result.height } : {}) });
  }
  return { images: fitted, notes };
}

// Returns a tool result; the base64 data is attached as a non-enumerable property
// so it never ends up in the JSON text the model (or logs) see.
export async function readImageFile(root, rawPath, options = {}) {
  const target = await resolveWorkspacePath(root, rawPath);
  const info = await stat(target.absolute);
  if (!info.isFile()) throw new Error('That path is not a file.');
  const relative = target.relative.split(path.sep).join('/');
  if (info.size > MAX_SOURCE_IMAGE_BYTES) throw new Error('Image is larger than the ' + Math.round(MAX_SOURCE_IMAGE_BYTES / 1048576) + ' MB limit. Resize or compress it first.');
  const buffer = await readFile(target.absolute);
  const mediaType = sniffImageType(buffer);
  if (!mediaType) throw new Error('This file does not contain a PNG, JPEG, GIF, or WebP image.');
  const result = { path: relative, image: true, mediaType, bytes: info.size, ...dimensions(buffer, mediaType) };
  if (!visionEnabled(options.config, options.env)) {
    result.note = 'Image input is turned off (OASIS_VISION=off or vision: false in the provider config), so only metadata is available.';
    return result;
  }
  const fitted = await fitImage({ mediaType, buffer }, { env: options.env, sharp: options.sharp });
  if (fitted.error) throw new Error(fitted.error);
  result.note = 'The image is attached to this conversation for you to look at.';
  if (fitted.resizedFrom) {
    Object.assign(result, { width: fitted.width, height: fitted.height, mediaType: fitted.mediaType, bytes: Math.round(fitted.data.length * 0.75), resizedFrom: fitted.resizedFrom });
    result.note = 'The image is attached, downscaled from ' + fitted.resizedFrom + ' to ' + fitted.width + 'x' + fitted.height + ' to fit model limits.';
  }
  Object.defineProperty(result, 'imageData', { value: { mediaType: fitted.mediaType, data: fitted.data, ...(fitted.width ? { width: fitted.width, height: fitted.height } : {}) }, enumerable: false });
  return result;
}

// Only the most recent images are sent; older ones become a short text note.
// A message's images are kept or dropped together. The newest message with
// images is always kept (each image was checked against the per-image limit).
function recentImageSet(messages, { maxImages = MAX_IMAGES_IN_REQUEST, maxBytes = MAX_IMAGE_REQUEST_BYTES } = {}) {
  const keep = new Set();
  let count = 0;
  let bytes = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const images = messages[i] && messages[i].images;
    if (!Array.isArray(images) || !images.length) continue;
    const size = images.reduce((sum, image) => sum + String((image && image.data) || '').length, 0);
    if (keep.size && (count + images.length > maxImages || bytes + size > maxBytes)) break;
    keep.add(i);
    count += images.length;
    bytes += size;
  }
  return keep;
}

export function hasImages(messages) {
  return messages.some((message) => Array.isArray(message.images) && message.images.length);
}

// OpenAI chat completions: tool messages cannot carry images, so add one user
// message with the images after each block of tool results.
export function toChatMessagesWithImages(messages) {
  const keep = recentImageSet(messages);
  const out = [];
  let pending = [];
  const flush = () => {
    if (!pending.length) return;
    out.push({ role: 'user', content: [{ type: 'text', text: 'Images returned by the previous tool calls:' }, ...pending] });
    pending = [];
  };
  messages.forEach((message, index) => {
    if (message.role !== 'tool') flush();
    const { images, ...rest } = message;
    if (Array.isArray(images) && images.length && message.role === 'tool') {
      if (keep.has(index)) for (const image of images) pending.push({ type: 'image_url', image_url: { url: 'data:' + image.mediaType + ';base64,' + image.data } });
      else rest.content = String(rest.content || '') + '\n[Image no longer attached to save context; read it again if needed.]';
    }
    if (Array.isArray(images) && images.length && message.role === 'user') {
      rest.content = keep.has(index)
        ? [{ type: 'text', text: String(message.content || '') }, ...images.map((image) => ({ type: 'image_url', image_url: { url: 'data:' + image.mediaType + ';base64,' + image.data } }))]
        : String(message.content || '') + '\n[Image no longer attached.]';
    }
    out.push(rest);
  });
  flush();
  return out;
}

export function anthropicImageBlocks(message, index, keep) {
  if (!Array.isArray(message.images) || !message.images.length || !keep.has(index)) return [];
  return message.images.map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }));
}

export function responsesImageItems(message, index, keep) {
  if (!Array.isArray(message.images) || !message.images.length || !keep.has(index)) return [];
  return message.images.map((image) => ({ type: 'input_image', image_url: 'data:' + image.mediaType + ';base64,' + image.data }));
}

// A text-only model behind a chat endpoint rejects image parts. Seen live from
// Pollinations (gpt-oss-20b): HTTP 400 "This model does not support image input".
const IMAGE_UNSUPPORTED = /(?:does not|doesn't|do not|cannot|can't|not) (?:support|accept|handle|process|allow)\w* (?:image|vision|multimodal|multi-modal)|image(?:s| input| content| parts?)? (?:is |are )?not (?:supported|allowed|enabled|available)|(?:image|vision)\w*(?: input)? (?:is )?unsupported|unsupported (?:content|input|message)(?: part)? type\W{0,4}image|image_url\W.{0,40}(?:not supported|unsupported|unknown variant)/i;
export function imagesUnsupportedError(status, text) {
  return status >= 400 && status < 500 && IMAGE_UNSUPPORTED.test(String(text || ''));
}

// The conversation without image data, each image replaced by a note the model
// can act on (tell the user, suggest a vision model). The stored images stay,
// so switching to a vision model sends them again.
export function withoutImages(messages, model = 'this model') {
  return messages.map((message) => {
    if (!Array.isArray(message.images) || !message.images.length) return message;
    const { images, ...rest } = message;
    const count = images.length;
    return { ...rest, content: String(rest.content || '') + '\n[' + count + ' image' + (count === 1 ? '' : 's') + ' not sent: ' + model + ' cannot read images. If the request depends on ' + (count === 1 ? 'it' : 'them') + ', say you cannot see images with this model and suggest switching to a vision-capable model; do not guess the contents.]' };
  });
}

export { recentImageSet };
