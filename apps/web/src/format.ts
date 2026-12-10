const vnd = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 });

/** 1234567 -> "1.234.567 ₫" (VND nguyên, dấu chấm phân tách nghìn). */
export function formatVnd(amount: number): string {
  return `${vnd.format(Math.round(amount))} ₫`;
}
export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60); const m = minutes % 60;
  if (h === 0) return `${m} phút`;
  return m === 0 ? `${h} giờ` : `${h} giờ ${m} phút`;
}
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false });
}
export function formatDateVi(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("vi-VN", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });
}
export function formatDateTimeVi(iso: string): string {
  return `${formatTime(iso)} · ${formatDateVi(iso)}`;
}
/** Số ngày chênh lệch lịch giữa hai mốc ISO (để hiện "+1 ngày"). */
export function dayOffset(fromIso: string, toIso: string): number {
  const a = new Date(fromIso); const b = new Date(toIso);
  const da = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  const db = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
  return Math.round((db - da) / 86_400_000);
}
/** yyyy-mm-dd theo giờ địa phương, cộng thêm số ngày. */
export function dateInputValue(offsetDays = 0, base = new Date()): string {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offsetDays);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}
export const PASSENGER_LABEL: Record<string, string> = {
  ADT: "Người lớn", CHD: "Trẻ em", INF: "Em bé",
};
