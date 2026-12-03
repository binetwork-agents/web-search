import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { decodeSearch,searchWeb } from './search.mjs';
import { extractPage, publicAddress, readPage, readPages, isChallengePage } from './read-page.mjs';
import { registerSearch,serve } from './server.mjs';

const xml = '<yandexsearch><response><results><grouping><group><doc><url>https://example.org/doc</url><title>A <hlword>match</hlword></title><passages><passage>One &amp; two.</passage></passages></doc></group></grouping></results></response></yandexsearch>';
test('Yandex flat results preserve source and highlighted words', () => {
  assert.deepEqual(decodeSearch(xml,5),[{url:'https://example.org/doc',title:'A match',snippet:'One & two.'}]);
  assert.deepEqual(decodeSearch('<response><error code="15">Нет результатов</error></response>',5),[]);
  assert.throws(()=>decodeSearch('<html/>',5));
});
test('distinguishes unconfigured, rejected, missing confirmation and unusable answer', async () => {
  const args={query:'пример'};
  for (const [config,status] of [[{},'not_dispatched'],[{apiKey:'x',fetcher:async()=>new Response('',{status:403})},'rejected'],
    [{apiKey:'x',fetcher:async()=>{throw new Error()}},'unknown'],[{apiKey:'x',fetcher:async()=>new Response('{}')},'unusable']]) {
    assert.equal((await searchWeb(args,config)).status,status);
  }
});
test('reads public text and excludes markup and non-public destinations',async()=>{
  assert.equal(extractPage('<html><title>A</title><article><p>First</p><p>Last</p><script>hidden</script></article></html>','text/html').text,'First\nLast');
  for(const ip of ['127.0.0.1','169.254.169.254','10.0.0.1','::1','::ffff:127.0.0.1','2001:db8::1','fc00::1']) assert.equal(publicAddress(ip),false,ip);
  assert.equal(publicAddress('8.8.8.8'),true);
  await assert.rejects(readPage({url:'http://127.0.0.1/'}),/outside/);
});
test('standard MCP client can discover tools and search; server enforces bearer',async()=>{
  const server=serve(s=>registerSearch(s,{apiKey:'fixture',fetcher:async(_url,init)=>{
    assert.equal(init.redirect,'error');
    assert.equal(JSON.parse(init.body).groupSpec.groupsOnPage,'5');
    return Response.json({rawData:Buffer.from(xml).toString('base64')});
  }}),{port:0,token:'local'});
  await new Promise(resolve=>server.once('listening',resolve));
  const url=new URL('http://127.0.0.1:'+server.address().port+'/mcp');
  const client=new Client({name:'external-test-client',version:'1'});
  try {
    assert.equal((await fetch(url)).status,401);
    await client.connect(new StreamableHTTPClientTransport(url,{requestInit:{headers:{authorization:'Bearer local'}}}));
    assert.deepEqual((await client.listTools()).tools.map(t=>t.name),['search_web','read_page','read_pages']);
    const reply=await client.callTool({name:'search_web',arguments:{query:'test'}});
    assert.equal(reply.structuredContent.sources[0].title,'A match');
    const invalid=await client.callTool({name:'search_web',arguments:{query:' '}});
    assert.equal(invalid.isError,true);
    assert.match(invalid.content[0].text,/^MCP error -32602: (Input validation error: )?Invalid arguments for tool search_web:/);
  } finally {await client.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});

test('a verification page cannot serve as evidence of reading the requested article',()=>{
  assert.equal(isChallengePage(new URL('https://example.org/tmgrdfrend/showcaptcha'),'Вы не робот?'),true);
  assert.equal(isChallengePage(new URL('https://example.org/about'),'Вы не робот?'),false);
});

test('batch reads retain requested order, redirects, failures and continuation offsets', async () => {
  const urls = ['https://example.org/a', 'https://example.org/b', 'https://example.org/c'];
  const pages = await readPages(urls, async ({url}, length) => {
    if (url === urls[1]) throw new Error('Page returned HTTP 404');
    return { url: url + '/final', title: 'Source', text: 'a'.repeat(length), nextOffset: length };
  });
  assert.deepEqual(pages.map(p => p.requestedUrl), urls);
  assert.deepEqual(pages.map(p => p.status), ['completed', 'failed', 'completed']);
  assert.equal(pages[0].url, urls[0] + '/final');
  assert.equal(pages[0].nextOffset, pages[0].text.length);
  assert.match(pages[1].reason, /404/);
});

test('distinguishes confirmed connection failure from a missing response after dispatch', async () => {
  const request = async code => searchWeb({query:'fixture'}, {
    apiKey:'fixture', fetcher:async () => { throw new Error('fetch failed', {cause:{code}}); }
  });
  assert.equal((await request('UND_ERR_CONNECT_TIMEOUT')).status, 'not_dispatched');
  assert.equal((await request('ECONNRESET')).status, 'unknown');
  const reply = await searchWeb({query:'fixture'}, {apiKey:'fixture',fetcher:async () =>
    new Response('', {status:504,headers:{'x-request-id':'upstream-id'}})});
  assert.equal(reply.status, 'unknown');
  assert.equal(reply.httpStatus, 504);
  assert.equal(reply.requestId, 'upstream-id');
});

test('retries only explicit throttling and retains one outcome for the logical search',async()=>{
  const {searchQuota}=await import('./search.mjs');
  const ok=()=>new Response(JSON.stringify({rawData:Buffer.from('<yandexsearch><response><error code="15">empty</error></response></yandexsearch>').toString('base64')}));
  const deny=(quota,headers={})=>new Response(JSON.stringify({code:8,message:quota+' rate quota limit exceed'}),{status:429,headers});
  for(const [first,expected,calls] of [
    [deny('search-api.webSearchRequestsPerSecond.rate'),'completed',2],
    [deny('search-api.webSearchRequestsPerHour.count'),'rejected',1],
    [deny('other',{'retry-after':'90'}),'rejected',1],
    [deny('other',{'retry-after':new Date(Date.now()+60_000).toUTCString()}),'rejected',1],
    [new Response(JSON.stringify({details:[{'@type':'type.googleapis.com/google.rpc.RetryInfo',retryDelay:'0.003s'}]}),{status:429}),'completed',2],
    [new Response(null,{status:504}),'unknown',1],
  ]){
    let n=0;
    const r=await searchWeb({query:'fixture'},{apiKey:'fixture',quota:searchQuota(1000),fetcher:async()=>++n===1?first:ok()});
    assert.equal(r.status,expected); assert.equal(n,calls);
  }
  const q=searchQuota(1000),signal=AbortSignal.abort();
  const cancelled=await searchWeb({query:'fixture'},{apiKey:'fixture',quota:q,signal,fetcher:()=>{throw Error('unexpected dispatch');}});
  assert.equal(cancelled.status,'not_dispatched');
});

test('a cancelled client leaves the queue while an earlier client still waits', {timeout:3000}, async () => {
  const {searchQuota} = await import('./search.mjs');
  const gate = searchQuota(1);
  gate.defer(60_000);
  const first = new AbortController();
  const second = new AbortController();
  const head = gate.acquire(first.signal);
  const queued = gate.acquire(second.signal);
  second.abort();
  try {
    await assert.rejects(queued, {name:'AbortError'});
  } finally {
    first.abort();
    await assert.rejects(head, {name:'AbortError'});
  }
});
