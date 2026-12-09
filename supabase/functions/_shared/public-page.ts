import { Resolver } from 'node:dns/promises';
import { Buffer } from 'node:buffer';
import { isIP } from 'node:net';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { requestSignal } from './deadline.ts';
import ipaddr from 'ipaddr.js';
import { Parser } from 'htmlparser2';

export interface PageLink { url: string; label: string }
export interface PublicPage { url: string; title: string; text: string; retrievedAt: string; links?: PageLink[] }
export interface ReadOptions { navigation?: boolean; origin?: string; signal?: AbortSignal }

export function publicAddress(address: string) {
  if (!isIP(address)) return false;
  const ip = ipaddr.parse(address);
  if (ip.range() !== 'unicast') return false;
  // Only globally allocated IPv6 unicast, excluding transition and special-use prefixes.
  return ip.kind() === 'ipv4' || (ip instanceof ipaddr.IPv6 && ip.match(ipaddr.IPv6.parse('2000::'), 3)
    && !['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'].some(cidr => ip.match(ipaddr.IPv6.parseCIDR(cidr))));
}

export function pageText(url: string, source: string, html: boolean, navigation = false): PublicPage {
  let title = '', body = '', main = '';
  const links = new Map<string, PageLink>();
  if (html) {
    const origin = new URL(url).origin;
    let hidden = 0, inTitle = 0, inMain = 0;
    let anchor: PageLink | undefined, inactive = 0;
    let heading: { level: number; text: string } | undefined;
    const inert = new Set(['script', 'style', 'template', 'noscript', 'svg', 'iframe', 'form']);
    const skip = new Set(['script', 'style', 'template', 'noscript', 'svg', 'nav', 'footer', 'iframe', 'form']);
    const breaks = new Set(['article', 'p', 'div', 'br', 'li', 'tr', 'td', 'th', 'section', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dt', 'dd']);
    const write = (text: string) => { body += text; if (inMain) main += text; };
    new Parser({
      onopentag(name, attrs) {
        if (inert.has(name)) inactive++;
        if (navigation && name === 'a' && !inactive && attrs.href && links.size < 100 &&
            !attrs.rel?.toLowerCase().split(/\s+/).includes('nofollow') && !('download' in attrs)) {
          try {
            const dest = new URL(attrs.href, url);
            dest.hash = '';
            if (/^https?:$/.test(dest.protocol) && dest.origin === origin && !dest.username && !dest.password &&
                dest.href !== url && dest.href.length <= 2048 && !links.has(dest.href))
              anchor = { url: dest.href, label: (attrs['aria-label'] || attrs.title || '').slice(0, 160) };
          } catch { /* Ignore malformed links. */ }
        }
        if (skip.has(name)) hidden++;
        if (name === 'title') inTitle++;
        if (name === 'main') inMain++;
        if (!hidden && breaks.has(name)) {
          if (heading) heading.text += ' ';
          else write('\n');
        }
        if (navigation && !hidden && /^h[1-6]$/.test(name)) heading = { level: Number(name[1]), text: '' };
      },
      onclosetag(name) {
        if (name === 'a' && anchor) { links.set(anchor.url, anchor); anchor = undefined; }
        if (inert.has(name)) inactive--;
        if (skip.has(name)) hidden--;
        if (name === 'title') inTitle--;
        if (name === 'main') inMain--;
        if (heading && name === 'h' + heading.level) {
          const label = heading.text.replace(/\s+/g, ' ').trim();
          if (label) write('#'.repeat(heading.level) + ' ' + label);
          heading = undefined;
        }
        if (!hidden && !heading && breaks.has(name)) write('\n');
      },
      ontext(text) {
        if (anchor && !inactive && anchor.label.length < 160) anchor.label += text.slice(0, 160 - anchor.label.length);
        if (hidden) return;
        if (inTitle) title += text;
        else if (heading) heading.text += text;
        else write(text);
      },
    }).end(source);
  } else body = source;
  const text = (main.trim() || body).split(/\n+/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  if (!text && !links.size) throw new Error('empty_reference_page');
  // The site crawler selects excerpts locally. General search passes the body directly to the model.
  if (!navigation && text.length > 24000) throw new Error('reference_page_too_long');
  return { url, title: title.trim().slice(0, 200) || new URL(url).hostname, text,
    retrievedAt: new Date().toISOString(), ...(links.size ? { links: [...links.values()] } : {}) };
}

declare const Deno: {
  resolveDns(host: string, type: 'A' | 'AAAA', options: { signal: AbortSignal }): Promise<string[]>;
};

async function resolveAddresses(host: string, signal: AbortSignal) {
  signal.throwIfAborted();
  // Use native cancellation in each runtime, including older Edge Runtime versions.
  const resolver = typeof Deno === 'undefined' || typeof Deno.resolveDns !== 'function' ? new Resolver() : undefined;
  const cancel = () => resolver?.cancel();
  if (resolver) signal.addEventListener('abort', cancel, { once: true });
  try {
    const requests = resolver ? [resolver.resolve4(host), resolver.resolve6(host)] :
      [Deno.resolveDns(host, 'A', { signal }), Deno.resolveDns(host, 'AAAA', { signal })];
    const results = await Promise.allSettled(requests);
    signal.throwIfAborted();
    return results.flatMap(result => {
      if (result.status === 'fulfilled') return result.value;
      if (result.reason?.name === 'NotFound' || ['ENODATA', 'ENOTFOUND'].includes(result.reason?.code)) return [];
      throw result.reason;
    });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function resolvePublicDestination(url: URL, signal: AbortSignal) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048 ||
      (!isIP(host) && (!host.includes('.') || /\.(?:localhost|local|internal)\.?$/i.test(host))))
    throw new Error('invalid_reference_destination');
  const ips = isIP(host) ? [host] : await resolveAddresses(host, signal);
  signal.throwIfAborted();
  if (!ips.length || !ips.every(publicAddress)) throw new Error('nonpublic_reference_destination');
  return { host, address: ips.find(ip => isIP(ip) === 4) ?? ips[0] };
}

export async function checkPublicPageAddress(address: string, signal?: AbortSignal): Promise<void> {
  await resolvePublicDestination(new URL(address), requestSignal(8000, undefined, signal));
}

export async function readPublicPage(address: string, options: ReadOptions = {}): Promise<PublicPage> {
  const signal = requestSignal(8000, undefined, options.signal);
  let url = new URL(address);
  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted();
    url.hash = '';
    if (options.origin && url.origin !== options.origin) throw new Error('outside_reference_site');
    // Connect to the checked address itself; keep the registered name for HTTP and TLS.
    const { host, address } = await resolvePublicDestination(url, signal);
    const get = url.protocol === 'https:' ? httpsGet : httpGet;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ hostname: address, port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search, servername: isIP(host) ? undefined : host,
        headers: { host: url.host, accept: 'text/html,text/plain', 'accept-encoding': 'identity' },
        agent: false, signal }, resolve).on('error', reject);
    });
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) {
        url = new URL(response.headers.location, url);
        continue;
      }
      const type = (response.headers['content-type'] ?? '').toLowerCase();
      if (response.statusCode !== 200 || !/^text\/(?:html|plain)(?:\s*;|$)/.test(type) ||
          (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity'))
        throw new Error('unreadable_reference_page');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const part of response) {
        size += part.length;
        if (size > 1024 * 1024) throw new Error('reference_page_too_large');
        chunks.push(part);
      }
      const charset = /charset\s*=\s*["']?([\w-]+)/.exec(type)?.[1] || 'utf-8';
      return pageText(url.href, new TextDecoder(charset, { fatal: true }).decode(Buffer.concat(chunks)), type.startsWith('text/html'), options.navigation);
    } finally { response.destroy(); }
  }
  throw new Error('too_many_reference_redirects');
}
