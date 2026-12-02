const crypto = require('crypto');
require('dotenv').config();

let ephemeralDevSecret = null;

function loadConfig(env = process.env) {
    const nodeEnv = env.NODE_ENV || 'development';
    const isProduction = nodeEnv === 'production';

    let jwtSecret = env.JWT_SECRET || '';
    if (!jwtSecret) {
        if (isProduction) {
            throw new Error('JWT_SECRET là bắt buộc trong môi trường production.');
        }
        if (!ephemeralDevSecret) {
            ephemeralDevSecret = crypto.randomBytes(32).toString('hex');
            if (nodeEnv !== 'test') {
                console.warn('[Config Warning] JWT_SECRET chưa được cấu hình trong .env — đang dùng khóa tạm cho phiên dev này.');
            }
        }
        jwtSecret = ephemeralDevSecret;
    }

    const corsOrigins = (env.CORS_ORIGIN || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    const dnsServers = (env.DNS_SERVERS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    const maxUploadMB = Number(env.MAX_UPLOAD_MB) > 0 ? Number(env.MAX_UPLOAD_MB) : 50;

    return {
        port: Number(env.PORT) || 3000,
        nodeEnv,
        isProduction,
        mongoUri: env.MONGODB_URI || '',
        jwtSecret,
        jwtExpiresIn: env.JWT_EXPIRES_IN || '7d',
        adminToken: env.ADMIN_TOKEN || '',
        userToken: env.USER_TOKEN || '',
        adminName: env.ADMIN_NAME || 'Admin',
        corsOrigins,
        maxUploadMB,
        maxUploadBytes: maxUploadMB * 1024 * 1024,
        enableFirebaseBackup: env.ENABLE_FIREBASE_BACKUP === 'true',
        dnsServers
    };
}

module.exports = { loadConfig };
