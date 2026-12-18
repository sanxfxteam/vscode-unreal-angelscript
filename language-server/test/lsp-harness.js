// Smoke test harness: runs the built server (dist/server.js) over stdio, with a fake Unreal editor
// that answers the type database request with an empty database, so no real editor is touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const cp = require('child_process');
const { pathToFileURL } = require('url');

const SERVER = process.env.AS_LS_SERVER || path.join(__dirname, '..', 'dist', 'server.js');
const FIXTURE = path.join(__dirname, 'fixture');

// unreal-buffers.ts MessageType values
const MSG_REQUEST_DEBUG_DATABASE = 1;
const MSG_DEBUG_DATABASE = 2;
const MSG_DEBUG_DATABASE_FINISHED = 26;

// What the server reads from the editor: the length of the body, without the type byte.
function editorMessage(type, body = Buffer.alloc(0)) {
    const head = Buffer.alloc(5);
    head.writeUInt32LE(body.length, 0);
    head.writeUInt8(type, 4);
    return Buffer.concat([head, body]);
}

function editorString(text) {
    const len = Buffer.alloc(4);
    len.writeInt32LE(text.length + 1, 0);
    return Buffer.concat([len, Buffer.from(text + '\0', 'binary')]);
}

// Answers RequestDebugDatabase with an empty database, then DebugDatabaseFinished.
function startFakeEditor() {
    return new Promise((resolve) => {
        const editor = { requests: 0, sockets: new Set() };
        editor.server = net.createServer((socket) => {
            editor.sockets.add(socket);
            socket.on('error', () => {});
            socket.on('close', () => editor.sockets.delete(socket));
            let pending = Buffer.alloc(0);
            socket.on('data', (data) => {
                pending = Buffer.concat([pending, data]);
                // The server's own messages count the type byte in their length (RequestDebugDatabase: 1).
                while (pending.length >= 5) {
                    const len = Math.max(pending.readUInt32LE(0), 1);
                    if (pending.length < 4 + len) break;
                    const type = pending.readUInt8(4);
                    pending = pending.subarray(4 + len);
                    if (type === MSG_REQUEST_DEBUG_DATABASE) {
                        editor.requests++;
                        socket.write(editorMessage(MSG_DEBUG_DATABASE, editorString('{}')));
                        socket.write(editorMessage(MSG_DEBUG_DATABASE_FINISHED));
                    }
                }
            });
        });
        editor.server.listen(0, '127.0.0.1', () => {
            editor.port = editor.server.address().port;
            editor.close = () => {
                for (const s of editor.sockets) s.destroy();
                editor.server.close();
            };
            resolve(editor);
        });
    });
}

function fileUri(p) {
    return pathToFileURL(p).href;
}

function positionOf(text, needle, nth = 0) {
    let index = -1;
    for (let i = 0; i <= nth; i++) {
        index = text.indexOf(needle, index + 1);
        if (index < 0) throw new Error(`"${needle}" #${nth} not found`);
    }
    const before = text.slice(0, index).split('\n');
    return { line: before.length - 1, character: before[before.length - 1].length };
}

class Client {
    // options.initializationOptions go to initialize; options.folders are the workspace folders.
    static async start({ port, initializationOptions, folders = [FIXTURE] }) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'as-ls-smoke-'));
        const copy = path.join(dir, 'server.js');
        const code = fs.readFileSync(SERVER, 'utf8');
        if (!/\bvar port = 27099;/.test(code)) throw new Error('dist/server.js has no "var port = 27099;" to point at the fake editor');
        fs.writeFileSync(copy, code.replace(/\bvar port = 27099;/, `var port = ${port};`));

        const client = new Client();
        client.dir = dir;
        // Files parsed for a search are unparsed 0.5 s after it, not 20 s, so the tests see it.
        const env = Object.assign({}, process.env, { AS_LS_UNPARSE_DELAY_MS: process.env.AS_LS_UNPARSE_DELAY_MS || '500' });
        client.proc = cp.spawn(process.execPath, [copy, '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'], env });
        client.proc.stderr.on('data', (d) => { client.stderr += d.toString(); });
        client.proc.stdout.on('data', (d) => client.onData(d));
        const result = await client.request('initialize', {
            processId: process.pid,
            rootUri: fileUri(folders[0]),
            capabilities: {},
            initializationOptions,
            workspaceFolders: folders.map((f) => ({ uri: fileUri(f), name: path.basename(f) })),
        });
        client.capabilities = result.capabilities;
        client.notify('initialized', {});
        return client;
    }

    constructor() {
        this.buffer = Buffer.alloc(0);
        this.nextId = 1;
        this.pending = new Map();
        this.notifications = [];
        this.waiters = [];
        this.stderr = '';
    }

    onData(data) {
        this.buffer = Buffer.concat([this.buffer, data]);
        for (;;) {
            const headerEnd = this.buffer.indexOf('\r\n\r\n');
            if (headerEnd < 0) return;
            const length = Number(/Content-Length: (\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString())[1]);
            if (this.buffer.length < headerEnd + 4 + length) return;
            const msg = JSON.parse(this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8'));
            this.buffer = this.buffer.subarray(headerEnd + 4 + length);
            this.onMessage(msg);
        }
    }

    onMessage(msg) {
        if (msg.method !== undefined && msg.id !== undefined) {
            this.send({ jsonrpc: '2.0', id: msg.id, result: null }); // workDoneProgress/create, configuration...
            return;
        }
        if (msg.method !== undefined) {
            this.notifications.push(msg);
            for (const w of [...this.waiters]) {
                if (w.match(msg)) {
                    this.waiters.splice(this.waiters.indexOf(w), 1);
                    w.resolve(msg);
                }
            }
            return;
        }
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
    }

    send(msg) {
        const text = JSON.stringify(msg);
        this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
    }

    request(method, params, timeoutMs = 30000) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`${method} timed out after ${timeoutMs} ms`));
            }, timeoutMs);
            this.pending.set(id, {
                resolve: (r) => { clearTimeout(timer); resolve(r); },
                reject: (e) => { clearTimeout(timer); reject(e); },
            });
            this.send({ jsonrpc: '2.0', id, method, params });
        });
    }

    notify(method, params) {
        this.send({ jsonrpc: '2.0', method, params });
    }

    // Resolves with the first notification (already received or coming) that matches.
    waitFor(match, timeoutMs = 20000, what = 'notification') {
        const seen = this.notifications.find(match);
        if (seen) return Promise.resolve(seen);
        return new Promise((resolve, reject) => {
            const waiter = { match, resolve: (m) => { clearTimeout(timer); resolve(m); } };
            const timer = setTimeout(() => {
                this.waiters.splice(this.waiters.indexOf(waiter), 1);
                reject(new Error(`no ${what} within ${timeoutMs} ms`));
            }, timeoutMs);
            this.waiters.push(waiter);
        });
    }

    logs() {
        return this.notifications.filter((n) => n.method === 'window/logMessage').map((n) => n.params.message);
    }

    open(file) {
        const text = fs.readFileSync(file, 'utf8');
        this.notify('textDocument/didOpen', { textDocument: { uri: fileUri(file), languageId: 'angelscript', version: 1, text } });
        return text;
    }

    async stop() {
        try {
            await this.request('shutdown', null, 5000);
            this.notify('exit', null);
        } catch (e) {
            // already gone
        }
        await new Promise((resolve) => {
            const timer = setTimeout(() => { this.proc.kill(); resolve(); }, 3000);
            this.proc.on('exit', () => { clearTimeout(timer); resolve(); });
        });
        fs.rmSync(this.dir, { recursive: true, force: true });
    }
}

module.exports = { Client, startFakeEditor, fileUri, positionOf, FIXTURE };
