import { createHash } from "node:crypto";
import type { CopyObjectResult, MediaBucket, StoredMedia } from "./bucket.js";

/** `bytes` is null for a delete marker. The last one of a key is what a reader gets. */
interface Version {
  id: string;
  bytes: string | null;
}

/** Stands in for a bucket in tests. With `keepsVersions` it behaves as B2 does by default, without it as R2 does. */
export class InMemoryMediaBucket implements MediaBucket {
  private readonly versions = new Map<string, Version[]>();
  private readonly uploads = new Map<string, string>();
  private lastId = 0;

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly options: { keepsVersions?: boolean } = {},
  ) {}

  async putObject(key: string, bytes: string, grantExpiresAtMs?: number): Promise<{ etag: string }> {
    if (grantExpiresAtMs !== undefined && this.now().getTime() >= grantExpiresAtMs) {
      throw new Error("The upload grant has expired");
    }
    this.write(key, bytes);
    return { etag: etagOf(bytes) };
  }

  /** What an ordinary delete does: where versions are kept, the bytes stay behind a marker. */
  async deleteObject(key: string): Promise<void> {
    if (this.options.keepsVersions) this.write(key, null);
    else this.versions.delete(key);
  }

  startMultipartUpload(key: string): void {
    this.uploads.set(this.nextId(), key);
  }

  async headObject(key: string): Promise<{ etag: string } | null> {
    const bytes = this.read(key);
    return bytes === null ? null : { etag: etagOf(bytes) };
  }

  async copyObject(
    sourceKey: string,
    targetKey: string,
    { sourceEtag }: { sourceEtag: string },
  ): Promise<CopyObjectResult> {
    const bytes = this.read(sourceKey);
    if (bytes === null) return { copied: false, reason: "source_missing" };
    if (etagOf(bytes) !== sourceEtag) return { copied: false, reason: "source_changed" };
    this.write(targetKey, bytes);
    return { copied: true };
  }

  async *listMedia(prefix: string): AsyncIterable<StoredMedia> {
    for (const [id, key] of [...this.uploads]) {
      if (key.startsWith(prefix)) yield { kind: "multipart_upload", key, id };
    }
    for (const [key, versions] of [...this.versions]) {
      if (!key.startsWith(prefix)) continue;
      if (!this.options.keepsVersions) yield { kind: "object", key };
      else for (const { id, bytes } of [...versions]) yield { kind: bytes === null ? "delete_marker" : "version", key, id };
    }
  }

  async removeMedia(media: readonly StoredMedia[]): Promise<void> {
    for (const item of media) this.remove(item);
  }

  /** Every key that something is stored under, for assertions. */
  async keys(prefix = ""): Promise<string[]> {
    const keys = new Set<string>();
    for await (const { key } of this.listMedia(prefix)) keys.add(key);
    return [...keys].sort();
  }

  private remove(media: StoredMedia): void {
    if (media.kind === "multipart_upload") {
      this.uploads.delete(media.id);
      return;
    }
    // An "object" is only listed where no versions are kept.
    const left = (this.versions.get(media.key) ?? []).filter(({ id }) => media.kind !== "object" && id !== media.id);
    if (left.length > 0) this.versions.set(media.key, left);
    else this.versions.delete(media.key);
  }

  private read(key: string): string | null {
    return this.versions.get(key)?.at(-1)?.bytes ?? null;
  }

  private write(key: string, bytes: string | null): void {
    const version = { id: this.nextId(), bytes };
    this.versions.set(key, this.options.keepsVersions ? [...(this.versions.get(key) ?? []), version] : [version]);
  }

  private nextId(): string {
    return `id-${++this.lastId}`;
  }
}

function etagOf(bytes: string): string {
  return `"${createHash("sha256").update(bytes).digest("hex")}"`;
}
