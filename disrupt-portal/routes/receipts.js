"use strict";

const express = require("express");
const router = express.Router();
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const db = require("../db");
const logger = require("../logger");
const { authenticateToken, authorizeRoles } = require("../middleware/auth");
const { upload, UPLOAD_DIR } = require("../middleware/upload");

// Identify an upload by its first bytes. Only the four allowed formats are
// recognised; anything else returns null. Reads a fixed 12 bytes, so no
// crafted file can make it loop or read further (file-type <21.3.1 could be
// hung by a malformed ASF header, GHSA-5v7r-6r5c-r473).
async function sniffMime(filePath) {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const b = Buffer.alloc(12);
    const { bytesRead } = await fh.read(b, 0, 12, 0);
    if (bytesRead >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (bytesRead >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (bytesRead >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
    if (bytesRead >= 5 && b.toString("latin1", 0, 5) === "%PDF-") return "application/pdf";
    return null;
  } finally {
    await fh.close();
  }
}

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

// POST /api/receipts — upload a receipt file
router.post(
  "/receipts",
  authenticateToken,
  upload.single("receipt"),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ success: false, message: "No file uploaded." });
    }

    // Validate magic bytes — don't trust Content-Type header alone
    let mime = null;
    try { mime = await sniffMime(req.file.path); } catch { mime = null; }
    if (!mime || !ALLOWED_MIME_TYPES.has(mime)) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ success: false, message: "File content does not match an allowed type." });
    }

    try {
      const receiptId = crypto.randomUUID();
      db.prepare(`
        INSERT INTO receipts (id, filename, originalName, mimeType, sizeBytes, uploadedBy, uploadedAt)
        VALUES (@id, @filename, @originalName, @mimeType, @sizeBytes, @uploadedBy, @uploadedAt)
      `).run({
        id: receiptId,
        filename: req.file.filename,
        originalName: req.file.originalname,
        mimeType: mime,
        sizeBytes: req.file.size,
        uploadedBy: req.user.email,
        uploadedAt: new Date().toISOString(),
      });

      logger.info({ receiptId, uploadedBy: req.user.email, size: req.file.size }, "receipt uploaded");
      res.json({ success: true, receiptId });
    } catch (err) {
      fs.unlink(req.file.path, () => {});
      logger.error("Error saving receipt metadata:", err);
      res.status(500).json({ success: false, message: "Failed to save receipt." });
    }
  },
);

// GET /api/receipts/:id — serve a receipt file (authenticated)
router.get("/receipts/:id", authenticateToken, (req, res) => {
  const { id } = req.params;

  const receipt = db.prepare("SELECT * FROM receipts WHERE id = ?").get(id);
  if (!receipt) {
    return res.status(404).json({ success: false, message: "Receipt not found." });
  }

  // Only uploader, Admin, or Manager can view receipts
  const { role, email } = req.user;
  if (role !== "Admin" && role !== "Manager" && role !== "Bookkeeper" && email !== receipt.uploadedBy) {
    return res.status(403).json({ success: false, message: "Access denied." });
  }

  const filePath = path.join(UPLOAD_DIR, receipt.filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ success: false, message: "File not found on disk." });
  }

  res.setHeader("Content-Type", receipt.mimeType);
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(receipt.originalName)}"`);
  res.sendFile(filePath);
});

// DELETE /api/receipts/:id — remove an unattached receipt (uploader only, before draft is submitted)
router.delete("/receipts/:id", authenticateToken, (req, res) => {
  const { id } = req.params;

  const receipt = db.prepare("SELECT * FROM receipts WHERE id = ?").get(id);
  if (!receipt) {
    return res.status(404).json({ success: false, message: "Receipt not found." });
  }

  // Only the uploader can delete their own pending receipt
  if (receipt.uploadedBy !== req.user.email && req.user.role !== "Admin") {
    return res.status(403).json({ success: false, message: "Access denied." });
  }

  // Prevent deleting receipts already attached to a draft or supplier
  const draft = db.prepare("SELECT id FROM drafts WHERE receiptId = ?").get(id);
  if (draft) {
    return res.status(409).json({ success: false, message: "Cannot delete a receipt attached to a draft." });
  }
  const supplier = db.prepare("SELECT id FROM suppliers WHERE taxDocReceiptId = ?").get(id);
  if (supplier) {
    return res.status(409).json({ success: false, message: "Cannot delete a document attached to a supplier." });
  }

  fs.unlink(path.join(UPLOAD_DIR, receipt.filename), (err) => {
    if (err) logger.warn({ receiptId: id }, "Could not delete receipt file from disk");
  });
  db.prepare("DELETE FROM receipts WHERE id = ?").run(id);

  res.json({ success: true });
});

module.exports = router;
