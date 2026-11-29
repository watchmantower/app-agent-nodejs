import * as http from "http";
import * as https from "https";
import { IncomingMessage } from "http";

export type IngestResult = {
  /** HTTP status of the ingest response, or null when no response arrived. */
  status: number | null;
  /** Why no response arrived: "timeout", "network", or "invalid_endpoint". */
  error?: "timeout" | "network" | "invalid_endpoint";
};

/**
 * Posts one payload to the ingest endpoint. Never rejects and never throws:
 * the host application must not be affected by telemetry delivery.
 */
export async function sendIngest(
  endpoint: string,
  token: string,
  payload: unknown,
  timeoutMs = 2000,
  userAgent = "app-agent-nodejs"
): Promise<IngestResult> {
  return new Promise((resolve) => {
    try {
      const url = new URL(endpoint);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        resolve({ status: null, error: "invalid_endpoint" });
        return;
      }

      const data = Buffer.from(JSON.stringify(payload));
      const transport = url.protocol === "http:" ? http : https;
      const port = url.port || (url.protocol === "http:" ? 80 : 443);

      const req = transport.request(
        {
          method: "POST",
          hostname: url.hostname,
          port,
          path: `${url.pathname}${url.search}`,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": data.length,
            "Authorization": `Bearer ${token}`,
            "User-Agent": userAgent,
          },
          timeout: timeoutMs,
        },
        (res: IncomingMessage) => {
          // Do not keep the host app waiting for the body regardless of the status.
          res.resume();
          resolve({ status: res.statusCode ?? null });
        }
      );

      req.on("timeout", () => {
        req.destroy();
        resolve({ status: null, error: "timeout" });
      });
      req.on("error", () => resolve({ status: null, error: "network" }));

      req.write(data);
      req.end();
    } catch {
      resolve({ status: null, error: "invalid_endpoint" });
    }
  });
}
