import { newerAccountBookmark } from "@openbot/contracts/account-bookmark";
import { withD1ReplicaReads, withD1ReplicaReadsOn } from "./d1-request-session";

export class HostListReads {
  #bookmark: D1SessionBookmark | null = null;
  #primary = true;
  #changes = 0;

  changed(): void {
    this.#changes += 1;
    this.#primary = true;
  }

  async read<T>(
    main: D1Database,
    mainBookmark: D1SessionBookmark | null,
    host: D1Database | undefined,
    handle: () => Promise<T>,
  ): Promise<{ readonly value: T; readonly bookmark: D1SessionBookmark | null }> {
    if (!host) return withD1ReplicaReads(main, mainBookmark, handle);
    const changes = this.#changes;
    const primary = this.#primary;
    const { value, bookmarks } = await withD1ReplicaReadsOn(
      [
        { source: main, bookmark: mainBookmark, unbookmarked: "first-unconstrained" },
        {
          source: host,
          bookmark: primary ? null : this.#bookmark,
          unbookmarked: primary ? "first-primary" : "first-unconstrained",
        },
      ],
      handle,
    );
    const hostBookmark = bookmarks[1] ?? null;
    this.#bookmark = newerAccountBookmark(this.#bookmark, hostBookmark);
    if (hostBookmark !== null && changes === this.#changes) this.#primary = false;
    return { value, bookmark: bookmarks[0] ?? null };
  }
}
