const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

const dayMonthFormat = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
});

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDateTime(value: string | null | undefined, empty = "never"): string {
  if (!value) return empty;
  const date = parseDate(value);
  return date ? dateTimeFormat.format(date) : value;
}

export function formatRelativeTime(value: string | null | undefined, empty = "never"): string {
  if (!value) return empty;
  const date = parseDate(value);
  if (!date) return value;
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return formatDateTime(value, empty);
}

export function formatClock(value: string | null | undefined): string {
  const date = parseDate(value);
  if (!date) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return timeFormat.format(date);
  if (date.getFullYear() === now.getFullYear()) {
    return `${dayMonthFormat.format(date)}, ${timeFormat.format(date)}`;
  }
  return formatDateTime(value, "");
}
