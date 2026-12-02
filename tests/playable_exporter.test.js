const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const playableExporter = require('../models/playable_exporter');

test('isUnityBuildDir detects standard Unity builds, .unityweb builds, and excludes HTML5 games', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'app-up-unity-detect-'));
    try {
        const unityWebDir = path.join(tmpDir, 'unity_web');
        await fsp.mkdir(path.join(unityWebDir, 'Build'), { recursive: true });
        await fsp.writeFile(path.join(unityWebDir, 'Build', 'Game.data.unityweb'), 'data');
        await fsp.writeFile(path.join(unityWebDir, 'Build', 'Game.wasm.unityweb'), 'wasm');
        await fsp.writeFile(path.join(unityWebDir, 'Build', 'Game.framework.js.unityweb'), 'fw');
        await fsp.writeFile(path.join(unityWebDir, 'Build', 'Game.loader.js'), 'function createUnityInstance(){}');

        assert.equal(playableExporter.isUnityBuildDir(unityWebDir), true);

        const html5Dir = path.join(tmpDir, 'html5');
        await fsp.mkdir(html5Dir, { recursive: true });
        await fsp.writeFile(path.join(html5Dir, 'index.html'), '<html><head></head><body></body></html>');
        assert.equal(playableExporter.isUnityBuildDir(html5Dir), false);

        const sampleUnity = path.resolve(__dirname, '../upload_game/Test_Playable_Ads_Unity');
        if (fs.existsSync(sampleUnity)) {
            assert.equal(playableExporter.isUnityBuildDir(sampleUnity), true);
        }
        const sampleCocos = path.resolve(__dirname, '../upload_game/test_1');
        if (fs.existsSync(sampleCocos)) {
            assert.equal(playableExporter.isUnityBuildDir(sampleCocos), false);
        }
    } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});

test('bundleGeneralPlayableHtml escapes </script>, supports reversed link attrs, UTF-8, and script fallback', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'app-up-general-html-'));
    try {
        const gameDir = path.join(tmpDir, 'demo_game');
        await fsp.mkdir(gameDir, { recursive: true });
        await fsp.writeFile(
            path.join(gameDir, 'index.html'),
            '<!DOCTYPE html><html><head><link href="./app.css" rel="stylesheet"></head><body><script src="./main.js"></script></body></html>'
        );
        await fsp.writeFile(path.join(gameDir, 'app.css'), 'body { color: red; }');
        await fsp.writeFile(
            path.join(gameDir, 'main.js'),
            'const msg = "Xin chào </script><script>alert(1)</script>"; console.log(msg);'
        );
        await fsp.writeFile(path.join(gameDir, 'dynamic.js'), 'window.__dyn = "Tiếng Việt UTF-8";');
        await fsp.writeFile(path.join(gameDir, 'source.js.map'), '{"version":3}');

        const html = await playableExporter.bundleGeneralPlayableHtml(gameDir);

        // Inline CSS với thứ tự href trước rel
        assert.match(html, /<style>\s*body \{ color: red; \}\s*<\/style>/);
        // Static JS được inline và escape </script> an toàn
        assert.equal(html.includes('Xin chào <\\/script><script>alert(1)<\\/script>'), true);
        // Không chứa .map file
        assert.equal(html.includes('source.js.map'), false);
        // UTF-8 TextDecoder + native script.src fallback + configurable XHR
        assert.equal(html.includes("new TextDecoder('utf-8')"), true);
        assert.equal(html.includes('origScriptSrc.set.call'), true);
        assert.equal(html.includes('configurable: true'), true);
    } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});

test('bundleUnityPlayableGzip avoids double framework script loading, skips double-gzip, and rejects Brotli', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'app-up-unity-bundle-'));
    try {
        const gzUnityDir = path.join(tmpDir, 'unity_gz');
        await fsp.mkdir(path.join(gzUnityDir, 'Build'), { recursive: true });
        const rawData = Buffer.from('UNITY-DATA-PAYLOAD');
        const preGzippedData = zlib.gzipSync(rawData, { level: 9 });
        await fsp.writeFile(path.join(gzUnityDir, 'Build', 'Build.data.gz'), preGzippedData);
        await fsp.writeFile(path.join(gzUnityDir, 'Build', 'Build.wasm'), Buffer.from('UNITY-WASM'));
        await fsp.writeFile(path.join(gzUnityDir, 'Build', 'Build.framework.js'), 'function unityFramework(){}');
        await fsp.writeFile(path.join(gzUnityDir, 'Build', 'Build.loader.js'), 'function createUnityInstance(){}');

        const html = await playableExporter.bundleUnityPlayableGzip(gzUnityDir);

        // Không còn tạo <script> thừa cho frameworkUrl
        assert.equal(html.includes('script.src = frameworkUrl'), false);
        assert.equal(html.includes('URL.revokeObjectURL(frameworkUrl)'), true);
        // Đảm bảo dữ liệu đã nén gzip sẵn không bị nén lần 2
        assert.equal(html.includes(preGzippedData.toString('base64')), true);

        // Từ chối build Brotli với thông báo rõ ràng
        const brUnityDir = path.join(tmpDir, 'unity_br');
        await fsp.mkdir(path.join(brUnityDir, 'Build'), { recursive: true });
        await fsp.writeFile(path.join(brUnityDir, 'Build', 'Build.data.br'), 'brdata');
        await fsp.writeFile(path.join(brUnityDir, 'Build', 'Build.wasm.br'), 'brwasm');
        await fsp.writeFile(path.join(brUnityDir, 'Build', 'Build.framework.js.br'), 'brfw');
        await fsp.writeFile(path.join(brUnityDir, 'Build', 'Build.loader.js'), 'function createUnityInstance(){}');

        await assert.rejects(() => playableExporter.bundleUnityPlayableGzip(brUnityDir), /Brotli/i);
    } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});

test('exportPlayableAd caches repeated exports and supports both single-html and zip formats', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'app-up-export-cache-'));
    try {
        const gameDir = path.join(tmpDir, 'sample_cocos');
        const outDir = path.join(tmpDir, 'out');
        await fsp.mkdir(gameDir, { recursive: true });
        await fsp.writeFile(path.join(gameDir, 'index.html'), '<html><head></head><body>Hi</body></html>');
        await fsp.writeFile(path.join(gameDir, 'debug.map'), 'ignored');

        const first = await playableExporter.exportPlayableAd(gameDir, 'single-html', outDir);
        assert.equal(first.fromCache, false);
        assert.equal(first.isWithinLimit2MB, true);
        assert.equal(fs.existsSync(first.filePath), true);

        const second = await playableExporter.exportPlayableAd(gameDir, 'single-html', outDir);
        assert.equal(second.fromCache, true);
        assert.equal(second.sizeBytes, first.sizeBytes);

        playableExporter.invalidateCache(gameDir);
        const third = await playableExporter.exportPlayableAd(gameDir, 'single-html', outDir);
        assert.equal(third.fromCache, false);

        const zipRes = await playableExporter.exportPlayableAd(gameDir, 'zip', outDir);
        assert.equal(zipRes.format, 'zip');
        assert.equal(fs.existsSync(zipRes.filePath), true);
    } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});
