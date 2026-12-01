import { NextRequest } from 'next/server';
import { sanitizeAndInspectUrl } from '@/lib/shared/safety';
import { assertSafeRemoteUrl } from '@/lib/server/redirect-inspector';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const MAX_PROXY_HTML_BYTES = 1_600_000;

const AD_SCRIPT_OR_FRAME_RE =
  /<(script|iframe)\b[^>]*\bsrc=["'][^"']*(?:doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google\.com|googletagservices\.com|popads\.net|popcash\.net|propellerads\.com|exoclick\.com|adsterra\.com|juicyads\.com|taboola\.com|outbrain\.com|adnxs\.com|trafficjunky\.net|clickadu\.com|mgid\.com|criteo\.com|pubmatic\.com|rubiconproject\.com|openx\.net|amazon-adsystem\.com|revcontent\.com|zergnet\.com)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi;

const INLINE_POPUP_AD_RE =
  /<script\b[^>]*>[\s\S]*?(?:popunder|popads|adsterra|propellerads|exoclick|clickadu)[\s\S]*?<\/script>/gi;

const RESTRICTIVE_META_RE =
  /<meta\b[^>]*http-equiv=["'](?:content-security-policy|x-frame-options|refresh)["'][^>]*>/gi;

const WAF_BLOCK_RE =
  /<title[^>]*>\s*(?:just a moment|attention required|access denied|403 forbidden|blocked|ddos-guard|verify you are human|security check|please wait|robot check)/i;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function readHtmlBounded(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = maxBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => { });
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } catch {
    // return bytes collected so far
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function renderCleanReaderFallback(targetUrl: string, hostname: string, note: string): Response {
  const safeHost = escapeHtml(hostname);
  const safeUrl = escapeHtml(targetUrl);
  const safeNote = escapeHtml(note);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeHost} — PineReel Clean Reader</title></head><body style="margin:0;background:#0b110f;color:#f2f1ec;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box"><div style="max-width:460px;width:100%;padding:28px;border-radius:14px;border:1px solid #1e332a;background:#101b16;text-align:center"><div style="display:inline-flex;align-items:center;gap:8px;padding:4px 12px;border-radius:999px;background:#132d22;border:1px solid #245b43;color:#5fe09e;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;margin-bottom:14px">AD-SHIELDED ACCESS</div><h1 style="font-size:18px;font-weight:700;margin:0 0 8px;color:#f2f1ec">${safeHost}</h1><p style="font-size:13px;line-height:1.55;color:#c5ccc8;margin:0 0 18px">${safeNote}</p><a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:11px 20px;border-radius:8px;background:#33c288;color:#08140f;font-size:13px;font-weight:700;text-decoration:none">Open ${safeHost} Cleanly</a></div></body></html>`,
    {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-PineReel-Ad-Shield': 'active',
      },
    }
  );
}

async function fetchPageAttempt(
  targetUrl: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(targetUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers,
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(req: NextRequest) {
  const rawUrl = req.nextUrl.searchParams.get('url');
  if (!rawUrl || rawUrl.length > 2048) {
    return Response.json({ error: 'Missing or invalid target url' }, { status: 400 });
  }

  const safety = sanitizeAndInspectUrl(rawUrl);
  if (safety.verdict === 'BLOCKED' || !safety.sanitizedUrl) {
    return Response.json(
      { error: 'Target blocked by PineReel ad and malware shield.', safety },
      { status: 403 }
    );
  }

  let parsed: URL;
  try {
    parsed = await assertSafeRemoteUrl(safety.sanitizedUrl);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : 'Blocked host' },
      { status: 403 }
    );
  }

  const isSocialWallHost =
    /linkedin\.com|lnkd\.in|facebook\.com|fb\.watch|threads\.net|threads\.com|quora\.com|medium\.com/i.test(
      parsed.hostname
    );

  const chromeHeaders: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
  };
  const socialHeaders: Record<string, string> = {
    'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  };
  const botHeaders: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  };

  const attempts = isSocialWallHost
    ? [socialHeaders, chromeHeaders, botHeaders]
    : [chromeHeaders, socialHeaders, botHeaders];

  let chosenHtml: string | null = null;
  let finalParsed = parsed;

  for (const hdrs of attempts) {
    const res = await fetchPageAttempt(parsed.toString(), hdrs, 6500);
    if (!res) continue;

    // Validate post-redirect destination against SSRF & ad-block rules
    let destUrl = parsed;
    try {
      destUrl = await assertSafeRemoteUrl(res.url || parsed.toString());
    } catch {
      await res.body?.cancel().catch(() => { });
      return Response.json({ error: 'Redirect target blocked by SSRF shield.' }, { status: 403 });
    }
    const destSafety = sanitizeAndInspectUrl(destUrl.toString());
    if (destSafety.verdict === 'BLOCKED') {
      await res.body?.cancel().catch(() => { });
      return Response.json({ error: 'Redirect target blocked by ad shield.' }, { status: 403 });
    }

    const ct = (res.headers.get('content-type') || 'text/html').toLowerCase();
    if (ct.startsWith('video/') || ct.includes('mpegurl')) {
      await res.body?.cancel().catch(() => { });
      return Response.redirect(
        `/api/stream?url=${encodeURIComponent(destUrl.toString())}`,
        302
      );
    }

    if (!res.ok || res.status === 999 || /\/(login|authwall|checkpoint)(\/|$)/i.test(destUrl.pathname)) {
      await res.body?.cancel().catch(() => { });
      continue;
    }

    if (!ct.includes('text/html') && !ct.includes('application/xhtml')) {
      await res.body?.cancel().catch(() => { });
      return Response.redirect(destUrl.toString(), 302);
    }

    const html = await readHtmlBounded(res, MAX_PROXY_HTML_BYTES);
    const headPreview = html.slice(0, 3500);
    if (
      html.length < 180 ||
      WAF_BLOCK_RE.test(headPreview) ||
      /cf-browser-verification|challenge-platform|whoa there, pardner|you've been blocked by network security/i.test(
        headPreview
      )
    ) {
      continue;
    }

    chosenHtml = html;
    finalParsed = destUrl;
    break;
  }

  if (!chosenHtml) {
    return renderCleanReaderFallback(
      parsed.toString(),
      parsed.hostname,
      'This destination restricts cloud iframe proxying via upstream WAF or bot checks. Trackers and ad wrappers have been stripped so you can open the verified URL directly.'
    );
  }

  const baseHref = `${finalParsed.origin}${finalParsed.pathname.replace(/[^/]*$/, '')}`;
  const shieldInjection = `<base href="${escapeHtml(baseHref)}" /><meta name="referrer" content="no-referrer" /><script>
    (function(){
      try {
        window.open = function(){ return null; };
        var origPush = history.pushState;
        var origRep = history.replaceState;
        history.pushState = function(){ try { return origPush.apply(this, arguments); } catch(e){} };
        history.replaceState = function(){ try { return origRep.apply(this, arguments); } catch(e){} };
      } catch(e){}
    })();
  </script><style>
    html, body { overflow: auto !important; position: static !important; height: auto !important; }
    [class*="authwall"], [class*="login-modal"], [id*="authwall"], .contextual-sign-in-modal,
    [class*="paywall"], [id*="popads"], [class*="ad-banner"], [class*="popup-overlay"],
    [id*="google_ads"], ins.adsbygoogle {
      display: none !important; opacity: 0 !important; pointer-events: none !important;
    }
  </style>`;

  let cleaned = chosenHtml
    .replace(RESTRICTIVE_META_RE, '<!-- [PineReel: stripped restrictive framing/CSP meta] -->')
    .replace(AD_SCRIPT_OR_FRAME_RE, '<!-- [PineReel: stripped ad network element] -->')
    .replace(INLINE_POPUP_AD_RE, '<!-- [PineReel: stripped inline popup script] -->');

  if (/<head[^>]*>/i.test(cleaned)) {
    cleaned = cleaned.replace(/<head([^>]*)>/i, `<head$1>${shieldInjection}`);
  } else {
    cleaned = `${shieldInjection}${cleaned}`;
  }

  return new Response(cleaned, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-PineReel-Ad-Shield': 'active',
    },
  });
}
