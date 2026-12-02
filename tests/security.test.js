const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const archiver = require('archiver');

const {
    ValidationError,
    sanitizeGameName,
    sanitizeGameType,
    resolveSafePath,
    isValidZipFile,
    safeExtractZip
} = require('../src/utils/pathSafety');
const { safeCompare, createAuthHelpers } = require('../src/middleware/auth');

function createZip(zipPath, entries) {
    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(zipPath);
        const archive = archiver('zip', { zlib: { level: 6 } });
        output.on('close', () => resolve(zipPath));
        output.on('error', reject);
        archive.on('error', reject);
        archive.pipe(output);

        for (const entry of entries) {
            if (entry.symlink) {
                archive.symlink(entry.name, entry.target);
            } else {
                archive.append(entry.content, { name: entry.name });
            }
        }
        archive.finalize();
    });
}

test('sanitizeGameName accepts safe names and rejects traversal payloads', () => {
    assert.equal(sanitizeGameName('test_1'), 'test_1');
    assert.equal(sanitizeGameName('Test_Playable_Ads_Unity'), 'Test_Playable_Ads_Unity');
    assert.equal(sanitizeGameName('my-game.v2'), 'my-game.v2');

    const badNames = ['', '   ', '../secret', '..\\secret', 'foo/bar', 'foo..bar', '.hidden', 'game name', 'a'.repeat(65)];
    for (const bad of badNames) {
        assert.throws(() => sanitizeGameName(bad), ValidationError, `Should reject: ${JSON.stringify(bad)}`);
    }
});

test('sanitizeGameType validates game types safely', () => {
    assert.equal(sanitizeGameType(''), 'cocos-js');
    assert.equal(sanitizeGameType('unity-webgl'), 'unity-webgl');
    assert.throws(() => sanitizeGameType('../bad'), ValidationError);
    assert.throws(() => sanitizeGameType({ $ne: '' }), ValidationError);
});

test('resolveSafePath prevents escaping base directory', () => {
    const base = '/tmp/safe-root';
    assert.equal(resolveSafePath(base, 'game1'), path.resolve(base, 'game1'));
    assert.throws(() => resolveSafePath(base, '../escape'), ValidationError);
    assert.throws(() => resolveSafePath(base, '/etc/passwd'), ValidationError);
});

test('isValidZipFile checks real ZIP magic bytes', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'app-up-zipcheck-'));
    try {
        const realZip = path.join(tmpDir, 'valid.zip');
        await createZip(realZip, [{ name: 'index.html', content: '<h1>OK</h1>' }]);
        assert.equal(await isValidZipFile(realZip), true);

        const fakeZip = path.join(tmpDir, 'fake.zip');
        await fsp.writeFile(fakeZip, 'not really a zip file');
        assert.equal(await isValidZipFile(fakeZip), false);
    } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});

test('safeExtractZip extracts valid archives and atomically preserves previous folder on failure', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'app-up-extract-'));
    try {
        const targetDir = path.join(tmpDir, 'game1');
        const goodZip = path.join(tmpDir, 'good.zip');
        await createZip(goodZip, [{ name: 'index.html', content: '<h1>v1</h1>' }]);

        await safeExtractZip(goodZip, targetDir);
        assert.equal(await fsp.readFile(path.join(targetDir, 'index.html'), 'utf8'), '<h1>v1</h1>');

        // Tạo file ZIP hỏng và đảm bảo thư mục cũ không bị xóa mất
        const badZip = path.join(tmpDir, 'corrupt.zip');
        await fsp.writeFile(badZip, 'PK\x03\x04corrupted-body');

        await assert.rejects(() => safeExtractZip(badZip, targetDir));
        assert.equal(await fsp.readFile(path.join(targetDir, 'index.html'), 'utf8'), '<h1>v1</h1>');
    } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});

test('safeExtractZip blocks symlink entries (Symlink Zip Slip) and Zip Bomb entry limits', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'app-up-zipslip-'));
    try {
        const symlinkZip = path.join(tmpDir, 'symlink.zip');
        await createZip(symlinkZip, [
            { name: 'evil_link', symlink: true, target: '/etc/passwd' }
        ]);
        await assert.rejects(
            () => safeExtractZip(symlinkZip, path.join(tmpDir, 'out_symlink')),
            /symlink/i
        );
        assert.equal(fs.existsSync(path.join(tmpDir, 'out_symlink')), false);

        const manyEntriesZip = path.join(tmpDir, 'many.zip');
        await createZip(manyEntriesZip, [
            { name: 'a.txt', content: '1' },
            { name: 'b.txt', content: '2' },
            { name: 'c.txt', content: '3' }
        ]);
        await assert.rejects(
            () => safeExtractZip(manyEntriesZip, path.join(tmpDir, 'out_many'), { maxEntries: 2 }),
            /vượt quá giới hạn/i
        );
    } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});

test('auth helpers enforce constant-time comparison and JWT verification', () => {
    assert.equal(safeCompare('secret-admin', 'secret-admin'), true);
    assert.equal(safeCompare('secret-admin', 'wrong'), false);
    assert.equal(safeCompare('', ''), false);

    const auth = createAuthHelpers({
        jwtSecret: 'test-super-secret-jwt-key-1234567890',
        jwtExpiresIn: '1h',
        adminToken: 'admin-strong-token',
        userToken: 'user-strong-token',
        adminName: 'AdminTest',
        isProduction: false
    });

    assert.deepEqual(auth.authenticateAccessToken('admin-strong-token'), { name: 'AdminTest', role: 'admin' });
    assert.deepEqual(auth.authenticateAccessToken('user-strong-token'), { name: 'User', role: 'user' });
    assert.equal(auth.authenticateAccessToken('123456'), null);

    const jwtToken = auth.signSessionToken({ name: 'AdminTest', role: 'admin' });
    const decoded = auth.verifySessionToken(jwtToken);
    assert.equal(decoded.role, 'admin');
    assert.equal(auth.verifySessionToken(`${jwtToken}tampered`), null);
});
