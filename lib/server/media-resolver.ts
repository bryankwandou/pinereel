import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  classifyMetadataSafety,
  detectSourcePlatform,
  isAdNetworkHost,
  sanitizeAndInspectUrl,
  type SafetyReport,
  type SourcePlatform,
} from '@/lib/shared/safety';
import { assertSafeRemoteUrl, inspectAndUnwrapUrl } from './redirect-inspector';

const execFileAsync = promisify(execFile);

export interface MediaStreamVariant {
  id: string;
  label: string;
  ext: string;
  url: string;
  proxyUrl: string;
  downloadUrl: string;
  qualityHeight: number | null;
  hasAudio: boolean;
  hasVideo: boolean;
  filesizeBytes: number | null;
  mimeType: string;
  isHls: boolean;
}

export interface ResolvedMedia {
  ok: boolean;
  engine: 'local-ytdlp' | 'worker-ytdlp' | 'cloud-direct' | 'cloud-extractor' | 'blocked';
  safety: SafetyReport;
  title: string;
  author: string;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  streams: MediaStreamVariant[];
  preferredStreamUrl: string | null;
  privacyEmbedUrl: string | null;
  offlineCapable: boolean;
  offlineNote: string;
  ytdlpAvailable: boolean;
}

let cachedYtdlpAvailable: boolean | null = null;

export async function isYtdlpAvailable(): Promise<boolean> {
  if (cachedYtdlpAvailable !== null) return cachedYtdlpAvailable;
  try {
    await execFileAsync('yt-dlp', ['--version'], { timeout: 3000 });
    cachedYtdlpAvailable = true;
  } catch {
    cachedYtdlpAvailable = false;
  }
  return cachedYtdlpAvailable;
}

function buildProxyUrl(directUrl: string, sourcePageUrl?: string): string {
  const params = new URLSearchParams({ url: directUrl });
  if (sourcePageUrl) params.set('source', sourcePageUrl);
  return `/api/stream?${params.toString()}`;
}

function buildDownloadUrl(
  directUrl: string,
  title: string,
  ext: string,
  sourcePageUrl?: string
): string {
  const safeBase =
    title
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'pinereel-video';
  const params = new URLSearchParams({
    url: directUrl,
    filename: `${safeBase}.${ext || 'mp4'}`,
  });
  if (sourcePageUrl) params.set('source', sourcePageUrl);
  return `/api/download?${params.toString()}`;
}

export function extractYouTubeId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      const v = u.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      if (
        ['shorts', 'embed', 'live', 'v'].includes(parts[0]) &&
        parts[1] &&
        /^[a-zA-Z0-9_-]{11}$/.test(parts[1])
      ) {
        return parts[1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function extractTweetInfo(rawUrl: string): { user?: string; id: string } | null {
  try {
    const u = new URL(rawUrl);
    const m = u.pathname.match(/\/(?:([^/]+)\/)?status(?:es)?\/(\d+)/i);
    if (!m) return null;
    const rawUser = m[1] && m[1].toLowerCase() !== 'web' ? m[1] : 'i';
    return { user: rawUser, id: m[2] };
  } catch {
    return null;
  }
}

export function extractInstagramShortcode(rawUrl: string): { kind: 'p' | 'reel' | 'tv'; code: string } | null {
  try {
    const u = new URL(rawUrl);
    const m = u.pathname.match(/\/(?:[^/]+\/)?(p|reel|reels|tv)\/([a-zA-Z0-9_-]+)/i);
    if (!m) return null;
    const rawKind = m[1].toLowerCase();
    const kind = rawKind === 'reels' ? 'reel' : (rawKind as 'p' | 'reel' | 'tv');
    return { kind, code: m[2] };
  } catch {
    return null;
  }
}

export function extractTikTokId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.toLowerCase().includes('tiktok.com')) return null;
    const m =
      u.pathname.match(/\/(?:video|v)\/(\d+)/i) ||
      u.pathname.match(/\/embed\/v2\/(\d+)/i);
    if (m?.[1]) return m[1];
    const itemId = u.searchParams.get('item_id');
    return itemId && /^\d+$/.test(itemId) ? itemId : null;
  } catch {
    return null;
  }
}

export function extractVimeoId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.toLowerCase().includes('vimeo.com')) return null;
    const m = u.pathname.match(/\/(?:video\/)?(\d+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function extractDailymotionId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host.includes('dai.ly')) {
      const part = u.pathname.split('/').filter(Boolean)[0];
      return part || null;
    }
    if (!host.includes('dailymotion.com')) return null;
    const m = u.pathname.match(/\/video\/([a-zA-Z0-9]+)/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function extractStreamableId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.toLowerCase().includes('streamable.com')) return null;
    const part = u.pathname.split('/').filter(Boolean)[0];
    return part || null;
  } catch {
    return null;
  }
}

export function extractArchiveId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const m = u.pathname.match(/^\/details\/([^/?#]+)/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 6500): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; PineReelMediaResolver/1.0)',
        Accept: 'application/json, text/plain, */*',
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextBounded(url: string, maxBytes = 650_000, timeoutMs = 7000): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const host = new URL(url).hostname.toLowerCase();
    const needsSocialCrawlerUa =
      host.includes('linkedin.com') ||
      host === 'lnkd.in';
    const desktopUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
    const crawlerUa =
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

    let res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': needsSocialCrawlerUa ? crawlerUa : desktopUa,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+999',
      },
    });
    if ((!res.ok || res.status === 999 || /\/(login|authwall|checkpoint)/i.test(res.url || '')) && !needsSocialCrawlerUa) {
      res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': crawlerUa,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
    }
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(Math.min(total, maxBytes));
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder().decode(merged);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface FetchedWebPage {
  ok: boolean;
  status: number;
  finalUrl: string;
  contentType: string;
  xFrameOptions: string;
  csp: string;
  html: string;
}

async function fetchWebPageWithHeaders(
  url: string,
  maxBytes = 750_000,
  timeoutMs = 5500
): Promise<FetchedWebPage | null> {
  const desktopHeaders: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+999',
  };
  const crawlerHeaders: Record<string, string> = {
    'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  };

  const tryFetch = async (headers: Record<string, string>, ms: number): Promise<Response | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await fetch(url, { signal: controller.signal, redirect: 'follow', headers });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await tryFetch(desktopHeaders, timeoutMs);
  if (!res || !res.ok || res.status === 999 || /\/(login|authwall|checkpoint)(\/|$)/i.test(res.url || '')) {
    await res?.body?.cancel().catch(() => { });
    const alt = await tryFetch(crawlerHeaders, 4000);
    if (alt && (alt.ok || !res)) {
      res = alt;
    } else if (alt) {
      await alt.body?.cancel().catch(() => { });
    }
  }
  if (!res) return null;

  const finalUrl = res.url || url;
  try {
    await assertSafeRemoteUrl(finalUrl);
  } catch {
    await res.body?.cancel().catch(() => { });
    return null;
  }
  if (sanitizeAndInspectUrl(finalUrl).verdict === 'BLOCKED') {
    await res.body?.cancel().catch(() => { });
    return null;
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const xFrameOptions = (res.headers.get('x-frame-options') || '').toLowerCase();
  const csp = (res.headers.get('content-security-policy') || '').toLowerCase();

  if (contentType.startsWith('video/') || contentType.includes('mpegurl')) {
    await res.body?.cancel().catch(() => { });
    return {
      ok: res.ok,
      status: res.status,
      finalUrl,
      contentType,
      xFrameOptions,
      csp,
      html: '',
    };
  }

  let html = '';
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
            await reader.cancel().catch(() => { });
            break;
          }
          chunks.push(value);
        }
      }
    } catch {
      // keep collected bytes
    }
    const merged = new Uint8Array(Math.min(total, maxBytes));
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    html = new TextDecoder().decode(merged);
  }

  return {
    ok: res.ok,
    status: res.status,
    finalUrl,
    contentType,
    xFrameOptions,
    csp,
    html,
  };
}

interface YtDlpFormat {
  format_id?: string;
  ext?: string;
  url?: string;
  height?: number | null;
  vcodec?: string;
  acodec?: string;
  filesize?: number | null;
  filesize_approx?: number | null;
  protocol?: string;
}

interface YtDlpPayload {
  title?: string;
  uploader?: string;
  channel?: string;
  duration?: number | null;
  thumbnail?: string | null;
  age_limit?: number;
  description?: string;
  tags?: string[];
  formats?: YtDlpFormat[];
  url?: string;
}

async function resolveWithLocalYtdlp(
  url: string,
  safety: SafetyReport
): Promise<ResolvedMedia | null> {
  const available = await isYtdlpAvailable();
  if (!available) return null;

  try {
    const { stdout } = await execFileAsync(
      'yt-dlp',
      [
        '--dump-single-json',
        '--no-warnings',
        '--no-playlist',
        '--skip-download',
        '--socket-timeout',
        '12',
        url,
      ],
      { timeout: 20_000, maxBuffer: 12 * 1024 * 1024 }
    );
    const info = JSON.parse(stdout) as YtDlpPayload;
    const title = info.title?.trim() || 'Untitled Media';
    const author = info.uploader || info.channel || safety.hostname;

    const updatedSafety = classifyMetadataSafety(safety, {
      title,
      description: info.description,
      ageLimit: info.age_limit,
      tags: info.tags,
    });

    const formats = Array.isArray(info.formats) ? info.formats : [];
    const muxedMp4 = formats
      .filter(
        (f) =>
          Boolean(f.url) &&
          f.vcodec &&
          f.vcodec !== 'none' &&
          f.acodec &&
          f.acodec !== 'none' &&
          (f.ext === 'mp4' || f.ext === 'webm') &&
          /^https?:/i.test(f.url!)
      )
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0));

    const hlsFallback = formats
      .filter(
        (f) =>
          Boolean(f.url) &&
          f.vcodec !== 'none' &&
          (f.protocol?.includes('m3u8') || f.ext === 'm3u8') &&
          /^https?:/i.test(f.url!)
      )
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0));

    const chosen = [...muxedMp4, ...hlsFallback].slice(0, 6);
    const variants: MediaStreamVariant[] = chosen.map((f, idx) => {
      const ext = f.ext || 'mp4';
      const isHls = Boolean(f.protocol?.includes('m3u8') || ext === 'm3u8');
      return {
        id: f.format_id || `fmt-${idx}`,
        label: `${f.height ? `${f.height}p` : 'Adaptive'} ${ext.toUpperCase()}`,
        ext,
        url: f.url!,
        proxyUrl: buildProxyUrl(f.url!),
        downloadUrl: `/api/download?source=${encodeURIComponent(url)}&filename=${encodeURIComponent(
          `${title.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 48)}.mp4`
        )}&url=${encodeURIComponent(f.url!)}`,
        qualityHeight: f.height ?? null,
        hasAudio: f.acodec !== 'none',
        hasVideo: f.vcodec !== 'none',
        filesizeBytes: f.filesize ?? f.filesize_approx ?? null,
        mimeType: isHls ? 'application/vnd.apple.mpegurl' : `video/${ext}`,
        isHls,
      };
    });

    if (variants.length === 0 && info.url && /^https?:/i.test(info.url)) {
      variants.push({
        id: 'ytdlp-direct',
        label: 'Direct MP4',
        ext: 'mp4',
        url: info.url,
        proxyUrl: buildProxyUrl(info.url),
        downloadUrl: buildDownloadUrl(info.url, title, 'mp4', url),
        qualityHeight: null,
        hasAudio: true,
        hasVideo: true,
        filesizeBytes: null,
        mimeType: 'video/mp4',
        isHls: false,
      });
    }

    const ytId = safety.sourceType === 'youtube' ? extractYouTubeId(url) : null;
    const preferred = variants.find((v) => !v.isHls) ?? variants[0] ?? null;

    return {
      ok: true,
      engine: 'local-ytdlp',
      safety: updatedSafety,
      title,
      author,
      durationSeconds: info.duration ?? null,
      thumbnailUrl: info.thumbnail ?? null,
      streams: variants,
      preferredStreamUrl: preferred ? preferred.proxyUrl : null,
      privacyEmbedUrl: ytId
        ? `https://www.youtube-nocookie.com/embed/${ytId}?rel=0&modestbranding=1&iv_load_policy=3`
        : null,
      offlineCapable: variants.some((v) => !v.isHls),
      offlineNote:
        variants.some((v) => !v.isHls)
          ? 'Direct ad-free stream resolved locally via yt-dlp; ready for offline Mountain Vault caching and MP4 download.'
          : 'Merged MP4 download available via local yt-dlp + ffmpeg pipeline.',
      ytdlpAvailable: true,
    };
  } catch {
    return null;
  }
}

async function resolveDirectMedia(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  try {
    await assertSafeRemoteUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    let res = await fetch(url, {
      method: 'HEAD',
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PineReelMediaInspector/1.0)' },
    });

    if (res.status === 405 || res.status === 403 || res.status === 501) {
      res = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; PineReelMediaInspector/1.0)',
          Range: 'bytes=0-0',
        },
      });
      await res.body?.cancel().catch(() => { });
    }
    clearTimeout(timer);

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (
      contentType.includes('text/html') ||
      contentType.includes('application/xhtml') ||
      contentType.includes('application/json') ||
      contentType.includes('text/plain')
    ) {
      return null;
    }
    const contentLengthRaw = res.headers.get('content-length');
    const size = contentLengthRaw ? Number(contentLengthRaw) : null;
    const isHls = /\.m3u8(\?|#|$)/i.test(url) || contentType.includes('mpegurl');
    const isVideo = contentType.startsWith('video/') || /\.(mp4|webm|m4v|mov|ogv)(\?|#|$)/i.test(url);

    if (!isVideo && !isHls) return null;

    const ext = isHls ? 'm3u8' : url.match(/\.(webm|mov|ogv|m4v)/i)?.[1]?.toLowerCase() ?? 'mp4';
    const rawName = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'Direct Video Stream');
    const title = rawName.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ') || 'Direct Video Stream';

    const variant: MediaStreamVariant = {
      id: 'direct-source',
      label: isHls ? 'HLS Stream' : `Direct ${ext.toUpperCase()}`,
      ext,
      url,
      proxyUrl: buildProxyUrl(url),
      downloadUrl: buildDownloadUrl(url, title, ext),
      qualityHeight: null,
      hasAudio: true,
      hasVideo: true,
      filesizeBytes: Number.isFinite(size) ? size : null,
      mimeType: isHls ? 'application/vnd.apple.mpegurl' : `video/${ext}`,
      isHls,
    };

    return {
      ok: true,
      engine: 'cloud-direct',
      safety,
      title,
      author: safety.hostname,
      durationSeconds: null,
      thumbnailUrl: null,
      streams: [variant],
      preferredStreamUrl: variant.proxyUrl,
      privacyEmbedUrl: null,
      offlineCapable: !isHls,
      offlineNote: isHls
        ? 'HLS adaptive stream ready for ad-free playback.'
        : 'Direct stream verified; ready for offline Mountain Vault caching and device download.',
      ytdlpAvailable: await isYtdlpAvailable(),
    };
  } catch {
    return null;
  }
}

async function resolveArchiveOrg(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  const itemId = extractArchiveId(url);
  if (!itemId) return null;
  const meta = await fetchJsonWithTimeout<{
    metadata?: { title?: string; creator?: string | string[] };
    files?: { name?: string; format?: string; size?: string; length?: string }[];
  }>(`https://archive.org/metadata/${encodeURIComponent(itemId)}`);

  if (!meta?.files) return null;
  const title = meta.metadata?.title || itemId;
  const creatorRaw = meta.metadata?.creator;
  const author = Array.isArray(creatorRaw) ? creatorRaw[0] : creatorRaw || 'Internet Archive';

  const mp4Files = meta.files
    .filter((f) => f.name && /\.(mp4|webm)$/i.test(f.name) && !f.name.endsWith('.thumbs'))
    .sort((a, b) => Number(a.size || 0) - Number(b.size || 0));

  if (mp4Files.length === 0) return null;

  const variants: MediaStreamVariant[] = mp4Files.slice(0, 4).map((f, idx) => {
    const ext = f.name!.endsWith('.webm') ? 'webm' : 'mp4';
    const directUrl = `https://archive.org/download/${encodeURIComponent(itemId)}/${f.name!
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`;
    return {
      id: `archive-${idx}`,
      label: `${f.format || ext.toUpperCase()}`,
      ext,
      url: directUrl,
      proxyUrl: buildProxyUrl(directUrl),
      downloadUrl: buildDownloadUrl(directUrl, title, ext),
      qualityHeight: null,
      hasAudio: true,
      hasVideo: true,
      filesizeBytes: f.size ? Number(f.size) : null,
      mimeType: `video/${ext}`,
      isHls: false,
    };
  });

  const thumbFile = meta.files.find((f) => f.name && /\.(jpg|jpeg|png)$/i.test(f.name));
  const thumbUrl = thumbFile
    ? `https://archive.org/download/${encodeURIComponent(itemId)}/${encodeURIComponent(thumbFile.name!)}`
    : null;

  const updatedSafety = classifyMetadataSafety(safety, { title });
  const preferred = variants[0];

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety: updatedSafety,
    title,
    author,
    durationSeconds: mp4Files[0]?.length ? Math.round(Number(mp4Files[0].length)) : null,
    thumbnailUrl: thumbUrl,
    streams: variants,
    preferredStreamUrl: preferred.proxyUrl,
    privacyEmbedUrl: null,
    offlineCapable: true,
    offlineNote: 'Public Archive direct MP4 resolved; ready for Mountain Vault offline storage.',
    ytdlpAvailable: await isYtdlpAvailable(),
  };
}

interface CliptoMediaItem {
  url?: string;
  quality?: string;
  qualityLabel?: string;
  label?: string;
  extension?: string;
  ext?: string;
  type?: string;
  is_audio?: boolean;
  audioAvailable?: boolean;
  width?: number | null;
  height?: number | null;
  resolution?: string | null;
  contentLength?: string | number | null;
  data_size?: number | null;
  mimeType?: string;
  itag?: number;
}

interface CliptoResult {
  title: string | null;
  author: string | null;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  variants: MediaStreamVariant[];
}

function parseCliptoHeight(m: CliptoMediaItem): number | null {
  if (typeof m.height === 'number' && Number.isFinite(m.height) && m.height > 0) {
    return m.height;
  }
  const qStr = `${m.qualityLabel || ''} ${m.quality || ''} ${m.label || ''}`;
  const pMatch = qStr.match(/(\d{3,4})p/i);
  if (pMatch) return Number(pMatch[1]);
  if (m.resolution) {
    const dims = m.resolution.match(/(\d{3,4})x(\d{3,4})/i);
    if (dims) return Math.min(Number(dims[1]), Number(dims[2]));
  }
  if (/\bhd\b/i.test(qStr)) return 720;
  if (/\bsd\b/i.test(qStr)) return 480;
  return null;
}

async function fetchCliptoMedias(
  targetUrl: string,
  fallbackTitle: string,
  idPrefix: string,
  timeoutMs = 7500
): Promise<CliptoResult | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://www.clipto.com/api/youtube', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://www.clipto.com',
        Referer: 'https://www.clipto.com/media-downloader/youtube-downloader',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({ url: targetUrl }),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      success?: boolean;
      title?: string;
      author?: string;
      thumbnail?: string;
      duration?: number | string;
      medias?: CliptoMediaItem[];
    } | null;

    if (!data?.success || !Array.isArray(data.medias) || data.medias.length === 0) {
      return null;
    }

    const cleanTitle =
      typeof data.title === 'string' && data.title.trim()
        ? data.title.trim().split('\n')[0].slice(0, 120)
        : fallbackTitle;
    const cleanAuthor =
      typeof data.author === 'string' && data.author.trim() ? data.author.trim() : null;
    const cleanThumb =
      typeof data.thumbnail === 'string' && /^https?:\/\//i.test(data.thumbnail)
        ? data.thumbnail
        : null;
    const parsedDuration =
      typeof data.duration === 'number' && Number.isFinite(data.duration) && data.duration > 0
        ? Math.round(data.duration)
        : typeof data.duration === 'string' && /^\d+$/.test(data.duration)
          ? Number(data.duration)
          : null;

    const candidates = data.medias
      .filter((m) => {
        if (!m.url || !/^https?:\/\//i.test(m.url)) return false;
        const rawExt = (m.extension || m.ext || '').toLowerCase();
        if (m.type === 'audio' || rawExt === 'm4a' || rawExt === 'mp3' || rawExt === 'opus') {
          return false;
        }
        return true;
      })
      .map((m) => {
        const rawExt = (m.extension || m.ext || '').toLowerCase();
        const isHls =
          rawExt === 'm3u8' ||
          /\.m3u8(\?|#|$)/i.test(m.url!) ||
          Boolean(m.mimeType?.toLowerCase().includes('mpegurl'));
        const ext = isHls ? 'm3u8' : rawExt === 'webm' ? 'webm' : 'mp4';
        const hasAudio = m.is_audio !== false && m.audioAvailable !== false;
        const height = parseCliptoHeight(m);
        const rawSize = m.contentLength ?? m.data_size ?? null;
        const sizeNum = rawSize !== null ? Number(rawSize) : NaN;
        const filesizeBytes = Number.isFinite(sizeNum) && sizeNum > 0 ? sizeNum : null;
        const tier =
          !isHls && ext === 'mp4' && hasAudio
            ? 0
            : !isHls && hasAudio
              ? 1
              : isHls && hasAudio
                ? 2
                : !isHls && ext === 'mp4'
                  ? 3
                  : 4;
        return { m, ext, isHls, hasAudio, height, filesizeBytes, tier };
      })
      .sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier;
        return (b.height ?? 0) - (a.height ?? 0);
      });

    const variants: MediaStreamVariant[] = [];
    const seenUrls = new Set<string>();
    let videoOnlyCount = 0;
    let checkedCount = 0;

    for (const c of candidates) {
      if (variants.length >= 3 || checkedCount >= 5) break;
      if (!c.hasAudio && videoOnlyCount >= 1) continue;
      if (seenUrls.has(c.m.url!)) continue;
      seenUrls.add(c.m.url!);
      checkedCount++;

      let okStream = false;
      if (isSignedGoogleVideoUrl(c.m.url!)) {
        try {
          await assertSafeRemoteUrl(c.m.url!);
          okStream = true;
        } catch {
          okStream = false;
        }
      } else {
        okStream = await verifyDirectStreamCandidate(c.m.url!, undefined, 0);
      }
      if (!okStream) continue;

      if (!c.hasAudio) videoOnlyCount++;
      const resLabel = c.height ? `${c.height}p` : c.m.quality || (c.isHls ? 'Adaptive' : 'HD');
      const suffix = c.isHls
        ? 'HLS'
        : c.hasAudio
          ? `${c.ext.toUpperCase()} (Audio+Video)`
          : `${c.ext.toUpperCase()} (Video Only)`;
      variants.push({
        id: `${idPrefix}-clipto-${variants.length}`,
        label: `${resLabel} ${suffix}`.trim(),
        ext: c.ext,
        url: c.m.url!,
        proxyUrl: buildProxyUrl(c.m.url!, targetUrl),
        downloadUrl: buildDownloadUrl(c.m.url!, cleanTitle, c.isHls ? 'mp4' : c.ext, targetUrl),
        qualityHeight: c.height,
        hasAudio: c.hasAudio,
        hasVideo: true,
        filesizeBytes: c.filesizeBytes,
        mimeType: c.isHls ? 'application/vnd.apple.mpegurl' : `video/${c.ext}`,
        isHls: c.isHls,
      });
    }

    if (variants.length === 0) return null;
    return {
      title: cleanTitle,
      author: cleanAuthor,
      thumbnailUrl: cleanThumb,
      durationSeconds: parsedDuration,
      variants,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isSignedGoogleVideoUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    if (!u.hostname.toLowerCase().endsWith('.googlevideo.com')) return false;
    if (u.pathname !== '/videoplayback') return false;
    return Boolean(
      u.searchParams.get('expire') &&
      (u.searchParams.get('itag') || u.searchParams.get('ei') || u.searchParams.get('id'))
    );
  } catch {
    return false;
  }
}

async function fetchDavidCyrilYtMp4(
  canonicalYtUrl: string,
  fallbackTitle: string,
  timeoutMs = 7500
): Promise<CliptoResult | null> {
  const data = await fetchJsonWithTimeout<{
    success?: boolean;
    result?: {
      title?: string;
      thumbnail?: string;
      quality?: string;
      download_url?: string;
    };
  }>(`https://apis.davidcyriltech.my.id/download/ytmp4?url=${encodeURIComponent(canonicalYtUrl)}`, timeoutMs);

  const dlUrl = data?.result?.download_url;
  if (!data?.success || !dlUrl || !/^https?:\/\//i.test(dlUrl)) return null;

  let okStream = false;
  if (isSignedGoogleVideoUrl(dlUrl)) {
    try {
      await assertSafeRemoteUrl(dlUrl);
      okStream = true;
    } catch {
      okStream = false;
    }
  } else {
    okStream = await verifyDirectStreamCandidate(dlUrl, undefined, 0);
  }
  if (!okStream) return null;

  const cleanTitle = data.result?.title?.trim() || fallbackTitle;
  const qStr = data.result?.quality || '360p';
  const height = parseInt(qStr, 10) || 360;

  return {
    title: cleanTitle,
    author: null,
    thumbnailUrl:
      data.result?.thumbnail && /^https?:\/\//i.test(data.result.thumbnail)
        ? data.result.thumbnail
        : null,
    durationSeconds: null,
    variants: [
      {
        id: 'yt-dc-mp4',
        label: `${qStr} MP4 (Audio+Video)`,
        ext: 'mp4',
        url: dlUrl,
        proxyUrl: buildProxyUrl(dlUrl, canonicalYtUrl),
        downloadUrl: buildDownloadUrl(dlUrl, cleanTitle, 'mp4', canonicalYtUrl),
        qualityHeight: height,
        hasAudio: true,
        hasVideo: true,
        filesizeBytes: null,
        mimeType: 'video/mp4',
        isHls: false,
      },
    ],
  };
}

async function resolveYouTubeCloud(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  const videoId = extractYouTubeId(url);
  if (!videoId) return null;

  const canonicalYtUrl = `https://www.youtube.com/watch?v=${videoId}`;

  const [oembed, watchHtml, cliptoResult, dcResult] = await Promise.all([
    fetchJsonWithTimeout<{ title?: string; author_name?: string; thumbnail_url?: string }>(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalYtUrl)}&format=json`
    ),
    fetchTextBounded(canonicalYtUrl),
    fetchCliptoMedias(canonicalYtUrl, `YouTube Video (${videoId})`, 'yt'),
    fetchDavidCyrilYtMp4(canonicalYtUrl, `YouTube Video (${videoId})`),
  ]);

  let title = oembed?.title || cliptoResult?.title || dcResult?.title || `YouTube Video (${videoId})`;
  let author = oembed?.author_name || cliptoResult?.author || 'YouTube Creator';
  const thumbnailUrl =
    oembed?.thumbnail_url ||
    cliptoResult?.thumbnailUrl ||
    dcResult?.thumbnailUrl ||
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  let durationSeconds: number | null = cliptoResult?.durationSeconds ?? null;
  let isFamilySafe: boolean | undefined;
  let description: string | undefined;
  let keywords: string[] | undefined;
  const variants: MediaStreamVariant[] = [];

  const visitorData = watchHtml?.match(/"visitorData"\s*:\s*"([^"]+)"/)?.[1] || '';
  const apiKey = watchHtml?.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/)?.[1] || '';

  const pushYtFormat = (
    id: string,
    label: string,
    directUrl: string,
    ext: string,
    qualityHeight: number | null,
    hasAudio: boolean,
    filesizeBytes: number | null
  ) => {
    if (!/^https?:/i.test(directUrl) || variants.some((v) => v.url === directUrl)) return;
    variants.push({
      id,
      label,
      ext,
      url: directUrl,
      proxyUrl: buildProxyUrl(directUrl, url),
      downloadUrl: buildDownloadUrl(directUrl, title, ext, url),
      qualityHeight,
      hasAudio,
      hasVideo: true,
      filesizeBytes,
      mimeType: `video/${ext}`,
      isHls: false,
    });
  };

  if (watchHtml) {
    const m = watchHtml.match(/ytInitialPlayerResponse\s*=\s*(\{[\s\S]+?\});\s*(?:var|const|let|<\/script>)/);
    if (m) {
      try {
        const pr = JSON.parse(m[1]) as {
          videoDetails?: {
            title?: string;
            author?: string;
            lengthSeconds?: string;
            shortDescription?: string;
            keywords?: string[];
          };
          microformat?: { playerMicroformatRenderer?: { isFamilySafe?: boolean } };
          streamingData?: {
            formats?: {
              itag?: number;
              url?: string;
              mimeType?: string;
              height?: number;
              contentLength?: string;
            }[];
          };
        };

        if (pr.videoDetails?.title) title = pr.videoDetails.title;
        if (pr.videoDetails?.author) author = pr.videoDetails.author;
        if (pr.videoDetails?.lengthSeconds) durationSeconds = Number(pr.videoDetails.lengthSeconds);
        description = pr.videoDetails?.shortDescription;
        keywords = pr.videoDetails?.keywords;
        isFamilySafe = pr.microformat?.playerMicroformatRenderer?.isFamilySafe;

        for (const f of pr.streamingData?.formats ?? []) {
          if (f.url && /^https?:/i.test(f.url)) {
            const ext = f.mimeType?.includes('webm') ? 'webm' : 'mp4';
            pushYtFormat(
              `yt-web-${f.itag ?? variants.length}`,
              `${f.height ?? 360}p ${ext.toUpperCase()}`,
              f.url,
              ext,
              f.height ?? null,
              true,
              f.contentLength ? Number(f.contentLength) : null
            );
          }
        }
      } catch {
        // Continue to cloud extractors
      }
    }
  }

  // Merge verified Clipto + backup cloud YouTube MP4 streams, always prioritizing Audio+Video MP4 as streams[0]
  if (variants.length === 0) {
    const mergedCloud = [
      ...(cliptoResult?.variants ?? []),
      ...(dcResult?.variants ?? []),
    ];
    mergedCloud.sort((a, b) => {
      if (a.hasAudio !== b.hasAudio) return a.hasAudio ? -1 : 1;
      if (a.isHls !== b.isHls) return Number(a.isHls) - Number(b.isHls);
      return (b.qualityHeight ?? 0) - (a.qualityHeight ?? 0);
    });
    for (const v of mergedCloud) {
      if (variants.some((x) => x.url === v.url)) continue;
      variants.push({
        ...v,
        downloadUrl: buildDownloadUrl(v.url, title, v.isHls ? 'mp4' : v.ext, url),
      });
      if (variants.length >= 3) break;
    }
  }

  // 1. Direct YouTube InnerTube ANDROID client (returns progressive muxed MP4 with audio + HD adaptive MP4s)
  if (variants.length === 0) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5500);
      const androidUa = 'com.google.android.youtube/20.10.38 (Linux; U; Android 15) gzip';
      const endpoint = apiKey
        ? `https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(apiKey)}&prettyPrint=false`
        : 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
      const ir = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': androidUa,
          'X-YouTube-Client-Name': '3',
          'X-YouTube-Client-Version': '20.10.38',
          ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
        },
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: 'ANDROID',
              clientVersion: '20.10.38',
              androidSdkVersion: 35,
              hl: 'en',
              gl: 'US',
              ...(visitorData ? { visitorData } : {}),
            },
          },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      }).finally(() => clearTimeout(timer));

      if (ir.ok) {
        const d = (await ir.json().catch(() => null)) as {
          videoDetails?: { title?: string; author?: string; lengthSeconds?: string };
          streamingData?: {
            formats?: { itag?: number; url?: string; mimeType?: string; height?: number; contentLength?: string }[];
          };
        } | null;

        if (d?.videoDetails?.title) title = d.videoDetails.title;
        if (d?.videoDetails?.author) author = d.videoDetails.author;
        if (d?.videoDetails?.lengthSeconds && !durationSeconds) {
          durationSeconds = Number(d.videoDetails.lengthSeconds);
        }

        const progFormats = (d?.streamingData?.formats ?? [])
          .filter((f) => f.url && f.mimeType?.includes('mp4'))
          .sort((a, b) => (b.height ?? 0) - (a.height ?? 0));

        for (const f of progFormats) {
          if (!f.url) continue;
          const okStream = await verifyDirectStreamCandidate(f.url, undefined, 0, androidUa);
          if (okStream) {
            pushYtFormat(
              `yt-and-${f.itag ?? variants.length}`,
              `${f.height ?? 360}p MP4 (Audio+Video)`,
              f.url,
              'mp4',
              f.height ?? 360,
              true,
              f.contentLength ? Number(f.contentLength) : null
            );
          }
        }
      }
    } catch {
      // Fall through to Piped cloud extractor
    }
  }

  // 2. Cloud Piped API fallback (bypasses datacenter IP rate-limits and provides verified muxed MP4 streams)
  if (variants.length === 0) {
    const pipedEndpoints = ['https://api.piped.private.coffee'];
    for (const host of pipedEndpoints) {
      const pd = await fetchJsonWithTimeout<{
        title?: string;
        uploader?: string;
        duration?: number;
        videoStreams?: {
          url?: string;
          quality?: string;
          mimeType?: string;
          videoOnly?: boolean;
          height?: number;
          contentLength?: number;
        }[];
      }>(`${host}/streams/${encodeURIComponent(videoId)}`, 6000);

      if (!pd) continue;
      if (pd.title) title = pd.title;
      if (pd.uploader) author = pd.uploader;
      if (pd.duration && !durationSeconds) durationSeconds = pd.duration;

      const muxed = (pd.videoStreams ?? []).filter(
        (s) => s.url && !s.videoOnly && (s.mimeType?.includes('mp4') || s.quality?.toLowerCase().includes('p'))
      );

      for (const s of muxed) {
        if (!s.url) continue;
        const okStream = await verifyDirectStreamCandidate(s.url, undefined, 0);
        if (okStream) {
          const h = s.height ?? (parseInt(s.quality || '', 10) || 720);
          pushYtFormat(
            `yt-piped-${variants.length}`,
            `${s.quality || `${h}p`} MP4`,
            s.url,
            'mp4',
            h,
            true,
            s.contentLength && s.contentLength > 0 ? s.contentLength : null
          );
        }
      }
      if (variants.length > 0) break;
    }
  }

  const updatedSafety = classifyMetadataSafety(safety, {
    title,
    description,
    isFamilySafe,
    tags: keywords,
  });

  const preferred = variants[0] ?? null;
  const ytdlpAvail = await isYtdlpAvailable();

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety: updatedSafety,
    title,
    author,
    durationSeconds,
    thumbnailUrl,
    streams: variants,
    preferredStreamUrl: preferred ? preferred.proxyUrl : null,
    privacyEmbedUrl: `https://www.youtube-nocookie.com/embed/${videoId}?rel=0&modestbranding=1&iv_load_policy=3`,
    offlineCapable: variants.length > 0 || ytdlpAvail,
    offlineNote:
      variants.length > 0
        ? 'Direct ad-free YouTube MP4 resolved for instant download and offline Mountain Vault caching.'
        : 'Privacy-isolated youtube-nocookie playback active in cloud mode.',
    ytdlpAvailable: ytdlpAvail,
  };
}

async function resolveXCloud(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  const tweet = extractTweetInfo(url);
  if (!tweet) {
    try {
      const u = new URL(url);
      const handle = u.pathname.split('/').filter(Boolean)[0]?.replace(/^@/, '');
      if (handle && /^[a-zA-Z0-9_]{1,30}$/.test(handle)) {
        return {
          ok: true,
          engine: 'cloud-extractor',
          safety,
          title: `X (@${handle}) — Timeline`,
          author: `@${handle}`,
          durationSeconds: null,
          thumbnailUrl: null,
          streams: [],
          preferredStreamUrl: null,
          privacyEmbedUrl: `https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(
            handle
          )}?dnt=true`,
          offlineCapable: false,
          offlineNote: 'Isolated login-free X timeline active without promoted ads.',
          ytdlpAvailable: await isYtdlpAvailable(),
        };
      }
    } catch {
      // Fall through
    }
    return null;
  }

  const token = ((Number(tweet.id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  const syn = await fetchJsonWithTimeout<{
    text?: string;
    possibly_sensitive?: boolean;
    user?: { name?: string; screen_name?: string };
    mediaDetails?: {
      type?: string;
      media_url_https?: string;
      video_info?: {
        duration_millis?: number;
        variants?: { content_type?: string; bitrate?: number; url?: string }[];
      };
    }[];
  }>(`https://cdn.syndication.twimg.com/tweet-result?id=${tweet.id}&token=${token}`);

  let title = syn?.text?.slice(0, 96) || `X Post ${tweet.id}`;
  let author = syn?.user?.name || `@${tweet.user || 'x'}`;
  let sensitive = syn?.possibly_sensitive;
  let thumb: string | null = syn?.mediaDetails?.[0]?.media_url_https ?? null;
  let durationSeconds: number | null = null;
  const variants: MediaStreamVariant[] = [];

  for (const m of syn?.mediaDetails ?? []) {
    if (m.video_info?.duration_millis) {
      durationSeconds = Math.round(m.video_info.duration_millis / 1000);
    }
    const rawVariants = (m.video_info?.variants ?? [])
      .filter((v) => v.url && (v.content_type === 'video/mp4' || v.content_type === 'application/x-mpegURL'))
      .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
    rawVariants.forEach((v, idx) => {
      const isHls = v.content_type === 'application/x-mpegURL' || /\.m3u8/i.test(v.url!);
      const ext = isHls ? 'm3u8' : 'mp4';
      const kbps = v.bitrate ? `${Math.round(v.bitrate / 1000)}kbps` : isHls ? 'HLS' : 'Stream';
      variants.push({
        id: `x-var-${idx}`,
        label: `${ext.toUpperCase()} (${kbps})`,
        ext,
        url: v.url!,
        proxyUrl: buildProxyUrl(v.url!, url),
        downloadUrl: buildDownloadUrl(v.url!, title, ext, url),
        qualityHeight: null,
        hasAudio: true,
        hasVideo: true,
        filesizeBytes: null,
        mimeType: v.content_type || 'video/mp4',
        isHls,
      });
    });
  }

  if (variants.length === 0) {
    const vx = await fetchJsonWithTimeout<{
      text?: string;
      user_name?: string;
      user_screen_name?: string;
      possibly_sensitive?: boolean;
      media_extended?: {
        type?: string;
        url?: string;
        thumbnail_url?: string;
        duration_millis?: number;
        size?: { height?: number };
      }[];
    }>(`https://api.vxtwitter.com/${encodeURIComponent(tweet.user || 'i')}/status/${tweet.id}`);

    if (vx) {
      title = vx.text?.slice(0, 96) || title;
      author = vx.user_name || (vx.user_screen_name ? `@${vx.user_screen_name}` : author);
      sensitive = vx.possibly_sensitive ?? sensitive;
      for (let idx = 0; idx < (vx.media_extended ?? []).length; idx++) {
        const m = vx.media_extended![idx];
        if (m.thumbnail_url && !thumb) thumb = m.thumbnail_url;
        if (m.duration_millis && !durationSeconds) durationSeconds = Math.round(m.duration_millis / 1000);
        if (m.url && (m.type === 'video' || m.type === 'gif' || /\.mp4/i.test(m.url))) {
          variants.push({
            id: `vx-mp4-${idx}`,
            label: m.size?.height ? `${m.size.height}p MP4` : 'Direct MP4',
            ext: 'mp4',
            url: m.url,
            proxyUrl: buildProxyUrl(m.url, url),
            downloadUrl: buildDownloadUrl(m.url, title, 'mp4', url),
            qualityHeight: m.size?.height ?? null,
            hasAudio: m.type !== 'gif',
            hasVideo: true,
            filesizeBytes: null,
            mimeType: 'video/mp4',
            isHls: false,
          });
        }
      }
    }
  }

  if (variants.length === 0) {
    const fx = await fetchJsonWithTimeout<{
      tweet?: {
        text?: string;
        possibly_sensitive?: boolean;
        author?: { name?: string; screen_name?: string };
        media?: {
          videos?: { url?: string; thumbnail_url?: string; duration?: number; width?: number; height?: number }[];
        };
      };
    }>(`https://api.fxtwitter.com/${encodeURIComponent(tweet.user || 'i')}/status/${tweet.id}`);

    if (fx?.tweet) {
      title = fx.tweet.text?.slice(0, 96) || title;
      author = fx.tweet.author?.name || author;
      sensitive = fx.tweet.possibly_sensitive;
      const fxVideos = fx.tweet.media?.videos ?? [];
      for (let idx = 0; idx < fxVideos.length; idx++) {
        const v = fxVideos[idx];
        if (v.thumbnail_url && !thumb) thumb = v.thumbnail_url;
        if (v.duration && !durationSeconds) durationSeconds = Math.round(v.duration);
        if (v.url) {
          variants.push({
            id: `fx-mp4-${idx}`,
            label: v.height ? `${v.height}p MP4` : 'MP4 Stream',
            ext: 'mp4',
            url: v.url,
            proxyUrl: buildProxyUrl(v.url, url),
            downloadUrl: buildDownloadUrl(v.url, title, 'mp4', url),
            qualityHeight: v.height ?? null,
            hasAudio: true,
            hasVideo: true,
            filesizeBytes: null,
            mimeType: 'video/mp4',
            isHls: false,
          });
        }
      }
    }
  }

  const updatedSafety = classifyMetadataSafety(safety, {
    title,
    possiblySensitive: sensitive,
  });

  const preferred = variants.find((v) => !v.isHls) ?? variants[0] ?? null;

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety: updatedSafety,
    title,
    author,
    durationSeconds,
    thumbnailUrl: thumb,
    streams: variants,
    preferredStreamUrl: preferred ? preferred.proxyUrl : null,
    privacyEmbedUrl: `https://platform.twitter.com/embed/Tweet.html?dnt=true&id=${tweet.id}`,
    offlineCapable: variants.some((v) => !v.isHls),
    offlineNote:
      variants.length > 0
        ? 'Direct X video stream resolved without login or ads; ready for Mountain Vault offline storage.'
        : 'Login-free isolated X post player active without promoted feed ads.',
    ytdlpAvailable: await isYtdlpAvailable(),
  };
}

async function resolveTikTokCloud(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  const [tikwm, oembed] = await Promise.all([
    fetchJsonWithTimeout<{
      code?: number;
      data?: {
        id?: string;
        title?: string;
        duration?: number;
        cover?: string;
        play?: string;
        hdplay?: string;
        size?: number;
        author?: { nickname?: string; unique_id?: string };
      };
    }>(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`),
    fetchJsonWithTimeout<{ title?: string; author_name?: string; thumbnail_url?: string }>(
      `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`
    ),
  ]);

  const title = tikwm?.data?.title || oembed?.title || 'TikTok Video';
  const author = tikwm?.data?.author?.nickname || oembed?.author_name || 'TikTok Creator';
  const thumb = tikwm?.data?.cover || oembed?.thumbnail_url || null;
  const durationSeconds = tikwm?.data?.duration ?? null;
  const variants: MediaStreamVariant[] = [];

  if (tikwm?.data?.hdplay && /^https?:/i.test(tikwm.data.hdplay)) {
    variants.push({
      id: 'tiktok-hd',
      label: 'HD MP4 (No Watermark)',
      ext: 'mp4',
      url: tikwm.data.hdplay,
      proxyUrl: buildProxyUrl(tikwm.data.hdplay),
      downloadUrl: buildDownloadUrl(tikwm.data.hdplay, title, 'mp4', url),
      qualityHeight: 1080,
      hasAudio: true,
      hasVideo: true,
      filesizeBytes: tikwm.data.size ?? null,
      mimeType: 'video/mp4',
      isHls: false,
    });
  }
  if (tikwm?.data?.play && /^https?:/i.test(tikwm.data.play)) {
    variants.push({
      id: 'tiktok-sd',
      label: 'MP4 Stream',
      ext: 'mp4',
      url: tikwm.data.play,
      proxyUrl: buildProxyUrl(tikwm.data.play),
      downloadUrl: buildDownloadUrl(tikwm.data.play, title, 'mp4', url),
      qualityHeight: 720,
      hasAudio: true,
      hasVideo: true,
      filesizeBytes: tikwm.data.size ?? null,
      mimeType: 'video/mp4',
      isHls: false,
    });
  }

  const ttId = tikwm?.data?.id || extractTikTokId(url);
  if (variants.length === 0) {
    const cliptoTt = await fetchCliptoMedias(url, title, 'tt');
    if (cliptoTt?.variants.length) {
      variants.push(...cliptoTt.variants);
    }
  }
  if (variants.length === 0 && !ttId && !oembed) return null;

  const updatedSafety = classifyMetadataSafety(safety, { title });
  const preferred = variants[0] ?? null;

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety: updatedSafety,
    title,
    author,
    durationSeconds,
    thumbnailUrl: thumb,
    streams: variants,
    preferredStreamUrl: preferred ? preferred.proxyUrl : null,
    privacyEmbedUrl: ttId ? `https://www.tiktok.com/embed/v2/${ttId}` : null,
    offlineCapable: variants.length > 0,
    offlineNote:
      variants.length > 0
        ? 'Ad-free TikTok MP4 resolved for direct playback and offline Mountain Vault.'
        : 'TikTok isolated player active.',
    ytdlpAvailable: await isYtdlpAvailable(),
  };
}

async function resolveInstagramCloud(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  const ig = extractInstagramShortcode(url);
  if (!ig) return null;

  const canonicalIgUrl = `https://www.instagram.com/${ig.kind}/${ig.code}/`;
  const embedPath = `${canonicalIgUrl}embed/`;
  const uuUrl = `https://www.uuinstagram.com/${ig.kind}/${ig.code}/`;
  const eeUrl = `https://www.eeinstagram.com/${ig.kind}/${ig.code}/`;

  const fetchBotOgHtml = async (target: string): Promise<string | null> => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5500);
      const r = await fetch(target, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
          Accept: 'text/html',
        },
      }).finally(() => clearTimeout(timer));
      return r.ok ? await r.text() : null;
    } catch {
      return null;
    }
  };

  const [cliptoIg, uuHtml, eeHtml, embedHtml] = await Promise.all([
    fetchCliptoMedias(canonicalIgUrl, `Instagram ${ig.kind === 'reel' ? 'Reel' : 'Video'} (${ig.code})`, 'ig'),
    fetchBotOgHtml(uuUrl),
    fetchBotOgHtml(eeUrl),
    fetchTextBounded(`${embedPath}captioned/`),
  ]);

  const variants: MediaStreamVariant[] = [];
  let title = cliptoIg?.title || `Instagram ${ig.kind === 'reel' ? 'Reel' : 'Video'} (${ig.code})`;
  let author = cliptoIg?.author || 'Instagram';
  let thumb: string | null = cliptoIg?.thumbnailUrl || null;

  // 1. Primary cloud extractor (Clipto verified direct fbcdn/cdninstagram MP4 with audio)
  if (cliptoIg?.variants.length) {
    for (const v of cliptoIg.variants) {
      variants.push(v);
    }
  }

  // 2. Redundant og:video + 302 CDN resolution via uuinstagram.com & eeinstagram.com
  if (variants.length === 0) {
    for (const [mirrorBase, mirrorHtml] of [
      [uuUrl, uuHtml],
      [eeUrl, eeHtml],
    ] as const) {
      if (!mirrorHtml) continue;
      const mAuthor = extractMetaTag(mirrorHtml, 'twitter:title');
      if (mAuthor && author === 'Instagram') author = mAuthor;
      const mDesc = extractMetaTag(mirrorHtml, 'og:description');
      if (mDesc?.trim() && title.startsWith('Instagram ')) {
        title = mDesc.trim().split('\n')[0].slice(0, 96);
      }
      const mImg = extractMetaTag(mirrorHtml, 'og:image');
      if (mImg && /^https?:/i.test(mImg) && !thumb) thumb = mImg;

      const rawVid =
        extractMetaTag(mirrorHtml, 'og:video:secure_url') ||
        extractMetaTag(mirrorHtml, 'og:video') ||
        extractMetaTag(mirrorHtml, 'twitter:player:stream');
      if (!rawVid) continue;

      try {
        let resolvedVid = new URL(rawVid, mirrorBase).toString();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4500);
        const redir = await fetch(resolvedVid, {
          redirect: 'manual',
          signal: ctrl.signal,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          },
        }).finally(() => clearTimeout(timer));
        const loc = redir.headers.get('location');
        if (loc && /^https?:/i.test(loc)) {
          resolvedVid = loc;
        }
        const okStream = await verifyDirectStreamCandidate(resolvedVid);
        if (okStream) {
          variants.push({
            id: 'ig-hd-mp4',
            label: 'HD MP4 (Audio+Video)',
            ext: 'mp4',
            url: resolvedVid,
            proxyUrl: buildProxyUrl(resolvedVid, url),
            downloadUrl: buildDownloadUrl(resolvedVid, title, 'mp4', url),
            qualityHeight: 1080,
            hasAudio: true,
            hasVideo: true,
            filesizeBytes: null,
            mimeType: 'video/mp4',
            isHls: false,
          });
          break;
        }
      } catch {
        // Try next mirror
      }
    }
  }

  // 2. Parallel fallback via instagram.com/embed/captioned/
  if (embedHtml) {
    if (variants.length === 0) {
      const vidMatch =
        embedHtml.match(/"video_url"\s*:\s*"([^"]+)"/) ||
        embedHtml.match(/\\"video_url\\":\\"([^\\"]+)\\"/) ||
        embedHtml.match(/<video[^>]+src=["']([^"']+)["']/i);
      if (vidMatch?.[1]) {
        const cleanVid = vidMatch[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
        if (/^https?:/i.test(cleanVid) && (await verifyDirectStreamCandidate(cleanVid))) {
          variants.push({
            id: 'ig-mp4',
            label: 'Direct MP4',
            ext: 'mp4',
            url: cleanVid,
            proxyUrl: buildProxyUrl(cleanVid, url),
            downloadUrl: buildDownloadUrl(cleanVid, title, 'mp4', url),
            qualityHeight: 720,
            hasAudio: true,
            hasVideo: true,
            filesizeBytes: null,
            mimeType: 'video/mp4',
            isHls: false,
          });
        }
      }
    }
    if (!thumb) {
      const imgMatch = embedHtml.match(/class="EmbeddedMediaImage"[^>]+src="([^"]+)"/i);
      if (imgMatch?.[1]) thumb = decodeHtmlEntities(imgMatch[1]);
    }
    if (title.startsWith('Instagram ')) {
      const capMatch = embedHtml.match(/class="Caption"[^>]*>([\s\S]{1,120}?)</i);
      if (capMatch?.[1]?.trim()) title = capMatch[1].trim();
    }
  }

  const updatedSafety = classifyMetadataSafety(safety, { title });
  const preferred = variants[0] ?? null;

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety: updatedSafety,
    title,
    author,
    durationSeconds: null,
    thumbnailUrl: thumb,
    streams: variants,
    preferredStreamUrl: preferred ? preferred.proxyUrl : null,
    privacyEmbedUrl: embedPath,
    offlineCapable: variants.length > 0 || (await isYtdlpAvailable()),
    offlineNote:
      variants.length > 0
        ? 'Direct Instagram MP4 extracted without login or trackers; ready for instant download and Mountain Vault.'
        : 'Isolated Instagram embed active without ad popups.',
    ytdlpAvailable: await isYtdlpAvailable(),
  };
}

async function resolveDailymotionCloud(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  const id = extractDailymotionId(url);
  if (!id) return null;

  const [meta, cliptoDm] = await Promise.all([
    fetchJsonWithTimeout<{
      title?: string;
      duration?: number;
      owner?: { screenname?: string };
      posters?: Record<string, string>;
      qualities?: Record<string, { type?: string; url?: string }[]>;
    }>(`https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(id)}`),
    fetchCliptoMedias(url, `Dailymotion Video (${id})`, 'dm'),
  ]);

  const title = meta?.title || cliptoDm?.title || `Dailymotion Video (${id})`;
  const author = meta?.owner?.screenname || cliptoDm?.author || 'Dailymotion';
  const thumb = meta?.posters?.['720'] || meta?.posters?.['480'] || cliptoDm?.thumbnailUrl || null;
  const variants: MediaStreamVariant[] = [];

  if (cliptoDm?.variants.length) {
    for (const v of cliptoDm.variants) {
      variants.push({
        ...v,
        downloadUrl: buildDownloadUrl(v.url, title, v.isHls ? 'mp4' : v.ext, url),
      });
    }
  }

  if (variants.length === 0) {
    for (const [qKey, entries] of Object.entries(meta?.qualities ?? {})) {
      for (const entry of entries ?? []) {
        if (entry.url && /^https?:/i.test(entry.url)) {
          const playable = await verifyDirectStreamCandidate(entry.url, url);
          if (!playable) continue;
          const isHls = entry.type?.includes('mpegURL') || /\.m3u8/i.test(entry.url);
          const ext = isHls ? 'm3u8' : 'mp4';
          variants.push({
            id: `dm-${qKey}`,
            label: `${qKey.toUpperCase()} ${ext.toUpperCase()}`,
            ext,
            url: entry.url,
            proxyUrl: buildProxyUrl(entry.url),
            downloadUrl: buildDownloadUrl(entry.url, title, isHls ? 'mp4' : ext, url),
            qualityHeight: /^\d+$/.test(qKey) ? Number(qKey) : null,
            hasAudio: true,
            hasVideo: true,
            filesizeBytes: null,
            mimeType: isHls ? 'application/vnd.apple.mpegurl' : 'video/mp4',
            isHls,
          });
        }
      }
    }
  }
  variants.sort((a, b) => Number(a.isHls) - Number(b.isHls));
  const updatedSafety = classifyMetadataSafety(safety, { title });
  const preferred = variants.find((v) => !v.isHls) ?? variants[0] ?? null;

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety: updatedSafety,
    title,
    author,
    durationSeconds: meta?.duration ?? null,
    thumbnailUrl: thumb,
    streams: variants,
    preferredStreamUrl: preferred ? preferred.proxyUrl : null,
    privacyEmbedUrl: `https://www.dailymotion.com/embed/video/${id}?ui-start-screen-info=false`,
    offlineCapable: variants.some((v) => !v.isHls),
    offlineNote: 'Ad-free Dailymotion stream resolved without video pre-roll ads.',
    ytdlpAvailable: await isYtdlpAvailable(),
  };
}

async function resolveStreamableCloud(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  const id = extractStreamableId(url);
  if (!id) return null;
  const meta = await fetchJsonWithTimeout<{
    title?: string;
    thumbnail_url?: string;
    files?: Record<string, { url?: string; size?: number; duration?: number; height?: number }>;
  }>(`https://api.streamable.com/videos/${encodeURIComponent(id)}`);

  if (!meta?.files) return null;
  const title = meta.title || `Streamable (${id})`;
  const variants: MediaStreamVariant[] = [];
  let durationSeconds: number | null = null;

  for (const [k, f] of Object.entries(meta.files)) {
    const cleanFileUrl = f.url
      ?.replace(/^https?:(?=https?:\/\/)/i, '')
      .replace(/^\/\//, 'https://');
    if (cleanFileUrl && /^https?:\/\//i.test(cleanFileUrl)) {
      if (f.duration && !durationSeconds) durationSeconds = Math.round(f.duration);
      variants.push({
        id: `st-${k}`,
        label: f.height ? `${f.height}p MP4` : `${k.toUpperCase()} MP4`,
        ext: 'mp4',
        url: cleanFileUrl,
        proxyUrl: buildProxyUrl(cleanFileUrl),
        downloadUrl: buildDownloadUrl(cleanFileUrl, title, 'mp4', url),
        qualityHeight: f.height ?? null,
        hasAudio: true,
        hasVideo: true,
        filesizeBytes: f.size ?? null,
        mimeType: 'video/mp4',
        isHls: false,
      });
    }
  }

  if (variants.length === 0) return null;
  const updatedSafety = classifyMetadataSafety(safety, { title });

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety: updatedSafety,
    title,
    author: 'Streamable',
    durationSeconds,
    thumbnailUrl: meta.thumbnail_url ? (meta.thumbnail_url.startsWith('//') ? `https:${meta.thumbnail_url}` : meta.thumbnail_url) : null,
    streams: variants,
    preferredStreamUrl: variants[0].proxyUrl,
    privacyEmbedUrl: null,
    offlineCapable: true,
    offlineNote: 'Direct Streamable MP4 resolved for ad-free playback and Mountain Vault offline cache.',
    ytdlpAvailable: await isYtdlpAvailable(),
  };
}

async function resolveVimeoCloud(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  const id = extractVimeoId(url);
  if (!id) return null;
  const [oembed, playerHtml] = await Promise.all([
    fetchJsonWithTimeout<{
      title?: string;
      author_name?: string;
      duration?: number;
      thumbnail_url?: string;
    }>(`https://vimeo.com/api/oembed.json?url=${encodeURIComponent(url)}`),
    (async () => {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5500);
        const r = await fetch(`https://player.vimeo.com/video/${id}`, {
          signal: ctrl.signal,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Referer: 'https://vimeo.com/',
          },
        }).finally(() => clearTimeout(timer));
        return r.ok ? await r.text() : null;
      } catch {
        return null;
      }
    })(),
  ]);

  const title = oembed?.title || `Vimeo Video (${id})`;
  const variants: MediaStreamVariant[] = [];

  if (playerHtml) {
    const cfgStr = playerHtml.match(/window\.playerConfig\s*=\s*(\{[\s\S]*?\})\s*<\/script>/)?.[1];
    if (cfgStr) {
      try {
        const cfg = JSON.parse(cfgStr) as {
          request?: {
            files?: {
              progressive?: { url?: string; quality?: string; height?: number }[];
              hls?: { cdns?: Record<string, { url?: string; avc_url?: string }> };
            };
          };
        };
        const progressive = (cfg.request?.files?.progressive ?? []).sort(
          (a, b) => (b.height ?? 0) - (a.height ?? 0)
        );
        for (const p of progressive) {
          if (p.url && /^https?:/i.test(p.url)) {
            variants.push({
              id: `vm-mp4-${variants.length}`,
              label: `${p.quality || `${p.height ?? 720}p`} MP4`,
              ext: 'mp4',
              url: p.url,
              proxyUrl: buildProxyUrl(p.url, url),
              downloadUrl: buildDownloadUrl(p.url, title, 'mp4', url),
              qualityHeight: p.height ?? null,
              hasAudio: true,
              hasVideo: true,
              filesizeBytes: null,
              mimeType: 'video/mp4',
              isHls: false,
            });
          }
        }
        if (variants.length === 0) {
          const cdns = cfg.request?.files?.hls?.cdns ?? {};
          const avc =
            cdns.akfire_interconnect_quic?.avc_url ||
            cdns.fastly_skyfire?.avc_url ||
            Object.values(cdns)[0]?.avc_url ||
            Object.values(cdns)[0]?.url;
          if (avc && /^https?:/i.test(avc)) {
            variants.push({
              id: 'vm-hls-mp4',
              label: 'HD Video Stream (MP4/HLS)',
              ext: 'mp4',
              url: avc,
              proxyUrl: buildProxyUrl(avc, url),
              downloadUrl: buildDownloadUrl(avc, title, 'mp4', url),
              qualityHeight: 1080,
              hasAudio: true,
              hasVideo: true,
              filesizeBytes: null,
              mimeType: 'application/vnd.apple.mpegurl',
              isHls: true,
            });
          }
        }
      } catch {
        // Fallback to DNT embed
      }
    }
  }

  if (variants.length === 0) {
    const cliptoVm = await fetchCliptoMedias(url, title, 'vm');
    if (cliptoVm?.variants.length) {
      variants.push(...cliptoVm.variants);
    }
  }
  variants.sort((a, b) => Number(a.isHls) - Number(b.isHls));
  const updatedSafety = classifyMetadataSafety(safety, { title });
  const preferred = variants.find((v) => !v.isHls) ?? variants[0] ?? null;

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety: updatedSafety,
    title,
    author: oembed?.author_name || 'Vimeo Creator',
    durationSeconds: oembed?.duration ?? null,
    thumbnailUrl: oembed?.thumbnail_url ?? null,
    streams: variants,
    preferredStreamUrl: preferred ? preferred.proxyUrl : null,
    privacyEmbedUrl: `https://player.vimeo.com/video/${id}?dnt=1&title=0&byline=0&portrait=0`,
    offlineCapable: variants.some((v) => !v.isHls) || (await isYtdlpAvailable()),
    offlineNote:
      variants.length > 0
        ? 'Ad-free Vimeo video stream resolved for playback and direct video download.'
        : 'DNT-isolated Vimeo playback active.',
    ytdlpAvailable: await isYtdlpAvailable(),
  };
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractMetaTag(html: string, nameOrProp: string): string | null {
  const re = new RegExp(
    `<meta[^>]+(?:property|name)=["']${nameOrProp}["'][^>]+content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${nameOrProp}["']`,
    'i'
  );
  const m = html.match(re);
  return m ? decodeHtmlEntities(m[1] || m[2] || '') : null;
}

async function resolveRedditCloud(url: string, safety: SafetyReport): Promise<ResolvedMedia | null> {
  try {
    await assertSafeRemoteUrl(url);
    const base = url.split('?')[0].replace(/\/$/, '');
    if (!/reddit\.com/i.test(base)) return null;
    const listings = await fetchJsonWithTimeout<
      {
        data?: {
          children?: {
            data?: {
              title?: string;
              author?: string;
              over_18?: boolean;
              thumbnail?: string;
              secure_media?: {
                reddit_video?: {
                  fallback_url?: string;
                  hls_url?: string;
                  duration?: number;
                  height?: number;
                };
              };
            };
          }[];
        };
      }[]
    >(`${base}.json`);

    const post = listings?.[0]?.data?.children?.[0]?.data;
    const rv = post?.secure_media?.reddit_video;

    let title = post?.title || 'Reddit Video';
    let author = post?.author ? `u/${post.author}` : 'Reddit';
    let thumb = post?.thumbnail && /^https?:/i.test(post.thumbnail) ? post.thumbnail : null;
    let durationSeconds: number | null = rv?.duration ?? null;
    const variants: MediaStreamVariant[] = [];
    if (rv?.fallback_url && /^https?:/i.test(rv.fallback_url)) {
      variants.push({
        id: 'reddit-mp4',
        label: rv.height ? `${rv.height}p MP4` : 'Direct MP4',
        ext: 'mp4',
        url: rv.fallback_url,
        proxyUrl: buildProxyUrl(rv.fallback_url),
        downloadUrl: buildDownloadUrl(rv.fallback_url, title, 'mp4', url),
        qualityHeight: rv.height ?? null,
        hasAudio: false,
        hasVideo: true,
        filesizeBytes: null,
        mimeType: 'video/mp4',
        isHls: false,
      });
    }
    if (rv?.hls_url && /^https?:/i.test(rv.hls_url)) {
      variants.push({
        id: 'reddit-hls',
        label: 'HLS Adaptive',
        ext: 'm3u8',
        url: rv.hls_url,
        proxyUrl: buildProxyUrl(rv.hls_url),
        downloadUrl: buildDownloadUrl(rv.hls_url, title, 'mp4', url),
        qualityHeight: rv.height ?? null,
        hasAudio: true,
        hasVideo: true,
        filesizeBytes: null,
        mimeType: 'application/vnd.apple.mpegurl',
        isHls: true,
      });
    }

    // Fallback for cloud datacenter IPs where Reddit blocks .json: try rxddit.com og:video + Clipto
    if (variants.length === 0) {
      try {
        const rxUrl = base.replace(/^https?:\/\/(?:www\.|old\.|m\.)?reddit\.com/i, 'https://www.rxddit.com');
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4500);
        const rxRes = await fetch(rxUrl, {
          signal: ctrl.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' },
        }).finally(() => clearTimeout(timer));
        if (rxRes.ok) {
          const rxHtml = await rxRes.text();
          const rxTitle = extractMetaTag(rxHtml, 'og:title');
          if (rxTitle) title = rxTitle;
          const rxImg = extractMetaTag(rxHtml, 'og:image');
          if (rxImg && /^https?:\/\//i.test(rxImg)) thumb = rxImg;
          const rxVid =
            extractMetaTag(rxHtml, 'og:video:secure_url') ||
            extractMetaTag(rxHtml, 'og:video');
          if (rxVid && /^https?:\/\//i.test(rxVid) && (await verifyDirectStreamCandidate(rxVid))) {
            variants.push({
              id: 'reddit-rx-mp4',
              label: 'Direct MP4',
              ext: 'mp4',
              url: rxVid,
              proxyUrl: buildProxyUrl(rxVid, url),
              downloadUrl: buildDownloadUrl(rxVid, title, 'mp4', url),
              qualityHeight: 720,
              hasAudio: true,
              hasVideo: true,
              filesizeBytes: null,
              mimeType: 'video/mp4',
              isHls: false,
            });
          }
        }
      } catch {
        // continue
      }
    }

    if (variants.length === 0) {
      const cliptoRd = await fetchCliptoMedias(url, title, 'rd', 5000);
      if (cliptoRd?.variants.length) {
        if (cliptoRd.title) title = cliptoRd.title;
        if (cliptoRd.author) author = cliptoRd.author;
        if (cliptoRd.thumbnailUrl && !thumb) thumb = cliptoRd.thumbnailUrl;
        if (cliptoRd.durationSeconds && !durationSeconds) durationSeconds = cliptoRd.durationSeconds;
        variants.push(...cliptoRd.variants);
      }
    }

    if (variants.length === 0 && !post) return null;

    const updatedSafety = classifyMetadataSafety(safety, {
      title,
      possiblySensitive: post?.over_18,
    });
    const preferred = variants.find((v) => !v.isHls) ?? variants[0] ?? null;

    return {
      ok: true,
      engine: 'cloud-extractor',
      safety: updatedSafety,
      title,
      author,
      durationSeconds,
      thumbnailUrl: thumb,
      streams: variants,
      preferredStreamUrl: preferred ? preferred.proxyUrl : null,
      privacyEmbedUrl: `/api/proxy-page?url=${encodeURIComponent(url)}`,
      offlineCapable: variants.some((v) => !v.isHls),
      offlineNote: 'Reddit media resolved cleanly without surrounding feed scripts or ads.',
      ytdlpAvailable: await isYtdlpAvailable(),
    };
  } catch {
    return null;
  }
}

async function verifyDirectStreamCandidate(
  candidateUrl: string,
  refererPageUrl?: string,
  minSizeBytes = 0,
  customUserAgent?: string
): Promise<boolean> {
  try {
    await assertSafeRemoteUrl(candidateUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const ua =
      customUserAgent ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const baseHeaders: Record<string, string> = { 'User-Agent': ua };
    const headers: Record<string, string> = { ...baseHeaders };
    if (refererPageUrl) {
      try {
        const ref = new URL(refererPageUrl);
        headers.Referer = `${ref.origin}/`;
      } catch {
        // ignore
      }
    }

    let res = await fetch(candidateUrl, {
      method: 'HEAD',
      signal: controller.signal,
      headers,
    });

    if (res.status === 400 || res.status === 405 || res.status === 403 || res.status === 501) {
      res = await fetch(candidateUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: { ...headers, Range: 'bytes=0-1023' },
      });
      await res.body?.cancel().catch(() => { });
    }
    if (res.status === 403 && refererPageUrl) {
      res = await fetch(candidateUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: { ...baseHeaders, Range: 'bytes=0-1023' },
      });
      await res.body?.cancel().catch(() => { });
    }
    clearTimeout(timer);

    if (!res.ok && res.status !== 206) return false;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (
      ct.includes('text/html') ||
      ct.includes('application/json') ||
      ct.includes('text/plain') ||
      ct.includes('application/xhtml')
    ) {
      return false;
    }
    if (minSizeBytes > 0 && !ct.includes('mpegurl')) {
      const clHeader = res.headers.get('content-length');
      const crHeader = res.headers.get('content-range');
      const totalFromCr = crHeader?.match(/\/(\d+)$/)?.[1];
      const knownSize = totalFromCr ? Number(totalFromCr) : clHeader ? Number(clHeader) : null;
      if (knownSize !== null && Number.isFinite(knownSize) && knownSize > 0 && knownSize < minSizeBytes) {
        return false;
      }
    }
    return (
      ct.startsWith('video/') ||
      ct.startsWith('audio/') ||
      ct.includes('mpegurl') ||
      ct.startsWith('application/octet-stream')
    );
  } catch {
    return false;
  }
}

async function searchYouTubeVideoIdAccurate(query: string): Promise<string | null> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return null;

  // 1. Official YouTube InnerTube v1/search JSON API (works from all datacenter IPs without consent walls)
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20241120.01.00',
            hl: 'id',
            gl: 'ID',
          },
        },
        query: cleanQuery,
      }),
    }).finally(() => clearTimeout(timer));

    if (res.ok) {
      const text = await res.text();
      const vidId = text.match(/"videoRenderer"\s*:\s*\{\s*"videoId"\s*:\s*"([a-zA-Z0-9_-]{11})"/)?.[1] ||
        text.match(/"videoId"\s*:\s*"([a-zA-Z0-9_-]{11})"/)?.[1];
      if (vidId) return vidId;
    }
  } catch {
    // Fall through to Yahoo Video Search
  }

  // 2. Yahoo Video Search (accurate query matching, no decoy trending feed)
  try {
    const yhHtml = await fetchTextBounded(
      `https://video.search.yahoo.com/search/video?p=${encodeURIComponent(cleanQuery)}`
    );
    if (yhHtml) {
      const decodedYh = yhHtml
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/%2F/gi, '/')
        .replace(/%3F/gi, '?')
        .replace(/%3D/gi, '=');
      const yhVid = decodedYh.match(/youtube\.com\/watch\?v=([a-zA-Z0-9_-]{11})/)?.[1];
      if (yhVid) return yhVid;
    }
  } catch {
    // Fall through
  }

  // 3. YouTube HTML search with consent cookie
  const ytSearchHtml = await fetchTextBounded(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQuery)}`
  );
  return ytSearchHtml?.match(/"videoId"\s*:\s*"([a-zA-Z0-9_-]{11})"/)?.[1] || null;
}

async function resolveBingMidExactVideoUrl(
  bingPageUrl: string,
  mid: string,
  query: string
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const desktopUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
    const bRes = await fetch(bingPageUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': desktopUa,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    if (!bRes.ok) return null;
    const cookies =
      typeof bRes.headers.getSetCookie === 'function'
        ? bRes.headers
          .getSetCookie()
          .map((c) => c.split(';')[0])
          .join('; ')
        : bRes.headers.get('set-cookie') || '';
    const rawHtml = await bRes.text();
    const decoded = rawHtml.replace(/&quot;/g, '"').replace(/&amp;/g, '&');

    // 1. Check if the exact mid has an inline JSON block in the HTML
    const escapedMid = mid.replace(/[^a-zA-Z0-9_-]/g, '');
    const sameObjRe1 = new RegExp(
      `\\{[^{}]*"mid"\\s*:\\s*"${escapedMid}"[^{}]*"murl"\\s*:\\s*"(https?:\\/\\/[^"]+)"`,
      'i'
    );
    const sameObjRe2 = new RegExp(
      `\\{[^{}]*"murl"\\s*:\\s*"(https?:\\/\\/[^"]+)"[^{}]*"mid"\\s*:\\s*"${escapedMid}"`,
      'i'
    );
    const inlineMatch = decoded.match(sameObjRe1)?.[1] || decoded.match(sameObjRe2)?.[1];
    if (inlineMatch) return inlineMatch;

    // 2. Call Bing's internal VideoDetailRequestController endpoint (/videos/api/custom/details?id=<mid>)
    const pqs = decoded.match(/"persistedQueryStrings"\s*:\s*"([^"]+)"/)?.[1];
    if (pqs) {
      const apiUrl = `https://www.bing.com/videos/api/custom/details?vdpp=rvrv&mmcaptn=Bing.Video&modules=videoresult&id=${encodeURIComponent(
        mid
      )}&q=${encodeURIComponent(query)}&${pqs}`;
      const apiRes = await fetch(apiUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': desktopUa,
          Cookie: cookies,
          Referer: bingPageUrl,
          Accept: 'application/json, text/plain, */*',
        },
      });
      if (apiRes.ok) {
        const data = (await apiRes.json().catch(() => null)) as {
          videoResult?: {
            contentUrl?: string;
            hostPageUrl?: string;
            embedHtml?: string;
          };
        } | null;
        const vr = data?.videoResult;
        if (vr?.contentUrl && /^https?:\/\//i.test(vr.contentUrl)) return vr.contentUrl;
        if (vr?.hostPageUrl && /^https?:\/\//i.test(vr.hostPageUrl)) return vr.hostPageUrl;
        const iframeSrc = vr?.embedHtml?.match(/src=["'](https?:\/\/[^"']+)["']/i)?.[1];
        if (iframeSrc) return iframeSrc;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveSearchOrPortalVideoCloud(
  url: string,
  safety: SafetyReport
): Promise<ResolvedMedia | null> {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.toLowerCase();

    // 1. Bing Videos / Google Video Search / Yahoo Video Search / DuckDuckGo / YouTube Search Results
    const isBingVideos = host.endsWith('bing.com') && path.startsWith('/videos');
    const isGoogleSearch =
      (host.includes('google.') && (path === '/search' || path === '/url' || path === '/imgres')) ||
      (host.endsWith('youtube.com') && path === '/results');
    const isYahooVideo = host.includes('yahoo.com') && (host.startsWith('video.') || path.includes('video'));
    const isYandexVideo = host.includes('yandex.') && path.startsWith('/video');
    const isDdgSearch = host.endsWith('duckduckgo.com') && u.searchParams.has('q');

    if (isBingVideos || isGoogleSearch || isYahooVideo || isYandexVideo || isDdgSearch) {
      let targetVideoUrl: string | null = null;

      const directParam =
        u.searchParams.get('murl') ||
        u.searchParams.get('purl') ||
        u.searchParams.get('url') ||
        u.searchParams.get('ru');
      if (directParam && /^https?:\/\//i.test(directParam) && directParam !== url) {
        targetVideoUrl = directParam;
      }

      const query =
        u.searchParams.get('q') ||
        u.searchParams.get('search_query') ||
        u.searchParams.get('p') ||
        u.searchParams.get('text') ||
        '';
      const mid = u.searchParams.get('mid') || '';

      // If Bing Video has a specific mid, resolve that exact mid via Bing's VideoDetails API
      if (!targetVideoUrl && isBingVideos && mid) {
        targetVideoUrl = await resolveBingMidExactVideoUrl(url, mid, query);
      }

      // Only perform a search-query lookup when the user pasted a search results URL without a specific video mid
      if (!targetVideoUrl && !mid && query.trim()) {
        const topVidId = await searchYouTubeVideoIdAccurate(query);
        if (topVidId) {
          targetVideoUrl = `https://www.youtube.com/watch?v=${topVidId}`;
        }
      }

      if (targetVideoUrl && targetVideoUrl !== url) {
        let targetSafety: SafetyReport = safety;
        try {
          const parsedTarget = new URL(targetVideoUrl);
          targetSafety = {
            ...safety,
            sanitizedUrl: targetVideoUrl,
            hostname: parsedTarget.hostname,
            sourceType: detectSourcePlatform(parsedTarget),
          };
        } catch {
          // Keep existing safety metadata
        }

        const ytId = extractYouTubeId(targetVideoUrl);
        if (ytId) {
          const resolvedYt = await resolveYouTubeCloud(
            `https://www.youtube.com/watch?v=${ytId}`,
            { ...targetSafety, sourceType: 'youtube' }
          );
          if (resolvedYt) {
            return {
              ...resolvedYt,
              offlineNote:
                'Unwrapped search engine video link to the exact underlying video with pre-roll ads stripped.',
            };
          }
        }
        const dmId = extractDailymotionId(targetVideoUrl);
        if (dmId) {
          return resolveDailymotionCloud(targetVideoUrl, { ...targetSafety, sourceType: 'dailymotion' });
        }
        const ttId = extractTikTokId(targetVideoUrl);
        if (ttId) {
          return resolveTikTokCloud(targetVideoUrl, { ...targetSafety, sourceType: 'tiktok' });
        }
        const vmId = extractVimeoId(targetVideoUrl);
        if (vmId) {
          return resolveVimeoCloud(targetVideoUrl, { ...targetSafety, sourceType: 'vimeo' });
        }
        const igCode = extractInstagramShortcode(targetVideoUrl);
        if (igCode) {
          return resolveInstagramCloud(targetVideoUrl, { ...targetSafety, sourceType: 'instagram' });
        }
        const twInfo = extractTweetInfo(targetVideoUrl);
        if (twInfo) {
          return resolveXCloud(targetVideoUrl, { ...targetSafety, sourceType: 'x' });
        }
        const directMedia = await resolveDirectMedia(targetVideoUrl, targetSafety);
        if (directMedia) return directMedia;
      }
    }

    // 2. LinkedIn Posts, Feed Updates, Videos & Articles (Login-free & Ad-free)
    if (host === 'linkedin.com' || host.endsWith('.linkedin.com') || host === 'lnkd.in') {
      const liHtml = await fetchTextBounded(url);
      const variants: MediaStreamVariant[] = [];
      let title =
        (liHtml &&
          (extractMetaTag(liHtml, 'og:title') ||
            extractMetaTag(liHtml, 'twitter:title') ||
            liHtml.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim())) ||
        'LinkedIn Post & Video';
      title = decodeHtmlEntities(title);
      const thumb = (liHtml && extractMetaTag(liHtml, 'og:image')) || null;

      if (liHtml) {
        const decodedLi = decodeHtmlEntities(liHtml);
        for (const mp4Match of decodedLi.matchAll(
          /https:\/\/dms\.licdn\.com\/playlist\/vid\/[^\s"'<>\\]+/gi
        )) {
          const cleanUrl = mp4Match[0].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
          if (!variants.some((v) => v.url === cleanUrl)) {
            variants.push({
              id: `li-mp4-${variants.length}`,
              label: variants.length === 0 ? 'HD MP4' : `Stream ${variants.length + 1}`,
              ext: 'mp4',
              url: cleanUrl,
              proxyUrl: buildProxyUrl(cleanUrl, url),
              downloadUrl: buildDownloadUrl(cleanUrl, title, 'mp4', url),
              qualityHeight: 720,
              hasAudio: true,
              hasVideo: true,
              filesizeBytes: null,
              mimeType: 'video/mp4',
              isHls: false,
            });
          }
        }
      }

      const urnMatch =
        url.match(/urn:li:(activity|ugcPost|share):(\d{15,22})/i) ||
        url.match(/-(activity|ugcPost|share)-(\d{15,22})/i) ||
        liHtml?.match(/urn:li:(activity|ugcPost|share):(\d{15,22})/i);

      const embedUrl = urnMatch
        ? `https://www.linkedin.com/embed/feed/update/urn:li:${urnMatch[1]}:${urnMatch[2]}`
        : `/api/proxy-page?url=${encodeURIComponent(url)}`;

      const preferred = variants[0] ?? null;
      return {
        ok: true,
        engine: 'cloud-extractor',
        safety,
        title,
        author: 'LinkedIn',
        durationSeconds: null,
        thumbnailUrl: thumb,
        streams: variants,
        preferredStreamUrl: preferred ? preferred.proxyUrl : null,
        privacyEmbedUrl: embedUrl,
        offlineCapable: variants.length > 0,
        offlineNote:
          variants.length > 0
            ? 'Direct LinkedIn video stream extracted without login wall; ready for offline Mountain Vault.'
            : 'Login-free LinkedIn embed active with sign-in walls and tracking scripts stripped.',
        ytdlpAvailable: await isYtdlpAvailable(),
      };
    }

    // 3. Threads (threads.net / threads.com) Posts & Videos (Login-free & Ad-free)
    if (
      host === 'threads.net' ||
      host.endsWith('.threads.net') ||
      host === 'threads.com' ||
      host.endsWith('.threads.com')
    ) {
      const codeMatch = u.pathname.match(/\/(?:@[^/]+\/post|t|post)\/([a-zA-Z0-9_-]+)/i);
      const code = codeMatch?.[1] || null;
      const embedUrl = code
        ? `https://www.threads.net/t/${code}/embed`
        : `/api/proxy-page?url=${encodeURIComponent(url)}`;

      const embedHtml = code ? await fetchTextBounded(embedUrl) : await fetchTextBounded(url);
      const variants: MediaStreamVariant[] = [];
      let title = `Threads Post${code ? ` (${code})` : ''}`;
      let thumb: string | null = null;

      if (embedHtml) {
        const metaThreadVid =
          extractMetaTag(embedHtml, 'og:video:secure_url') ||
          extractMetaTag(embedHtml, 'og:video');
        const vidMatch =
          embedHtml.match(/<video[^>]+src=["']([^"']+)["']/i) ||
          embedHtml.match(/"video_versions"\s*:\s*\[\s*\{\s*[^}]*"url"\s*:\s*"([^"]+)"/i);
        const rawThreadVid = vidMatch?.[1] || metaThreadVid;
        if (rawThreadVid) {
          const cleanVid = decodeHtmlEntities(
            rawThreadVid.replace(/\\u0026/g, '&').replace(/\\\//g, '/')
          );
          if (/^https?:\/\//i.test(cleanVid)) {
            variants.push({
              id: 'threads-mp4',
              label: 'Direct MP4',
              ext: 'mp4',
              url: cleanVid,
              proxyUrl: buildProxyUrl(cleanVid, url),
              downloadUrl: buildDownloadUrl(cleanVid, title, 'mp4', url),
              qualityHeight: 720,
              hasAudio: true,
              hasVideo: true,
              filesizeBytes: null,
              mimeType: 'video/mp4',
              isHls: false,
            });
          }
        }
        const ogTitle = extractMetaTag(embedHtml, 'og:title');
        if (ogTitle) title = ogTitle;
        const ogImg = extractMetaTag(embedHtml, 'og:image');
        if (ogImg) thumb = ogImg;
      }

      const preferred = variants[0] ?? null;
      const safeThreadsEmbed = embedUrl.startsWith('/api/proxy-page')
        ? embedUrl
        : `/api/proxy-page?url=${encodeURIComponent(embedUrl)}`;
      return {
        ok: true,
        engine: 'cloud-extractor',
        safety,
        title,
        author: 'Threads',
        durationSeconds: null,
        thumbnailUrl: thumb,
        streams: variants,
        preferredStreamUrl: preferred ? preferred.proxyUrl : null,
        privacyEmbedUrl: safeThreadsEmbed,
        offlineCapable: variants.length > 0,
        offlineNote:
          variants.length > 0
            ? 'Direct Threads MP4 extracted without login or app prompts; ready for offline Mountain Vault.'
            : 'Login-free Threads reader active without app install walls, framing blocks, or ads.',
        ytdlpAvailable: await isYtdlpAvailable(),
      };
    }

    // 4. Facebook Video / Reel / Watch / Post (Login-free & Ad-free)
    if (
      host === 'facebook.com' ||
      host.endsWith('.facebook.com') ||
      host === 'fb.watch' ||
      host === 'fb.com'
    ) {
      const isPostOnly = /\/posts\/|\/permalink|story_fbid=/i.test(url) && !/\/videos\/|\/reel\/|\/watch/i.test(url);
      const fbPluginUrl = isPostOnly
        ? `https://www.facebook.com/plugins/post.php?href=${encodeURIComponent(url)}&show_text=true`
        : `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(url)}&show_text=false`;

      // Fetch the isolated single-video plugin HTML first so we never match unrelated recommended feed videos
      const [pluginHtml, fbHtml] = await Promise.all([
        isPostOnly ? Promise.resolve(null) : fetchTextBounded(fbPluginUrl),
        fetchTextBounded(url),
      ]);
      const variants: MediaStreamVariant[] = [];
      const title =
        (fbHtml && (extractMetaTag(fbHtml, 'og:title') || extractMetaTag(fbHtml, 'twitter:title'))) ||
        'Facebook Video';
      const thumb = (fbHtml && extractMetaTag(fbHtml, 'og:image')) || null;

      const streamSourceHtml = pluginHtml || fbHtml;
      if (streamSourceHtml) {
        const hdMatch =
          streamSourceHtml.match(/"hd_src_no_ratelimit"\s*:\s*"([^"]+)"/) ||
          streamSourceHtml.match(/"hd_src"\s*:\s*"([^"]+)"/) ||
          streamSourceHtml.match(/"playable_url_quality_hd"\s*:\s*"([^"]+)"/) ||
          streamSourceHtml.match(/"browser_native_hd_url"\s*:\s*"([^"]+)"/);
        const sdMatch =
          streamSourceHtml.match(/"sd_src_no_ratelimit"\s*:\s*"([^"]+)"/) ||
          streamSourceHtml.match(/"sd_src"\s*:\s*"([^"]+)"/) ||
          streamSourceHtml.match(/"playable_url"\s*:\s*"([^"]+)"/) ||
          streamSourceHtml.match(/"browser_native_sd_url"\s*:\s*"([^"]+)"/);
        for (const [label, raw] of [
          ['HD MP4', hdMatch?.[1]],
          ['SD MP4', sdMatch?.[1]],
        ] as const) {
          if (raw) {
            const clean = raw.replace(/\\u0025/g, '%').replace(/\\u0026/g, '&').replace(/\\\//g, '/');
            if (/^https?:\/\//i.test(clean) && !variants.some((v) => v.url === clean)) {
              variants.push({
                id: `fb-${variants.length}`,
                label,
                ext: 'mp4',
                url: clean,
                proxyUrl: buildProxyUrl(clean, url),
                downloadUrl: buildDownloadUrl(clean, title, 'mp4', url),
                qualityHeight: label === 'HD MP4' ? 720 : 360,
                hasAudio: true,
                hasVideo: true,
                filesizeBytes: null,
                mimeType: 'video/mp4',
                isHls: false,
              });
            }
          }
        }
      }

      if (variants.length === 0 && !isPostOnly) {
        const cliptoFb = await fetchCliptoMedias(url, title, 'fb');
        if (cliptoFb?.variants.length) {
          variants.push(...cliptoFb.variants);
        }
      }

      const preferred = variants[0] ?? null;
      return {
        ok: true,
        engine: 'cloud-extractor',
        safety,
        title,
        author: 'Facebook',
        durationSeconds: null,
        thumbnailUrl: thumb,
        streams: variants,
        preferredStreamUrl: preferred ? preferred.proxyUrl : null,
        privacyEmbedUrl: fbPluginUrl,
        offlineCapable: variants.length > 0,
        offlineNote: 'Login-free isolated Facebook player active without surrounding feed ads.',
        ytdlpAvailable: await isYtdlpAvailable(),
      };
    }

    // 3. Pinterest Video Pins
    if (host.includes('pinterest.') || host === 'pin.it') {
      const pinHtml = await fetchTextBounded(url);
      if (pinHtml) {
        const pinMp4 = pinHtml.match(/https:\/\/v1\.pinimg\.com\/videos\/[^\s"'<>\\]+\.mp4/i)?.[0];
        if (pinMp4) {
          const title = extractMetaTag(pinHtml, 'og:title') || 'Pinterest Video';
          const thumb = extractMetaTag(pinHtml, 'og:image') || null;
          const variant: MediaStreamVariant = {
            id: 'pin-mp4',
            label: 'Direct MP4',
            ext: 'mp4',
            url: pinMp4,
            proxyUrl: buildProxyUrl(pinMp4, url),
            downloadUrl: buildDownloadUrl(pinMp4, title, 'mp4', url),
            qualityHeight: 720,
            hasAudio: true,
            hasVideo: true,
            filesizeBytes: null,
            mimeType: 'video/mp4',
            isHls: false,
          };
          return {
            ok: true,
            engine: 'cloud-extractor',
            safety,
            title,
            author: 'Pinterest',
            durationSeconds: null,
            thumbnailUrl: thumb,
            streams: [variant],
            preferredStreamUrl: variant.proxyUrl,
            privacyEmbedUrl: null,
            offlineCapable: true,
            offlineNote: 'Direct Pinterest MP4 extracted for ad-free playback and offline vault.',
            ytdlpAvailable: await isYtdlpAvailable(),
          };
        }
      }
    }

    // 4. Bilibili Video
    if (host.endsWith('bilibili.com')) {
      const bvid = u.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/i)?.[1];
      if (bvid) {
        return {
          ok: true,
          engine: 'cloud-extractor',
          safety,
          title: `Bilibili Video (${bvid})`,
          author: 'Bilibili',
          durationSeconds: null,
          thumbnailUrl: null,
          streams: [],
          preferredStreamUrl: null,
          privacyEmbedUrl: `https://player.bilibili.com/player.html?bvid=${bvid}&high_quality=1&autoplay=1`,
          offlineCapable: await isYtdlpAvailable(),
          offlineNote: 'Isolated Bilibili player active without page popups.',
          ytdlpAvailable: await isYtdlpAvailable(),
        };
      }
    }

    // 5. Rumble Direct MP4 Extractor (via oEmbed + embedJS JSON + Clipto fallback)
    if (host === 'rumble.com' || host.endsWith('.rumble.com')) {
      const oembed = await fetchJsonWithTimeout<{
        title?: string;
        author_name?: string;
        thumbnail_url?: string;
        duration?: number;
        html?: string;
      }>(`https://rumble.com/api/Media/oembed.json?url=${encodeURIComponent(url)}`, 5000);
      const embedId =
        oembed?.html?.match(/\/embed\/([a-z0-9]+)/i)?.[1] ||
        u.pathname.match(/^\/embed\/([a-z0-9]+)/i)?.[1] ||
        null;

      let title = oembed?.title || 'Rumble Video';
      const author = oembed?.author_name || 'Rumble';
      let thumb = oembed?.thumbnail_url || null;
      let durationSeconds = oembed?.duration ?? null;
      const variants: MediaStreamVariant[] = [];

      if (embedId) {
        const ej = await fetchJsonWithTimeout<{
          title?: string;
          duration?: number;
          i?: string;
          ua?: { mp4?: Record<string, { url?: string; meta?: { size?: number; h?: number } }> };
          u?: { mp4?: { url?: string } };
        }>(`https://rumble.com/embedJS/u3/?request=video&ver=2&v=${encodeURIComponent(embedId)}`, 5000);

        if (ej?.title) title = ej.title;
        if (ej?.duration && !durationSeconds) durationSeconds = ej.duration;
        if (ej?.i && !thumb) thumb = ej.i;

        const mp4Entries = Object.entries(ej?.ua?.mp4 ?? {})
          .filter(([, v]) => v?.url && /^https?:\/\//i.test(v.url))
          .sort((a, b) => (Number(b[0]) || b[1].meta?.h || 0) - (Number(a[0]) || a[1].meta?.h || 0));

        for (const [q, info] of mp4Entries) {
          if (!info.url) continue;
          const h = info.meta?.h ?? (Number(q) || 480);
          variants.push({
            id: `rumble-${q}`,
            label: `${h}p MP4`,
            ext: 'mp4',
            url: info.url,
            proxyUrl: buildProxyUrl(info.url, url),
            downloadUrl: buildDownloadUrl(info.url, title, 'mp4', url),
            qualityHeight: h,
            hasAudio: true,
            hasVideo: true,
            filesizeBytes: info.meta?.size ?? null,
            mimeType: 'video/mp4',
            isHls: false,
          });
        }
        if (variants.length === 0 && ej?.u?.mp4?.url && /^https?:\/\//i.test(ej.u.mp4.url)) {
          variants.push({
            id: 'rumble-direct',
            label: 'Direct MP4',
            ext: 'mp4',
            url: ej.u.mp4.url,
            proxyUrl: buildProxyUrl(ej.u.mp4.url, url),
            downloadUrl: buildDownloadUrl(ej.u.mp4.url, title, 'mp4', url),
            qualityHeight: 480,
            hasAudio: true,
            hasVideo: true,
            filesizeBytes: null,
            mimeType: 'video/mp4',
            isHls: false,
          });
        }
      }

      if (variants.length === 0) {
        const cliptoRm = await fetchCliptoMedias(url, title, 'rm', 5500);
        if (cliptoRm?.variants.length) {
          variants.push(...cliptoRm.variants);
        }
      }

      const preferred = variants[0] ?? null;
      return {
        ok: true,
        engine: 'cloud-extractor',
        safety: classifyMetadataSafety(safety, { title }),
        title,
        author,
        durationSeconds,
        thumbnailUrl: thumb,
        streams: variants,
        preferredStreamUrl: preferred ? preferred.proxyUrl : null,
        privacyEmbedUrl: embedId
          ? `https://rumble.com/embed/${embedId}/`
          : `/api/proxy-page?url=${encodeURIComponent(url)}`,
        offlineCapable: variants.length > 0,
        offlineNote:
          variants.length > 0
            ? 'Direct Rumble MP4 extracted cleanly with page ads stripped; ready for download and offline vault.'
            : 'Isolated Rumble embed active without surrounding page ads.',
        ytdlpAvailable: await isYtdlpAvailable(),
      };
    }

    // 6. Bluesky Video Posts (official public XRPC API)
    if (host === 'bsky.app' || host.endsWith('.bsky.app')) {
      const bskyMatch = u.pathname.match(/^\/profile\/([^/]+)\/post\/([a-zA-Z0-9]+)/i);
      if (bskyMatch) {
        const [, actor, rkey] = bskyMatch;
        const atUri = `at://${actor}/app.bsky.feed.post/${rkey}`;
        const thread = await fetchJsonWithTimeout<{
          thread?: {
            post?: {
              author?: { displayName?: string; handle?: string };
              record?: { text?: string };
              embed?: {
                playlist?: string;
                thumbnail?: string;
                media?: { playlist?: string; thumbnail?: string };
              };
            };
          };
        }>(
          `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=${encodeURIComponent(atUri)}&depth=0`,
          5000
        );
        const post = thread?.thread?.post;
        if (post) {
          const title = post.record?.text?.slice(0, 96)?.trim() || `Bluesky Post (${rkey})`;
          const author = post.author?.displayName || `@${post.author?.handle || actor}`;
          const playlist = post.embed?.playlist || post.embed?.media?.playlist || null;
          const thumb = post.embed?.thumbnail || post.embed?.media?.thumbnail || null;
          const variants: MediaStreamVariant[] = [];
          if (playlist && /^https?:\/\//i.test(playlist)) {
            variants.push({
              id: 'bsky-hls',
              label: 'HD Video Stream (HLS/MP4)',
              ext: 'm3u8',
              url: playlist,
              proxyUrl: buildProxyUrl(playlist, url),
              downloadUrl: buildDownloadUrl(playlist, title, 'mp4', url),
              qualityHeight: 720,
              hasAudio: true,
              hasVideo: true,
              filesizeBytes: null,
              mimeType: 'application/vnd.apple.mpegurl',
              isHls: true,
            });
          }
          return {
            ok: true,
            engine: 'cloud-extractor',
            safety: classifyMetadataSafety(safety, { title }),
            title,
            author,
            durationSeconds: null,
            thumbnailUrl: thumb,
            streams: variants,
            preferredStreamUrl: variants[0]?.proxyUrl ?? null,
            privacyEmbedUrl: `/api/proxy-page?url=${encodeURIComponent(url)}`,
            offlineCapable: false,
            offlineNote:
              variants.length > 0
                ? 'Bluesky video stream extracted via official public API; ready for ad-free playback and video download.'
                : 'Isolated Bluesky post view active.',
            ytdlpAvailable: await isYtdlpAvailable(),
          };
        }
      }
    }

    // 7. PeerTube federated video instances (/w/<shortUUID> or /videos/watch/<uuid>)
    const ptMatch = u.pathname.match(/^\/(?:w|videos\/watch)\/([a-zA-Z0-9-]{8,40})\/?$/i);
    if (ptMatch && !/youtube|vimeo|dailymotion|tiktok|instagram|facebook|twitter|x\.com/i.test(host)) {
      const ptId = ptMatch[1];
      const ptMeta = await fetchJsonWithTimeout<{
        name?: string;
        duration?: number;
        thumbnailPath?: string;
        account?: { displayName?: string; name?: string };
        files?: { fileDownloadUrl?: string; fileUrl?: string; size?: number; resolution?: { id?: number; label?: string } }[];
        streamingPlaylists?: {
          playlistUrl?: string;
          files?: { fileDownloadUrl?: string; fileUrl?: string; size?: number; resolution?: { id?: number; label?: string } }[];
        }[];
      }>(`${u.origin}/api/v1/videos/${encodeURIComponent(ptId)}`, 4500);

      if (ptMeta?.name) {
        const title = ptMeta.name;
        const author = ptMeta.account?.displayName || ptMeta.account?.name || safety.hostname;
        const thumb = ptMeta.thumbnailPath ? new URL(ptMeta.thumbnailPath, u.origin).toString() : null;
        const variants: MediaStreamVariant[] = [];

        const rawFiles = [
          ...(ptMeta.files ?? []),
          ...((ptMeta.streamingPlaylists ?? []).flatMap((sp) => sp.files ?? [])),
        ]
          .filter((f) => Boolean(f.fileDownloadUrl || f.fileUrl))
          .sort((a, b) => (b.resolution?.id ?? 0) - (a.resolution?.id ?? 0));

        for (const f of rawFiles) {
          const direct = f.fileDownloadUrl || f.fileUrl!;
          if (!/^https?:\/\//i.test(direct) || variants.some((v) => v.url === direct)) continue;
          const h = f.resolution?.id ?? null;
          variants.push({
            id: `pt-mp4-${variants.length}`,
            label: `${f.resolution?.label || (h ? `${h}p` : 'HD')} MP4`,
            ext: 'mp4',
            url: direct,
            proxyUrl: buildProxyUrl(direct, url),
            downloadUrl: buildDownloadUrl(direct, title, 'mp4', url),
            qualityHeight: h,
            hasAudio: true,
            hasVideo: true,
            filesizeBytes: f.size ?? null,
            mimeType: 'video/mp4',
            isHls: false,
          });
          if (variants.length >= 3) break;
        }

        if (variants.length === 0 && ptMeta.streamingPlaylists?.[0]?.playlistUrl) {
          const hls = ptMeta.streamingPlaylists[0].playlistUrl;
          variants.push({
            id: 'pt-hls',
            label: 'HLS Stream',
            ext: 'm3u8',
            url: hls,
            proxyUrl: buildProxyUrl(hls, url),
            downloadUrl: buildDownloadUrl(hls, title, 'mp4', url),
            qualityHeight: 1080,
            hasAudio: true,
            hasVideo: true,
            filesizeBytes: null,
            mimeType: 'application/vnd.apple.mpegurl',
            isHls: true,
          });
        }

        return {
          ok: true,
          engine: 'cloud-extractor',
          safety: classifyMetadataSafety(safety, { title }),
          title,
          author,
          durationSeconds: ptMeta.duration ?? null,
          thumbnailUrl: thumb,
          streams: variants,
          preferredStreamUrl: variants[0]?.proxyUrl ?? null,
          privacyEmbedUrl: `${u.origin}/videos/embed/${encodeURIComponent(ptId)}`,
          offlineCapable: variants.some((v) => !v.isHls),
          offlineNote: 'Direct PeerTube MP4 extracted cleanly for ad-free playback and download.',
          ytdlpAvailable: await isYtdlpAvailable(),
        };
      }
    }

    return null;
  } catch {
    return null;
  }
}

const PREVIEW_OR_DECO_MEDIA_RE =
  /(?:^|[/_.-])(preview|trailer|teaser|thumb|motionthumb|hover|sample|promo|preroll|advert|banner|hero|bg|background|loop|loader|placeholder|intro|bumper)(?:[/_.-]|\.(?:mp4|webm|m3u8)|$)/i;

async function resolveAnyWebVideoPage(
  url: string,
  safety: SafetyReport,
  _platform: SourcePlatform
): Promise<ResolvedMedia | null> {
  try {
    await assertSafeRemoteUrl(url);
  } catch {
    return null;
  }

  const page = await fetchWebPageWithHeaders(url);
  if (!page) return null;

  const finalUrl = page.finalUrl || url;
  // If the URL directly responded with video/* or HLS mpegurl, return direct media immediately without a second fetch
  if (page.contentType.startsWith('video/') || page.contentType.includes('mpegurl')) {
    const isHls = page.contentType.includes('mpegurl') || /\.m3u8(\?|#|$)/i.test(finalUrl);
    const ext = isHls ? 'm3u8' : finalUrl.match(/\.(webm|mov|ogv|m4v)/i)?.[1]?.toLowerCase() ?? 'mp4';
    const rawName = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'Direct Video Stream');
    const directTitle = rawName.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ') || 'Direct Video Stream';
    const variant: MediaStreamVariant = {
      id: 'direct-web-source',
      label: isHls ? 'HLS Stream' : `Direct ${ext.toUpperCase()}`,
      ext,
      url: finalUrl,
      proxyUrl: buildProxyUrl(finalUrl),
      downloadUrl: buildDownloadUrl(finalUrl, directTitle, isHls ? 'mp4' : ext),
      qualityHeight: null,
      hasAudio: true,
      hasVideo: true,
      filesizeBytes: null,
      mimeType: isHls ? 'application/vnd.apple.mpegurl' : `video/${ext}`,
      isHls,
    };
    return {
      ok: true,
      engine: 'cloud-direct',
      safety,
      title: directTitle,
      author: safety.hostname,
      durationSeconds: null,
      thumbnailUrl: null,
      streams: [variant],
      preferredStreamUrl: variant.proxyUrl,
      privacyEmbedUrl: null,
      offlineCapable: !isHls,
      offlineNote: 'Direct stream verified; ready for playback, download, and offline Mountain Vault caching.',
      ytdlpAvailable: await isYtdlpAvailable(),
    };
  }

  const html = page.html;
  if (!html) return null;

  const candidateUrls: { url: string; authoritative: boolean }[] = [];
  const metaVid =
    extractMetaTag(html, 'og:video:secure_url') ||
    extractMetaTag(html, 'og:video:url') ||
    extractMetaTag(html, 'og:video') ||
    extractMetaTag(html, 'twitter:player:stream');
  if (metaVid) candidateUrls.push({ url: metaVid, authoritative: true });

  // Extract primary <video>/<source> elements (including data-src / data-video-url / data-mp4 / data-hls) while skipping decorative loop+muted clips
  for (const tagMatch of html.matchAll(/<(?:video|source)\b([^>]+)>/gi)) {
    const attrs = tagMatch[1] || '';
    if (/\bloop\b/i.test(attrs) && /\bmuted\b/i.test(attrs)) continue;
    const srcMatch = attrs.match(
      /\b(?:src|data-src|data-video-url|data-mp4|data-hls|data-stream)\s*=\s*["']([^"']+)["']/i
    );
    if (srcMatch?.[1]) {
      const candidate = decodeHtmlEntities(srcMatch[1]);
      if (!PREVIEW_OR_DECO_MEDIA_RE.test(candidate)) {
        candidateUrls.push({ url: candidate, authoritative: false });
      }
    }
    if (candidateUrls.length >= 12) break;
  }

  // Extract JSON-LD VideoObject contentUrl values (skipping previews/teasers)
  const jsonLdContentUrls = [...html.matchAll(/"contentUrl"\s*:\s*"([^"]+)"/gi)]
    .map((m) => m[1].replace(/\\\//g, '/'))
    .filter((u) => !PREVIEW_OR_DECO_MEDIA_RE.test(u));
  for (const ju of jsonLdContentUrls.slice(0, 3)) {
    candidateUrls.push({ url: ju, authoritative: true });
  }

  // Structured player config + inline media URL extraction for external sites (TED, W3Schools, JWPlayer, Video.js, Plyr, Mux, Next.js __NEXT_DATA__, etc.)
  const normalizedHtml = html.replace(/\\\//g, '/').replace(/\\u0026/gi, '&');
  const structuredMp4Urls = new Set<string>();
  const structuredHlsUrls = new Set<string>();
  for (const cfgMatch of normalizedHtml.matchAll(
    /(?:file|src|url|mp4|mp4Url|hls|hlsUrl|videoUrl|video_url|streamUrl|mediaUrl|playbackUrl|manifestUrl|playlist|hd_url|sd_url|fallback|downloadUrl|contentUrl)["']?\s*[:=]\s*["']((?:https?:\/\/|\/)[^"'\s<>\\]+\.(?:mp4|webm|m4v|mov|m3u8)(?:\?[^"'\s<>\\]*)?)["']/gi
  )) {
    const raw = decodeHtmlEntities(cfgMatch[1]);
    if (PREVIEW_OR_DECO_MEDIA_RE.test(raw)) continue;
    if (/\.m3u8(\?|#|$)/i.test(raw)) {
      if (structuredHlsUrls.size < 3) structuredHlsUrls.add(raw);
    } else if (structuredMp4Urls.size < 6) {
      structuredMp4Urls.add(raw);
    }
    if (structuredMp4Urls.size >= 6 && structuredHlsUrls.size >= 3) break;
  }
  for (const muxMatch of normalizedHtml.matchAll(/https:\/\/stream\.mux\.com\/[a-zA-Z0-9_-]+\.m3u8/gi)) {
    if (structuredHlsUrls.size < 4) structuredHlsUrls.add(muxMatch[0]);
  }
  for (const su of structuredMp4Urls) {
    candidateUrls.push({ url: su, authoritative: false });
  }
  for (const su of structuredHlsUrls) {
    candidateUrls.push({ url: su, authoritative: false });
  }

  // Prioritize progressive MP4/WebM candidates ahead of HLS .m3u8 so Direct MP4 is always streams[0]
  candidateUrls.sort((a, b) => {
    const aHls = /\.m3u8(\?|#|$)/i.test(a.url) ? 1 : 0;
    const bHls = /\.m3u8(\?|#|$)/i.test(b.url) ? 1 : 0;
    return aHls - bHls;
  });

  const rawTitleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim();
  const title =
    extractMetaTag(html, 'og:title') ||
    extractMetaTag(html, 'twitter:title') ||
    (rawTitleTag ? decodeHtmlEntities(rawTitleTag) : null) ||
    safety.hostname;

  const description =
    extractMetaTag(html, 'og:description') ||
    extractMetaTag(html, 'description') ||
    undefined;
  const thumb = extractMetaTag(html, 'og:image') || extractMetaTag(html, 'twitter:image') || null;
  const updatedSafety = classifyMetadataSafety(safety, { title, description });

  const seen = new Set<string>();
  const variants: MediaStreamVariant[] = [];
  let checkedCount = 0;

  for (const { url: rawCandidate, authoritative } of candidateUrls) {
    if (variants.filter((v) => !v.isHls).length >= 2 || variants.length >= 4 || checkedCount >= 6) break;
    let resolved: string;
    try {
      resolved = new URL(rawCandidate, finalUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(resolved) || seen.has(resolved)) continue;
    seen.add(resolved);

    // If og:video or contentUrl points to a YouTube video, resolve it via our ad-free YouTube extractor
    const embeddedYtId = extractYouTubeId(resolved);
    if (embeddedYtId) {
      const ytResolved = await resolveYouTubeCloud(
        `https://www.youtube.com/watch?v=${embeddedYtId}`,
        updatedSafety
      );
      if (ytResolved) return ytResolved;
    }

    const isHls = /\.m3u8(\?|#|$)/i.test(resolved);
    const isDirectStream = isHls || /\.(mp4|webm|m4v|mov)(\?|#|$)/i.test(resolved);
    if (!isDirectStream) continue;

    checkedCount++;
    // Verify that the direct stream candidate actually responds with a valid media Content-Type
    // and is not a tiny preview/hover animation
    const playable = await verifyDirectStreamCandidate(
      resolved,
      finalUrl,
      authoritative ? 0 : 250_000
    );
    if (!playable) continue;

    const ext = isHls ? 'm3u8' : resolved.match(/\.(webm|m4v|mov)/i)?.[1]?.toLowerCase() ?? 'mp4';
    variants.push({
      id: `web-${variants.length}`,
      label: isHls ? 'HLS Stream' : `Direct ${ext.toUpperCase()}`,
      ext,
      url: resolved,
      proxyUrl: buildProxyUrl(resolved, finalUrl),
      downloadUrl: buildDownloadUrl(resolved, title, isHls ? 'mp4' : ext, finalUrl),
      qualityHeight: null,
      hasAudio: true,
      hasVideo: true,
      filesizeBytes: null,
      mimeType: isHls ? 'application/vnd.apple.mpegurl' : `video/${ext}`,
      isHls,
    });
  }

  variants.sort((a, b) => Number(a.isHls) - Number(b.isHls));

  // Detect embedded video players (including lazy data-src iframes, protocol-relative URLs, and lite-youtube facades)
  let embedFallback: string | null = null;
  const ytEmbed =
    normalizedHtml.match(/(?:https?:)?\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/([a-zA-Z0-9_-]{11})/) ||
    normalizedHtml.match(/<lite-youtube[^>]+videoid=["']([a-zA-Z0-9_-]{11})["']/i);
  if (ytEmbed?.[1]) {
    if (variants.length === 0) {
      const ytEmbedded = await resolveYouTubeCloud(
        `https://www.youtube.com/watch?v=${ytEmbed[1]}`,
        updatedSafety
      );
      if (ytEmbedded && ytEmbedded.streams.length > 0) return ytEmbedded;
    }
    embedFallback = `https://www.youtube-nocookie.com/embed/${ytEmbed[1]}?rel=0&modestbranding=1&iv_load_policy=3`;
  } else {
    const vmEmbed = normalizedHtml.match(/(?:https?:)?\/\/player\.vimeo\.com\/video\/(\d+)/);
    const dmEmbed = normalizedHtml.match(/(?:https?:)?\/\/(?:www\.|geo\.)?dailymotion\.com\/embed\/video\/([a-zA-Z0-9]+)/);
    const rmEmbed = normalizedHtml.match(/(?:https?:)?\/\/rumble\.com\/embed\/([a-z0-9]+)/i);
    if (vmEmbed?.[1]) {
      if (variants.length === 0) {
        const vmEmbedded = await resolveVimeoCloud(
          `https://vimeo.com/${vmEmbed[1]}`,
          updatedSafety
        );
        if (vmEmbedded && vmEmbedded.streams.length > 0) return vmEmbedded;
      }
      embedFallback = `https://player.vimeo.com/video/${vmEmbed[1]}?dnt=1`;
    } else if (dmEmbed?.[1]) {
      if (variants.length === 0) {
        const dmEmbedded = await resolveDailymotionCloud(
          `https://www.dailymotion.com/video/${dmEmbed[1]}`,
          updatedSafety
        );
        if (dmEmbedded && dmEmbedded.streams.length > 0) return dmEmbedded;
      }
      embedFallback = `https://www.dailymotion.com/embed/video/${dmEmbed[1]}?ui-start-screen-info=false`;
    } else if (rmEmbed?.[1]) {
      embedFallback = `https://rumble.com/embed/${rmEmbed[1]}/`;
    } else {
      const jsonEmbed = normalizedHtml.match(/"embedUrl"\s*:\s*"([^"]+)"/i)?.[1];
      if (jsonEmbed && /^https:\/\//i.test(jsonEmbed)) {
        try {
          if (!isAdNetworkHost(new URL(jsonEmbed).hostname)) embedFallback = jsonEmbed;
        } catch {
          // Skip invalid embedUrl
        }
      }
      if (!embedFallback) {
        for (const frameMatch of html.matchAll(
          /<iframe[^>]+(?:src|data-src|data-lazy-src)=["']((?:https?:)?\/\/[^"']+)["']/gi
        )) {
          const rawSrc = decodeHtmlEntities(frameMatch[1] || '');
          const absSrc = rawSrc.startsWith('//') ? `https:${rawSrc}` : rawSrc;
          try {
            const u = new URL(absSrc);
            if (isAdNetworkHost(u.hostname)) continue;
            if (
              /vimeo|dailymotion|peertube|rumble|loom|ted\.com|twitch\.tv|bilibili|archive\.org|youtube|wistia|streamable|jwplatform|brightcove|cloudflarestream/i.test(
                u.hostname + u.pathname
              )
            ) {
              embedFallback = u.toString();
              break;
            }
          } catch {
            continue;
          }
        }
      }
    }
  }

  // Decide framing policy directly from the GET headers & HTML meta tags — zero extra HEAD roundtrip and zero "refused to connect"
  if (!embedFallback) {
    const headSnippet = html.slice(0, 4000).toLowerCase();
    const metaBlocksFraming =
      /http-equiv=["']x-frame-options["'][^>]*content=["'][^"']*(?:deny|sameorigin)/i.test(headSnippet) ||
      /http-equiv=["']content-security-policy["'][^>]*frame-ancestors/i.test(headSnippet);
    const wafBlocked =
      !page.ok ||
      /<title[^>]*>\s*(?:just a moment|attention required|access denied|403 forbidden|blocked)/i.test(
        headSnippet
      );
    const framingRestricted =
      wafBlocked ||
      metaBlocksFraming ||
      page.xFrameOptions.includes('deny') ||
      page.xFrameOptions.includes('sameorigin') ||
      (page.csp.includes('frame-ancestors') && !page.csp.includes('frame-ancestors *'));

    embedFallback = framingRestricted
      ? `/api/proxy-page?url=${encodeURIComponent(finalUrl)}`
      : finalUrl;
  }

  const preferred = variants.find((v) => !v.isHls) ?? variants[0] ?? null;

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety: updatedSafety,
    title,
    author: safety.hostname,
    durationSeconds: null,
    thumbnailUrl: thumb,
    streams: variants,
    preferredStreamUrl: preferred ? preferred.proxyUrl : null,
    privacyEmbedUrl: embedFallback,
    offlineCapable: variants.some((v) => !v.isHls),
    offlineNote:
      variants.length > 0
        ? 'Direct video stream extracted with page ads stripped; ready for download and offline Mountain Vault.'
        : 'Ad-shielded sandbox player active: framing locks, popup ads, and redirect traps are stripped while the clean destination loads.',
    ytdlpAvailable: await isYtdlpAvailable(),
  };
}

export async function resolveVideoSource(rawUrl: string): Promise<ResolvedMedia> {
  const safety = await inspectAndUnwrapUrl(rawUrl);

  if (safety.verdict === 'BLOCKED' || !safety.sanitizedUrl) {
    return {
      ok: false,
      engine: 'blocked',
      safety,
      title: 'Blocked Threat or Ad Host',
      author: safety.hostname || 'Untrusted Host',
      durationSeconds: null,
      thumbnailUrl: null,
      streams: [],
      preferredStreamUrl: null,
      privacyEmbedUrl: null,
      offlineCapable: false,
      offlineNote: 'Blocked malware/ad host or unsafe network scheme before loading.',
      ytdlpAvailable: await isYtdlpAvailable(),
    };
  }

  const cleanUrl = safety.sanitizedUrl;

  if (safety.sourceType === 'direct') {
    const direct = await resolveDirectMedia(cleanUrl, safety);
    if (direct) return direct;
  }

  if (await isYtdlpAvailable()) {
    const ytdlpResult = await resolveWithLocalYtdlp(cleanUrl, safety);
    if (ytdlpResult) return ytdlpResult;
  }

  const workerUrl = process.env.PINEREEL_YTDLP_WORKER_URL;
  if (workerUrl) {
    try {
      const res = await fetch(`${workerUrl.replace(/\/$/, '')}/resolve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.PINEREEL_YTDLP_WORKER_TOKEN
            ? { Authorization: `Bearer ${process.env.PINEREEL_YTDLP_WORKER_TOKEN}` }
            : {}),
        },
        body: JSON.stringify({ url: cleanUrl }),
      });
      if (res.ok) {
        const data = (await res.json()) as ResolvedMedia;
        if (data?.ok) return { ...data, engine: 'worker-ytdlp' };
      }
    } catch {
      // Fall through cleanly to built-in cloud extractors.
    }
  }

  if (safety.sourceType === 'archive') {
    const arch = await resolveArchiveOrg(cleanUrl, safety);
    if (arch) return arch;
  }

  const searchOrPortal = await resolveSearchOrPortalVideoCloud(cleanUrl, safety);
  if (searchOrPortal) return searchOrPortal;

  if (safety.sourceType === 'youtube') {
    const yt = await resolveYouTubeCloud(cleanUrl, safety);
    if (yt) return yt;
  }
  if (safety.sourceType === 'x') {
    const tw = await resolveXCloud(cleanUrl, safety);
    if (tw) return tw;
  }
  if (safety.sourceType === 'tiktok') {
    const tt = await resolveTikTokCloud(cleanUrl, safety);
    if (tt) return tt;
  }
  if (safety.sourceType === 'reddit') {
    const rd = await resolveRedditCloud(cleanUrl, safety);
    if (rd) return rd;
  }
  if (safety.sourceType === 'instagram') {
    const ig = await resolveInstagramCloud(cleanUrl, safety);
    if (ig) return ig;
  }
  if (safety.sourceType === 'dailymotion') {
    const dm = await resolveDailymotionCloud(cleanUrl, safety);
    if (dm) return dm;
  }
  if (safety.sourceType === 'streamable') {
    const st = await resolveStreamableCloud(cleanUrl, safety);
    if (st) return st;
  }
  if (safety.sourceType === 'vimeo') {
    const vm = await resolveVimeoCloud(cleanUrl, safety);
    if (vm) return vm;
  }

  if (/\.(mp4|webm|m4v|mov|ogv|m3u8)(\?|#|$)/i.test(cleanUrl)) {
    const directProbe = await resolveDirectMedia(cleanUrl, safety);
    if (directProbe) return directProbe;
  }

  const webProbe = await resolveAnyWebVideoPage(cleanUrl, safety, safety.sourceType);
  if (webProbe) return webProbe;

  // Last clean metadata fallback via noembed; always route unreachable/WAF-blocked hosts via /api/proxy-page to prevent iframe "refused to connect"
  const noembed = await fetchJsonWithTimeout<{ title?: string; author_name?: string; thumbnail_url?: string }>(
    `https://noembed.com/embed?url=${encodeURIComponent(cleanUrl)}`,
    3500
  );

  return {
    ok: true,
    engine: 'cloud-extractor',
    safety,
    title: noembed?.title || `${safety.hostname} — Ad-Shielded Web Player`,
    author: noembed?.author_name || safety.hostname,
    durationSeconds: null,
    thumbnailUrl: noembed?.thumbnail_url || null,
    streams: [],
    preferredStreamUrl: null,
    privacyEmbedUrl: `/api/proxy-page?url=${encodeURIComponent(cleanUrl)}`,
    offlineCapable: false,
    offlineNote:
      'Link passed ad and safety inspection cleanly; routed through PineReel ad-shielded reader so frame-restricted sites never fail with refused-to-connect.',
    ytdlpAvailable: await isYtdlpAvailable(),
  };
}
