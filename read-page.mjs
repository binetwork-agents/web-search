import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import ipaddr from 'ipaddr.js';
import { DomUtils, parseDocument } from 'htmlparser2';

export function publicAddress(address) {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.parse(address);
  // Only global IPv6 unicast. Translation and tunnelling prefixes can carry IPv4 targets.
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3));
}
async function requestPage(url, signal) {
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port)
    throw new Error('Only public HTTP(S) pages on their default ports are supported.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = ipaddr.isValid(host) ? [{address:host, family:ipaddr.parse(host).kind()==='ipv4' ? 4 : 6}] : await lookup(host, {all:true});
  if (!addresses.length || !addresses.every(({address}) => publicAddress(address)))
    throw new Error('This address is outside the public web.');
  const selected = addresses.find(record => record.family === 4) ?? addresses[0];
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve,reject) => {
    // Pin the validated address on this socket. TLS still verifies the original hostname.
    const req = send(url, { agent:false, signal, family:selected.family, autoSelectFamily:false,
      lookup:(_host, _opts, cb) => cb(null, selected.address, selected.family),
      headers:{'user-agent':'BiNetwork-WebSearch/0.1', accept:'text/html,text/plain', 'accept-encoding':'identity'},
    }, resolve);
    req.on('error', reject);
    req.end();
  });
}

export function extractPage(html, mime) {
  if (mime === 'text/plain') return {title:null,text:html.trim()};
  const doc = parseDocument(html);
  const title = DomUtils.getElementsByTagName('title',doc.children)[0];
  const root = DomUtils.findOne(el => el.name === 'main' || el.name === 'article',doc.children)
    ?? DomUtils.getElementsByTagName('body',doc.children)[0] ?? doc;
  for (const el of DomUtils.findAll(el => ['script','style','template','noscript','svg','nav','footer','form','head'].includes(el.name),root.children))
    DomUtils.removeElement(el);
  function visible(node) {
    if (node.type === 'text') return node.data;
    const value = (node.children ?? []).map(visible).join('');
    return ['p','br','div','li','section','tr','h1','h2','h3','h4'].includes(node.name) ? '\n' + value + '\n' : value;
  }
  return {title:title ? DomUtils.textContent(title).trim() : null,
    text:visible(root).replace(/[^\S\n]+/g,' ').replace(/ *\n[\s\n]*/g,'\n').trim()};
}

export function isChallengePage(url, title) {
  return /(?:^|\/)showcaptcha\/?$/i.test(url.pathname) &&
    /^(Вы не робот\?|Are you (?:a robot|human)\?)/i.test(title ?? '');
}

export async function readPage({url:address, offset=0}, length=12000) {
  let url = new URL(address);
  const signal = AbortSignal.timeout(12000);
  for (let hop=0; hop<=4; hop++) {
    const res = await requestPage(url, signal);
    try {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location) {
        url = new URL(res.headers.location,url);
        continue;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) throw new Error('Page returned HTTP ' + res.statusCode);
      const type = res.headers['content-type'] ?? '';
      const mime = type.split(';')[0].trim().toLowerCase();
      if (!['text/html','application/xhtml+xml','text/plain'].includes(mime)) throw new Error('Page is not HTML or plain text.');
      if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') throw new Error('Unsupported content encoding.');
      const chunks = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw new Error('Page exceeds the 2 MiB limit.');
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const encoding = type.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ??
        bytes.subarray(0,1024).toString('latin1').match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? 'utf-8';
      const page = extractPage(new TextDecoder(encoding).decode(bytes), mime);
      if (isChallengePage(url, page.title))
        throw new Error('The source requires a human verification. Its page content was not available.');
      if (!page.text) throw new Error('Page contains no readable text.');
      const text = page.text.slice(offset,offset+length);
      return {url:url.href, title:page.title, text, nextOffset:offset + text.length < page.text.length ? offset+text.length : null};
    } finally { res.destroy(); }
  }
  throw new Error('Too many page redirects.');
}

export async function readPages(urls, read = readPage) {
  return Promise.all(urls.map(async requestedUrl => {
    try {
      const page = await read({ url: requestedUrl }, 1500);
      return { requestedUrl, status: 'completed', ...page };
    } catch (error) {
      return { requestedUrl, status: 'failed', reason: error.message };
    }
  }));
}
