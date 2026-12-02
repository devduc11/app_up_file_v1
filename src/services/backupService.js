function createBackupService(config) {
    if (config.enableFirebaseBackup) {
        const firebaseBackup = require('../../models/Backup_Data');
        return {
            isEnabled: true,
            uploadFile: (filename, makePublic = false) => firebaseBackup.uploadFile(filename, makePublic),
            deleteFile: (filename) => firebaseBackup.deleteFile(filename),
            downloadFile: (filename, destination) => firebaseBackup.downloadFile(filename, destination),
            getPublicUrl: (filename) => firebaseBackup.getPublicUrl(filename)
        };
    }

    return {
        isEnabled: false,
        uploadFile: async () => {},
        deleteFile: async () => {},
        downloadFile: async () => {},
        getPublicUrl: () => ''
    };
}

module.exports = { createBackupService };
