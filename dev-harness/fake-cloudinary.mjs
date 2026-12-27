// TEST ONLY: a stand-in for Cloudinary's upload API on :4010. It checks the same things the real one does that matter
// to us: the signed-request scheme (sha1 over the sorted parameters + API secret), the API key, the cloud name in the
// path, a fresh timestamp, and the file being an image of an allowed format. Assets are kept in memory.
//   GET /_admin/assets                 -> what is currently stored (the tests look at this)
//   /tmp/rx3/cloudinary-mode = "down"  -> every API call answers 503
import http from "http";
import crypto from "crypto";
import fs from "fs";
import { Readable } from "stream";

const CLOUD = "demo", KEY = "123456789", SECRET = "cloudinary-test-secret";
const assets = new Map();
let version = 1700000000;

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
const toSign = (params) => Object.keys(params).filter((k) => params[k] !== "").sort().map((k) => `${k}=${params[k]}`).join("&");
const send = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const fail = (res, status, message) => send(res, status, { error: { message } });

function sniff(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method === "GET" && url.pathname === "/_admin/assets") return send(res, 200, [...assets.values()]);

  const m = url.pathname.match(/^\/v1_1\/([^/]+)\/image\/(upload|destroy)$/);
  if (req.method !== "POST" || !m) return fail(res, 404, "Not found");
  if (fs.existsSync("/tmp/rx3/cloudinary-mode") && fs.readFileSync("/tmp/rx3/cloudinary-mode", "utf8").trim() === "down") return fail(res, 503, "Service unavailable");
  if (m[1] !== CLOUD) return fail(res, 401, `Invalid cloud_name ${m[1]}`);

  const form = await new Response(Readable.toWeb(req), { headers: { "content-type": req.headers["content-type"] ?? "" } }).formData();
  const params = {};
  let file = null;
  for (const [k, v] of form.entries()) { if (k === "file") file = v; else params[k] = String(v); }

  if (params.api_key !== KEY) return fail(res, 401, "Invalid api_key");
  const { api_key, signature, ...signed } = params;
  if (signature !== sha1(toSign(signed) + SECRET)) return fail(res, 401, `Invalid Signature ${signature}. String to sign - '${toSign(signed)}'.`);
  if (Math.abs(Date.now() / 1000 - Number(signed.timestamp)) > 3600) return fail(res, 401, "Stale request");

  if (m[2] === "destroy") {
    const existed = assets.delete(signed.public_id);
    return send(res, 200, { result: existed ? "ok" : "not found" });
  }

  if (!file || typeof file === "string") return fail(res, 400, "Missing file");
  const bytes = Buffer.from(await file.arrayBuffer());
  const format = sniff(bytes);
  if (!format || !String(signed.allowed_formats ?? "").split(",").includes(format)) return fail(res, 400, "Invalid image file");
  if (!signed.public_id) return fail(res, 400, "Missing public_id");

  const v = ++version;
  const asset = {
    public_id: signed.public_id, version: v, format, bytes: bytes.length, resource_type: "image",
    width: format === "png" ? bytes.readUInt32BE(16) : 800, height: format === "png" ? bytes.readUInt32BE(20) : 600,
    signature: sha1(`public_id=${signed.public_id}&version=${v}${SECRET}`),
    secure_url: `http://localhost:4010/res/${CLOUD}/image/upload/v${v}/${signed.public_id}.${format}`,
  };
  assets.set(asset.public_id, asset);
  send(res, 200, asset);
}).listen(4010, () => console.log("fake cloudinary on 4010"));
