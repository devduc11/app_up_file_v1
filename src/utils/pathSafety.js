const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const stream = require('stream');
const util = require('util');
const yauzl = require('yauzl');

const openZip = util.promisify(yauzl.open);
const pipeline = util.promisify(stream.pipeline);

const GAME_NAME_REGEX = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,62}[a-zA-Z0-9])?$/;
const GAME_TYPE_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;

class ValidationError extends Error {
    constructor(message, statusCode = 400) {
        super(message);
        this.name = 'ValidationError';
        this.statusCode = statusCode;
    }
}

/**
 * Kiểm tra & làm sạch tên game để chặn hoàn toàn Path Traversal (../, /, \, ký tự đặc biệt)
 */
function sanitizeGameName(rawName) {
    if (typeof rawName !== 'string') {
        throw new ValidationError('Tên trò chơi không hợp lệ.');
    }
    const trimmed = rawName.trim();
    if (!trimmed || trimmed.includes('..') || !GAME_NAME_REGEX.test(trimmed)) {
        throw new ValidationError(
            'Tên trò chơi chỉ được chứa chữ cái, chữ số, dấu gạch dưới (_), gạch ngang (-), dấu chấm (.) đơn và dài 1-64 ký tự.'
        );
    }
    return trimmed;
}

function sanitizeGameType(rawType) {
    if (!rawType) return 'cocos-js';
    if (typeof rawType !== 'string') {
        throw new ValidationError('Loại trò chơi không hợp lệ.');
    }
    const trimmed = rawType.trim();
    if (!GAME_TYPE_REGEX.test(trimmed)) {
        throw new ValidationError('Loại trò chơi không hợp lệ.');
    }
    return trimmed;
}

/**
 * Đảm bảo đường dẫn kết quả luôn nằm gọn bên trong baseDir
 */
function resolveSafePath(baseDir, ...segments) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, ...segments);
    if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
        throw new ValidationError('Đường dẫn không hợp lệ (Path Traversal bị chặn).', 400);
    }
    return resolvedTarget;
}

/**
 * Kiểm tra magic bytes đầu file ZIP (PK\x03\x04 hoặc PK\x05\x06)
 */
async function isValidZipFile(filePath) {
    let fh;
    try {
        fh = await fsp.open(filePath, 'r');
        const header = Buffer.alloc(4);
        const { bytesRead } = await fh.read(header, 0, 4, 0);
        if (bytesRead < 4) return false;
        const isLocalHeader = header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04;
        const isEmptyArchive = header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x05 && header[3] === 0x06;
        return isLocalHeader || isEmptyArchive;
    } catch {
        return false;
    } finally {
        if (fh) await fh.close();
    }
}

/**
 * Giải nén ZIP an toàn trực tiếp bằng yauzl (loại bỏ hoàn toàn extract-zip và lỗ hổng symlink):
 * - Chặn Zip Slip (path chứa .., đường dẫn tuyệt đối, backslash, ổ đĩa Windows)
 * - Chặn hoàn toàn symlink trong ZIP (Symlink Zip Slip)
 * - Chặn Zip Bomb (giới hạn số file & đếm byte thực tế khi stream)
 * - Giải nén vào thư mục tạm rồi atomic swap để không làm hỏng/mất bản cũ nếu ZIP lỗi
 */
async function extractZipToDirectory(zipPath, destDir, { maxEntries, maxUncompressedBytes }) {
    const zipfile = await openZip(zipPath, { lazyEntries: true, decodeStrings: true });
    const openReadStream = util.promisify(zipfile.openReadStream.bind(zipfile));

    let entryCount = 0;
    let totalExtractedBytes = 0;
    let canceled = false;

    return new Promise((resolve, reject) => {
        const fail = (err) => {
            if (canceled) return;
            canceled = true;
            try { zipfile.close(); } catch {}
            reject(err);
        };

        zipfile.on('error', fail);
        zipfile.on('end', () => {
            if (!canceled) resolve();
        });

        zipfile.on('entry', async (entry) => {
            if (canceled) return;

            try {
                const rawName = String(entry.fileName || '');
                const normalizedName = rawName.replace(/\\/g, '/');

                // Bỏ qua metadata macOS
                if (normalizedName.startsWith('__MACOSX/')) {
                    zipfile.readEntry();
                    return;
                }

                entryCount += 1;
                if (entryCount > maxEntries) {
                    throw new ValidationError(`File ZIP vượt quá giới hạn ${maxEntries} tệp.`, 400);
                }

                if (totalExtractedBytes + (entry.uncompressedSize || 0) > maxUncompressedBytes) {
                    throw new ValidationError('Dung lượng giải nén vượt quá giới hạn cho phép.', 400);
                }

                // Chặn symlink theo Unix externalFileAttributes
                const mode = (entry.externalFileAttributes >> 16) & 0xffff;
                const IFMT = 0o170000;
                const IFLNK = 0o120000;
                const IFDIR = 0o040000;
                if ((mode & IFMT) === IFLNK) {
                    throw new ValidationError(`File ZIP chứa symlink không được phép: ${rawName}`, 400);
                }

                // Chặn path traversal / đường dẫn tuyệt đối
                if (
                    !normalizedName ||
                    normalizedName.startsWith('/') ||
                    /^[a-zA-Z]:/.test(normalizedName) ||
                    normalizedName.split('/').includes('..')
                ) {
                    throw new ValidationError(`Đường dẫn không an toàn trong file ZIP: ${rawName}`, 400);
                }

                const targetPath = resolveSafePath(destDir, normalizedName);
                const isDir = normalizedName.endsWith('/') || (mode & IFMT) === IFDIR;

                if (isDir) {
                    await fsp.mkdir(targetPath, { recursive: true });
                    zipfile.readEntry();
                    return;
                }

                await fsp.mkdir(path.dirname(targetPath), { recursive: true });
                const readStream = await openReadStream(entry);

                // Đếm byte thực tế trong quá trình giải nén để chống Zip Bomb giả mạo header
                const byteLimiter = new stream.Transform({
                    transform(chunk, encoding, callback) {
                        totalExtractedBytes += chunk.length;
                        if (totalExtractedBytes > maxUncompressedBytes) {
                            callback(new ValidationError('Dung lượng giải nén thực tế vượt quá giới hạn cho phép.', 400));
                            return;
                        }
                        callback(null, chunk);
                    }
                });

                await pipeline(readStream, byteLimiter, fs.createWriteStream(targetPath));
                zipfile.readEntry();
            } catch (err) {
                fail(err);
            }
        });

        zipfile.readEntry();
    });
}

async function safeExtractZip(zipPath, targetDir, options = {}) {
    const maxEntries = options.maxEntries || 5000;
    const maxUncompressedBytes = options.maxUncompressedBytes || 250 * 1024 * 1024;

    const resolvedTarget = path.resolve(targetDir);
    const parentDir = path.dirname(resolvedTarget);
    const baseName = path.basename(resolvedTarget);
    const suffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const tmpDir = path.join(parentDir, `.${baseName}.tmp-${suffix}`);
    const bakDir = path.join(parentDir, `.${baseName}.bak-${suffix}`);

    await fsp.mkdir(tmpDir, { recursive: true });

    try {
        await extractZipToDirectory(zipPath, tmpDir, { maxEntries, maxUncompressedBytes });

        let hadPrevious = false;
        if (fs.existsSync(resolvedTarget)) {
            await fsp.rename(resolvedTarget, bakDir);
            hadPrevious = true;
        }

        try {
            await fsp.rename(tmpDir, resolvedTarget);
        } catch (swapErr) {
            if (hadPrevious && fs.existsSync(bakDir)) {
                await fsp.rename(bakDir, resolvedTarget).catch(() => {});
            }
            throw swapErr;
        }

        if (hadPrevious) {
            await fsp.rm(bakDir, { recursive: true, force: true }).catch(() => {});
        }
    } catch (err) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        throw err;
    }
}

module.exports = {
    ValidationError,
    sanitizeGameName,
    sanitizeGameType,
    resolveSafePath,
    isValidZipFile,
    safeExtractZip
};
