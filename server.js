const buffer = require('buffer');
if (!buffer.SlowBuffer) buffer.SlowBuffer = buffer.Buffer;
if (!global.SlowBuffer) global.SlowBuffer = buffer.Buffer;

const dns = require('dns');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const { loadConfig } = require('./src/config/env');
const { createApp } = require('./src/app');
const { sanitizeGameName, resolveSafePath, safeExtractZip } = require('./src/utils/pathSafety');
const File = require('./models/File');

const config = loadConfig();

if (config.dnsServers.length > 0) {
    dns.setServers(config.dnsServers);
}

const { app, backupService, uploadDir } = createApp({ config, FileModel: File });

async function checkAndDownloadFiles() {
    console.log('Đang kiểm tra dữ liệu local...');
    try {
        const filesToCheck = await File.find({ filename: { $exists: true, $ne: null } }).exec();
        for (const file of filesToCheck) {
            let safeName;
            try {
                safeName = sanitizeGameName(file.name);
            } catch {
                console.warn(`Bỏ qua bản ghi có tên không hợp lệ: ${file.name}`);
                continue;
            }

            const safeZipFilename = path.basename(file.filename);
            const destinationPath = resolveSafePath(uploadDir, safeZipFilename);
            const extractPath = resolveSafePath(uploadDir, safeName);

            if (!fs.existsSync(destinationPath) && backupService.isEnabled) {
                await backupService.downloadFile(safeZipFilename, destinationPath).catch((err) => {
                    console.error(`Lỗi tải backup cho ${safeZipFilename}:`, err);
                });
            }

            if (fs.existsSync(destinationPath) && !fs.existsSync(extractPath)) {
                await safeExtractZip(destinationPath, extractPath).catch((err) => {
                    console.error(`Lỗi giải nén ${safeZipFilename}:`, err);
                });
            }
        }
        console.log('Hoàn tất kiểm tra dữ liệu.');
    } catch (err) {
        console.error('Lỗi khi kiểm tra file:', err);
    }
}

async function startServer() {
    if (!config.mongoUri) {
        console.error('Thiếu biến môi trường MONGODB_URI trong .env');
        process.exit(1);
    }

    try {
        await mongoose.connect(config.mongoUri);
        console.log('Mongo connected successfully');
        await checkAndDownloadFiles();
        app.listen(config.port, () => console.log(`Server running on port ${config.port}`));
    } catch (error) {
        console.error('Mongo error:', error);
        process.exit(1);
    }
}

if (require.main === module) {
    startServer();
}

module.exports = { app, startServer, checkAndDownloadFiles };
