import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { RequestOptions } from 'node:https';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';

function checkAddress(value: string) {
  const ip = ipaddr.parse(value);
  if (ip.range() !== 'unicast' || (ip instanceof ipaddr.IPv6 &&
      !ip.match(ipaddr.IPv6.parse('2000::'), 3))) {
    throw new Error('provider_address_not_public');
  }
}

const unbracket = (value: string) => value.startsWith('[') ? value.slice(1, -1) : value;

export function validateProviderUrl(baseUrl: string): URL {
  const url = new URL(baseUrl);
  const hostname = unbracket(url.hostname).replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      /[?#\\\s]/.test(baseUrl) || /(?:^|\.)(?:local|localhost|internal|home|lan|invalid|onion)$/.test(hostname)) {
    throw new Error('invalid_provider_url');
  }
  if (isIP(hostname)) checkAddress(hostname);
  else if (!hostname.includes('.')) throw new Error('invalid_provider_hostname');
  return url;
}

export function providerEndpoint({ protocol, baseUrl }: { protocol: 'anthropic' | 'openai' | 'jev'; baseUrl: string }) {
  const url = validateProviderUrl(baseUrl);
  const path = url.pathname.replace(/\/+$/, '');
  const method = { openai: '/chat/completions', anthropic: '/messages', jev: '/systemone' }[protocol];
  url.pathname = path.endsWith(method) ? path : (/\/v\d+$/.test(path) ? path : path + '/v1') + method;
  return url;
}

const dnsResponse = z.object({
  Status: z.literal(0),
  Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional(),
});

async function encryptedLookup(hostname: string, type: 'A' | 'AAAA', signal: AbortSignal) {
  const url = new URL('https://1.1.1.1/dns-query');
  url.search = new URLSearchParams({ name: hostname, type }).toString();
  const response = await fetch(url, {
    headers: { accept: 'application/dns-json' }, redirect: 'error', signal,
  });
  if (!response.ok) throw new Error('provider_dns_error');
  const result = dnsResponse.parse(await response.json());
  return (result.Answer ?? []).filter(item => item.type === (type === 'A' ? 1 : 28)).map(item => ({
    address: item.data, family: isIP(item.data),
  }));
}

/** 代理网络可以显式选择加密 DNS，连接只采用本次校验过的 IP。 */
export async function resolveProviderAddress(hostname: string, signal = AbortSignal.timeout(10_000)) {
  const host = unbracket(hostname);
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }]
    : process.env.AIPM_PROVIDER_DNS === 'cloudflare'
      ? (await Promise.all([encryptedLookup(host, 'A', signal), encryptedLookup(host, 'AAAA', signal)])).flat()
      : await lookup(host, { all: true, order: 'ipv4first' });
  signal.throwIfAborted();
  if (!addresses.length) throw new Error('provider_dns_empty');
  for (const item of addresses) checkAddress(item.address);
  return addresses[0]!;
}

export async function providerConnection(url: URL, signal: AbortSignal): Promise<RequestOptions> {
  const { address, family } = await resolveProviderAddress(url.hostname, signal);
  return {
    agent: false, signal, family,
    lookup: (_host, _options, cb) => cb(null, address, family),
    servername: isIP(unbracket(url.hostname)) ? '' : url.hostname,
  };
}
