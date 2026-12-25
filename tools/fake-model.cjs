// A stand-in for a model provider, for tests: an OpenAI-style server on this computer that answers when told to.
// Each request waits in `requests` until answered: text, a tool call, or an error. auto(ms): answer by itself.
// model: more about the model, for models.json. promptTokens: what each reply says its request took.
const { createServer } = require('node:http');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('');
async function fakeModel(agentDir, { auto, model, promptTokens } = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { messages = [], max_tokens, max_completion_tokens } = JSON.parse(body || '{}');
    const users = messages.filter(m => m.role === 'user');
    const chunk = (delta, finish_reason = null) => response.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    const open = () => response.writeHead(200, { 'content-type': 'text/event-stream' });
    const done = reason => { chunk({}, reason); if (promptTokens) response.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 } }) + '\n\n'); response.end('data: [DONE]\n\n'); };
    const last = users.at(-1);
    const ask = {
      users: users.map(m => textOf(m.content)), images: Array.isArray(last?.content) ? last.content.filter(b => b.type === 'image_url').length : 0,
      gone: false, maxTokens: max_completion_tokens ?? max_tokens,
      text(text) { open(); chunk({ role: 'assistant', content: text }); done('stop'); },
      tool(command, name = 'bash', args = { command }) { open(); chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call' + Date.now(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] }); done('tool_calls'); },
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
    models: [{ id: 'fake', input: ['text', 'image'], contextWindow: 100000, maxTokens: 1000, ...model }] } } }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake' }));
  return { requests, close: () => { server.closeAllConnections(); server.close(); } };
}
module.exports = { fakeModel };
