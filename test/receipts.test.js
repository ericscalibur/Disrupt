"use strict";

// Receipt uploads are identified by their first bytes, not by the
// Content-Type the client sends (v1.3.2 replaced the file-type library).

process.env.DISRUPT_DB_PATH      = ":memory:";
process.env.ACCESS_TOKEN_SECRET  = "test-access-secret-at-least-32-chars!!";
process.env.REFRESH_TOKEN_SECRET = "test-refresh-secret-at-least-32-chars!";
process.env.BLINK_API_KEY        = "test-key";
process.env.NODE_ENV             = "test";

const { describe, it, after } = require("node:test");
const assert  = require("node:assert/strict");
const fs      = require("fs");
const path    = require("path");
const request = require("supertest");
const jwt     = require("jsonwebtoken");

const { app } = require("../disrupt-portal/server");
const db      = require("../disrupt-portal/db");
const { UPLOAD_DIR } = require("../disrupt-portal/middleware/upload");

const token = jwt.sign({ id: "e", email: "e@x.com", role: "Employee", department: "Engineering" },
  process.env.ACCESS_TOKEN_SECRET, { expiresIn: "1h" });

const pad = (head) => Buffer.concat([head, Buffer.alloc(64, 0x20)]);
const FILES = {
  png:  pad(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpeg: pad(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
  webp: pad(Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 ")])),
  pdf:  pad(Buffer.from("%PDF-1.7\n")),
};

const upload = (buf, name, type) =>
  request(app).post("/api/receipts")
    .set("Authorization", `Bearer ${token}`)
    .attach("receipt", buf, { filename: name, contentType: type });

const stored = [];
after(() => {
  for (const f of stored) fs.rmSync(path.join(UPLOAD_DIR, f), { force: true });
});

describe("Receipt upload content check", () => {
  for (const [kind, mime] of [["png", "image/png"], ["jpeg", "image/jpeg"], ["webp", "image/webp"], ["pdf", "application/pdf"]]) {
    it(`accepts a real ${kind} and records ${mime}`, async () => {
      const res = await upload(FILES[kind], `r.${kind}`, mime);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const row = db.prepare("SELECT filename, mimeType FROM receipts WHERE id = ?").get(res.body.receiptId);
      stored.push(row.filename);
      assert.equal(row.mimeType, mime);
    });
  }

  it("rejects text sent with an image Content-Type, and deletes it", async () => {
    const before = fs.readdirSync(UPLOAD_DIR).length;
    const res = await upload(Buffer.from("not an image at all"), "x.png", "image/png");
    assert.equal(res.status, 400);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fs.readdirSync(UPLOAD_DIR).length, before);
  });

  it("rejects an ASF file disguised as PNG without hanging", async () => {
    // ASF header GUID followed by a zero-size sub-header: hung file-type <21.3.1
    const asf = Buffer.concat([
      Buffer.from("3026b2758e66cf11a6d900aa0062ce6c", "hex"),
      Buffer.alloc(16, 0),
      Buffer.from("8cabdca1a94ad111a6d900aa0062ce6c", "hex"),
      Buffer.alloc(8, 0),
    ]);
    const res = await upload(asf, "x.png", "image/png").timeout(5000);
    assert.equal(res.status, 400);
  });

  it("rejects an empty file", async () => {
    const res = await upload(Buffer.alloc(0), "x.pdf", "application/pdf");
    assert.equal(res.status, 400);
  });
});
