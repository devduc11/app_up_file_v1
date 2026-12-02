const express = require('express');

function createAuthRouter({ config, auth }) {
    const router = express.Router();

    // POST /login
    router.post('/login', (req, res) => {
        if (!config.adminToken && !config.userToken) {
            return res.status(503).json({
                error: 'Hệ thống chưa cấu hình ADMIN_TOKEN hoặc USER_TOKEN trong biến môi trường (.env).'
            });
        }

        const { token } = req.body || {};
        const user = auth.authenticateAccessToken(token);
        if (!user) {
            return res.status(401).json({ error: 'Token không hợp lệ.' });
        }

        const jwtToken = auth.signSessionToken(user);
        auth.setAuthCookie(res, jwtToken);

        return res.json({
            name: user.name,
            role: user.role
        });
    });

    // POST /logout
    router.post('/logout', (req, res) => {
        auth.clearAuthCookie(res);
        return res.json({ message: 'Đăng xuất thành công.' });
    });

    // GET /auth/me
    router.get('/auth/me', auth.requireAuth, (req, res) => {
        return res.json({
            authenticated: true,
            name: req.user.name,
            role: req.user.role
        });
    });

    return router;
}

module.exports = { createAuthRouter };
