import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { decodeSearch,searchWeb } from './search.mjs';
import { extractPage, publicAddress, readPage, isChallengePage } from './read-page.mjs';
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
    assert.deepEqual((await client.listTools()).tools.map(t=>t.name),['search_web','read_page']);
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
