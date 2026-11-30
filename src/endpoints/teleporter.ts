/**
 * Teleporter endpoints.
 */

import type { PiholeError } from "../errors.js";
import type { RequestClient } from "../authenticated-http.js";
import type { Result } from "../result.js";
import type {
  TeleporterExport,
  TeleporterImportOptions,
} from "../types/index.js";

/**
 * Teleporter endpoint methods.
 */
export class TeleporterEndpoints {
  constructor(
    private http: RequestClient,
    private getAuthHeaders: () => Record<string, string> | undefined,
  ) {}

  /**
   * Export Pi-hole configuration (teleporter backup).
   * Returns the backup as binary data.
   */
  async export(): Promise<Result<TeleporterExport, PiholeError>> {
    return this.http.requestRaw(
      { method: "GET", path: "/api/teleporter" },
      async (response) => {
        const data = await response.arrayBuffer();
        const contentDisposition = response.headers.get("Content-Disposition");
        const filename =
          contentDisposition?.match(/filename="?([^"]+)"?/)?.[1] ??
          `pihole-teleporter-${Date.now()}.tar.gz`;
        return { data, filename };
      },
      this.getAuthHeaders(),
    );
  }

  /**
   * Import Pi-hole configuration (teleporter restore).
   * @param data Backup data as ArrayBuffer
   * @param options Import options
   */
  async import(
    data: ArrayBuffer,
    options?: TeleporterImportOptions,
  ): Promise<Result<void, PiholeError>> {
    const formData = new FormData();
    formData.append("file", new Blob([data]), "backup.tar.gz");
    if (options?.overwrite) {
      formData.append("overwrite", "true");
    }

    // No Content-Type header: fetch sets it with the multipart boundary
    return this.http.requestRaw(
      { method: "POST", path: "/api/teleporter", body: formData },
      async () => undefined,
      this.getAuthHeaders(),
    );
  }
}
