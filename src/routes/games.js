const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const multer = require('multer');
const mongoose = require('mongoose');

const {
    ValidationError,
    sanitizeGameName,
    sanitizeGameType,
    resolveSafePath,
    isValidZipFile,
    safeExtractZip
} = require('../utils/pathSafety');

const ALLOWED_ZIP_MIMES = new Set([
    'application/zip',
    'application/x-zip-compressed',
    'multipart/x-zip',
    'application/octet-stream'
]);

const ALLOWED_PLAYABLE_FORMATS = new Set(['single-html', 'zip']);

function isValidObjectId(id) {
    return typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);
}

async function cleanupPlayableOutputs(playableOutputDir, gameName, playableExporter, gameDir) {
    if (playableExporter && typeof playableExporter.invalidateCache === 'function') {
        playableExporter.invalidateCache(gameDir);
    }
    const candidates = [
        `${gameName}_playable.html`,
        `${gameName}_playable.zip`
    ];
    for (const file of candidates) {
        const filePath = resolveSafePath(playableOutputDir, file);
        await fsp.rm(filePath, { force: true }).catch(() => {});
    }
}

function createGamesRouter({
    config,
    auth,
    FileModel,
    backupService,
    playableExporter,
    uploadDir,
    playableOutputDir
}) {
    const router = express.Router();

    const storage = multer.diskStorage({
        destination: (req, file, cb) => cb(null, uploadDir),
        filename: (req, file, cb) => {
            const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
            cb(null, `${uniqueSuffix}.zip`);
        }
    });

    const upload = multer({
        storage,
        limits: {
            fileSize: config.maxUploadBytes,
            files: 1
        },
        fileFilter: (req, file, cb) => {
            const ext = path.extname(file.originalname || '').toLowerCase();
            if (ext !== '.zip') {
                return cb(new ValidationError('Chỉ hỗ trợ tải lên tệp nén định dạng .zip.', 400));
            }
            if (file.mimetype && !ALLOWED_ZIP_MIMES.has(file.mimetype.toLowerCase())) {
                return cb(new ValidationError('Định dạng MIME tệp nén không hợp lệ.', 400));
            }
            return cb(null, true);
        }
    });

    async function ensureGameExtracted(game) {
        const safeName = sanitizeGameName(game.name);
        const safeZipFilename = path.basename(game.filename || '');
        const gameDir = resolveSafePath(uploadDir, safeName);
        const zipPath = safeZipFilename ? resolveSafePath(uploadDir, safeZipFilename) : null;

        if (!fs.existsSync(gameDir)) {
            if (zipPath && !fs.existsSync(zipPath) && backupService.isEnabled) {
                await backupService.downloadFile(safeZipFilename, zipPath);
            }
            if (!zipPath || !fs.existsSync(zipPath)) {
                throw new ValidationError('Không tìm thấy tệp dữ liệu trò chơi trên máy chủ.', 404);
            }
            await safeExtractZip(zipPath, gameDir);
        }

        return { safeName, gameDir, zipPath };
    }

    // POST /upload_game (chỉ admin)
    router.post('/upload_game', auth.requireAdmin, upload.single('file'), async (req, res, next) => {
        if (!req.file) {
            return res.status(400).json({ error: 'Không có tệp nào được tải lên.' });
        }

        const uploadedZipPath = req.file.path;

        try {
            const safeName = sanitizeGameName(req.body.name);
            const safeType = sanitizeGameType(req.body.type);

            // Kiểm tra magic bytes ZIP thực sự
            const validZip = await isValidZipFile(uploadedZipPath);
            if (!validZip) {
                throw new ValidationError('Tệp tải lên không phải là tệp ZIP hợp lệ.', 400);
            }

            const extractToPath = resolveSafePath(uploadDir, safeName);

            // Giải nén an toàn vào thư mục tạm & atomic swap TRƯỚC khi cập nhật DB hay xóa bản cũ
            await safeExtractZip(uploadedZipPath, extractToPath);

            const existingFile = await FileModel.findOne({ name: safeName, type: safeType });
            const oldFilename = existingFile ? path.basename(existingFile.filename || '') : null;

            if (existingFile) {
                existingFile.filename = req.file.filename;
                existingFile.originalname = path.basename(req.file.originalname || `${safeName}.zip`);
                existingFile.updatedAt = new Date();
                await existingFile.save();

                if (oldFilename && oldFilename !== req.file.filename) {
                    await backupService.deleteFile(oldFilename).catch((err) => {
                        console.error('Lỗi xóa bản backup cũ:', err);
                    });
                    const oldZipPath = resolveSafePath(uploadDir, oldFilename);
                    await fsp.rm(oldZipPath, { force: true }).catch(() => {});
                }
            } else {
                const newFile = new FileModel({
                    filename: req.file.filename,
                    originalname: path.basename(req.file.originalname || `${safeName}.zip`),
                    type: safeType,
                    name: safeName
                });
                await newFile.save();
            }

            // Xóa cache & bản Playable Ad cũ nếu có
            await cleanupPlayableOutputs(playableOutputDir, safeName, playableExporter, extractToPath);

            // Upload backup cloud (nếu bật)
            await backupService.uploadFile(req.file.filename, true).catch((err) => {
                console.error('Lỗi upload backup cloud:', err);
            });

            return res.json({
                message: existingFile ? 'Cập nhật tệp thành công' : 'Upload thành công',
                updated: Boolean(existingFile),
                filename: req.file.filename,
                name: safeName
            });
        } catch (error) {
            // Nếu lỗi ở bất kỳ bước nào trước khi lưu xong, xóa file zip mới upload để tránh rác ổ đĩa
            await fsp.rm(uploadedZipPath, { force: true }).catch(() => {});
            return next(error);
        }
    });

    // GET /games (yêu cầu đăng nhập)
    router.get('/games', auth.requireAuth, async (req, res, next) => {
        try {
            const filter = {};
            if (typeof req.query.type === 'string' && req.query.type.trim()) {
                filter.type = sanitizeGameType(req.query.type);
            }
            const games = await FileModel.find(filter).sort({ createdAt: -1 }).exec();
            return res.json(games);
        } catch (error) {
            return next(error);
        }
    });

    // GET /testGame (yêu cầu đăng nhập, chỉ giải nén nếu thư mục chưa tồn tại)
    router.get('/testGame', auth.requireAuth, async (req, res, next) => {
        const { selected } = req.query;
        if (!isValidObjectId(selected)) {
            return res.status(400).json({ error: 'ID trò chơi không hợp lệ.' });
        }

        try {
            const game = await FileModel.findOne({ _id: selected }).exec();
            if (!game) {
                return res.status(404).json({ error: 'Không tìm thấy trò chơi.' });
            }

            const { safeName } = await ensureGameExtracted(game);
            return res.redirect(`/upload_game/${encodeURIComponent(safeName)}/`);
        } catch (error) {
            return next(error);
        }
    });

    // DELETE /games (chỉ admin, xác thực qua cookie HttpOnly hoặc Bearer JWT)
    router.delete('/games', auth.requireAdmin, async (req, res, next) => {
        const { id } = req.query;
        if (!isValidObjectId(id)) {
            return res.status(400).json({ error: 'ID trò chơi không hợp lệ.' });
        }

        try {
            const deletedGame = await FileModel.findOneAndDelete({ _id: id }).exec();
            if (!deletedGame) {
                return res.status(404).json({ error: 'Không tìm thấy trò chơi để xóa.' });
            }

            const safeName = sanitizeGameName(deletedGame.name);
            const safeZipFilename = path.basename(deletedGame.filename || '');

            await backupService.deleteFile(safeZipFilename).catch((err) => {
                console.error('Lỗi xóa backup cloud:', err);
            });

            if (safeZipFilename) {
                const zipPath = resolveSafePath(uploadDir, safeZipFilename);
                await fsp.rm(zipPath, { force: true }).catch(() => {});
            }

            const gameDir = resolveSafePath(uploadDir, safeName);
            await fsp.rm(gameDir, { recursive: true, force: true }).catch(() => {});
            await cleanupPlayableOutputs(playableOutputDir, safeName, playableExporter, gameDir);

            return res.json({ message: 'Xóa thành công', deletedGame });
        } catch (error) {
            return next(error);
        }
    });

    // GET /export-playable-info (yêu cầu đăng nhập)
    router.get('/export-playable-info', auth.requireAuth, async (req, res, next) => {
        const { id, format = 'single-html' } = req.query;
        if (!isValidObjectId(id)) {
            return res.status(400).json({ error: 'ID trò chơi không hợp lệ.' });
        }
        if (typeof format !== 'string' || !ALLOWED_PLAYABLE_FORMATS.has(format)) {
            return res.status(400).json({ error: 'Định dạng Playable Ad không hợp lệ (hỗ trợ single-html hoặc zip).' });
        }

        try {
            const game = await FileModel.findOne({ _id: id }).exec();
            if (!game) {
                return res.status(404).json({ error: 'Không tìm thấy trò chơi.' });
            }

            const { safeName, gameDir } = await ensureGameExtracted(game);
            const exportResult = await playableExporter.exportPlayableAd(gameDir, format, playableOutputDir);

            return res.json({
                name: safeName,
                filename: exportResult.filename,
                sizeMB: exportResult.sizeMB,
                sizeBytes: exportResult.sizeBytes,
                isWithinLimit2MB: exportResult.isWithinLimit2MB,
                isWithinLimit5MB: exportResult.isWithinLimit5MB,
                format: exportResult.format,
                fromCache: Boolean(exportResult.fromCache)
            });
        } catch (error) {
            return next(error);
        }
    });

    // GET /export-playable (yêu cầu đăng nhập, tận dụng cache từ /export-playable-info)
    router.get('/export-playable', auth.requireAuth, async (req, res, next) => {
        const { id, format = 'single-html' } = req.query;
        if (!isValidObjectId(id)) {
            return res.status(400).json({ error: 'ID trò chơi không hợp lệ.' });
        }
        if (typeof format !== 'string' || !ALLOWED_PLAYABLE_FORMATS.has(format)) {
            return res.status(400).json({ error: 'Định dạng Playable Ad không hợp lệ.' });
        }

        try {
            const game = await FileModel.findOne({ _id: id }).exec();
            if (!game) {
                return res.status(404).json({ error: 'Không tìm thấy trò chơi.' });
            }

            const { gameDir } = await ensureGameExtracted(game);
            const exportResult = await playableExporter.exportPlayableAd(gameDir, format, playableOutputDir);

            return res.download(exportResult.filePath, exportResult.filename, (err) => {
                if (err && !res.headersSent) {
                    console.error('Lỗi khi gửi file Playable Ad:', err);
                    res.status(500).json({ error: 'Lỗi khi tải xuống tệp Playable Ad.' });
                }
            });
        } catch (error) {
            return next(error);
        }
    });

    return router;
}

module.exports = { createGamesRouter };
