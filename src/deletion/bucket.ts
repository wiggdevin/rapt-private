/**
 * One thing that is stored in a bucket. `id` is the version id or the upload id: a key alone does not name one version
 * or one upload.
 */
export type StoredMedia =
  | { kind: "object"; key: string }
  | { kind: "version" | "delete_marker" | "multipart_upload"; key: string; id: string };

/** What a deletion needs from every bucket that can hold media of an order. */
export interface SweepableBucket {
  /**
   * Everything under the prefix that this bucket still stores: objects, multipart uploads that were started and not
   * finished, and, if the bucket keeps versions, every version and every delete marker.
   *
   * Read every page of unfinished multipart uploads before starting the object or version listing.
   * It ends without an error only when every page of every kind was read. A page that fails, or a kind that the provider
   * cannot list, is an error and never an empty list.
   */
  listMedia(prefix: string): AsyncIterable<StoredMedia>;
  /**
   * For good, not behind a delete marker. Removing what is already gone is no error. One item that cannot be removed does
   * not keep the others: all of them are tried, and then it throws.
   */
  removeMedia(media: readonly StoredMedia[]): Promise<void>;
}

export type CopyObjectResult = { copied: true } | { copied: false; reason: "source_changed" | "source_missing" };

/** The bucket that uploads arrive in and that finished files are kept in. */
export interface MediaBucket extends SweepableBucket {
  /** Copies only if the source still has this ETag, checked by storage itself (`x-amz-copy-source-if-match`). */
  copyObject(sourceKey: string, targetKey: string, condition: { sourceEtag: string }): Promise<CopyObjectResult>;
}
