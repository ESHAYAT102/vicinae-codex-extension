// Run with: node tests/sessions.cjs
// Uses a temporary home and a stub codex executable. It never runs the real CLI.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (process.argv[2] === 'submit') {
  const { submitPrompt } = require(process.env.TEST_SERVICE);
  submitPrompt({ prompt: process.argv[3] }, process.argv[4]).then((session) => console.log(JSON.stringify(session)));
  return;
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vicinae-codex-'));
const support = path.join(home, 'support');
const codexHome = path.join(home, '.codex');
const logs = path.join(codexHome, 'sessions', '2026');
const store = path.join(support, 'sessions.json');
fs.mkdirSync(logs, { recursive: true });
fs.mkdirSync(support);
const stub = path.join(home, 'codex');
fs.writeFileSync(stub, `#!${process.execPath}
const fs = require('fs'), path = require('path'), args = process.argv.slice(2);
if (args[0] === 'debug') { console.log('{"models":[{"slug":"m"}]}'); process.exit(); }
fs.appendFileSync(${JSON.stringify(path.join(home, 'calls'))}, JSON.stringify(args) + '\\n');
const at = args.indexOf('resume'), prompt = args.at(-1);
const id = at > 0 ? args[at + 1] : require('crypto').randomUUID();
const file = path.join(${JSON.stringify(logs)}, 'rollout-x-' + id + '.jsonl');
const timestamp = new Date().toISOString();
const log = (type, payload) => fs.appendFileSync(file, JSON.stringify({ timestamp, type, payload }) + '\\n');
const emit = (event) => console.log(JSON.stringify(event));
if (at > 0 && !fs.existsSync(file)) { console.error('no rollout found'); process.exit(1); }
if (at < 0) log('session_meta', { id, timestamp, cwd: ${JSON.stringify(home)} });
emit({ type: 'thread.started', thread_id: id });
if (prompt === 'fail') {
  emit({ type: 'error', message: 'usage limit' });
  emit({ type: 'turn.failed', error: { message: 'usage limit' } });
  console.error('WARNING: noise');
  process.exit(1);
}
log('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: prompt }] } });
setTimeout(() => {
  log('response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'reply ' + prompt }] });
  fs.writeFileSync(args[args.indexOf('-o') + 1], 'reply ' + prompt);
}, 300);
`, { mode: 0o755 });

const ts = require('typescript');
const service = path.join(home, 'service.cjs');
fs.writeFileSync(service, ts.transpileModule(fs.readFileSync('src/lib/codex-service.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText);
const api = path.join(home, 'node_modules', '@vicinae', 'api');
fs.mkdirSync(api, { recursive: true });
fs.writeFileSync(path.join(api, 'index.js'), `
exports.environment = { supportPath: ${JSON.stringify(support)} };
exports.getPreferenceValues = () => ({});
exports.LocalStorage = { getItem: async () => undefined };
`);
Object.assign(process.env, { HOME: home, CODEX_HOME: codexHome, CODEX_BIN: stub, TEST_SERVICE: service });
const codex = require(service);

const stored = () => JSON.parse(fs.readFileSync(store, 'utf8')).sessions;
const setStored = (sessions) => fs.writeFileSync(store, JSON.stringify({ sessions }));
const calls = () => fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const logFile = (id) => path.join(logs, `rollout-x-${id}.jsonl`);
const reset = () => {
  fs.rmSync(store, { force: true });
  for (const file of fs.readdirSync(logs)) fs.rmSync(path.join(logs, file));
};
const old = new Date(Date.now() - 60 * 60_000).toISOString();
const messages = (...texts) => texts.flatMap((text) => [
  { id: text, role: 'user', text, createdAt: old },
  { id: `${text}-reply`, role: 'assistant', text: `reply ${text}`, createdAt: old },
]);
const writeLog = (id, ...texts) => fs.writeFileSync(logFile(id), [
  { type: 'session_meta', payload: { id, timestamp: old } },
  ...texts.flatMap((message) => [
    { type: 'event_msg', payload: { type: 'user_message', message } },
    { type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: `reply ${message}` } },
  ]),
].map((record) => JSON.stringify({ timestamp: old, ...record }) + '\n').join(''));
const row = (id, extra) => ({ id, title: id, model: 'm', createdAt: old, updatedAt: old, messages: messages('one', 'two'), ...extra });
const submitInProcess = (prompt, target = '') => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [__filename, 'submit', prompt, target], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.on('close', (code) => (code ? reject(new Error(`exit ${code}`)) : resolve(JSON.parse(output))));
});

const tests = {
  async 'simultaneous chats keep their own thread and are all saved'() {
    const prompts = Array.from({ length: 8 }, (_, index) => `chat ${index}`);
    const sessions = await Promise.all(prompts.map((prompt, index) =>
      index % 2 ? submitInProcess(prompt) : codex.submitPrompt({ prompt })));
    assert.equal(new Set(sessions.map((session) => session.codexSessionId)).size, 8);
    sessions.forEach((session, index) => {
      assert.match(fs.readFileSync(logFile(session.codexSessionId), 'utf8'), new RegExp(`"${prompts[index]}"`));
      assert.equal(session.codexThreadSource, 'extension');
      assert.equal(session.isTemporary, true);
    });
    assert.deepEqual(stored().map((session) => session.id).sort(), sessions.map((session) => session.id).sort());

    const replies = await Promise.all(sessions.slice(0, 2).map((session, index) =>
      codex.submitPrompt({ prompt: `more ${index}` }, session)));
    replies.forEach((reply, index) => {
      assert.equal(reply.codexSessionId, sessions[index].codexSessionId);
      assert.equal(reply.isTemporary, false);
      assert.equal(reply.messages.length, 4);
    });
    const resumed = calls().find((args) => args.at(-1) === 'more 0');
    assert.deepEqual(resumed.slice(-3), ['resume', sessions[0].codexSessionId, 'more 0']);
    assert.ok(resumed.indexOf('--json') < resumed.indexOf('resume'));
    assert.ok(!resumed.includes('--full-auto'));
    assert.equal((await codex.readSessions()).length, 8);
  },
  async 'a rename during a run is kept'() {
    const session = await codex.submitPrompt({ prompt: 'start' });
    const running = codex.submitPrompt({ prompt: 'next' }, session.id);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await codex.renameSession(session.id, 'Renamed');
    assert.equal((await running).title, 'Renamed');
    assert.equal(stored()[0].title, 'Renamed');
    assert.equal(stored()[0].messages.length, 4);
  },
  async 'failures show the Codex message, not raw events'() {
    await assert.rejects(codex.submitPrompt({ prompt: 'fail' }), { message: 'usage limit' });
  },
  async 'deletion removes only the exact verified thread'() {
    for (const id of ['abc', 'x-abc', 'abc-2']) writeLog(id, 'one', 'two');
    fs.writeFileSync(path.join(codexHome, 'session_index.jsonl'), '{"id":"abc"}\n{"id":"x-abc"}\n');
    setStored([row('session_1', { codexSessionId: 'abc', codexThreadSource: 'extension' })]);
    await codex.deleteSessionPermanently('session_1');
    assert.deepEqual(fs.readdirSync(logs).sort(), ['rollout-x-abc-2.jsonl', 'rollout-x-x-abc.jsonl']);
    assert.equal(fs.readFileSync(path.join(codexHome, 'session_index.jsonl'), 'utf8'), '{"id":"x-abc"}\n');
    fs.rmSync(path.join(codexHome, 'session_index.jsonl'));
  },
  async 'older chats open once, start a new thread and never delete files'() {
    writeLog('t1', 'one', 'two');
    writeLog('t2', 'one', 'two');
    writeLog('foreign', 'other', 'chat');
    setStored([
      row('session_old', { codexSessionId: 't1' }),
      row('ambient_t2', { codexSessionId: 't2' }),
      row('session_wrong', { codexSessionId: 'foreign' }),
      row('session_none', {}),
    ]);
    const ids = async () => (await codex.readSessions()).map((session) => session.id).sort();
    assert.deepEqual(await ids(), ['ambient_foreign', 'ambient_t2', 'session_none', 'session_old', 'session_wrong']);
    const opened = await codex.getSessionById('session_old');
    assert.equal(opened.messages.length, 4);
    assert.match(codex.renderTranscriptMarkdown(opened), /No verified Codex thread/);
    assert.equal(codex.verifiedThreadId(await codex.getSessionById('ambient_t2')), 't2');

    await codex.deleteSessionPermanently('session_wrong');
    assert.ok(fs.existsSync(logFile('foreign')));
    const reply = await codex.submitPrompt({ prompt: 'three' }, 'session_old');
    assert.notEqual(reply.codexSessionId, 't1');
    assert.equal(reply.codexThreadSource, 'extension');
    assert.equal(reply.messages.length, 6);
    assert.ok(fs.existsSync(logFile('t1')));
  },
  async 'a follow-up to an imported chat keeps the prompts in its transcript'() {
    writeLog('t3', 'one', 'two');
    await codex.submitPrompt({ prompt: 'three' }, 'ambient_t3');
    const session = await codex.getSessionById('ambient_t3');
    assert.deepEqual(session.messages.map((message) => message.text), ['one', 'reply one', 'two', 'reply two', 'three', 'reply three']);
  },
  async 'temporary chats expire, except during a follow-up'() {
    for (const id of ['gone', 'kept', 'unlinked']) writeLog(id, 'one');
    const temporary = { isTemporary: true, messages: messages('one') };
    setStored([
      row('session_gone', { ...temporary, codexSessionId: 'gone', codexThreadSource: 'extension' }),
      row('session_kept', { ...temporary, codexSessionId: 'kept', codexThreadSource: 'extension' }),
      row('session_unlinked', { ...temporary, codexSessionId: 'unlinked' }),
    ]);
    const reply = await codex.submitPrompt({ prompt: 'two' }, stored()[1]);
    assert.equal(reply.codexSessionId, 'kept');
    assert.deepEqual(stored().map((session) => session.id), ['session_kept']);
    assert.deepEqual(fs.readdirSync(logs).sort(), ['rollout-x-kept.jsonl', 'rollout-x-unlinked.jsonl']);
  },
  async 'an abandoned lock does not block the store'() {
    fs.mkdirSync(`${store}.lock`);
    fs.utimesSync(`${store}.lock`, new Date(old), new Date(old));
    await codex.submitPrompt({ prompt: 'after crash' });
    assert.equal(stored().length, 1);
    assert.deepEqual(fs.readdirSync(support).sort(), ['outputs', 'sessions.json']);
  },
};

(async () => {
  try {
    for (const [name, run] of Object.entries(tests)) {
      reset();
      try {
        await run();
        console.log(`ok - ${name}`);
      } catch (error) {
        console.error(`not ok - ${name}\n`, error);
        process.exitCode = 1;
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
})();
