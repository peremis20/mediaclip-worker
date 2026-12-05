// Neon Object Storage (S3 compatible) with a scoped Neon credential.
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import https from 'node:https';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AwsClient } from 'aws4fetch';

export function createStorage(env = process.env) {
  const endpoint = (env.STORAGE_ENDPOINT ?? env.AWS_ENDPOINT_URL_S3 ?? '').replace(/\/+$/, '');
  const aws = new AwsClient({
    accessKeyId: env.STORAGE_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY,
    region: env.STORAGE_REGION ?? env.AWS_REGION ?? 'us-east-2',
    service: 's3',
  });
  const url = (bucket, key) => `${endpoint}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;

  return {
    async download(bucket, key, file) {
      const res = await aws.fetch(url(bucket, key));
      if (!res.ok || !res.body) throw new Error(`storage download ${res.status} for ${bucket}/${key}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
    },
    // Big files are streamed from disk (a long livestream can be several GB) and report progress.
    async uploadFile(bucket, key, file, contentType, { onProgress } = {}) {
      const { size } = await stat(file);
      if (size < 64 * 1024 * 1024) return this.uploadBuffer(bucket, key, await readFile(file), contentType);
      const signed = await aws.sign(url(bucket, key), { method: 'PUT', aws: { signQuery: true }, headers: { 'Content-Type': contentType } });
      for (let i = 0; i < 3; i++) {
        try { return await putStream(signed.url, file, size, contentType, onProgress); } catch (e) {
          if (i === 2 || e.status < 500) throw e;
          await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
        }
      }
    },
    async uploadBuffer(bucket, key, body, contentType) {
      for (let i = 0; i < 3; i++) {
        const res = await aws.fetch(url(bucket, key), { method: 'PUT', body, headers: { 'Content-Type': contentType } });
        if (res.ok) return;
        if (i === 2 || res.status < 500) throw new Error(`storage upload ${res.status} for ${bucket}/${key}: ${(await res.text()).slice(0, 200)}`);
        await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
      }
    },
  };
}

function putStream(target, file, size, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const u = new URL(target);
    const req = (u.protocol === 'http:' ? http : https).request(u, {
      method: 'PUT', headers: { 'Content-Type': contentType, 'Content-Length': size },
    }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve();
        const e = new Error(`storage upload ${res.statusCode}: ${body.slice(0, 200)}`);
        e.status = res.statusCode;
        reject(e);
      });
    });
    req.on('error', (e) => { e.status = 599; reject(e); });
    let sent = 0;
    const rs = createReadStream(file, { highWaterMark: 1024 * 1024 });
    rs.on('data', (c) => { sent += c.length; onProgress?.(sent / size, sent, size); });
    rs.on('error', reject);
    rs.pipe(req);
  });
}
