import { setTimeout as sleep } from 'node:timers/promises';
import { parseDocument, DomUtils } from 'htmlparser2';

const endpoint = 'https://searchapi.api.cloud.yandex.net/v2/web/search';
const elements = (node, name) => DomUtils.getElementsByTagName(name, node.children ?? []);
const contents = (node, name) => elements(node, name).map(el => DomUtils.textContent(el).trim()).filter(Boolean);

export function decodeSearch(xml, limit) {
  const root = parseDocument(xml, { xmlMode: true });
  const [response] = elements(root, 'response');
  if (!response) throw new Error('Unrecognized search response');
  const [error] = elements(response, 'error');
  if (error?.attribs.code === '15') return [];
  if (error) throw new Error('Provider reported a search error');
  if (!elements(response, 'grouping').length) throw new Error('Missing search results');
  return elements(response, 'doc').slice(0, limit).map(doc => {
    const [url] = contents(doc, 'url');
    if (!url || !/^https?:\/\//i.test(url)) throw new Error('Invalid source address');
    return { title: contents(doc, 'title')[0] || url, url, snippet: contents(doc, 'passage').join(' ').slice(0, 1800) };
  });
}

const timeoutMs = 18_000;

// The deployed process uses one provider credential across its HTTP clients.
export function searchQuota(rps) {
  if (!Number.isFinite(rps) || rps <= 0) throw new Error('Invalid YANDEX_SEARCH_REQUESTS_PER_SECOND');
  const interval = Math.ceil(1000 / rps);
  let next = 0;
  let tail = Promise.resolve();
  return {
    interval,
    defer(ms) {
      next = Math.max(next, Date.now() + ms);
    },
    async acquire(signal) {
      signal.throwIfAborted();
      const turn = tail.then(async () => {
        signal.throwIfAborted();
        while (next > Date.now()) {
          await sleep(Math.min(next - Date.now(), timeoutMs), undefined, {signal});
        }
        signal.throwIfAborted();
        next = Date.now() + interval;
      });
      // Keep FIFO order even if a waiting client cancels before its turn.
      tail = turn.catch(() => {});
      let cancel;
      const aborted = new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, {once:true});
      });
      try {
        await Promise.race([turn, aborted]);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
  };
}

const defaultQuota = searchQuota(Number(process.env.YANDEX_SEARCH_REQUESTS_PER_SECOND || 1));

function retryDelay(response, body) {
  const hint = response.headers.get('retry-after');
  if (hint !== null) {
    if (/^\d{1,9}$/.test(hint)) return Number(hint) * 1000;
    const date = Date.parse(hint);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  const value = body?.details?.find(d => d?.['@type'] === 'type.googleapis.com/google.rpc.RetryInfo')?.retryDelay;
  if (typeof value === 'string' && /^\d+(?:\.\d+)?s$/.test(value)) return Math.ceil(parseFloat(value) * 1000);
  return undefined;
}

export async function searchWeb(args, {apiKey, folderId, fetcher = fetch, quota = defaultQuota, signal:callerSignal}) {
  if (!apiKey) return {status:'not_dispatched', reason:'Yandex Search API key is missing.'};
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + timeoutMs;
  const timer = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([timer, callerSignal]) : timer;
  let rejected;
  let rateLimitedAttempts = 0;
  for (;;) {
    try {
      await quota.acquire(signal);
    } catch {
      return rejected ? {...rejected, rateLimitedAttempts} :
        {status:'not_dispatched', startedAt, reason:'The search deadline or cancellation occurred before dispatch.'};
    }
    const result = await dispatchSearch(args, {apiKey, folderId, fetcher, signal, startedAt});
    if (result.httpStatus !== 429 || (!result.perSecond && result.retryAfterMs === undefined)) {
      return rateLimitedAttempts ? {...result, rateLimitedAttempts} : result;
    }
    rejected = result;
    rateLimitedAttempts++;
    const delay = Math.max(result.retryAfterMs ?? 0, quota.interval);
    quota.defer(delay);
    if (Date.now() + delay >= deadline || signal.aborted) return {...result, rateLimitedAttempts};
  }
}

async function dispatchSearch({query,limit=5,region},{apiKey,folderId,fetcher,signal,startedAt}) {
  let response;
  try {
    response = await fetcher(endpoint, {
      method:'POST', redirect:'error', signal,
      headers:{authorization:'Api-Key ' + apiKey, 'content-type':'application/json'},
      body:JSON.stringify({
        query:{searchType:'SEARCH_TYPE_RU', queryText:query},
        ...(folderId && {folderId}), ...(region && {region}),
        groupSpec:{groupMode:'GROUP_MODE_FLAT', groupsOnPage:String(limit), docsInGroup:'1'},
        responseFormat:'FORMAT_XML', maxPassages:'3',
      }),
    });
  } catch (error) {
    // These failures occur before this connection can send the HTTP request.
    const networkCode = error?.cause?.code;
    if (['UND_ERR_CONNECT_TIMEOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(networkCode))
      return {status:'not_dispatched', startedAt, networkCode, reason:'Could not connect to Yandex (' + networkCode + ').'};
    return {status:'unknown', startedAt, reason:'No confirmation from Yandex after dispatch.'};
  }
  const receipt = {startedAt, requestId:response.headers.get('x-request-id')};
  // A gateway timeout is not a definitive Yandex rejection.
  if ([502,503,504].includes(response.status)) return {status:'unknown', ...receipt, httpStatus:response.status, reason:'The upstream gateway could not confirm the search outcome.'};
  if (response.status===429) {
    const body=await response.json().catch(()=>null);
    const quota=typeof body?.message==='string' ? body.message.match(/search-api\.[A-Za-z0-9.]+/)?.[0] : undefined;
    const retryAfterMs=retryDelay(response,body);
    return {status:'rejected',httpStatus:429,...receipt,...(quota && {quota}),
      ...(quota==='search-api.webSearchRequestsPerSecond.rate' && {perSecond:true}),
      ...(retryAfterMs!==undefined && {retryAfterMs}),reason:'Yandex rejected the search because its quota was exhausted.'};
  }
  if (!response.ok) return {
    status:'rejected', httpStatus:response.status, ...receipt,
    reason:'Yandex declined the search request (HTTP ' + response.status + ').',
  };
  try {
    const {rawData} = await response.json();
    const sources = decodeSearch(Buffer.from(rawData, 'base64').toString('utf8'), limit);
    return {status:'completed', query, sourceCount:sources.length,
      ...(sources.length === 0 && {notice:'По этому запросу с указанными в нём ограничениями Яндекс не вернул страниц.'}),
      sources, ...receipt};
  } catch {
    return {status:'unusable', ...receipt, reason:'Yandex answered but did not return usable search data.'};
  }
}
