// Smoke tests for the built language server: `npm run compile`, then `npm test` at the repo root.
const { describe, before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Client, startFakeEditor, fileUri, positionOf, FIXTURE } = require('./lsp-harness');

const SECOND = path.join(__dirname, 'second');
const BASE = path.join(FIXTURE, 'Script', 'Base.as');
const USER = path.join(FIXTURE, 'Script', 'User.as');
const CHILD = path.join(FIXTURE, 'Script', 'Child.as');

const fileOf = (uri) => path.basename(decodeURIComponent(uri));

const MODES = [
    { name: 'every script parsed', initializationOptions: undefined },
    { name: 'parsed on demand', initializationOptions: { parseAllScripts: false } },
];

for (const mode of MODES) {
    describe(`server, ${mode.name}`, () => {
        let editor;
        let client;
        let userText;
        const onDemand = mode.initializationOptions?.parseAllScripts === false;

        before(async () => {
            editor = await startFakeEditor();
            client = await Client.start({ port: editor.port, initializationOptions: mode.initializationOptions, folders: [FIXTURE, SECOND] });
            userText = client.open(USER);
            await client.waitFor((n) => n.method === 'textDocument/publishDiagnostics' && fileOf(n.params.uri) === 'User.as',
                20000, 'diagnostics for User.as');
        });

        after(async () => {
            if (client) await client.stop();
            if (editor) editor.close();
        });

        test('starts and asks the editor for its types once', () => {
            assert.ok(client.capabilities.referencesProvider, 'references capability');
            assert.ok(client.capabilities.workspaceSymbolProvider, 'workspace symbol capability');
            assert.equal(editor.requests, 1);
        });

        test('logs the parse mode', () => {
            assert.equal(client.logs().some((m) => m.includes('Parsing scripts on demand')), onDemand);
        });

        test('indexes the first project folder only, without Saved', async () => {
            assert.ok(client.logs().some((m) => m.includes('Indexing only the first Unreal project folder')));
            const child = await client.request('workspace/symbol', { query: 'UFixtureChild' });
            assert.ok(child.some((s) => s.name === 'UFixtureChild' && fileOf(s.location.uri) === 'Child.as'), JSON.stringify(child));
            const ghost = await client.request('workspace/symbol', { query: 'UFixtureGhost' });
            assert.deepEqual(ghost, [], 'Saved/ is ignored');
            const second = await client.request('workspace/symbol', { query: 'UFixtureSecond' });
            assert.deepEqual(second, [], 'second project folder is not indexed');
        });

        test('reports diagnostics for the open file', () => {
            const diag = client.notifications.filter((n) => n.method === 'textDocument/publishDiagnostics' && fileOf(n.params.uri) === 'User.as').pop();
            assert.ok(diag.params.diagnostics.some((d) => d.message.includes('UnusedLocal')), JSON.stringify(diag.params.diagnostics));
        });

        test('goes to a definition in another file', async () => {
            const result = await client.request('textDocument/definition', {
                textDocument: { uri: fileUri(USER) }, position: positionOf(userText, 'Bump'),
            });
            const location = Array.isArray(result) ? result[0] : result;
            assert.equal(fileOf(location.uri), 'Base.as');
            assert.equal(location.range.start.line, 4);
        });

        test('workspace symbols find a member of a file nobody opened', async () => {
            const symbols = await client.request('workspace/symbol', { query: 'ChildOnlyCount' });
            assert.ok(symbols.some((s) => s.name.endsWith('ChildOnlyCount') && fileOf(s.location.uri) === 'Child.as'), JSON.stringify(symbols));
        });

        test('finds references, overrides in subclasses included, twice in a row', async () => {
            const baseText = client.open(BASE);
            const params = { textDocument: { uri: fileUri(BASE) }, position: positionOf(baseText, 'Hook'), context: { includeDeclaration: false } };
            for (let i = 0; i < 2; i++) {
                const refs = await client.request('textDocument/references', params);
                assert.ok(refs.some((r) => fileOf(r.uri) === 'Child.as'), `run ${i + 1}: ${JSON.stringify(refs)}`);
                assert.ok(refs.some((r) => fileOf(r.uri) === 'Leaf.as'), `run ${i + 1}, override behind UFixtureMiddle: ${JSON.stringify(refs)}`);
                if (onDemand && i == 0)
                    await client.waitFor((n) => n.method === 'window/logMessage' && n.params.message.startsWith('Unparsed '), 10000, 'unparse log');
            }
            const bumpRefs = await client.request('textDocument/references', {
                textDocument: { uri: fileUri(BASE) }, position: positionOf(baseText, 'Bump'), context: { includeDeclaration: false } });
            const files = bumpRefs.map((r) => fileOf(r.uri)).sort();
            assert.deepEqual(files, ['Base.as', 'Child.as', 'User.as'], 'the declaration, the call in the override, the call in User.as');
        });

        test('one module per file, whatever case the client writes the drive in', { skip: process.platform !== 'win32' }, async () => {
            const text = require('fs').readFileSync(CHILD, 'utf8');
            const vscodeStyle = fileUri(CHILD).replace(/^file:\/\/\/([A-Za-z]):/, (_, d) => `file:///${d.toLowerCase()}%3A`);
            client.notify('textDocument/didOpen', { textDocument: { uri: vscodeStyle, languageId: 'angelscript', version: 1, text } });
            const symbols = await client.request('workspace/symbol', { query: 'UFixtureChild' });
            assert.equal(symbols.filter((s) => s.name === 'UFixtureChild').length, 1, JSON.stringify(symbols));
        });

        test('resolves a workspace symbol after its file was unparsed', async () => {
            const symbols = await client.request('workspace/symbol', { query: 'UFixtureLeaf' });
            const leaf = symbols.find((s) => s.name === 'UFixtureLeaf');
            assert.ok(leaf, JSON.stringify(symbols));
            if (onDemand)
                await new Promise((resolve) => setTimeout(resolve, 1500));
            const resolved = await client.request('workspaceSymbol/resolve', leaf);
            assert.equal(fileOf(resolved.location.uri), 'Leaf.as');
            assert.ok(resolved.location.range, JSON.stringify(resolved));
        });

        test('a file changed on disk is picked up', async () => {
            client.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: fileUri(CHILD), type: 2 }] });
            const child = await client.request('workspace/symbol', { query: 'UFixtureChild' });
            assert.ok(child.some((s) => s.name === 'UFixtureChild'), JSON.stringify(child));
        });
    });
}
