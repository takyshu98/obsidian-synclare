/** R2オブジェクトキー命名規則（SPEC.md 4章）: vault_id/file_id/version_id */
export function buildR2Key(vaultId: string, fileId: string, versionId: string): string {
  return `${vaultId}/${fileId}/${versionId}`;
}

export async function putFileObject(
  bucket: R2Bucket,
  key: string,
  body: ArrayBuffer,
): Promise<void> {
  await bucket.put(key, body);
}

export async function getFileObject(bucket: R2Bucket, key: string): Promise<R2ObjectBody | null> {
  return bucket.get(key);
}

export async function deleteFileObject(bucket: R2Bucket, key: string): Promise<void> {
  await bucket.delete(key);
}
