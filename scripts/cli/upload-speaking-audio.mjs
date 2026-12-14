import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  CreateBucketCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import { usageError } from './cli-options.cjs';

const UPLOAD_AUDIO_OPTIONS = new Set([
  'source',
  'endpoint',
  'bucket',
  'region',
  'dry-run',
]);

const DEFAULT_SOURCE = 'E:\\audios';
const DEFAULT_ENDPOINT = 'https://s3.wispace.app';
const DEFAULT_BUCKET = 'aihub-speaking-samples';
const DEFAULT_REGION = 'us-east-1';
const OBJECT_PREFIX = 'speaking-samples';

/** @typedef {{part: number, filePath: string, fileName: string, bytes: number, key: string, contentType: string}} SourceObject */
/** @typedef {{endpoint: string, bucket: string, region: string, accessKeyId: string, secretAccessKey: string}} StorageConfig */

/** @param {string[]} values @returns {Map<string, string | undefined>} */
function parseOptions(values) {
  /** @type {Map<string, string | undefined>} */
  const parsed = new Map();
  for (let index = 0; index < values.length; index += 1) {
    const name = values[index];
    if (typeof name !== 'string' || !name.startsWith('--')) usageError();
    const optionName = name.slice(2);
    if (!UPLOAD_AUDIO_OPTIONS.has(optionName)) usageError();
    const value = values[index + 1];
    if (typeof value !== 'string' || value.startsWith('--')) usageError();
    parsed.set(optionName, value);
    index += 1;
  }
  return parsed;
}

const argumentsMap = parseOptions(process.argv.slice(2));

/** @param {string} name @returns {string | undefined} */
function option(name) {
  return argumentsMap.get(name);
}

/** @param {string} name @returns {string} */
function required(name) {
  const value = process.env[name]?.trim();
  if (value === undefined || value === '')
    throw new Error(`${name} is required`);
  return value;
}

/** @param {string} value @returns {string} */
function slug(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** @param {string} extension @returns {string} */
function contentType(extension) {
  return extension === 'mp3' ? 'audio/mpeg' : 'audio/webm';
}

/** @returns {StorageConfig} */
function storageConfig() {
  const endpoint =
    option('endpoint') ??
    process.env.SEAWEEDFS_ENDPOINT_URL?.trim() ??
    DEFAULT_ENDPOINT;
  const bucket =
    option('bucket') ?? process.env.SEAWEEDFS_BUCKET?.trim() ?? DEFAULT_BUCKET;
  const region =
    option('region') ?? process.env.SEAWEEDFS_REGION?.trim() ?? DEFAULT_REGION;

  const url = new URL(endpoint);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 's3.wispace.app' ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('SEAWEEDFS_ENDPOINT_URL must be https://s3.wispace.app');
  }
  if (
    bucket === undefined ||
    bucket === '' ||
    region === undefined ||
    region === ''
  )
    throw new Error('bucket and region are required');

  return {
    endpoint,
    bucket,
    region,
    accessKeyId: required('SEAWEEDFS_ACCESS_KEY_ID'),
    secretAccessKey: required('SEAWEEDFS_SECRET_ACCESS_KEY'),
  };
}

/** @param {string} source @returns {Promise<SourceObject[]>} */
async function sourceObjects(source) {
  const directories = (await readdir(source, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));

  if (directories.length === 0)
    throw new Error(`No question folders found in ${source}`);

  /** @type {SourceObject[]} */
  const objects = [];
  for (const directory of directories) {
    const directoryPath = path.join(source, directory.name);
    const entries = (
      await readdir(directoryPath, { withFileTypes: true })
    ).filter((entry) => entry.isFile());
    if (entries.length !== 1) {
      throw new Error(`Expected one audio file in ${directoryPath}`);
    }

    const file = entries[0];
    if (file === undefined)
      throw new Error(`Expected one audio file in ${directoryPath}`);
    const match = /^Part([123]) - (.+)\.(mp3|webm)$/i.exec(file.name);
    if (!match || match[2] !== directory.name) {
      throw new Error(
        `File must be named "PartN - <folder name>.mp3|webm": ${path.join(directoryPath, file.name)}`,
      );
    }

    const extension = match[3].toLowerCase();
    const filePath = path.join(directoryPath, file.name);
    const fileStat = await stat(filePath);
    objects.push({
      part: Number(match[1]),
      filePath,
      fileName: file.name,
      bytes: fileStat.size,
      key: `${OBJECT_PREFIX}/part-${match[1]}/${slug(directory.name)}.${extension}`,
      contentType: contentType(extension),
    });
  }
  return objects;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/** @param {unknown} error @returns {boolean} */
function bucketMissing(error) {
  const metadata = isRecord(error) ? error.$metadata : undefined;
  const statusCode = isRecord(metadata) ? metadata.httpStatusCode : undefined;
  return (
    (isRecord(error) && error.name === 'NotFound') ||
    (isRecord(error) && error.name === 'NoSuchBucket') ||
    statusCode === 404
  );
}

/** @param {S3Client} client @param {string} bucket @returns {Promise<boolean>} */
async function ensureBucket(client, bucket) {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return false;
  } catch (error) {
    if (!bucketMissing(error)) throw error;
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    return true;
  }
}

async function main() {
  const source = path.resolve(
    option('source') ?? process.env.SPEAKING_AUDIO_SOURCE ?? DEFAULT_SOURCE,
  );
  const rawDryRun = option('dry-run');
  if (rawDryRun !== undefined) {
    const value = rawDryRun.trim().toLowerCase();
    if (value !== 'true' && value !== 'false') usageError();
  }
  const dryRun = rawDryRun?.trim().toLowerCase() === 'true';
  const objects = await sourceObjects(source);

  if (dryRun) {
    console.log(JSON.stringify({ source, objects }, null, 2));
    return;
  }

  const config = storageConfig();
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
  const created = await ensureBucket(client, config.bucket);

  for (const object of objects) {
    await client.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: object.key,
        Body: createReadStream(object.filePath),
        ContentLength: object.bytes,
        ContentType: object.contentType,
      }),
    );
    await client.send(
      new HeadObjectCommand({ Bucket: config.bucket, Key: object.key }),
    );
  }

  console.log(
    JSON.stringify(
      {
        bucket: config.bucket,
        source,
        bucketCreated: created,
        uploaded: objects.length,
        parts: objects.reduce(
          (/** @type {Record<number, number>} */ counts, object) => {
            counts[object.part] = (counts[object.part] ?? 0) + 1;
            return counts;
          },
          /** @type {Record<number, number>} */ ({}),
        ),
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Audio upload failed');
  process.exitCode = 1;
});
