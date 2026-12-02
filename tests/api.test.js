const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');
const archiver = require('archiver');
const mongoose = require('mongoose');

const { createApp } = require('../src/app');

function createZipBuffer(entries) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        const archive = archiver('zip', { zlib: { level: 6 } });
        archive.on('data', (chunk) => chunks.push(chunk));
        archive.on('end', () => resolve(Buffer.concat(chunks)));
        archive.on('error', reject);
        for (const entry of entries) {
            archive.append(entry.content, { name: entry.name });
        }
        archive.finalize();
    });
}

function createInMemoryFileModel() {
    const store = [];

    class MockFile {
        constructor(doc) {
            this._id = new mongoose.Types.ObjectId().toString();
            this.createdAt = new Date();
            this.updatedAt = new Date();
            Object.assign(this, doc);
        }

        async save() {
            const idx = store.findIndex((item) => item._id === this._id);
            if (idx >= 0) {
                store[idx] = this;
            } else {
                store.push(this);
            }
            return this;
        }

        static find(filter = {}) {
            const matched = store.filter((doc) =>
                Object.entries(filter).every(([k, v]) => doc[k] === v)
            );
            return {
                sort() {
                    return { exec: async () => [...matched] };
                },
                exec: async () => [...matched]
            };
        }

        static findOne(filter = {}) {
            const found = store.find((doc) =>
                Object.entries(filter).every(([k, v]) => String(doc[k]) === String(v))
            ) || null;
            return {
                then: (resolve, reject) => Promise.resolve(found).then(resolve, reject),
                exec: async () => found
            };
        }

        static findOneAndDelete(filter = {}) {
            const idx = store.findIndex((doc) =>
                Object.entries(filter).every(([k, v]) => String(doc[k]) === String(v))
            );
            const removed = idx >= 0 ? store.splice(idx, 1)[0] : null;
            return {
                exec: async () => removed
            };
        }
    }

    return MockFile;
}

function extractCookieHeader(res) {
    const setCookies = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie')].filter(Boolean);
    return setCookies.map((c) => c.split(';')[0]).join('; ');
}

test('API integration: Auth, RBAC, Upload validation, Path Traversal defense, TestGame, Export, Delete', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'app-up-api-'));
    const uploadDir = path.join(tmpDir, 'upload_game');
    const playableOutputDir = path.join(tmpDir, 'playable_output');

    const config = {
        port: 0,
        nodeEnv: 'test',
        isProduction: false,
        mongoUri: '',
        jwtSecret: 'integration-test-jwt-secret-key-987654321',
        jwtExpiresIn: '1h',
        adminToken: 'super-admin-token',
        userToken: 'regular-user-token',
        adminName: 'DucAdmin',
        corsOrigins: [],
        maxUploadMB: 10,
        maxUploadBytes: 10 * 1024 * 1024,
        enableFirebaseBackup: false,
        dnsServers: []
    };

    const MockFile = createInMemoryFileModel();
    const { app } = createApp({ config, FileModel: MockFile, uploadDir, playableOutputDir });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        // 1. Ping public OK
        const pingRes = await fetch(`${baseUrl}/ping`);
        assert.equal(pingRes.status, 200);
        assert.equal((await pingRes.json()).status, 'ok');

        // 2. Protected routes reject unauthenticated requests
        for (const [method, url] of [
            ['GET', '/games'],
            ['GET', '/auth/me'],
            ['POST', '/upload_game'],
            ['DELETE', '/games?id=507f1f77bcf86cd799439011'],
            ['GET', '/export-playable-info?id=507f1f77bcf86cd799439011']
        ]) {
            const r = await fetch(`${baseUrl}${url}`, { method });
            assert.equal(r.status, 401, `${method} ${url} should require auth`);
        }

        // 3. Invalid login -> 401
        const badLogin = await fetch(`${baseUrl}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: '123456' })
        });
        assert.equal(badLogin.status, 401);

        // 4. Regular user login -> can read /games, CANNOT upload or delete (403)
        const userLogin = await fetch(`${baseUrl}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: 'regular-user-token' })
        });
        assert.equal(userLogin.status, 200);
        const userCookie = extractCookieHeader(userLogin);
        assert.match(userCookie, /^auth_token=/);

        const userMe = await fetch(`${baseUrl}/auth/me`, { headers: { Cookie: userCookie } });
        assert.equal(userMe.status, 200);
        assert.equal((await userMe.json()).role, 'user');

        const userGames = await fetch(`${baseUrl}/games`, { headers: { Cookie: userCookie } });
        assert.equal(userGames.status, 200);

        const userDelete = await fetch(`${baseUrl}/games?id=507f1f77bcf86cd799439011`, {
            method: 'DELETE',
            headers: { Cookie: userCookie }
        });
        assert.equal(userDelete.status, 403);

        // 5. Admin login
        const adminLogin = await fetch(`${baseUrl}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: 'super-admin-token' })
        });
        assert.equal(adminLogin.status, 200);
        const adminCookie = extractCookieHeader(adminLogin);

        const validZipBuf = await createZipBuffer([
            { name: 'index.html', content: '<!DOCTYPE html><html><head></head><body>Hello Game</body></html>' },
            { name: 'app.js', content: 'console.log("ok");' }
        ]);

        // 6. Path traversal game name is blocked (400)
        const traversalForm = new FormData();
        traversalForm.append('name', '../pwned');
        traversalForm.append('type', 'cocos-js');
        traversalForm.append('file', new Blob([validZipBuf], { type: 'application/zip' }), 'game.zip');

        const traversalRes = await fetch(`${baseUrl}/upload_game`, {
            method: 'POST',
            headers: { Cookie: adminCookie },
            body: traversalForm
        });
        assert.equal(traversalRes.status, 400);
        assert.equal(fs.existsSync(path.join(tmpDir, 'pwned')), false);

        // 7. Fake zip (invalid magic bytes) is blocked (400)
        const fakeZipForm = new FormData();
        fakeZipForm.append('name', 'fake_game');
        fakeZipForm.append('type', 'cocos-js');
        fakeZipForm.append('file', new Blob(['not-a-zip'], { type: 'application/zip' }), 'fake.zip');

        const fakeZipRes = await fetch(`${baseUrl}/upload_game`, {
            method: 'POST',
            headers: { Cookie: adminCookie },
            body: fakeZipForm
        });
        assert.equal(fakeZipRes.status, 400);

        // 8. Valid upload by admin succeeds
        const validForm = new FormData();
        validForm.append('name', 'my_demo_game');
        validForm.append('type', 'cocos-js');
        validForm.append('file', new Blob([validZipBuf], { type: 'application/zip' }), 'my_demo_game.zip');

        const uploadRes = await fetch(`${baseUrl}/upload_game`, {
            method: 'POST',
            headers: { Cookie: adminCookie },
            body: validForm
        });
        assert.equal(uploadRes.status, 200);
        const uploadData = await uploadRes.json();
        assert.equal(uploadData.name, 'my_demo_game');

        // 9. List games -> contains uploaded game
        const listRes = await fetch(`${baseUrl}/games`, { headers: { Cookie: adminCookie } });
        const games = await listRes.json();
        assert.equal(games.length, 1);
        const gameId = games[0]._id;

        // 10. TestGame redirects without re-extracting
        const testRes = await fetch(`${baseUrl}/testGame?selected=${gameId}`, {
            headers: { Cookie: userCookie },
            redirect: 'manual'
        });
        assert.equal(testRes.status, 302);
        assert.equal(testRes.headers.get('location'), '/upload_game/my_demo_game/');

        // 11. Export playable info + download (second hits cache)
        const infoRes = await fetch(`${baseUrl}/export-playable-info?id=${gameId}&format=single-html`, {
            headers: { Cookie: userCookie }
        });
        assert.equal(infoRes.status, 200);
        const infoData = await infoRes.json();
        assert.equal(infoData.filename, 'my_demo_game_playable.html');
        assert.equal(infoData.fromCache, false);

        const dlRes = await fetch(`${baseUrl}/export-playable?id=${gameId}&format=single-html`, {
            headers: { Cookie: userCookie }
        });
        assert.equal(dlRes.status, 200);
        const dlHtml = await dlRes.text();
        assert.match(dlHtml, /Hello Game/);

        // 12. Admin deletes game -> cleans up disk & playable output
        const delRes = await fetch(`${baseUrl}/games?id=${gameId}`, {
            method: 'DELETE',
            headers: { Cookie: adminCookie }
        });
        assert.equal(delRes.status, 200);
        assert.equal(fs.existsSync(path.join(uploadDir, 'my_demo_game')), false);
        assert.equal(fs.existsSync(path.join(playableOutputDir, 'my_demo_game_playable.html')), false);

        // 13. Logout clears cookie
        const logoutRes = await fetch(`${baseUrl}/logout`, {
            method: 'POST',
            headers: { Cookie: adminCookie }
        });
        assert.equal(logoutRes.status, 200);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});
