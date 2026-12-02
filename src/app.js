const express = require('express');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

const { loadConfig } = require('./config/env');
const { createAuthHelpers } = require('./middleware/auth');
const { createBackupService } = require('./services/backupService');
const { createAuthRouter } = require('./routes/auth');
const { createGamesRouter } = require('./routes/games');
const { ValidationError } = require('./utils/pathSafety');

function createApp(deps = {}) {
    const config = deps.config || loadConfig();
    const FileModel = deps.FileModel || require('../models/File');
    const playableExporter = deps.playableExporter || require('../models/playable_exporter');
    const backupService = deps.backupService || createBackupService(config);

    const rootDir = path.resolve(__dirname, '..');
    const uploadDir = deps.uploadDir || path.join(rootDir, 'upload_game');
    const playableOutputDir = deps.playableOutputDir || path.join(rootDir, 'playable_output');
    const publicDir = deps.publicDir || path.join(rootDir, 'public');

    fs.mkdirSync(uploadDir, { recursive: true });
    fs.mkdirSync(playableOutputDir, { recursive: true });

    const auth = createAuthHelpers(config);
    const app = express();

    app.disable('x-powered-by');

    // Security headers cơ bản
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Referrer-Policy', 'no-referrer');
        next();
    });

    // Cấu hình CORS chặt chẽ: chỉ cho phép các origin được khai báo trong CORS_ORIGIN
    if (config.corsOrigins.length > 0) {
        app.use(
            cors({
                origin: (origin, callback) => {
                    if (!origin || config.corsOrigins.includes(origin)) {
                        return callback(null, true);
                    }
                    return callback(new ValidationError('Origin không được phép truy cập (CORS).', 403));
                },
                credentials: true
            })
        );
    }

    // Core parsers (dùng built-in của Express thay cho body-parser)
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json({ limit: '1mb' }));
    app.use(cookieParser());

    // Static assets (giao diện đăng nhập / quản lý)
    app.use(express.static(publicDir));

    // Serve game tĩnh (yêu cầu đã đăng nhập)
    app.use('/upload_game', auth.requireAuth, express.static(uploadDir));

    // Trang mặc định
    app.get('/', (req, res) => {
        res.sendFile(path.join(publicDir, 'upload.html'));
    });

    // Routes
    app.use(createAuthRouter({ config, auth }));
    app.use(
        createGamesRouter({
            config,
            auth,
            FileModel,
            backupService,
            playableExporter,
            uploadDir,
            playableOutputDir
        })
    );

    // Health check
    app.get('/ping', (req, res) => {
        res.json({ status: 'ok', message: 'Server is running' });
    });

    // Central error handler
    app.use((err, req, res, next) => {
        if (res.headersSent) {
            return next(err);
        }

        if (err instanceof multer.MulterError) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(413).json({
                    error: `Tệp vượt quá dung lượng tối đa cho phép (${config.maxUploadMB}MB).`
                });
            }
            return res.status(400).json({ error: `Lỗi tải tệp lên: ${err.message}` });
        }

        if (err instanceof ValidationError) {
            return res.status(err.statusCode || 400).json({ error: err.message });
        }

        if (err && err.type === 'entity.parse.failed') {
            return res.status(400).json({ error: 'Dữ liệu JSON không hợp lệ.' });
        }

        console.error('[Server Error]', err);
        return res.status(500).json({
            error: config.isProduction ? 'Lỗi hệ thống nội bộ.' : (err.message || 'Lỗi hệ thống nội bộ.')
        });
    });

    return { app, config, auth, backupService, uploadDir, playableOutputDir };
}

module.exports = { createApp };
