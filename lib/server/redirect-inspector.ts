import dns from 'node:dns/promises';
import {
  extractWrappedDestinationUrl,
  isAdNetworkHost,
  isPrivateOrReservedHost,
  isShortenerHost,
  sanitizeAndInspectUrl,
  type SafetyReport,
} from '@/lib/shared/safety';

const MAX_REDIRECT_HOPS = 4;
const REQUEST_TIMEOUT_MS = 3200;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function readHeadSnippet(res: Response, maxBytes = 8192): Promise<string> {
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
    // ignore partial stream read errors
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function assertSafeRemoteUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Blocked non-web protocol');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL credentials');
  }
  if (isPrivateOrReservedHost(parsed.hostname)) {
    throw new Error('Blocked private or reserved destination');
  }

  // Verify resolved DNS records do not point to private/loopback/link-local addresses.
  try {
    const records = await dns.lookup(parsed.hostname, { all: true });
    for (const rec of records) {
      if (isPrivateOrReservedHost(rec.address)) {
        throw new Error(`Blocked DNS resolution to reserved address (${rec.address})`);
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Blocked')) {
      throw err;
    }
    // If DNS lookup transiently fails in restricted sandbox environments,
    // allow public hostname inspection to fail gracefully in the subsequent fetch.
  }

  return parsed;
}

export async function inspectAndUnwrapUrl(rawInput: string): Promise<SafetyReport> {
  const initial = sanitizeAndInspectUrl(rawInput);
  if (initial.verdict === 'BLOCKED' || !initial.sanitizedUrl) {
    return initial;
  }

  const parsedInitial = new URL(initial.sanitizedUrl);
  const chain: string[] = [initial.sanitizedUrl];

  // Unwrap shorteners, ad wrappers, share/redirect paths, or redirect query links without buffering whole pages.
  const hasRedirectParam = Boolean(extractWrappedDestinationUrl(parsedInitial));
  const shouldUnwrap =
    hasRedirectParam ||
    isShortenerHost(parsedInitial.hostname) ||
    isAdNetworkHost(parsedInitial.hostname) ||
    /^\/(t|share|r|go|out|redirect|link|clk)\//i.test(parsedInitial.pathname);

  if (!shouldUnwrap) {
    return initial;
  }

  let current = initial.sanitizedUrl;
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    let target: URL;
    try {
      target = await assertSafeRemoteUrl(current);
    } catch {
      const blocked = sanitizeAndInspectUrl(current, chain);
      return {
        ...blocked,
        verdict: 'BLOCKED',
        score: 0,
        kidSafe: false,
        reasons: [
          ...blocked.reasons,
          {
            code: 'UNSAFE_REDIRECT_TARGET',
            severity: 'block',
            detail: 'Redirect chain targeted a private or unsafe destination.',
          },
        ],
      };
    }

    const wrappedQueryDest = extractWrappedDestinationUrl(target);
    if (wrappedQueryDest && !chain.includes(wrappedQueryDest)) {
      chain.push(wrappedQueryDest);
      current = wrappedQueryDest;
      const hopCheck = sanitizeAndInspectUrl(current, chain);
      if (hopCheck.verdict === 'BLOCKED') {
        return hopCheck;
      }
      continue;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      let res = await fetch(target.toString(), {
        method: 'HEAD',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });

      if (res.status === 405 || res.status === 403 || res.status === 501) {
        res = await fetch(target.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': BROWSER_UA,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            Range: 'bytes=0-4095',
          },
        });
      }
      clearTimeout(timer);

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => { });
        const loc = res.headers.get('location');
        if (!loc) break;
        const resolvedUrl = new URL(loc, target);
        if (/^\/(login|uas\/login|authwall|checkpoint)(\/|$)/i.test(resolvedUrl.pathname)) {
          const nextParam =
            resolvedUrl.searchParams.get('next') ||
            resolvedUrl.searchParams.get('session_redirect') ||
            resolvedUrl.searchParams.get('continue');
          if (
            nextParam &&
            /^https?:\/\//i.test(nextParam) &&
            nextParam !== current &&
            !chain.includes(nextParam)
          ) {
            const nextParsed = new URL(nextParam);
            if (!/^\/(login|uas\/login|authwall|checkpoint)(\/|$)/i.test(nextParsed.pathname)) {
              chain.push(nextParam);
              current = nextParam;
              continue;
            }
          }
          break;
        }
        const resolved = resolvedUrl.toString();
        if (chain.includes(resolved)) break;
        chain.push(resolved);
        current = resolved;
        const hopCheck = sanitizeAndInspectUrl(current, chain);
        if (hopCheck.verdict === 'BLOCKED') {
          return hopCheck;
        }
        continue;
      }

      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') && res.body) {
        const snippet = await readHeadSnippet(res, 8192);
        const metaRefresh = snippet.match(
          /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i
        );
        if (metaRefresh?.[1]) {
          const resolved = new URL(metaRefresh[1], target).toString();
          if (!chain.includes(resolved)) {
            chain.push(resolved);
            current = resolved;
            const hopCheck = sanitizeAndInspectUrl(current, chain);
            if (hopCheck.verdict === 'BLOCKED') return hopCheck;
            continue;
          }
        }
      } else {
        await res.body?.cancel().catch(() => { });
      }
      break;
    } catch {
      break;
    }
  }

  return sanitizeAndInspectUrl(current, chain);
}

