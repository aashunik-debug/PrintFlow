import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env, hasR2Config } from "../config/env.ts";

if (env.NODE_ENV === "production" && !hasR2Config) {
  throw new Error("Cloudflare R2 credentials (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY) are required in production");
}

const LOCAL_STORAGE_ROOT = path.resolve(process.cwd(), ".local-storage");
const LOCAL_STORAGE_PREFIX = LOCAL_STORAGE_ROOT.endsWith(path.sep)
  ? LOCAL_STORAGE_ROOT
  : LOCAL_STORAGE_ROOT + path.sep;

const r2Client = hasR2Config
  ? new S3Client({
      region: "auto",
      endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: env.R2_ACCESS_KEY_ID,
        secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      },
    })
  : null;

function resolveLocalPath(key: string): string {
  const safeKey = key.replace(/^\/+/, "");
  const full = path.resolve(LOCAL_STORAGE_ROOT, safeKey);
  if (!full.startsWith(LOCAL_STORAGE_PREFIX)) {
    throw new Error("Invalid storage key path traversal");
  }
  return full;
}

export function signLocalStorageToken(payload: {
  op: "PUT" | "GET";
  key: string;
  contentType?: string;
  exp: number;
}): string {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", env.JWT_ACCESS_SECRET)
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

export function verifyLocalStorageToken(token: string): {
  op: "PUT" | "GET";
  key: string;
  contentType?: string;
  exp: number;
} | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto
    .createHmac("sha256", env.JWT_ACCESS_SECRET)
    .update(data)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as {
    op: "PUT" | "GET";
    key: string;
    contentType?: string;
    exp: number;
  };
  if (Date.now() > parsed.exp) return null;
  return parsed;
}

export async function createPresignedUploadUrl(
  key: string,
  contentType: string,
  contentLength: number,
  expiresInSeconds = 300,
): Promise<string> {
  if (r2Client) {
    const cmd = new PutObjectCommand({
      Bucket: env.R2_BUCKET_NAME,
      Key: key,
      ContentType: contentType,
      ContentLength: contentLength,
    });
    return getSignedUrl(r2Client, cmd, { expiresIn: expiresInSeconds });
  }

  const token = signLocalStorageToken({
    op: "PUT",
    key,
    contentType,
    exp: Date.now() + expiresInSeconds * 1000,
  });
  return `${env.API_URL}/internal-storage/upload?token=${encodeURIComponent(token)}`;
}

export async function createPresignedDownloadUrl(
  key: string,
  expiresInSeconds = 120,
): Promise<string> {
  if (r2Client) {
    const cmd = new GetObjectCommand({
      Bucket: env.R2_BUCKET_NAME,
      Key: key,
    });
    return getSignedUrl(r2Client, cmd, { expiresIn: expiresInSeconds });
  }

  const token = signLocalStorageToken({
    op: "GET",
    key,
    exp: Date.now() + expiresInSeconds * 1000,
  });
  return `${env.API_URL}/internal-storage/download?token=${encodeURIComponent(token)}`;
}

export async function putObjectBytes(key: string, bytes: Buffer, contentType: string): Promise<void> {
  if (r2Client) {
    await r2Client.send(
      new PutObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: key,
        Body: bytes,
        ContentType: contentType,
      }),
    );
    return;
  }
  const full = resolveLocalPath(key);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, bytes);
}

export async function getObjectBytes(key: string): Promise<Buffer | null> {
  if (r2Client) {
    try {
      const out = await r2Client.send(new GetObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }));
      if (!out.Body) return null;
      const chunks: Uint8Array[] = [];
      for await (const chunk of out.Body as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch {
      return null;
    }
  }
  try {
    return await fs.readFile(resolveLocalPath(key));
  } catch {
    return null;
  }
}

export async function deleteObject(key: string): Promise<void> {
  if (r2Client) {
    await r2Client
      .send(new DeleteObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }))
      .catch(() => {});
    return;
  }
  await fs.unlink(resolveLocalPath(key)).catch(() => {});
}
