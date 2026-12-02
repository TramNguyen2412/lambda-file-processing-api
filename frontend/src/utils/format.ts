export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 60) return 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

export function suggestMonitorName(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.hostname ? `${u.hostname} Health` : '';
  } catch {
    return '';
  }
}

const WEEKDAY_LABELS = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];

export function buildCronExpression(
  freq: 'daily' | 'weekly' | 'monthly',
  dayOfWeek: number,
  dayOfMonth: number,
  timeHHmm: string,
): string {
  const [hStr, mStr] = timeHHmm.split(':');
  const hour = Math.min(23, Math.max(0, Number(hStr) || 0));
  const minute = Math.min(59, Math.max(0, Number(mStr) || 0));
  if (freq === 'daily') return `${minute} ${hour} * * *`;
  if (freq === 'weekly') return `${minute} ${hour} * * ${dayOfWeek}`;
  return `${minute} ${hour} ${Math.min(28, Math.max(1, dayOfMonth))} * *`;
}

export function describeSchedule(
  freq: 'daily' | 'weekly' | 'monthly',
  dayOfWeek: number,
  dayOfMonth: number,
  timeHHmm: string,
): string {
  if (freq === 'daily') return `Mỗi ngày lúc ${timeHHmm}`;
  if (freq === 'weekly') return `Mỗi ${WEEKDAY_LABELS[dayOfWeek] || 'Thứ Hai'} lúc ${timeHHmm}`;
  return `Ngày ${dayOfMonth} hàng tháng lúc ${timeHHmm}`;
}
