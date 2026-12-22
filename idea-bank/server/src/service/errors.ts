export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}
export const notFound = () => new AppError(404, 'not_found', 'Not found');
export const conflict = (code: string, message: string, details?: unknown) => new AppError(409, code, message, details);
export const invalid = (message: string, details?: unknown) => new AppError(422, 'invalid', message, details);

// Translate database errors. Access failures become opaque 404s so a caller cannot tell
// "exists but not yours" from "does not exist".
export function fromDb(e: unknown): AppError {
  if (e instanceof AppError) return e;
  const err = e as { code?: string; message?: string };
  const msg = err.message ?? '';
  if (err.code === 'P0001' && msg.startsWith('not_ready:')) return conflict('not_ready', msg.slice(10).trim());
  if (err.code === 'P0001' && msg.startsWith('evidence_rejected:')) return invalid(msg.slice(18).trim());
  if (err.code === '42501') return notFound();                         // RLS / privilege
  if (err.code === '23503') return invalid('A referenced record does not exist in this client');
  if (err.code === '23505') return conflict('duplicate', 'That record already exists');
  if (err.code === '23514') return invalid('A value is out of range or not allowed');
  if (err.code === '22P02' || err.code === '22007' || err.code === '22008') return invalid('A value has the wrong format');
  return new AppError(500, 'internal', 'Something went wrong');
}
