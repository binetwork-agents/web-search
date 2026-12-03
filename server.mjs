import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { searchWeb } from './search.mjs';
import { readPage, readPages } from './read-page.mjs';

export function result(value) {
  return { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export function serve(register = registerSearch, { host = '127.0.0.1', port = 3105, token, otherRoute } = {}) {
  if (!token && !['127.0.0.1', '::1'].includes(host)) {
    throw new Error('Set MCP_TOKEN before listening on a non-loopback address');
  }
  const server = createServer(async (request, response) => {
    try {
      if (request.url !== '/mcp') {
        if (await otherRoute?.(request, response)) return;
        response.writeHead(404).end();
        return;
      }
      if (token && !timingSafeEqual(digest(request.headers.authorization ?? ''), digest(`Bearer ${token}`))) {
        response.writeHead(401).end();
        return;
      }
      const skill = new McpServer({ name: 'web-search', version: '0.2.0' });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      response.on('close', () => { void skill.close(); });
      register(skill);
      await skill.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  return server.listen(port, host);
}

export function registerSearch(server, config = {apiKey: process.env.YANDEX_SEARCH_API_KEY, folderId: process.env.YANDEX_FOLDER_ID}) {
  const annotations = {readOnlyHint:true, destructiveHint:false, openWorldHint:true};
  server.registerTool('search_web', {
    description:'Find current web sources with Yandex. Returns source URLs, titles and excerpts. The service schedules synchronous calls within the configured provider quota.',
    inputSchema:{query:z.string().trim().min(1).max(400), limit:z.number().int().min(1).max(10).default(5),
      region:z.string().regex(/^[0-9]{1,9}$/).optional().describe('Optional Yandex geographic region ID')},
    annotations,
  }, async (args,extra) => {
    const outcome = await searchWeb(args,{...config,signal:extra.signal});
    return {...result(outcome), isError:outcome.status !== 'completed'};
  });
  server.registerTool('read_page', {
    description:'Read the visible text of a public source at its URL. Continue at nextOffset for longer pages. Does not call the search provider.',
    inputSchema:{url:z.string().url().max(4096), offset:z.number().int().nonnegative().default(0)}, annotations,
  }, async args => {
    try {return result(await readPage(args));}
    catch (error) {return {isError:true,content:[{type:'text',text:error.message}]};}
  });
  server.registerTool('read_pages', {
    description: 'Read excerpts from up to five chosen public URLs together. Each result identifies its source, a failure or visible text, and a nextOffset for read_page when more text is available. No search-provider call.',
    inputSchema: { urls: z.array(z.string().url().max(4096)).min(1).max(5) },
    annotations,
  }, async ({ urls }) => result({ pages: await readPages(urls) }));

}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--stdio')) {
    const skill = new McpServer({name:'web-search',version:'0.2.0'});
    registerSearch(skill);
    await skill.connect(new StdioServerTransport());
  } else {
    serve(registerSearch,{host:process.env.MCP_HOST,port:Number(process.env.MCP_PORT || 3126),token:process.env.MCP_TOKEN});
  }
}
