// A small stand-in for S3, with one bucket in memory. It checks every signature as Amazon describes it
// (version 4, path style), and it is as strict as S3 about parts. `flaky: n` makes every n-th request
// fail with 503 before it does anything, and every (n + 1)-th loses its answer after it was done.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const mac = (k, s) => createHmac("sha256", k).update(s).digest();
const MIN_PART = 5 << 20;

// The signature of a request, whose URL is encoded already.
export function signature({ method, path, query, headers, signed, hash, date, region, secret }) {
  const sorted = query.split("&").filter(Boolean).map((p) => (p.includes("=") ? p : `${p}=`)).sort().join("&");
  const canonical = [method, path, sorted, ...signed.map((h) => `${h}:${headers[h].trim().replace(/ +/g, " ")}`), "", signed.join(";"), hash].join("\n");
  const day = date.slice(0, 8);
  const text = ["AWS4-HMAC-SHA256", date, `${day}/${region}/s3/aws4_request`, sha(canonical)].join("\n");
  return mac(mac(mac(mac(mac("AWS4" + secret, day), region), "s3"), "aws4_request"), text).toString("hex");
}

// Amazon's own example. If it fails, this file is wrong.
const none = sha("");
const example = signature({ method: "GET", path: "/test.txt", query: "", region: "us-east-1", secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", date: "20130524T000000Z", hash: none, signed: ["host", "range", "x-amz-content-sha256", "x-amz-date"], headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": none, "x-amz-date": "20130524T000000Z" } });
if (example !== "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41") throw new Error("the stand-in signs wrongly");

export async function startS3({ bucket = "files", region = "eu-test-1", id = "TESTID", secret = "test/secret+key", flaky = 0 } = {}) {
  const objects = new Map(), uploads = new Map(), counts = {}, refused = [];
  let n = 0, last = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const [path, query = ""] = req.url.split("?");
    const q = new URLSearchParams(query);
    n++;
    const lost = flaky && n % (flaky + 1) === 0;
    const reply = (status, text = "", headers = {}) => (lost ? req.socket.destroy() : res.writeHead(status, { "content-length": Buffer.byteLength(text), ...headers }).end(req.method === "HEAD" ? undefined : text));
    const fail = (status, code) => (refused.push(`${req.method} ${req.url} ${code}`), reply(status, `<Error><Code>${code}</Code></Error>`));
    if (flaky && n % flaky === 0) return res.writeHead(503).end("<Error><Code>SlowDown</Code></Error>");
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? "");
    if (!m) return fail(403, "AccessDenied");
    const signed = m[4].split(";"), date = req.headers["x-amz-date"] ?? "", hash = req.headers["x-amz-content-sha256"] ?? "";
    const must = ["host", ...Object.keys(req.headers).filter((h) => h.startsWith("x-amz-"))];
    if (m[1] !== id || m[3] !== region || !date.startsWith(m[2])) return fail(403, "InvalidAccessKeyId");
    if (must.some((h) => !signed.includes(h)) || signed.some((h) => req.headers[h] === undefined)) return fail(403, "SignatureDoesNotMatch");
    const at = Date.parse(date.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (!(Math.abs(Date.now() - at) < 900_000)) return fail(403, "RequestTimeTooSkewed");
    if (hash !== "UNSIGNED-PAYLOAD" && hash !== sha(body)) return fail(400, "XAmzContentSHA256Mismatch");
    const want = signature({ method: req.method, path, query, headers: req.headers, signed, hash, date, region, secret });
    if (!timingSafeEqual(Buffer.from(want), Buffer.from(m[5]))) return fail(403, "SignatureDoesNotMatch");
    const [, b, ...rest] = path.split("/");
    if (decodeURIComponent(b) !== bucket) return fail(404, "NoSuchBucket");
    const key = decodeURIComponent(rest.join("/"));
    const kind = `${req.method}${q.has("uploads") ? " uploads" : q.has("partNumber") ? " part" : q.has("uploadId") ? " upload" : req.headers.range ? " range" : ""}`;
    counts[kind] = (counts[kind] ?? 0) + 1;
    const up = uploads.get(q.get("uploadId"));
    if (q.has("uploadId") && up?.key !== key) return fail(404, "NoSuchUpload");
    switch (kind) {
      case "PUT": return objects.set(key, body), reply(200, "", { etag: `"${sha(body)}"` });
      case "POST uploads": { const u = `up+${++last}/x=`; uploads.set(u, { key, parts: new Map() }); return reply(200, `<InitiateMultipartUploadResult><UploadId>${u}</UploadId></InitiateMultipartUploadResult>`); }
      case "PUT part": { const i = +q.get("partNumber"); if (!(i >= 1 && i <= 10000)) return fail(400, "InvalidArgument"); const tag = `"${sha(body).slice(0, 32)}"`; up.parts.set(i, { body, tag }); return reply(200, "", { etag: tag }); }
      case "POST upload": {
        const list = [...body.toString().matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>(.*?)<\/ETag><\/Part>/g)].map((p) => [+p[1], p[2].replaceAll("&quot;", '"')]);
        if (!list.length) return fail(400, "MalformedXML");
        for (const [i, [number, tag]] of list.entries()) {
          if (up.parts.get(number)?.tag !== tag) return fail(400, "InvalidPart");
          if (i && list[i - 1][0] >= number) return fail(400, "InvalidPartOrder");
          if (i < list.length - 1 && up.parts.get(number).body.length < MIN_PART) return fail(400, "EntityTooSmall");
        }
        objects.set(key, Buffer.concat(list.map(([i]) => up.parts.get(i).body)));
        uploads.delete(q.get("uploadId"));
        return reply(200, `<?xml version="1.0"?>\n<CompleteMultipartUploadResult><Key>x</Key></CompleteMultipartUploadResult>`);
      }
      case "DELETE upload": return uploads.delete(q.get("uploadId")), reply(204);
      case "GET uploads": return reply(200, `<ListMultipartUploadsResult>${[...uploads].filter(([, u]) => u.key.startsWith(q.get("prefix") ?? "")).map(([u, { key }]) => `<Upload><Key>${key}</Key><UploadId>${u}</UploadId></Upload>`).join("")}</ListMultipartUploadsResult>`);
      case "DELETE": return objects.delete(key), reply(204);
      case "HEAD": return objects.has(key) ? reply(200) : fail(404, "NoSuchKey");
      case "GET": case "GET range": {
        const o = objects.get(key);
        if (!o) return fail(404, "NoSuchKey");
        const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
        if (!r) return reply(200, o);
        if (+r[1] >= o.length) return fail(416, "InvalidRange");
        return reply(206, o.subarray(+r[1], +r[2] + 1), { "content-range": `bytes ${r[1]}-${Math.min(+r[2], o.length - 1)}/${o.length}` });
      }
    }
    fail(405, "MethodNotAllowed");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  return {
    objects, uploads, counts, refused,
    env: { OPENCVX_S3_BUCKET: bucket, OPENCVX_S3_REGION: region, OPENCVX_S3_ENDPOINT: endpoint, OPENCVX_S3_PREFIX: "some prefix/ü+", AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: secret, AWS_SESSION_TOKEN: "" },
    stop: () => (server.close(), server.closeAllConnections()),
  };
}
