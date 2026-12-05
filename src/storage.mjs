// Neon Object Storage (S3 compatible) with a scoped Neon credential.
import { createWriteStream } from 'node:fs';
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
    async uploadFile(bucket, key, file, contentType) {
      const body = await readFile(file);
      return this.uploadBuffer(bucket, key, body, contentType);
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
