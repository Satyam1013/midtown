import { badRequest } from './errors';

/** Check-in and check-out date and time as staff confirmed them. Information only: they never move money or nights. */
export interface Stamps {
  checkInDate: string | null;
  checkInTime: string | null;
  checkOutDate: string | null;
  checkOutTime: string | null;
}

export const STAMP_FIELDS = ['checkInDate', 'checkInTime', 'checkOutDate', 'checkOutTime'] as const;

/** 400 when check-out comes before check-in. Times are compared only when both dates are the same and both times are set. */
export function assertStampOrder(s: Partial<Stamps>) {
  if (!s.checkInDate || !s.checkOutDate) return;
  const early =
    s.checkOutDate < s.checkInDate ||
    (s.checkOutDate === s.checkInDate && !!s.checkInTime && !!s.checkOutTime && s.checkOutTime < s.checkInTime);
  if (early) throw badRequest('CHECKOUT_BEFORE_CHECKIN', 'Check-out cannot be earlier than check-in');
}

/** The four stamps of an entry, null when not set. */
export const entryStamps = (e: Partial<Record<(typeof STAMP_FIELDS)[number], string | null>>): Stamps => ({
  checkInDate: e.checkInDate ?? null,
  checkInTime: e.checkInTime ?? null,
  checkOutDate: e.checkOutDate ?? null,
  checkOutTime: e.checkOutTime ?? null,
});
