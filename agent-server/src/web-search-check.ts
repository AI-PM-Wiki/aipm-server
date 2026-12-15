import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { effectiveWebMode } from './agent.ts';
import { WikiIndex, parseIndexPayload } from './search.ts';
import { createWikiMcpServer } from './tools.ts';
import { createWebSearch, publicTopic, relatedReading } from './web-search.ts';
import type { WebEvent } from './web-search.ts';

const path = process.argv[2];
assert.ok(path, 'Provide the built search index');
const index = WikiIndex.fromDocs(parseIndexPayload(JSON.parse(await readFile(path, 'utf8'))));
const page = '/ai/rag/';
const article = index.readSummaryArticle(page);
assert.ok(article);
assert.equal(effectiveWebMode('off', '请联网搜索 RAG'), 'off');
assert.equal(effectiveWebMode('always', '请不要联网'), 'off');
assert.equal(effectiveWebMode('auto', '请联网搜索 RAG'), 'always');
assert.equal(effectiveWebMode('auto', '解释当前文章'), 'auto');
assert.equal(effectiveWebMode('always', '解释当前文章'), 'always');
const topic = publicTopic(index, page, '请联网搜索 RAG 的最新进展');
assert.equal(topic, 'RAG');
assert.equal(publicTopic(index, page, '什么叫评测集污染？'), '评测集污染');
assert.equal(publicTopic(index, page, 'xxxxxxzzzzzz@zzzzzzxxxxxx.example'), article.title);

const events: WebEvent[] = [];
const searchWeb = createWebSearch(topic, event => events.push(event));
for (const online of [false, true]) {
  const server = createWikiMcpServer({
    index, proposalPage: page, annotationReader: null, searchWeb: online ? searchWeb : undefined,
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'search-check', version: '1.0.0' });
  await server.instance.connect(remote);
  await client.connect(local);
  try {
    const { tools } = await client.listTools();
    const tool = tools.find(item => item.name === 'search_web');
    assert.equal(Boolean(tool), online);
    if (tool) assert.deepEqual(tool.inputSchema.properties, {});
    if (!online || !process.argv.includes('--live')) continue;
    const [answer, repeated] = await Promise.all([0, 1].map(() =>
      client.callTool({ name: 'search_web', arguments: {} })));
    assert.deepEqual(answer, repeated);
    assert.deepEqual(events.map(event => event.state), ['searching', 'complete']);
    const { results } = events[1]!;
    assert.ok(results.length);
    for (const result of results) {
      assert.ok(result.title && result.snippet);
      assert.equal(new URL(result.url).protocol, 'https:');
      assert.ok(JSON.stringify(answer).includes(result.url));
    }
    console.log('Search results:', results.map(result => result.title));
    const related = await relatedReading(article);
    assert.equal(related.query, article.title);
    assert.ok(related.sources.length);
    console.log('Related reading:', related.sources.map(result => result.title), 'Unavailable:', related.unavailable);
  } finally {
    await client.close();
    await server.instance.close();
  }
}
console.log('PASS search modes, public index topics and MCP tool visibility');
