const mongoose = require('mongoose');

const fileSchema = new mongoose.Schema({
  filename: { type: String, required: true, trim: true },
  originalname: { type: String, required: true, trim: true },
  type: { type: String, default: 'cocos-js', trim: true },
  name: { type: String, required: true, trim: true },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

fileSchema.index({ name: 1, type: 1 });

const File = mongoose.model('File', fileSchema);

module.exports = File;
