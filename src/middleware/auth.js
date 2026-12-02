const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const AUTH_COOKIE_NAME = 'auth_token';

/**
 * So sánh chuỗi theo thời gian hằng (chống timing attack, hỗ trợ khác độ dài)
 */
function safeCompare(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) {
        return false;
    }
    const hashA = crypto.createHash('sha256').update(a).digest();
    const hashB = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function createAuthHelpers(config) {
    function authenticateAccessToken(rawToken) {
        if (typeof rawToken !== 'string' || !rawToken.trim()) {
            return null;
        }
        const token = rawToken.trim();
        if (config.adminToken && safeCompare(token, config.adminToken)) {
            return { name: config.adminName || 'Admin', role: 'admin' };
        }
        if (config.userToken && safeCompare(token, config.userToken)) {
            return { name: 'User', role: 'user' };
        }
        return null;
    }

    function signSessionToken(user) {
        return jwt.sign(
            { name: user.name, role: user.role },
            config.jwtSecret,
            { expiresIn: config.jwtExpiresIn }
        );
    }

    function verifySessionToken(token) {
        try {
            return jwt.verify(token, config.jwtSecret);
        } catch {
            return null;
        }
    }

    function extractTokenFromRequest(req) {
        if (req.cookies && req.cookies[AUTH_COOKIE_NAME]) {
            return req.cookies[AUTH_COOKIE_NAME];
        }
        const authHeader = req.headers.authorization;
        if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
            return authHeader.slice(7).trim();
        }
        return null;
    }

    function setAuthCookie(res, jwtToken) {
        res.cookie(AUTH_COOKIE_NAME, jwtToken, {
            httpOnly: true,
            sameSite: 'lax',
            secure: config.isProduction,
            path: '/',
            maxAge: 7 * 24 * 60 * 60 * 1000
        });
    }

    function clearAuthCookie(res) {
        res.clearCookie(AUTH_COOKIE_NAME, {
            httpOnly: true,
            sameSite: 'lax',
            secure: config.isProduction,
            path: '/'
        });
    }

    function requireAuth(req, res, next) {
        const token = extractTokenFromRequest(req);
        if (!token) {
            return res.status(401).json({ error: 'Vui lòng đăng nhập để thực hiện thao tác này.' });
        }
        const payload = verifySessionToken(token);
        if (!payload || !payload.role) {
            return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' });
        }
        req.user = { name: payload.name || '', role: payload.role };
        return next();
    }

    function requireAdmin(req, res, next) {
        return requireAuth(req, res, () => {
            if (req.user.role !== 'admin') {
                return res.status(403).json({ error: 'Bạn không có quyền quản trị để thực hiện thao tác này.' });
            }
            return next();
        });
    }

    return {
        AUTH_COOKIE_NAME,
        authenticateAccessToken,
        signSessionToken,
        verifySessionToken,
        extractTokenFromRequest,
        setAuthCookie,
        clearAuthCookie,
        requireAuth,
        requireAdmin
    };
}

module.exports = { AUTH_COOKIE_NAME, safeCompare, createAuthHelpers };
