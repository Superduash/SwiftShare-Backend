const mongoose = require("mongoose");

// Created by POST /api/upload/init. /complete only accepts the object keys and
// sizes recorded here, so a client can't attach storage objects it didn't
// upload (for example another transfer's files) to a new transfer.
const uploadSessionSchema = new mongoose.Schema(
	{
		code: { type: String, required: true },
		files: [
			{
				_id: false,
				key: { type: String, required: true },
				filename: { type: String, required: true },
				size: { type: Number, required: true },
				contentType: { type: String, default: "application/octet-stream" },
			},
		],
		status: { type: String, enum: ["pending", "completing", "completed"], default: "pending" },
		// Cached /complete response so client retries get the same answer.
		response: { type: mongoose.Schema.Types.Mixed, default: null },
		createdAt: { type: Date, default: Date.now },
	},
	{ versionKey: false },
);

uploadSessionSchema.index({ code: 1 }, { unique: true });
// Sessions (and their orphaned objects, see cleanupService) are dropped after 2 hours.
uploadSessionSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2 * 60 * 60 });

module.exports = mongoose.model("UploadSession", uploadSessionSchema);
