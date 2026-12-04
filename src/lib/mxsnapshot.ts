import { S3Client, PutObjectCommand, GetObjectCommand,
         HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Where a finished resolver list is kept so it can be fetched again
 * months later, from any machine, without the original CSV.
 *
 * THE BROWSER TALKS TO S3 DIRECTLY. This module only signs URLs. A
 * country list is tens of megabytes and would otherwise have to pass
 * through a request body, which means raising Fastify's bodyLimit and
 * holding the whole thing in the API's memory for no reason.
 *
 * CREDENTIALS come from the default chain — the instance role on EC2.
 * Nothing is stored in the repo. If the API runs in a container on EC2,
 * the instance metadata hop limit must be 2 or the role is invisible
 * from inside the container.
 *
 * NOT CONFIGURED IS A NORMAL STATE. With the bucket name blanked out
 * every entry point here returns null and the UI simply does not offer
 * snapshots, so this can ship before the IAM policy and the CORS rule
 * are in place without anything breaking.
 */

// The bucket is named here rather than left to an env var: there is one
// of it, it is not a secret, and a default means one less thing to set
// on the box before this works. The env vars still win if they are set.
const BUCKET = process.env.MX_SNAPSHOT_BUCKET ?? 'minimax-vendorsourcing-backups';
const REGION = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';

// That bucket holds other things. Everything written here stays under
// one prefix so it can never be confused with a backup, and so the IAM
// policy can be scoped to exactly this and nothing else.
const PREFIX = 'mx-snapshots';

const PUT_TTL = 15 * 60;   // long enough to upload a large list on bad wifi
const GET_TTL = 5 * 60;    // the browser follows it immediately

export function snapshotsEnabled(): boolean {
  return BUCKET.length > 0;
}

let client: S3Client | null = null;
function s3(): S3Client {
  if (client === null) client = new S3Client({ region: REGION });
  return client;
}

/**
 * The key for a run's snapshot. The run id leads, so one run can never
 * overwrite another's file even if two lists share a filename — which
 * they will, because every harvest writes "emails.csv".
 */
export function snapshotKey(runId: string, filename: string): string {
  const safe = filename
    .replace(/\.csv$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'list';
  return `${PREFIX}/runs/${runId}/${safe}-deliverable.csv`;
}

export async function putUrl(key: string): Promise<string | null> {
  if (!snapshotsEnabled()) return null;
  return getSignedUrl(
    s3(),
    new PutObjectCommand({ Bucket: BUCKET, Key: key, ContentType: 'text/csv' }),
    { expiresIn: PUT_TTL },
  );
}

export async function getUrl(key: string, filename: string): Promise<string | null> {
  if (!snapshotsEnabled()) return null;
  return getSignedUrl(
    s3(),
    new GetObjectCommand({
      Bucket: BUCKET,
      Key: key,
      // So the browser saves it under a name that means something,
      // rather than the key's last segment.
      ResponseContentDisposition:
        `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]+/g, '-')}"`,
    }),
    { expiresIn: GET_TTL },
  );
}

/**
 * How big the object is, or null if it is not there.
 *
 * This is the difference between "the browser said it uploaded" and
 * "there is a file". A PUT can return 200 to the browser and still
 * leave nothing we can find later — wrong key, wrong bucket, a retry
 * that went somewhere else. A row is only marked saved once this says
 * yes, so History never offers a download that does not exist.
 */
export async function headSize(key: string): Promise<number | null> {
  if (!snapshotsEnabled()) return null;
  try {
    const r = await s3().send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return typeof r.ContentLength === 'number' ? r.ContentLength : 0;
  } catch {
    return null;        // NotFound, or no permission to look
  }
}

/** Remove the object. Missing is success: the end state is the same. */
export async function remove(key: string): Promise<boolean> {
  if (!snapshotsEnabled()) return false;
  try {
    await s3().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
    return true;
  } catch {
    return false;
  }
}
