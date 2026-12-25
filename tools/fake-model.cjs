// A stand-in for a model provider, for tests: an OpenAI-style server on this computer that answers when told to.
// Each request waits in `requests` until answered: text, a tool call, or an error. auto(ms): answer by itself.
const { createServer } = require('node:http');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('');
async function fakeModel(agentDir, { auto } = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { messages = [] } = JSON.parse(body || '{}');
    const users = messages.filter(m => m.role === 'user');
    const chunk = (delta, finish_reason = null) => response.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    const open = () => response.writeHead(200, { 'content-type': 'text/event-stream' });
    const done = reason => { chunk({}, reason); response.end('data: [DONE]\n\n'); };
    const last = users.at(-1);
    const ask = {
      users: users.map(m => textOf(m.content)), images: Array.isArray(last?.content) ? last.content.filter(b => b.type === 'image_url').length : 0,
      gone: false,
      text(text) { open(); chunk({ role: 'assistant', content: text }); done('stop'); },
      tool(command) { open(); chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call' + Date.now(), type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }] }); done('tool_calls'); },
      fail() { response.writeHead(400, { 'content-type': 'application/json' }); response.end('{"error":{"message":"Fake failure"}}'); },
    };
    response.on('close', () => { if (!response.writableEnded) ask.gone = true; });
    requests.push(ask);
    if (auto) setTimeout(() => {
      if (ask.gone) return;
      if (/tool/.test(ask.users.at(-1)) && messages.at(-1).role === 'user') ask.tool('sleep ' + auto / 1000); else ask.text('Answer to: ' + ask.users.at(-1));
    }, auto);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fake: { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', api: 'openai-completions', apiKey: 'fake',
    models: [{ id: 'fake', input: ['text', 'image'], contextWindow: 100000, maxTokens: 1000 }] } } }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake' }));
  return { requests, close: () => { server.closeAllConnections(); server.close(); } };
}
module.exports = { fakeModel };
