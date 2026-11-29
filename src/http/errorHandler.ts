import type { ErrorRequestHandler, Request } from "express";
import { ErrorCollector } from "../collector/errorCollector";
import { ErrorHandlerOptions, ScannerTrafficOptions } from "../types";
import { normalizeRoute } from "./express";
import { classifyScannerTraffic } from "./scannerTraffic";

const DEFAULT_MAX_ERRORS = 100;
const DEFAULT_MAX_MESSAGE_LENGTH = 500;
const DEFAULT_MAX_STACK_LENGTH = 4000;

function truncate(value: unknown, maxLength: number) {
  if (typeof value !== "string") return "";
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function getStatus(err: any, resStatusCode: number) {
  const status = Number(err?.status || err?.statusCode || resStatusCode || 500);
  if (!Number.isInteger(status) || status < 400 || status > 599) return 500;
  return status;
}

function getErrorName(err: any) {
  return truncate(err?.name || "Error", 120) || "Error";
}

// Error messages often carry user data: Mongo duplicate-key errors quote the
// value, validation errors echo input, upstream errors include URLs with tokens.
// Mask the usual suspects before anything leaves the process.
const MESSAGE_SCRUBBERS: Array<[RegExp, string]> = [
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi, "$1<credentials>@"],
  [/[^\s@"'<>(){}[\],;:]+@[^\s@"'<>(){}[\],;:]+\.[A-Za-z]{2,}/g, "<email>"],
  [/\b(?:Bearer|Basic)\s+[^\s"']+/gi, "<credentials>"],
  [/\?[^\s"'#]+/g, "?<query>"],
  [/\b[0-9a-f]{16,}\b/gi, "<id>"],
  // Long opaque strings that contain a digit (API keys, session ids), not long words.
  [/\b(?=[A-Za-z0-9_\-+=]*\d)[A-Za-z0-9_\-+=]{32,}/g, "<token>"],
  [/\d{6,}/g, "<number>"],
];

export function scrubMessage(message: string): string {
  return MESSAGE_SCRUBBERS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), message);
}

function getErrorMessage(err: any, maxLength: number) {
  const raw = typeof err?.message === "string" && err.message ? err.message : "Unhandled error";
  // Truncate before and after scrubbing: bounded regex input, bounded output.
  return truncate(scrubMessage(truncate(raw, maxLength * 2)), maxLength) || "Unhandled error";
}

export function createErrorHandler(
  collector: ErrorCollector,
  opts?: ErrorHandlerOptions & {
    maxRouteLength?: number;
    scannerTraffic?: ScannerTrafficOptions;
  }
): ErrorRequestHandler {
  const captureStack = opts?.captureStack ?? false;
  const captureClientErrors = opts?.captureClientErrors ?? false;
  const maxErrors = opts?.maxErrors ?? DEFAULT_MAX_ERRORS;
  const maxMessageLength = opts?.maxErrorMessageLength ?? DEFAULT_MAX_MESSAGE_LENGTH;
  const maxStackLength = opts?.maxErrorStackLength ?? DEFAULT_MAX_STACK_LENGTH;
  const maxRouteLength = opts?.maxRouteLength ?? 160;

  return function appAgentErrorHandler(err, req: Request, res, next) {
    try {
      const status = getStatus(err, res.statusCode);
      if (!captureClientErrors && status < 500) {
        next(err);
        return;
      }
      if (classifyScannerTraffic(req, opts?.scannerTraffic)) {
        next(err);
        return;
      }

      collector.record(
        {
          method: req.method,
          route: normalizeRoute(req, maxRouteLength),
          status,
          name: getErrorName(err),
          message: getErrorMessage(err, maxMessageLength),
          stack: captureStack ? truncate(err?.stack, maxStackLength) : null,
        },
        maxErrors
      );
    } catch {
      // The agent must never affect the host app.
    }

    next(err);
  };
}
