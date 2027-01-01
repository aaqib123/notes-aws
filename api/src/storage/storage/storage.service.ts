import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
  paginateListObjectsV2,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config.ts';

const LINK_SECONDS = 5 * 60;

@Injectable()
export class StorageService {
  private readonly bucket: string;
  private readonly s3: S3Client;
  private readonly publicS3: S3Client;

  constructor(private readonly config: ConfigService<Env, true>) {
    this.bucket = config.get('S3_BUCKET', { infer: true });
    const endpoint = config.get('S3_ENDPOINT', { infer: true });
    this.s3 = this.createClient(endpoint);
    this.publicS3 = this.createClient(config.get('S3_PUBLIC_ENDPOINT', { infer: true }) ?? endpoint);
  }

  /** A link that accepts one file, of exactly this type and size. */
  uploadUrl(key: string, contentType: string, size: number): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: size,
    });
    return getSignedUrl(this.publicS3, command, {
      expiresIn: LINK_SECONDS,
      signableHeaders: new Set(['content-type']),
    });
  }

  /** A link that downloads the file under this name. */
  downloadUrl(key: string, filename: string): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    });
    return getSignedUrl(this.publicS3, command, { expiresIn: LINK_SECONDS });
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if (error instanceof NotFound) {
        return false;
      }
      throw error;
    }
  }

  /** Succeeds even when there is no such object. */
  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Deletes every object whose key starts with the prefix. */
  async deleteAll(prefix: string): Promise<void> {
    // S3 lists at most 1,000 keys at a time, which is also the most it deletes at a time.
    const pages = paginateListObjectsV2({ client: this.s3 }, { Bucket: this.bucket, Prefix: prefix });
    for await (const { Contents } of pages) {
      if (Contents?.length) {
        const Objects = Contents.map(({ Key }) => ({ Key }));
        await this.s3.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects } }));
      }
    }
  }

  private createClient(endpoint?: string): S3Client {
    const accessKeyId = this.config.get('S3_ACCESS_KEY', { infer: true });
    const secretAccessKey = this.config.get('S3_SECRET_KEY', { infer: true });
    return new S3Client({
      region: this.config.get('S3_REGION', { infer: true }),
      endpoint,
      forcePathStyle: endpoint !== undefined,
      credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
      // The client sends the file, so the API can't put its checksum in the link.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      // Give up quickly when storage doesn't answer.
      maxAttempts: 2,
      requestHandler: { connectionTimeout: 1000, requestTimeout: 5000 },
    });
  }
}