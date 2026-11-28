/** Timecode helpers shared by the trimmer and the tests. */

export function parseTimecode(value) {
  const raw = String(value ?? '').trim().replace(',', '.');
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return Number(raw);
  const parts = raw.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  if (parts.some((part) => part === '' || Number.isNaN(Number(part)))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0)) return null;
  if (nums.length === 2) return nums[0] * 60 + nums[1];
  return nums[0] * 3600 + nums[1] * 60 + nums[2];
}

export function formatTimecode(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const body = `${mins}:${secs.toFixed(2).padStart(5, '0')}`;
  return hours > 0 ? `${hours}:${body.padStart(8, '0')}` : body;
}
