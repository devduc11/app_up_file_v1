const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const util = require('util');
const archiver = require('archiver');

const gzipAsync = util.promisify(zlib.gzip);

// Cache kết quả export theo chữ ký thư mục để tránh nén lặp lại giữa /export-playable-info và /export-playable
const exportCache = new Map();

// Bảng tra cứu MIME type đầy đủ cho Cocos, Unity WebGL, Phaser, Construct,...
const MIME_TYPES = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.ttf': 'font/ttf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ico': 'image/x-icon',
    '.data': 'application/octet-stream',
    '.wasm': 'application/wasm',
    '.unityweb': 'application/octet-stream',
    '.mem': 'application/octet-stream'
};

const SKIP_EXTENSIONS = new Set([
    '.map', '.md', '.txt', '.ds_store', '.gitignore', '.npmignore', '.log', '.bat', '.sh'
]);

const COMPRESSIBLE_EXTS = new Set(['.json', '.svg', '.xml', '.atlas', '.plist']);

function isGzipBuffer(buf) {
    return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/**
 * Nén file bằng Gzip Level 9 bất đồng bộ (không block Event Loop) và chuyển sang Base64.
 * Nếu file đã được nén Gzip sẵn (magic bytes 1f 8b), giữ nguyên để tránh nén trùng.
 */
async function compressToBase64Gzip(filePath) {
    const data = await fsp.readFile(filePath);
    if (isGzipBuffer(data)) {
        return data.toString('base64');
    }
    const compressed = await gzipAsync(data, { level: 9 });
    return compressed.toString('base64');
}

/**
 * Đọc tất cả các file trong thư mục theo dạng đệ quy (async)
 */
async function getAllFiles(dirPath, arrayOfFiles = [], baseDir = dirPath) {
    const entries = await fsp.readdir(dirPath, { withFileTypes: true });

    for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isSymbolicLink()) {
            continue;
        }
        if (entry.isDirectory()) {
            await getAllFiles(fullPath, arrayOfFiles, baseDir);
        } else if (entry.isFile()) {
            const relativePath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
            arrayOfFiles.push({ fullPath, relativePath });
        }
    }

    return arrayOfFiles;
}

function filterProductionFiles(allFiles) {
    return allFiles.filter((f) => {
        const ext = path.extname(f.fullPath).toLowerCase();
        const base = path.basename(f.fullPath);
        if (SKIP_EXTENSIONS.has(ext)) return false;
        if (base === '.DS_Store' || base === 'Thumbs.db') return false;
        if (f.relativePath.startsWith('__MACOSX/')) return false;
        return true;
    });
}

function normalizeAssetRef(rawRef) {
    if (!rawRef || typeof rawRef !== 'string') return '';
    return rawRef.split('?')[0].split('#')[0].replace(/^\.\//, '').replace(/^\//, '');
}

function findMatchingFile(files, rawRef) {
    const cleanRef = normalizeAssetRef(rawRef);
    if (!cleanRef) return null;
    return (
        files.find((f) => f.relativePath === cleanRef) ||
        files.find((f) => f.relativePath.endsWith('/' + cleanRef)) ||
        files.find((f) => cleanRef.endsWith('/' + f.relativePath)) ||
        null
    );
}

/**
 * Chuyển đổi file thành Base64 Data URI (async)
 */
async function fileToBase64(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = MIME_TYPES[ext] || 'application/octet-stream';
    const buffer = await fsp.readFile(filePath);
    return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

function escapeInlineScript(code) {
    return code.replace(/<\/script/gi, '<\\/script');
}

function getUnityBuildFiles(buildFiles) {
    const dataFile = buildFiles.find((f) =>
        /\.(data|data\.unityweb|data\.gz|data\.br)$/i.test(f)
    );
    const wasmFile = buildFiles.find((f) =>
        /\.(wasm|wasm\.unityweb|wasm\.gz|wasm\.br)$/i.test(f)
    );
    const frameworkFile = buildFiles.find((f) =>
        /framework.*\.js(\.unityweb|\.gz|\.br)?$/i.test(f)
    );
    const loaderFile = buildFiles.find((f) =>
        /loader.*\.js$/i.test(f)
    );
    return { dataFile, wasmFile, frameworkFile, loaderFile };
}

/**
 * Đóng gói tối ưu hóa riêng cho Unity WebGL (Gzip Level 9 + Browser DecompressionStream + Blob URLs)
 */
async function bundleUnityPlayableGzip(gameDir) {
    let buildDir = path.join(gameDir, 'Build');
    try {
        const stat = await fsp.stat(buildDir);
        if (!stat.isDirectory()) buildDir = gameDir;
    } catch {
        buildDir = gameDir;
    }

    const buildFiles = await fsp.readdir(buildDir);
    const { dataFile, wasmFile, frameworkFile, loaderFile } = getUnityBuildFiles(buildFiles);

    if (!dataFile || !wasmFile || !frameworkFile || !loaderFile) {
        throw new Error('Thiếu cấu trúc file build Unity WebGL (.data, .wasm, .framework.js, .loader.js)!');
    }

    const brFiles = [dataFile, wasmFile, frameworkFile].filter((f) => /\.br$/i.test(f));
    if (brFiles.length > 0) {
        throw new Error(
            `Phát hiện file Unity nén Brotli (${brFiles.join(', ')}). Hãy build Unity WebGL với Compression Format = Gzip hoặc Disabled để xuất Single-HTML.`
        );
    }

    console.log('[Playable Exporter] Gzip Level 9 nén dữ liệu Unity bất đồng bộ...');
    const [dataB64Gz, wasmB64Gz, frameworkB64Gz, loaderCode] = await Promise.all([
        compressToBase64Gzip(path.join(buildDir, dataFile)),
        compressToBase64Gzip(path.join(buildDir, wasmFile)),
        compressToBase64Gzip(path.join(buildDir, frameworkFile)),
        fsp.readFile(path.join(buildDir, loaderFile), 'utf8')
    ]);

    const safeLoader = escapeInlineScript(loaderCode);

    const templateHtml = `<!DOCTYPE html>
<html lang="en-us">
  <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=no">
    <title>Unity WebGL Playable Ad</title>
    <style>
      html, body { width: 100%; height: 100%; margin: 0; padding: 0; overflow: hidden; background-color: #000; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
      #unity-container { width: 100%; height: 100%; position: absolute; top: 0; left: 0; }
      #unity-canvas { width: 100% !important; height: 100% !important; display: block; }
      #loading-overlay { position: absolute; top: 0; left: 0; width: 100%; height: 100%; background: #1a1a1a; display: flex; flex-direction: column; justify-content: center; align-items: center; z-index: 999; transition: opacity 0.4s ease; }
      .spinner { border: 4px solid rgba(255, 255, 255, 0.15); width: 44px; height: 44px; border-radius: 50%; border-left-color: #3b82f6; animation: spin 0.9s linear infinite; }
      @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
      #load-progress { color: #e5e7eb; margin-top: 14px; font-size: 14px; font-weight: 500; }
    </style>
  </head>
  <body>
    <div id="unity-container">
      <canvas id="unity-canvas" tabindex="-1"></canvas>
      <div id="loading-overlay">
        <div class="spinner"></div>
        <p id="load-progress">Đang chuẩn bị Playable Ad...</p>
      </div>
    </div>

    <!-- Unity Loader Code -->
    <script>
      ${safeLoader}
    </script>

    <script>
      // Fast Base64 Lookup Table Decoder
      function b64ToUint8Array(b64) {
        var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        var lut = new Uint8Array(256);
        for (var i = 0; i < chars.length; i++) lut[chars.charCodeAt(i)] = i;
        var len = b64.length;
        var bLen = len * 0.75;
        if (b64[len - 1] === '=') { bLen--; if (b64[len - 2] === '=') bLen--; }
        var ab = new ArrayBuffer(bLen), bytes = new Uint8Array(ab);
        var p = 0;
        for (var j = 0; j < len; j += 4) {
          var e1 = lut[b64.charCodeAt(j)], e2 = lut[b64.charCodeAt(j + 1)],
              e3 = lut[b64.charCodeAt(j + 2)], e4 = lut[b64.charCodeAt(j + 3)];
          bytes[p++] = (e1 << 2) | (e2 >> 4);
          if (p < bLen) bytes[p++] = ((e2 & 15) << 4) | (e3 >> 2);
          if (p < bLen) bytes[p++] = ((e3 & 3) << 6) | (e4 & 63);
        }
        return bytes;
      }

      // Native Browser Gzip Decompressor -> Blob URL
      async function decompressBlobUrl(b64Data, contentType) {
        var compressedUint8 = b64ToUint8Array(b64Data);
        var stream = new ReadableStream({
          start: function(controller) {
            controller.enqueue(compressedUint8);
            controller.close();
          }
        });
        var ds = new DecompressionStream('gzip');
        var decompressedStream = stream.pipeThrough(ds);
        var response = new Response(decompressedStream);
        var blob = await response.blob();
        return URL.createObjectURL(new Blob([blob], { type: contentType }));
      }

      var progressEl = document.getElementById('load-progress');

      async function initPlayable() {
        try {
          if (typeof DecompressionStream !== 'function') {
            throw new Error('Trình duyệt không hỗ trợ DecompressionStream API.');
          }
          if (progressEl) progressEl.textContent = 'Đang giải nén tài nguyên...';

          var results = await Promise.all([
            decompressBlobUrl('__UNITY_DATA_B64_GZ__', 'application/octet-stream'),
            decompressBlobUrl('__UNITY_WASM_B64_GZ__', 'application/wasm'),
            decompressBlobUrl('__UNITY_FRAMEWORK_B64_GZ__', 'application/javascript')
          ]);

          var dataUrl      = results[0];
          var wasmUrl      = results[1];
          var frameworkUrl = results[2];

          var canvas = document.querySelector('#unity-canvas');
          var loadingOverlay = document.querySelector('#loading-overlay');

          var config = {
            dataUrl: dataUrl,
            frameworkUrl: frameworkUrl,
            codeUrl: wasmUrl,
            streamingAssetsUrl: 'StreamingAssets',
            companyName: 'DefaultCompany',
            productName: 'PlayableAd',
            productVersion: '1.0'
          };

          if (typeof createUnityInstance !== 'function') {
            throw new Error('createUnityInstance không tồn tại trong Unity Loader.');
          }

          // createUnityInstance tự tải config.frameworkUrl (không chèn script thủ công để tránh load trùng 2 lần)
          createUnityInstance(canvas, config, function(progress) {
            if (progressEl) progressEl.textContent = 'Đang tải trò chơi: ' + Math.round(progress * 100) + '%';
          })
          .then(function() {
            URL.revokeObjectURL(dataUrl);
            URL.revokeObjectURL(wasmUrl);
            URL.revokeObjectURL(frameworkUrl);
            if (loadingOverlay) {
              loadingOverlay.style.opacity = '0';
              setTimeout(function() { loadingOverlay.style.display = 'none'; }, 400);
            }
          })
          .catch(function(err) {
            console.error('[Playable] Unity launch error:', err);
            if (progressEl) progressEl.textContent = 'Lỗi khởi chạy Unity: ' + err;
          });

        } catch (error) {
          console.error('[Playable] Decompression error:', error);
          if (progressEl) progressEl.textContent = 'Lỗi giải nén: ' + error.message;
        }
      }

      // === PLAYABLE AD CTA HANDLER ===
      window.openAppStore = function(customUrl) {
        if (window.mraid && typeof mraid.open === 'function') {
          mraid.open(customUrl || '');
        } else if (window.FbPlayableAd && typeof FbPlayableAd.onCTAClick === 'function') {
          FbPlayableAd.onCTAClick();
        } else if (window.ExitApi && typeof ExitApi.exit === 'function') {
          ExitApi.exit();
        } else if (customUrl) {
          window.open(customUrl, '_blank');
        }
      };

      initPlayable();
    </script>
  </body>
</html>`;

    return templateHtml
        .split('__UNITY_DATA_B64_GZ__').join(dataB64Gz)
        .split('__UNITY_WASM_B64_GZ__').join(wasmB64Gz)
        .split('__UNITY_FRAMEWORK_B64_GZ__').join(frameworkB64Gz);
}

/**
 * Đóng gói tối ưu game thành Single-File HTML cho Cocos Creator & HTML5 Games
 * Dùng Gzip Level 9 cho JS/JSON + Browser DecompressionStream API để giải nén runtime
 */
async function bundleGeneralPlayableHtml(gameDir) {
    const allFiles = await getAllFiles(gameDir);
    const filteredFiles = filterProductionFiles(allFiles);

    let indexFile = filteredFiles.find((f) => f.relativePath === 'index.html');
    if (!indexFile) {
        indexFile = filteredFiles.find((f) => f.relativePath.endsWith('.html'));
    }
    if (!indexFile) {
        throw new Error('Không tìm thấy file HTML chính (index.html) trong thư mục game.');
    }

    let htmlContent = await fsp.readFile(indexFile.fullPath, 'utf8');

    // 1. Xác định các static <script src="..."> để inline đồng bộ
    const staticScriptPaths = new Set();
    const scriptTagRegex = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>/gi;
    let sm;
    while ((sm = scriptTagRegex.exec(htmlContent)) !== null) {
        const jsFile = findMatchingFile(filteredFiles, sm[1]);
        if (jsFile) {
            staticScriptPaths.add(jsFile.relativePath);
        }
    }

    const assetsMap = {};     // PNG/JPG/Audio/Font: base64 data URI
    const assetsGzMap = {};   // JSON/SVG/XML/atlas/plist: gzip+base64
    const jsGzMap = {};       // Dynamic JS (không static inline): gzip+base64

    await Promise.all(
        filteredFiles.map(async (file) => {
            const ext = path.extname(file.fullPath).toLowerCase();
            if (ext === '.html' || ext === '.css') return;
            if (staticScriptPaths.has(file.relativePath)) return;

            if (ext === '.js') {
                jsGzMap[file.relativePath] = await compressToBase64Gzip(file.fullPath);
            } else if (COMPRESSIBLE_EXTS.has(ext)) {
                assetsGzMap[file.relativePath] = await compressToBase64Gzip(file.fullPath);
            } else {
                assetsMap[file.relativePath] = await fileToBase64(file.fullPath);
            }
        })
    );

    // 2. Inline CSS & icon links (hỗ trợ cả rel trước href và href trước rel)
    const linkMatches = [...htmlContent.matchAll(/<link\b[^>]*>/gi)];
    for (const m of linkMatches) {
        const tag = m[0];
        const relMatch = /\brel=["']([^"']+)["']/i.exec(tag);
        const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(tag);
        if (!relMatch || !hrefMatch) continue;

        const relVal = relMatch[1].toLowerCase().trim();
        if (!['stylesheet', 'icon', 'apple-touch-icon', 'shortcut icon'].includes(relVal)) continue;

        const targetFile = findMatchingFile(filteredFiles, hrefMatch[1]);
        if (!targetFile) continue;

        const ext = path.extname(targetFile.fullPath).toLowerCase();
        let replacement = null;

        if (ext === '.css') {
            let cssContent = await fsp.readFile(targetFile.fullPath, 'utf8');
            const urlMatches = [...cssContent.matchAll(/url\((['"]?)([^'")(]+)\1\)/gi)];
            for (const um of urlMatches) {
                const rawUrl = um[2];
                if (rawUrl.startsWith('data:')) continue;
                const asset = findMatchingFile(filteredFiles, rawUrl);
                if (asset) {
                    const dataUri = await fileToBase64(asset.fullPath);
                    cssContent = cssContent.replace(um[0], `url("${dataUri}")`);
                }
            }
            replacement = `<style>\n${cssContent}\n</style>`;
        } else if (assetsMap[targetFile.relativePath]) {
            replacement = `<link rel="shortcut icon" href="${assetsMap[targetFile.relativePath]}"/>`;
        }

        if (replacement !== null) {
            htmlContent = htmlContent.replace(tag, () => replacement);
        }
    }

    // 3. Inline các static <script src="..."> vào đúng vị trí và escape </script>
    const staticScriptsContent = new Map();
    for (const relPath of staticScriptPaths) {
        const jsFile = filteredFiles.find((f) => f.relativePath === relPath);
        if (jsFile) {
            const rawJs = await fsp.readFile(jsFile.fullPath, 'utf8');
            staticScriptsContent.set(relPath, escapeInlineScript(rawJs));
        }
    }

    htmlContent = htmlContent.replace(
        /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>/gi,
        (match, src) => {
            const jsFile = findMatchingFile(filteredFiles, src);
            if (jsFile && staticScriptsContent.has(jsFile.relativePath)) {
                return `<script>\n${staticScriptsContent.get(jsFile.relativePath)}\n</script>`;
            }
            return match;
        }
    );

    // 4. Build injection script (Runtime interceptors)
    const safeAssetsJson   = escapeInlineScript(JSON.stringify(assetsMap));
    const safeAssetsGzJson = escapeInlineScript(JSON.stringify(assetsGzMap));
    const safeJsGzJson     = escapeInlineScript(JSON.stringify(jsGzMap));

    const injectScript = `
<script>
// ======== PLAYABLE AD RUNTIME — Gzip Optimized ========
window.__PLAYABLE_ASSETS__    = ${safeAssetsJson};
window.__PLAYABLE_ASSETS_GZ__ = ${safeAssetsGzJson};
window.__PLAYABLE_JS_GZ__     = ${safeJsGzJson};

// --- Gzip Decompressor dùng Browser DecompressionStream API ---
async function __decompressGz__(b64gz) {
    var binStr = atob(b64gz);
    var bytes = new Uint8Array(binStr.length);
    for (var i = 0; i < binStr.length; i++) { bytes[i] = binStr.charCodeAt(i); }
    var ds = new DecompressionStream('gzip');
    var writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    var reader = ds.readable.getReader();
    var chunks = [];
    while (true) {
        var res = await reader.read();
        if (res.done) break;
        chunks.push(res.value);
    }
    var totalLen = chunks.reduce(function(acc, chunk) { return acc + chunk.length; }, 0);
    var total = new Uint8Array(totalLen);
    var offset = 0;
    for (var k = 0; k < chunks.length; k++) {
        total.set(chunks[k], offset);
        offset += chunks[k].length;
    }
    return new TextDecoder('utf-8').decode(total);
}

// --- Runtime Interceptors (XHR, fetch, Image, Audio, Script) ---
(function () {
    function getCleanPath(url) {
        if (!url || typeof url !== 'string') return '';
        return url.replace(/^\\.\\//, '').replace(/^\\//, '').split('?')[0].split('#')[0];
    }

    function b64ToUint8Array(b64) {
        var parts = b64.split(',');
        var str = atob(parts[1] || parts[0]);
        var len = str.length;
        var bytes = new Uint8Array(len);
        for (var i = 0; i < len; i++) { bytes[i] = str.charCodeAt(i); }
        return bytes;
    }

    function b64ToText(b64) {
        return new TextDecoder('utf-8').decode(b64ToUint8Array(b64));
    }

    function getBase64Asset(url) {
        if (!url || typeof url !== 'string') return url;
        if (url.startsWith('data:')) return url;
        var cleanUrl = getCleanPath(url);
        if (window.__PLAYABLE_ASSETS__[cleanUrl]) return window.__PLAYABLE_ASSETS__[cleanUrl];
        if (window.__PLAYABLE_ASSETS__[url]) return window.__PLAYABLE_ASSETS__[url];
        return url;
    }

    function getGzData(url) {
        var cleanUrl = getCleanPath(url);
        return (window.__PLAYABLE_ASSETS_GZ__[cleanUrl] || window.__PLAYABLE_ASSETS_GZ__[url] ||
                window.__PLAYABLE_JS_GZ__[cleanUrl]     || window.__PLAYABLE_JS_GZ__[url]) || null;
    }

    function isGzJs(url) {
        var cleanUrl = getCleanPath(url);
        return !!(window.__PLAYABLE_JS_GZ__[cleanUrl] || window.__PLAYABLE_JS_GZ__[url]);
    }

    // Script createElement interceptor — hỗ trợ dynamic gzip JS + fallback về native src cho script ngoài
    var origScriptSrc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
    var origCreateElement = document.createElement;
    document.createElement = function (tagName) {
        var elem = origCreateElement.call(document, tagName);
        if (tagName && tagName.toLowerCase() === 'script') {
            var srcVal = '';
            Object.defineProperty(elem, 'src', {
                configurable: true,
                get: function () { return srcVal || (origScriptSrc && origScriptSrc.get ? origScriptSrc.get.call(this) : ''); },
                set: function (val) {
                    srcVal = val;
                    var gz = getGzData(val);
                    if (gz) {
                        __decompressGz__(gz).then(function (jsCode) {
                            try { (0, eval)(jsCode); } catch (e) { console.error('[Playable] Script eval error:', e); }
                            setTimeout(function () {
                                if (typeof elem.onload === 'function') elem.onload();
                                elem.dispatchEvent(new Event('load'));
                            }, 0);
                        }).catch(function (e) {
                            console.error('[Playable] Script decompress error:', e);
                            if (typeof elem.onerror === 'function') elem.onerror(e);
                            elem.dispatchEvent(new Event('error'));
                        });
                        return;
                    }
                    if (origScriptSrc && origScriptSrc.set) {
                        origScriptSrc.set.call(this, getBase64Asset(val));
                    }
                }
            });
        }
        return elem;
    };

    // Image src interceptor
    var origImageSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
    if (origImageSrc && origImageSrc.set) {
        Object.defineProperty(HTMLImageElement.prototype, 'src', {
            configurable: true,
            get: origImageSrc.get,
            set: function (val) { origImageSrc.set.call(this, getBase64Asset(val)); }
        });
    }

    // Audio src interceptor
    if (window.HTMLAudioElement) {
        var origAudioSrc = Object.getOwnPropertyDescriptor(HTMLAudioElement.prototype, 'src');
        if (origAudioSrc && origAudioSrc.set) {
            Object.defineProperty(HTMLAudioElement.prototype, 'src', {
                configurable: true,
                get: origAudioSrc.get,
                set: function (val) { origAudioSrc.set.call(this, getBase64Asset(val)); }
            });
        }
    }

    // XHR interceptor — hỗ trợ gzip assets, plain base64, tái sử dụng XHR & fallback mạng thật
    if (window.XMLHttpRequest) {
        var origXHR = window.XMLHttpRequest;
        var origResponseTypeDesc = Object.getOwnPropertyDescriptor(origXHR.prototype, 'responseType');

        function setMockProps(xhr, responseVal, responseTextVal) {
            Object.defineProperty(xhr, 'readyState',   { value: 4,    writable: true, configurable: true });
            Object.defineProperty(xhr, 'status',       { value: 200,  writable: true, configurable: true });
            Object.defineProperty(xhr, 'statusText',   { value: 'OK', writable: true, configurable: true });
            Object.defineProperty(xhr, 'responseText', { value: responseTextVal, writable: true, configurable: true });
            Object.defineProperty(xhr, 'response',     { value: responseVal, writable: true, configurable: true });
        }

        function MockXHR() {
            var xhr = new origXHR();
            var targetUrl = '';
            var targetB64 = null;
            var targetGz  = null;
            var responseTypeVal = '';
            var isIntercepted = false;

            var origOpen = xhr.open;
            xhr.open = function (method, url) {
                targetUrl = url;
                targetB64 = null;
                targetGz  = null;
                isIntercepted = false;

                var candidateB64 = getBase64Asset(url);
                if (candidateB64 && candidateB64.startsWith('data:')) {
                    targetB64 = candidateB64;
                    isIntercepted = true;
                    return;
                }

                var candidateGz = getGzData(url);
                if (candidateGz) {
                    targetGz = candidateGz;
                    isIntercepted = true;
                    return;
                }

                origOpen.apply(this, arguments);
                if (responseTypeVal && origResponseTypeDesc && origResponseTypeDesc.set) {
                    try { origResponseTypeDesc.set.call(xhr, responseTypeVal); } catch (e) {}
                }
            };

            Object.defineProperty(xhr, 'responseType', {
                configurable: true,
                get: function () {
                    if (!isIntercepted && origResponseTypeDesc && origResponseTypeDesc.get) {
                        return origResponseTypeDesc.get.call(xhr);
                    }
                    return responseTypeVal;
                },
                set: function (val) {
                    responseTypeVal = val;
                    if (!isIntercepted && origResponseTypeDesc && origResponseTypeDesc.set) {
                        try { origResponseTypeDesc.set.call(xhr, val); } catch (e) {}
                    }
                }
            });

            var origSend = xhr.send;
            xhr.send = function () {
                if (targetGz) {
                    var _isJs = isGzJs(targetUrl);
                    __decompressGz__(targetGz).then(function (text) {
                        var responseVal;
                        var responseTextVal = text;
                        if (responseTypeVal === 'json') {
                            try { responseVal = JSON.parse(text); } catch (e) { responseVal = {}; }
                        } else if (responseTypeVal === 'arraybuffer') {
                            responseVal = new TextEncoder().encode(text).buffer;
                            responseTextVal = '';
                        } else if (responseTypeVal === 'blob') {
                            responseVal = new Blob([text], { type: _isJs ? 'application/javascript' : 'application/json' });
                            responseTextVal = '';
                        } else {
                            responseVal = text;
                        }
                        setMockProps(xhr, responseVal, responseTextVal);
                        if (typeof xhr.onreadystatechange === 'function') xhr.onreadystatechange();
                        if (typeof xhr.onload === 'function') xhr.onload();
                        xhr.dispatchEvent(new Event('load'));
                    }).catch(function (e) {
                        console.error('[Playable XHR] Decompress error:', e);
                        if (typeof xhr.onerror === 'function') xhr.onerror(e);
                        xhr.dispatchEvent(new Event('error'));
                    });
                    return;
                }

                if (targetB64) {
                    setTimeout(function () {
                        var mime = targetB64.split(';')[0].replace('data:', '');
                        var bytes = b64ToUint8Array(targetB64);
                        var responseVal;
                        var responseTextVal = '';
                        if (responseTypeVal === 'arraybuffer') {
                            responseVal = bytes.buffer;
                        } else if (responseTypeVal === 'json') {
                            responseTextVal = b64ToText(targetB64);
                            try { responseVal = JSON.parse(responseTextVal); } catch (e) { responseVal = {}; }
                        } else if (responseTypeVal === 'blob') {
                            responseVal = new Blob([bytes], { type: mime });
                        } else {
                            responseTextVal = b64ToText(targetB64);
                            responseVal = responseTextVal;
                        }
                        setMockProps(xhr, responseVal, responseTextVal);
                        if (typeof xhr.onreadystatechange === 'function') xhr.onreadystatechange();
                        if (typeof xhr.onload === 'function') xhr.onload();
                        xhr.dispatchEvent(new Event('load'));
                    }, 0);
                    return;
                }

                origSend.apply(this, arguments);
            };

            return xhr;
        }
        window.XMLHttpRequest = MockXHR;
    }

    // Fetch interceptor — hỗ trợ gzip và plain base64 (lazy UTF-8 decoding)
    if (window.fetch) {
        var origFetch = window.fetch;
        window.fetch = function (input) {
            var url = (typeof input === 'string') ? input : (input && input.url);

            var gz = getGzData(url);
            if (gz) {
                var _isJs = isGzJs(url);
                return __decompressGz__(gz).then(function (text) {
                    var bytes = new TextEncoder().encode(text);
                    var mime = _isJs ? 'application/javascript' : 'application/json';
                    return {
                        ok: true, status: 200, statusText: 'OK',
                        headers: { get: function (h) {
                            if (!h) return null;
                            h = h.toLowerCase();
                            if (h === 'content-type') return mime;
                            if (h === 'content-length') return String(bytes.length);
                            return null;
                        }},
                        body: null,
                        text:        function () { return Promise.resolve(text); },
                        json:        function () { try { return Promise.resolve(JSON.parse(text)); } catch (e) { return Promise.resolve({}); } },
                        arrayBuffer: function () { return Promise.resolve(bytes.buffer); },
                        blob:        function () { return Promise.resolve(new Blob([bytes], { type: mime })); }
                    };
                });
            }

            var b64 = getBase64Asset(url);
            if (b64 && b64.startsWith('data:')) {
                var mime = b64.split(';')[0].replace('data:', '');
                var bytes = b64ToUint8Array(b64);
                return Promise.resolve({
                    ok: true, status: 200, statusText: 'OK',
                    headers: { get: function (h) {
                        if (!h) return null;
                        h = h.toLowerCase();
                        if (h === 'content-length') return String(bytes.length);
                        if (h === 'content-type') return mime;
                        return null;
                    }},
                    body: null,
                    text:        function () { return Promise.resolve(new TextDecoder('utf-8').decode(bytes)); },
                    json:        function () {
                        try { return Promise.resolve(JSON.parse(new TextDecoder('utf-8').decode(bytes))); }
                        catch (e) { return Promise.resolve({}); }
                    },
                    arrayBuffer: function () { return Promise.resolve(bytes.buffer); },
                    blob:        function () { return Promise.resolve(new Blob([bytes], { type: mime })); }
                });
            }

            return origFetch.apply(this, arguments);
        };
    }
})();

// === PLAYABLE AD CTA HANDLER ===
window.openAppStore = function (customUrl) {
    if (window.mraid && typeof mraid.open === 'function') {
        mraid.open(customUrl || '');
    } else if (window.FbPlayableAd && typeof FbPlayableAd.onCTAClick === 'function') {
        FbPlayableAd.onCTAClick();
    } else if (window.ExitApi && typeof ExitApi.exit === 'function') {
        ExitApi.exit();
    } else if (customUrl) {
        window.open(customUrl, '_blank');
    }
};
</script>
`;

    if (htmlContent.includes('<head>')) {
        htmlContent = htmlContent.replace('<head>', () => `<head>${injectScript}`);
    } else if (/<head\b[^>]*>/i.test(htmlContent)) {
        htmlContent = htmlContent.replace(/<head\b[^>]*>/i, (headTag) => `${headTag}${injectScript}`);
    } else {
        htmlContent = `${injectScript}\n${htmlContent}`;
    }

    return htmlContent;
}

/**
 * Đóng gói game thành tệp ZIP cho Ad Networks (bỏ source maps & non-essential files)
 */
async function bundleZipAd(gameDir, outputPath) {
    const allFiles = await getAllFiles(gameDir);
    const filteredFiles = filterProductionFiles(allFiles);

    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(outputPath);
        const archive = archiver('zip', { zlib: { level: 9 } });

        output.on('close', () => resolve(outputPath));
        output.on('error', (err) => reject(err));
        archive.on('error', (err) => reject(err));

        archive.pipe(output);
        filteredFiles.forEach((file) => {
            archive.file(file.fullPath, { name: file.relativePath });
        });
        archive.finalize();
    });
}

/**
 * Kiểm tra xem thư mục có phải là Unity WebGL build hay không
 * (hỗ trợ cả .data/.wasm, .unityweb, .gz, .br)
 */
function isUnityBuildDir(gameDir) {
    if (!fs.existsSync(gameDir)) return false;
    let buildDir = path.join(gameDir, 'Build');
    if (!fs.existsSync(buildDir) || !fs.statSync(buildDir).isDirectory()) {
        buildDir = gameDir;
    }
    const buildFiles = fs.readdirSync(buildDir);
    const { dataFile, wasmFile, frameworkFile, loaderFile } = getUnityBuildFiles(buildFiles);
    return Boolean(dataFile && wasmFile && frameworkFile && loaderFile);
}

/**
 * Tính chữ ký nhẹ (file count + total bytes + max mtimeMs) để cache kết quả export
 */
async function computeDirectorySignature(gameDir) {
    const files = await getAllFiles(gameDir);
    let totalSize = 0;
    let maxMtimeMs = 0;
    for (const f of files) {
        const stat = await fsp.stat(f.fullPath);
        totalSize += stat.size;
        if (stat.mtimeMs > maxMtimeMs) maxMtimeMs = stat.mtimeMs;
    }
    return `${files.length}:${totalSize}:${Math.floor(maxMtimeMs)}`;
}

function invalidateCache(gameDir) {
    const resolved = path.resolve(gameDir);
    for (const key of exportCache.keys()) {
        if (key.startsWith(`${resolved}:`)) {
            exportCache.delete(key);
        }
    }
}

/**
 * Hàm export chính (có cache theo chữ ký thư mục để tránh nén lại 2 lần)
 */
async function exportPlayableAd(gameDir, format = 'single-html', outputDir, options = {}) {
    if (!fs.existsSync(gameDir)) {
        throw new Error('Thư mục game không tồn tại.');
    }
    if (format !== 'single-html' && format !== 'zip') {
        throw new Error('Định dạng xuất bản không hợp lệ (hỗ trợ "single-html" hoặc "zip").');
    }

    await fsp.mkdir(outputDir, { recursive: true });

    const resolvedGameDir = path.resolve(gameDir);
    const resolvedOutputDir = path.resolve(outputDir);
    const folderName = path.basename(resolvedGameDir);
    const filename = format === 'single-html'
        ? `${folderName}_playable.html`
        : `${folderName}_playable.zip`;
    const outputPath = path.join(resolvedOutputDir, filename);

    const cacheKey = `${resolvedGameDir}:${resolvedOutputDir}:${format}`;
    const signature = await computeDirectorySignature(resolvedGameDir);

    if (!options.forceRebuild) {
        const cached = exportCache.get(cacheKey);
        if (cached && cached.signature === signature && fs.existsSync(cached.result.filePath)) {
            return { ...cached.result, fromCache: true };
        }
    }

    if (format === 'single-html') {
        let htmlContent;
        if (isUnityBuildDir(resolvedGameDir)) {
            console.log(`[Playable Exporter] Phát hiện Unity WebGL build cho "${folderName}". Đang nén Gzip + Blob URLs...`);
            htmlContent = await bundleUnityPlayableGzip(resolvedGameDir);
        } else {
            console.log(`[Playable Exporter] Đóng gói Single-HTML cho "${folderName}"...`);
            htmlContent = await bundleGeneralPlayableHtml(resolvedGameDir);
        }
        await fsp.writeFile(outputPath, htmlContent, 'utf8');
    } else {
        await bundleZipAd(resolvedGameDir, outputPath);
    }

    const stats = await fsp.stat(outputPath);
    const sizeBytes = stats.size;
    const sizeMB = (sizeBytes / (1024 * 1024)).toFixed(2);

    const result = {
        filePath: outputPath,
        filename,
        sizeBytes,
        sizeMB,
        isWithinLimit2MB: sizeBytes <= 2 * 1024 * 1024,
        isWithinLimit5MB: sizeBytes <= 5 * 1024 * 1024,
        format,
        fromCache: false
    };

    exportCache.set(cacheKey, { signature, result });
    return result;
}

module.exports = {
    exportPlayableAd,
    bundleUnityPlayableGzip,
    bundleGeneralPlayableHtml,
    bundleZipAd,
    isUnityBuildDir,
    invalidateCache
};
