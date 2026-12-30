'use strict';

// The transaction directory is a sibling of the installation so every switch is a local rename.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const folders = ['host', 'client', 'vendor', 'CSXS'];
const required = [
    'CSXS/manifest.xml', 'host/host.jsx', 'host/api/projectAssetApi.jsx',
    'host/api/json2.jsx', 'host/api/runtimeApi.jsx', 'host/api/presetApi.jsx', 'host/api/effectApi.jsx',
    'host/api/scriptRunner.jsx', 'client/shared/ae-bridge.js', 'client/shared/extWakeSignal.js',
    'client/shared/ext-mcp-relay.js', 'client/shared/ext-mcp-server.js', 'client/shared/ext-mcp-http.js',
    'client/shared/ext-mcp-call.js', 'client/shared/imageTranscode.js', 'client/shared/sheet-worker.js',
    'client/index.html', 'client/scripts.manifest.js', 'client/loader.js', 'client/main.js',
    'client/shared/bridge-server.js', 'client/modules/ae-tools/aeTools.jsx'
];

function copyTree(from, to) {
    const exe = path.join(process.env.SystemRoot, 'System32', 'robocopy.exe');
    console.log('  Staging ' + path.basename(from) + '...');
    const result = spawnSync(exe, [from, to, '/E', '/XJ', '/NJH', '/NJS', '/NP', '/NS', '/NDL', '/NFL', '/R:2', '/W:2'],
        { stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    return result.status;
}

function inspect(file, directory) {
    const st = fs.lstatSync(file);
    if (directory ? !st.isDirectory() : !st.isFile()) throw new Error('Unexpected entry: ' + file);
    return st;
}

function checkEntries(root) {
    function need(rel) {
        if (!inspect(path.join(root, rel), false).size) throw new Error('Empty file: ' + rel);
    }
    required.forEach(need);
    const xml = fs.readFileSync(path.join(root, 'CSXS/manifest.xml'), 'utf8');
    if (!/ExtensionBundleId="AS_ExtP"/.test(xml) || !xml.includes('<MainPath>./client/index.html</MainPath>') ||
        !xml.includes('<ScriptPath>./host/host.jsx</ScriptPath>')) throw new Error('Invalid CEP manifest');
    const manifest = fs.readFileSync(path.join(root, 'client/scripts.manifest.js'), 'utf8');
    const scripts = [...manifest.matchAll(/^\s*['"]([^'"]+\.js)['"]/gm)];
    if (!scripts.some(m => m[1] === 'main.js')) throw new Error('Missing client entry in scripts.manifest.js');
    const html = fs.readFileSync(path.join(root, 'client/index.html'), 'utf8');
    for (const [, file] of scripts.concat([...html.matchAll(/(?:href|src)="([^"]+\.(?:css|js))"/g)])) {
        if (!/^[\w./-]+$/.test(file) || file.includes('..') || file.startsWith('/')) throw new Error('Invalid client path: ' + file);
        need('client/' + file);
    }
    const node = path.join(root, 'vendor/node/node.exe');
    if (fs.existsSync(node) && inspect(node, false).size < 1048576) throw new Error('Invalid bundled node.exe');
}

function inventory(root, entries) {
    const files = new Map();
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    function scan(rel) {
        const file = path.join(root, rel);
        const st = fs.lstatSync(file);
        if (st.isDirectory()) {
            files.set(rel, 'directory');
            for (const child of fs.readdirSync(file)) scan(path.join(rel, child));
            return;
        }
        if (!st.isFile()) throw new Error('Unsupported deployment entry: ' + file);
        const hash = createHash('sha256');
        const fd = fs.openSync(file, 'r');
        try {
            let n;
            while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
        } finally { fs.closeSync(fd); }
        files.set(rel, hash.digest('hex'));
    }
    entries.forEach(scan);
    return files;
}

function verify(root, names, expected) {
    checkEntries(root);
    const actual = inventory(root, names);
    for (const [name, hash] of expected) {
        if (actual.get(name) !== hash) throw new Error('Incomplete or changed file: ' + name);
    }
    if (actual.size !== expected.size) throw new Error('Unexpected entries in deployment');
}

function deploy(source, destination, { copy = copyTree, rename = fs.renameSync } = {}) {
    if (!destination || !path.isAbsolute(destination) || path.basename(destination) !== 'AS_ExtP') {
        throw new Error('Expected an absolute AS_ExtP destination');
    }
    const src = fs.realpathSync(source);
    const dest = path.resolve(destination);
    const parent = path.dirname(dest);
    const work = path.join(parent, '.AS_ExtP-update');
    const incoming = path.join(work, 'incoming');
    const previous = path.join(work, 'previous');
    checkEntries(src);
    folders.forEach(name => inspect(path.join(src, name), true));
    const extras = new Map();
    for (const [name, candidates] of [
        ['LICENSE', ['LICENSE']],
        ['THIRD-PARTY-NOTICES.md', ['docs/THIRD-PARTY-NOTICES.md', 'tools/public-overlay/docs/THIRD-PARTY-NOTICES.md']]
    ]) {
        const file = candidates.find(rel => fs.existsSync(path.join(src, rel)));
        if (file) extras.set(name, file);
    }
    const names = [...extras.keys(), ...folders];
    fs.mkdirSync(parent, { recursive: true });
    const resolvedParent = fs.realpathSync(parent);
    const contained = (dir, file) => {
        const rel = path.relative(dir, file);
        return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
    };
    if (path.relative(parent, resolvedParent) !== '' || contained(src, parent) || contained(dest, src) || contained(work, src)) {
        throw new Error('Unexpected source or deployment path');
    }
    if (fs.existsSync(dest)) inspect(dest, true);
    for (const rel of ['vendor/node/node.exe', 'vendor/node_modules/@wwek/xlsx/xlsx.js']) {
        if (fs.existsSync(path.join(dest, rel)) && !fs.existsSync(path.join(src, rel))) {
            throw new Error('Upgrade would remove ' + rel + '. Check the source package.');
        }
    }
    if (fs.existsSync(work)) throw new Error('Update in progress or recovery required: ' + work);
    fs.mkdirSync(work);
    const moves = [];
    let recover = false;
    function move(from, to) {
        if (fs.existsSync(to)) throw new Error('Destination already exists: ' + to);
        rename(from, to);
        moves.push([from, to]);
    }
    try {
        fs.mkdirSync(incoming);
        fs.mkdirSync(previous);
        const expected = inventory(src, folders);
        for (const [name, rel] of extras) {
            expected.set(name, inventory(src, [rel]).get(rel));
            fs.copyFileSync(path.join(src, rel), path.join(incoming, name), fs.constants.COPYFILE_EXCL);
        }
        for (const name of folders) {
            const status = copy(path.join(src, name), path.join(incoming, name));
            if (!Number.isInteger(status) || status < 0 || status >= 8) throw new Error('Robocopy failed: ' + name + ' (' + status + ')');
        }
        verify(incoming, names, expected);
        if (!fs.existsSync(dest)) fs.mkdirSync(dest);
        inspect(dest, true);
        // Withdraw the old manifest first and expose the new one last. Only managed entries move.
        for (const name of names.slice().reverse()) {
            const old = path.join(dest, name);
            if (!fs.existsSync(old)) continue;
            inspect(old, folders.includes(name));
            move(old, path.join(previous, name));
        }
        for (const name of names) move(path.join(incoming, name), path.join(dest, name));
        verify(dest, names, expected);
    } catch (err) {
        for (const [from, to] of moves.reverse()) {
            if (recover && from === path.join(dest, 'CSXS')) continue;
            try {
                if (fs.existsSync(from)) throw new Error('Cannot restore over ' + from);
                rename(to, from);
            } catch (failure) {
                recover = true;
                console.error('[FAIL] Rollback blocked: ' + failure.message);
                // 新清单无法撤回时保留整套新目录以及完整的旧版备份。
                if (to === path.join(dest, 'CSXS')) break;
            }
        }
        if (recover) throw new Error(err.message + '. Keep the recovery files in ' + work);
        throw err;
    } finally {
        if (!recover) {
            try {
                inspect(work, true);
                if (path.relative(work, fs.realpathSync(work)) !== '') throw new Error('Update directory changed');
                fs.rmSync(work, { recursive: true, maxRetries: 2 });
            } catch (err) { console.warn('[WARN] Could not clean ' + work + ': ' + err.message); }
        }
    }
}

module.exports = { deploy };
if (require.main === module) {
    try {
        deploy(path.join(__dirname, '..'), process.argv[2]);
        console.log('  [OK] CEP manifest, entry points and copied files verified.');
    } catch (err) {
        console.error('  [FAIL] ' + err.message);
        process.exitCode = 1;
    }
}
