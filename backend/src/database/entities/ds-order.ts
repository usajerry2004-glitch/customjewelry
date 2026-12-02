// Kira DS (dropship) orders all need an IGI certificate. They're the orders
// placed under the "Kira DS Orders" store / ds.orders@kirajewels.one, whether
// they came in through the website API, a web order, or were entered by staff.
// The factory has to know this, so every DS order carries DS_ORDER_NOTE at the
// top of its order note (customerNotes — prints on the factory order PDF) and
// is flagged on the factory email and the order detail page.

export const DS_ORDER_LABEL = 'IGI Needed';
export const DS_ORDER_NOTE = 'IGI NEEDED';
export const DS_ORDER_EMAIL = 'ds.orders@kirajewels.one';
// Earlier wording of the note line — swapped for DS_ORDER_NOTE when found.
const OLD_DS_ORDER_NOTE = 'DS ORDER - IGI NEEDED';

type DsFields = { storeName?: string | null; customerEmail?: string | null };

export function isDsOrder(o: DsFields): boolean {
  return (o.customerEmail || '').trim().toLowerCase() === DS_ORDER_EMAIL
    || /\bkira\s*ds\b/i.test(o.storeName || '');
}

// SQL version of isDsOrder() for query builders — bind :dsEmail to DS_ORDER_EMAIL.
// The alias goes into raw SQL as-is: pass a reserved word like order quoted ('"order"').
export const DS_ORDER_SQL = (alias: string) =>
  `(COALESCE(LOWER(TRIM(${alias}."customerEmail")), '') = :dsEmail OR COALESCE(${alias}."storeName", '') ~* '\\mkira\\s*ds\\M')`;

// Returns the order note with the IGI line added at the top (or the old
// wording replaced), or null when it's not a DS order or nothing changes.
export function withDsNote(o: DsFields & { customerNotes?: string | null }): string | null {
  if (!isDsOrder(o)) return null;
  const notes = o.customerNotes || '';
  if (notes.includes(OLD_DS_ORDER_NOTE)) return notes.split(OLD_DS_ORDER_NOTE).join(DS_ORDER_NOTE);
  if (notes.toUpperCase().includes(DS_ORDER_NOTE)) return null;
  return notes ? `${DS_ORDER_NOTE}\n${notes}` : DS_ORDER_NOTE;
}
