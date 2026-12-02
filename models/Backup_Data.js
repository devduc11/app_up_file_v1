const path = require('path');
const admin = require('firebase-admin');
const { getStorage } = require('firebase-admin/storage');
require('dotenv').config(); // Load biến môi trường từ .env

const folderPath = 'BackupDataGame/';
let cachedBucket = null;

function getBucket() {
    if (cachedBucket) return cachedBucket;

    const requiredVars = ['FIREBASE_PROJECT_ID', 'FIREBASE_PRIVATE_KEY', 'FIREBASE_CLIENT_EMAIL'];
    const missing = requiredVars.filter((key) => !process.env[key]);
    if (missing.length > 0) {
        throw new Error(`Thiếu biến môi trường Firebase: ${missing.join(', ')}`);
    }

    // Chỉ init Firebase Admin 1 lần
    if (!admin.getApps().length) {
        admin.initializeApp({
            credential: admin.cert({
                type: process.env.FIREBASE_TYPE,
                project_id: process.env.FIREBASE_PROJECT_ID,
                private_key_id: process.env.FIREBASE_PRIVATE_KEY_ID,
                private_key: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'), // Fix xuống dòng
                client_email: process.env.FIREBASE_CLIENT_EMAIL,
                client_id: process.env.FIREBASE_CLIENT_ID,
                auth_uri: process.env.FIREBASE_AUTH_URI,
                token_uri: process.env.FIREBASE_TOKEN_URI,
                auth_provider_x509_cert_url: process.env.FIREBASE_AUTH_PROVIDER_X509_CERT_URL,
                client_x509_cert_url: process.env.FIREBASE_CLIENT_X509_CERT_URL
            }),
            storageBucket: `${process.env.FIREBASE_PROJECT_ID}.appspot.com`
        });
    }

    cachedBucket = getStorage().bucket();
    return cachedBucket;
}

module.exports = {
    uploadFile: async (filename, makePublic = false) => {
        const bucket = getBucket();
        const safeFilename = path.basename(filename);
        const localPath = path.join(__dirname, '../upload_game', safeFilename);
        await bucket.upload(localPath, {
            destination: folderPath + safeFilename,
            gzip: true,
            metadata: { contentType: 'application/zip' }
        });

        if (makePublic) {
            await bucket.file(folderPath + safeFilename).makePublic();
            console.log(`${safeFilename} uploaded and made public.`);
        } else {
            console.log(`${safeFilename} uploaded successfully.`);
        }
    },

    deleteFile: async (filename) => {
        const bucket = getBucket();
        const safeFilename = path.basename(filename);
        await bucket.file(folderPath + safeFilename).delete({ ignoreNotFound: true });
        console.log(`${safeFilename} deleted successfully.`);
    },

    downloadFile: async (filename, destination) => {
        const bucket = getBucket();
        const safeFilename = path.basename(filename);
        await bucket.file(folderPath + safeFilename).download({ destination });
        console.log(`${safeFilename} downloaded successfully to ${destination}.`);
    },

    getPublicUrl: (filename) => {
        const bucket = getBucket();
        const safeFilename = path.basename(filename);
        return `https://storage.googleapis.com/${bucket.name}/${folderPath}${safeFilename}`;
    }
};
