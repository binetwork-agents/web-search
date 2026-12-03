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

export async function searchWeb({query, limit = 5, region}, {apiKey, folderId, fetcher = fetch}) {
  if (!apiKey) return {status:'not_dispatched', reason:'Yandex Search API key is missing.'};
  const startedAt = new Date().toISOString();
  let response;
  try {
    response = await fetcher(endpoint, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(18000),
      headers:{authorization:'Api-Key ' + apiKey, 'content-type':'application/json'},
      body:JSON.stringify({
        query:{searchType:'SEARCH_TYPE_RU', queryText:query},
        ...(folderId && {folderId}), ...(region && {region}),
        groupSpec:{groupMode:'GROUP_MODE_FLAT', groupsOnPage:String(limit), docsInGroup:'1'},
        responseFormat:'FORMAT_XML', maxPassages:'3',
      }),
    });
  } catch {
    return {status:'unknown', reason:'No confirmation from Yandex after dispatch.'};
  }
  const receipt = {startedAt, requestId:response.headers.get('x-request-id')};
  // A gateway timeout is not a definitive Yandex rejection.
  if ([502,503,504].includes(response.status)) return {status:'unknown', ...receipt, reason:'The upstream gateway could not confirm the search outcome.'};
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
