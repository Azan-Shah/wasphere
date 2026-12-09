import { HttpException, NotFoundException, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';

const INLINE_MEDIA = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'video/mp4', 'video/webm', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav',
  'audio/webm', 'audio/aac', 'audio/x-wav',
]);

function readRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end
    ? { start, end } : null;
}

export function inboxAttachment(
  response: Response,
  dataUri: string,
  filename: unknown,
  rangeHeader?: string,
): StreamableFile {
  const match = /^data:([^,]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUri);
  if (!match) throw new NotFoundException('Attachment not found');
  const buffer = Buffer.from(match[2], 'base64');
  const mime = match[1].split(';')[0].toLowerCase();
  const inline = INLINE_MEDIA.has(mime);
  const safeName = typeof filename === 'string'
    ? filename.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 160) : '';
  response.set({
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  let data = buffer;
  if (rangeHeader) {
    const range = readRange(rangeHeader, buffer.byteLength);
    if (!range) {
      response.setHeader('Content-Range', `bytes */${buffer.byteLength}`);
      throw new HttpException('Range not satisfiable', 416);
    }
    response.status(206);
    response.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${buffer.byteLength}`);
    data = buffer.subarray(range.start, range.end + 1);
  }

  return new StreamableFile(data, {
    type: inline ? mime : 'application/octet-stream',
    disposition: inline ? 'inline' : `attachment; filename="${safeName || 'attachment'}"`,
    length: data.length,
  });
}
