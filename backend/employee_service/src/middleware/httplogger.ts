import { Request, Response, NextFunction } from 'express';
import { logger } from '../config/logger';

const SENSITIVE_RESPONSE_FIELDS = new Set([
  'password',
  'password_hash',
  'passwordhash',
  'newpassword',
  'currentpassword',
  'otp',
  'token',
  'accesstoken',
  'refreshtoken',
]);

/**
 * Produces a log-safe copy of response data without changing the response sent
 * to the client. Recursion is required because login payloads nest user data.
 */
const redactResponse = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(redactResponse);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, nestedValue]) => [
      key,
      SENSITIVE_RESPONSE_FIELDS.has(key.toLowerCase()) ? '********' : redactResponse(nestedValue),
    ]),
  );
};

/**
 * Enhanced HTTP request/response logger middleware.
 * Logs incoming requests with their bodies (masked) and outgoing responses.
 */
export const httpLogger = (req: Request, res: Response, next: NextFunction): void => {
  const start = Date.now();

  // Mask sensitive information
  const maskedBody = { ...req.body };
  const sensitiveFields = ['password', 'otp', 'token', 'newPassword', 'currentPassword'];
  sensitiveFields.forEach((field) => {
    if (maskedBody[field]) maskedBody[field] = '********';
  });

  // Log incoming request
  logger.info(`→ [REQUEST] ${req.method} ${req.originalUrl}`, {
    method: req.method,
    url: req.originalUrl,
    ip: req.ip,
    body: Object.keys(maskedBody).length > 0 ? maskedBody : undefined,
    query: Object.keys(req.query).length > 0 ? req.query : undefined,
  });

  // Capture response body
  const oldSend = res.send;
  let responseBody: unknown;

  res.send = function (body: unknown): Response {
    responseBody = body;
    return oldSend.call(res, body);
  } as typeof res.send;

  // Intercept response finish
  res.on('finish', () => {
    const duration = Date.now() - start;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';

    let parsedResponseBody;
    try {
      parsedResponseBody =
        typeof responseBody === 'string' ? JSON.parse(responseBody) : responseBody;
    } catch {
      parsedResponseBody = responseBody;
    }

    logger[level](
      `← [RESPONSE] ${req.method} ${req.originalUrl} ${res.statusCode} (${duration}ms)`,
      {
        method: req.method,
        url: req.originalUrl,
        statusCode: res.statusCode,
        duration: `${duration}ms`,
        response: redactResponse(parsedResponseBody),
      },
    );
  });

  next();
};
