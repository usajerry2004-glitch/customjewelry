import { Injectable, OnModuleInit, NotFoundException, ForbiddenException, BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron } from '@nestjs/schedule';
import { Repository, In, Between, Not, IsNull, LessThanOrEqual, SelectQueryBuilder } from 'typeorm';
import { randomBytes, createHmac } from 'crypto';
import * as Sentry from '@sentry/node';
import * as ExcelJS from 'exceljs';
import { Order, OrderStatus, StoneStatus, Factory } from '../../database/entities/order.entity';
import { CatalogService } from '../catalog/catalog.service';
import { CatalogItemKind } from '../../database/entities/catalog-item.entity';
import { User, UserRole } from '../../database/entities/user.entity';
import { Notification, NotificationType } from '../../database/entities/notification.entity';
import { CadFile, CadFileStatus } from '../../database/entities/cad-file.entity';
import { OrderEvent } from '../../database/entities/order-event.entity';
import { OrderMessage } from '../../database/entities/order-message.entity';
import { Sku } from '../../database/entities/sku.entity';
import { Company } from '../../database/entities/company.entity';
import { CustomerCode } from '../../database/entities/customer-code.entity';
import { EmailService } from '../email/email.service';
import { OrderFilterDto } from './dto/order-filter.dto';
import { SkuService } from '../sku/sku.service';
import { withPlatingNote } from '../../database/entities/plating-note';
import { DS_ORDER_EMAIL, DS_ORDER_SQL, isDsOrder, withDsNote } from '../../database/entities/ds-order';
import { STANDING_FACTORY_RECIPIENTS } from './factory-notification-recipients';
import { formatMoney } from '../../common/format-money.util';
import { buildFactoryOrderPdf } from './factory-order-pdf.util';
import { businessDaysElapsed } from '../../common/business-days.util';
import { RightClickService, RightClickCustomerOrder } from './rightclick.service';
import { buildRightClickInvoicePdf, SHIP_VIA_OPTIONS, TERMS_OPTIONS, InvoiceCharges, parseMoney } from './rightclick-invoice-pdf.util';
import { SpacesService } from '../spaces/spaces.service';

export { OrderFilterDto };

const CAD_STATUSES = [OrderStatus.NEW, OrderStatus.CAD_IN_PROGRESS];

// 'Mounting Only' orders have no gemstone to set — Assign Supplier and the
// VPO_ISSUED -> MANUFACTURED transition only require a Factory for these,
// since there's no stone to source and no Stone Manager work involved.
function needsStoneSupplier(order: { mountingOption?: string | null }): boolean {
  return order.mountingOption !== 'Mounting Only';
}

interface OrdersUser {
  id: string; email: string; role: string;
  companyId?: string | null; assignedFactory?: string | null; assignedSupplySource?: string | null;
}

// Caps for buildFactoryOrderPdfAttachment: an unresponsive file host must
// degrade the factory-assigned email (fewer/no attachments) rather than
// block it forever — the per-file cap bounds one slow fetch, the overall cap
// bounds the whole step in case there are many files.
const CAD_FILE_FETCH_TIMEOUT_MS = 15_000;
const FACTORY_ATTACHMENT_BUILD_TIMEOUT_MS = 45_000;
const TIMED_OUT = Symbol('TIMED_OUT');

// Races a promise against a hard deadline. The loser keeps running in the
// background — nothing here cancels it — but the caller stops waiting for
// it, which is what actually matters for an un-awaited, fire-and-forget
// notification chain that must never hang indefinitely.
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return Promise.race([
    promise,
    new Promise<typeof TIMED_OUT>(resolve => setTimeout(() => resolve(TIMED_OUT), ms)),
  ]);
}

// Product spec fields — editable via PUT /orders/:id, Admin/Authorizer only
const EDITABLE_SPEC_KEYS = ['metalType', 'metalColor', 'size', 'quantity', 'stamping', 'diamondType', 'diamondQuality', 'centerStoneShape', 'approximateCaratWeight', 'certificateNumbers'];

// Customer detail fields — editable via PUT /orders/:id, Admin only
const EDITABLE_CUSTOMER_KEYS = ['storeName', 'customerFullName', 'customerEmail', 'phoneNumber', 'customerNotes'];

// Admin-only fields editable via PUT /orders/:id outside the status-change flow
const ADMIN_ONLY_KEYS = ['supplySource', 'assignedFactory', 'quoteOptions', 'isPriorityCustomer', 'viewerEmbedUrl'];

// The only fields a FACTORY_MANAGER may set via PUT /orders/:id (the Shipping
// card on the order detail page) — that endpoint otherwise accepts any Partial<Order>
// field for its normally-allowed roles (Admin/Sales Rep/Authorizer), so a
// Factory Manager's access is capped to this allowlist rather than opened to
// the whole endpoint.
const FACTORY_MANAGER_EDITABLE_KEYS = ['trackingNumber', 'shippedDate', 'shipMethod', 'qcDone', 'factoryCommittedDate'];

// Fixed reason list for the customer-facing "Close Project" modal — see
// OrdersService.closeProjectByCustomer. Not stored as a DB enum since this
// is presentation copy the business may want to tweak; validated against
// this exact list in the controller DTO (@IsIn) rather than left freeform.
export const CLOSURE_REASON_OPTIONS = [
  'Quote exceeds target price point',
  'Style does not align with retail assortment',
  'End customer canceled the order',
  'Project put on hold indefinitely',
] as const;

// closureReason value stamped by the 30-day auto-archive job (see
// checkAutoArchiveEligibleOrders) — deliberately outside CLOSURE_REASON_OPTIONS
// so it's never offered as a pickable reason in the Close Project modal, and
// so reactivateAutoArchivedProject can tell "the system archived this because
// it went stale" apart from "the customer deliberately closed it" (the latter
// stays Admin/Authorizer-only to reactivate — see reactivateClosedProject).
export const AUTO_ARCHIVE_REASON = 'Automatically archived — 30 days without approval';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

// Human-readable labels for the CSV export — mirrors STATUS_CONFIG/
// SUPPLY_SOURCE_CONFIG/FACTORY_CONFIG in frontend/src/utils/types.ts, since
// the export should read the way the order detail page reads.
const CSV_STATUS_LABELS: Record<string, string> = {
  NEW: 'New', CAD_IN_PROGRESS: 'CAD In Progress', VPO_ISSUED: 'VPO Issued', MANUFACTURED: 'Manufactured',
  SHIPPED: 'Shipped', REPAIR: 'Repair', COMPLETED: 'Completed', CANCELLED: 'Cancelled',
};
const CSV_SUPPLY_SOURCE_LABELS: Record<string, string> = {
  STONE_CREATIONS: 'Creations', KIRA: 'Kira', KIRA_JEWELS_USA: 'Kira Jewels Usa',
};
const CSV_FACTORY_LABELS: Record<string, string> = {
  KAMA_JEWELRY: 'Kama Jewelry', CREATIONS: 'Creations', UNIQUE_DESIGNS: 'Unique Designs', JEWEL_ONE: 'Jewel One',
};

// "Pending CAD" sub-bucket of CAD_IN_PROGRESS — no CAD sent to the customer
// yet and no later sub-status. Shared by the Orders page filter, the CAD
// designer tab count and the Client Conversion report so they always agree.
// `col` renders a column reference for the calling query: QueryBuilder
// callers pass plain `order.prop` paths (TypeORM quotes the reserved
// "order" alias itself), raw SQL callers pass quoted identifiers.
const PENDING_CAD_SQL = (col: (name: 'sentToCustomer' | 'cadSubStatus') => string) =>
  `${col('sentToCustomer')} IS NOT TRUE AND (${col('cadSubStatus')} IS NULL OR ${col('cadSubStatus')} = 'PENDING')`;
const qbCol = (name: string) => `order.${name}`;

// Client Conversion report helpers — raw SQL fragments for an orders alias `a`.
// Display name of the client an order belongs to.
const CLIENT_NAME_SQL = (a: string) =>
  `COALESCE(NULLIF(TRIM(${a}."storeName"), ''), NULLIF(TRIM(${a}."customerFullName"), ''), 'Unknown')`;
// Grouping key: lower-cased, non-breaking spaces folded, . , ' removed,
// whitespace collapsed, trailing LLC/Inc/Ltd/… stripped — so "Vow and Vine"
// and "Vow And Vine LLC" group together. Uses POSIX [[:space:]] rather than
// \s: backslash escapes depend on the server's standard_conforming_strings,
// and "Vow And Vine LLC" failed to merge in production with the \s version.
const CLIENT_KEY_SQL = (a: string) =>
  `TRIM(regexp_replace(regexp_replace(regexp_replace(translate(lower(${CLIENT_NAME_SQL(a)}), chr(160), ' '), '[.,'']', '', 'g'), '[[:space:]]+', ' ', 'g'), '( (llc|inc|incorporated|ltd|limited|co|corp|corporation|gmbh|bv|pty))+$', ''))`;
// When the customer approved the order's design: the first CAD approval,
// falling back to vpoIssuedAt (set when a VPO is issued, including the
// auto-issue on approval) for older orders whose CAD rows predate approvedAt.
const APPROVED_AT_SQL = (a: string) =>
  `COALESCE((SELECT MIN(cf."approvedAt") FROM cad_files cf WHERE cf."orderId" = ${a}.id::text AND cf."approvedAt" IS NOT NULL), ${a}."vpoIssuedAt")`;

// When the order counted as Completed in the report (reached VPO Issued):
// vpoIssuedAt, else the first CAD approval (VPO is auto-issued on approval)
// for older orders that predate vpoIssuedAt.
const COMPLETED_AT_SQL = (a: string) =>
  `COALESCE(${a}."vpoIssuedAt", (SELECT MIN(cf."approvedAt") FROM cad_files cf WHERE cf."orderId" = ${a}.id::text AND cf."approvedAt" IS NOT NULL))`;
// When the CAD now awaiting approval was sent: awaitingApprovalSince (set on
// send, not reset by reminder emails), else the latest design upload for
// orders sent before that column existed.
const AWAITING_SINCE_SQL = (a: string) =>
  `COALESCE(${a}."awaitingApprovalSince", (SELECT MAX(cf."createdAt") FROM cad_files cf WHERE cf."orderId" = ${a}.id::text AND (cf."designerNotes" IS NULL OR cf."designerNotes" NOT IN ('Reference image', 'Customer reference image'))))`;
// When the order was cancelled: the latest logged status change to
// CANCELLED, else updatedAt for orders cancelled before events were logged.
const CANCELLED_AT_SQL = (a: string) =>
  `COALESCE((SELECT MAX(ev."createdAt") FROM order_events ev WHERE ev."orderId" = ${a}.id::text AND ev.action = 'STATUS_CHANGE' AND ev."toStatus" = 'CANCELLED'), ${a}."updatedAt")`;

// When the first design CAD (not a reference image) was uploaded.
const FIRST_CAD_AT_SQL = (a: string) =>
  `(SELECT MIN(cf."createdAt") FROM cad_files cf WHERE cf."orderId" = ${a}.id::text AND (cf."designerNotes" IS NULL OR cf."designerNotes" NOT IN ('Reference image', 'Customer reference image')))`;
// Design versions, same rule as the report's CADs Created: one per order per day.
const CAD_VERSIONS_SQL = (a: string) =>
  `(SELECT COUNT(DISTINCT to_char(cf."createdAt", 'YYYY-MM-DD'))::int FROM cad_files cf WHERE cf."orderId" = ${a}.id::text AND (cf."designerNotes" IS NULL OR cf."designerNotes" NOT IN ('Reference image', 'Customer reference image')))`;
// First logged status change to SHIPPED — stands in for shippedDate, which
// is often left blank.
const SHIPPED_EVENT_AT_SQL = (a: string) =>
  `(SELECT MIN(ev."createdAt") FROM order_events ev WHERE ev."orderId" = ${a}.id::text AND ev.action = 'STATUS_CHANGE' AND ev."toStatus" = 'SHIPPED')`;

// ── Turnaround (Client Conversion report) ──────────────────────────────────
// Working days (Mon–Fri) between milestones, against Ruchi's targets: first
// CAD the day the order comes in, approved by the 2nd CAD, VPO the day of
// approval, sample shipped within 7 working days of approval (alarms at 7,
// 14 and 20). Vow and Vine is shown but never flagged — excluded from these
// targets until its backlog clears.
export type TurnaroundLevel = 'ok' | 'warn' | 'alert' | 'critical';
export interface TurnaroundMetric { days: number | null; open: boolean; noDate?: boolean; level: TurnaroundLevel }
export interface OrderTurnaround {
  excluded: boolean;
  firstCad: TurnaroundMetric | null;
  cadVersions: { count: number; level: TurnaroundLevel } | null;
  approvalToVpo: TurnaroundMetric | null;
  approvalToShip: TurnaroundMetric | null;
}
export const SHIP_WARN_DAYS = 7;
export const SHIP_ALERT_DAYS = 14;
export const SHIP_CRITICAL_DAYS = 20;
const TURNAROUND_EXCLUDED_CLIENT_KEYS = ['vow and vine'];
const SHIPPED_STATUSES = ['SHIPPED', 'COMPLETED', 'REPAIR'];

// A DATE column comes back from pg as a local-midnight JS Date; anything
// else (timestamps, 'YYYY-MM-DD' strings) is parsed as-is.
function toDateValue(v: any): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`) : new Date(s);
}

function computeTurnaround(r: {
  status: string; createdAt: any; client_key: string; first_cad_at?: any; cad_versions?: any;
  approved_at?: any; vpoIssuedAt?: any; shippedDate?: any; shipped_event_at?: any;
}, now: Date): OrderTurnaround {
  const excluded = TURNAROUND_EXCLUDED_CLIENT_KEYS.includes(r.client_key);
  const cancelled = r.status === 'CANCELLED';
  const lvl = (l: TurnaroundLevel): TurnaroundLevel => (excluded ? 'ok' : l);
  const sameDayLevel = (d: number) => lvl(d <= 0 ? 'ok' : d === 1 ? 'warn' : 'alert');
  const shipLevel = (d: number) => lvl(d >= SHIP_CRITICAL_DAYS ? 'critical' : d >= SHIP_ALERT_DAYS ? 'alert' : d >= SHIP_WARN_DAYS ? 'warn' : 'ok');

  const placed = new Date(r.createdAt);
  const firstCadAt = toDateValue(r.first_cad_at);
  const approvedAt = toDateValue(r.approved_at);
  const vpoAt = toDateValue(r.vpoIssuedAt);
  const shippedAt = toDateValue(r.shippedDate) || toDateValue(r.shipped_event_at);

  let firstCad: TurnaroundMetric | null = null;
  if (firstCadAt) {
    const d = businessDaysElapsed(placed, firstCadAt);
    firstCad = { days: d, open: false, level: sameDayLevel(d) };
  } else if (!cancelled && (r.status === 'NEW' || r.status === 'CAD_IN_PROGRESS')) {
    const d = businessDaysElapsed(placed, now);
    firstCad = { days: d, open: true, level: sameDayLevel(d) };
  }

  const versions = Number(r.cad_versions) || 0;
  const cadVersions = versions ? { count: versions, level: lvl(versions > 2 ? 'alert' : 'ok') } : null;

  let approvalToVpo: TurnaroundMetric | null = null;
  if (approvedAt && vpoAt) {
    const d = businessDaysElapsed(approvedAt, vpoAt);
    approvalToVpo = { days: d, open: false, level: sameDayLevel(d) };
  } else if (approvedAt && !cancelled) {
    const d = businessDaysElapsed(approvedAt, now);
    approvalToVpo = { days: d, open: true, level: sameDayLevel(d) };
  }

  let approvalToShip: TurnaroundMetric | null = null;
  if (approvedAt) {
    if (shippedAt) {
      const d = businessDaysElapsed(approvedAt, shippedAt);
      approvalToShip = { days: d, open: false, level: shipLevel(d) };
    } else if (SHIPPED_STATUSES.includes(r.status)) {
      approvalToShip = { days: null, open: false, noDate: true, level: 'ok' };
    } else if (!cancelled) {
      const d = businessDaysElapsed(approvedAt, now);
      approvalToShip = { days: d, open: true, level: shipLevel(d) };
    }
  }

  return { excluded, firstCad, cadVersions, approvalToVpo, approvalToShip };
}

// The one stage bucket each order is counted in. CAD In Progress buckets
// mirror the Orders page CAD sub-filters in buildOrdersQuery.
const CONVERSION_STAGE_SQL = (a: string) => {
  const col = (n: string) => `${a}."${n}"`;
  const cip = `${a}.status = 'CAD_IN_PROGRESS'`;
  return `CASE
    WHEN ${a}.status IN ('VPO_ISSUED', 'MANUFACTURED', 'SHIPPED', 'REPAIR', 'COMPLETED') THEN 'completed'
    WHEN ${a}.status = 'CANCELLED' THEN 'cancelled'
    WHEN ${col('isArchived')} THEN 'other'
    WHEN ${a}.status = 'NEW' THEN 'pending_cad'
    WHEN ${cip} AND ${PENDING_CAD_SQL(col)} THEN 'pending_cad'
    WHEN ${cip} AND ${col('cadSubStatus')} = 'UPLOADED' AND ${col('sentToCustomer')} IS NOT TRUE THEN 'awaiting_quote'
    WHEN ${cip} AND ${col('sentToCustomer')} = true AND (${col('cadSubStatus')} IS NULL OR ${col('cadSubStatus')} IN ('PENDING', 'UPLOADED')) THEN 'awaiting_approval'
    WHEN ${cip} AND ${col('cadSubStatus')} IN ('REVISION', 'REJECTED') THEN 'revision'
    ELSE 'other'
  END`;
};

// Item count and total of a RightClick order — RightClick doesn't return an
// order total, so it's summed from line items the same way the invoice PDF
// prices them (amount, else price × quantity).
function summarizeRightClickOrder(rc: RightClickCustomerOrder): { itemCount: number; total: number } {
  const items = rc.lineitems || [];
  const total = items.reduce((t, li) => {
    const qty = parseMoney((li.quantity ?? 1) as any) || 1;
    return t + (li.amount !== undefined ? parseMoney(li.amount) : parseMoney(li.price) * qty);
  }, 0);
  return { itemCount: items.length, total: Math.round(total * 100) / 100 };
}

// Words nearly every jewelry client name contains — ignored when deciding
// whether two names refer to the same customer, or "Smith Jewelers" would
// "match" every other "... Jewelers".
const GENERIC_NAME_WORDS = new Set([
  'inc', 'llc', 'ltd', 'limited', 'co', 'corp', 'corporation', 'company', 'dba', 'the', 'and', 'of',
  'jewelry', 'jewelers', 'jeweler', 'jewellery', 'jewellers', 'jeweller', 'jewels', 'jewel', 'fine',
  'diamond', 'diamonds', 'gems', 'gem', 'gold', 'designs', 'design', 'group', 'usa', 'canada', 'international',
]);
const nameWords = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/)
  .filter(w => w.length >= 3 && !GENERIC_NAME_WORDS.has(w));

// True when any JewelFlow-side name (store, customer, customer code name)
// shares a distinctive word with any RightClick-side name (company, contact).
// Deliberately lenient — it only decides whether to ask for confirmation.
// Unknown on either side counts as a match (nothing to compare).
function namesLikelyMatch(ours: string[], theirs: string[]): boolean {
  const a = new Set(ours.flatMap(nameWords));
  const b = theirs.flatMap(nameWords);
  if (!a.size || !b.length) return true;
  return b.some(w => a.has(w));
}

function csvEscape(value: string): string {
  // Excel treats a cell starting with = + - @ as a formula — a client named
  // e.g. "-Jane" exported as "#NAME?" (and it's a CSV-injection vector).
  // Prefixing an apostrophe keeps it plain text; real numbers are left as is.
  if (/^[=+\-@\t\r]/.test(value) && isNaN(Number(value))) value = `'${value}`;
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

// Every diamondType option before "Natural" was added was some flavor of
// lab-grown (e.g. "Certified Lab Grown Diamond", "Lab grown") — so treating
// anything NOT explicitly containing "natural" as lab-grown is a safe
// default across old and new orders alike, not just a guess.
function isNaturalDiamond(diamondType: string | null | undefined): boolean {
  return /natural/i.test(diamondType || '');
}

// Single-line human-readable spec summary for the "For RightClick" SKU
// export's interchange_description column — every populated spec field,
// comma-joined, in the same order they'd read on the order detail page.
function buildOrderSpecDescription(o: Order): string {
  const parts = [
    o.metalType && o.metalColor ? `${o.metalType} ${o.metalColor}` : (o.metalType || o.metalColor),
    o.orderType,
    o.size ? `Size ${o.size}` : null,
    o.centerStoneShape,
    o.approximateCaratWeight ? `${o.approximateCaratWeight}ct` : null,
    o.hasGemstone ? 'Gemstone' : null,
    o.diamondType,
    o.diamondQuality,
    o.stamping,
  ];
  return parts.filter(Boolean).join(', ');
}

// Shared column set for every order CSV export (Admin/Authorizer VPO export,
// the Factory Manager's own-orders export, and the daily factory digest).
// `factoryVisible: false` marks the fields FactoryRedactionInterceptor also
// hides everywhere else (pricing, customer identity) plus the reference
// link — the closest thing to a "reference image" on this row. CAD files and
// the conversation thread are never in here since they live in separate
// tables never joined into this query.
// salesRepNames: order id -> effective sales rep name (see resolveSalesRepNames);
// omitted for factory exports, which never show the rep anyway.
function buildOrderCsvColumns(restrictForFactory: boolean, salesRepNames?: Map<string, string>): { header: string; value: (o: Order) => string }[] {
  return ([
    { header: 'PO Number', value: (o: Order) => o.poNumber || '' },
    { header: 'Customer PO#', value: (o: Order) => o.refCustomerPo || '' },
    { header: 'Kira SKU', value: (o: Order) => o.kiraSkuNumber || '' },
    { header: 'Order Type', value: (o: Order) => o.orderType || '' },
    { header: 'Manufacturing Path', value: (o: Order) => o.manufacturingPath || '' },
    { header: 'Stone Supplier', value: (o: Order) => CSV_SUPPLY_SOURCE_LABELS[o.supplySource || ''] || o.supplySource || '' },
    { header: 'Factory', value: (o: Order) => CSV_FACTORY_LABELS[o.assignedFactory || ''] || o.assignedFactory || '' },
    { header: 'Reference Link', value: (o: Order) => o.referenceWeblink || '', factoryVisible: false },
    { header: 'Store Name', value: (o: Order) => o.storeName || '', factoryVisible: false },
    { header: 'Customer Name', value: (o: Order) => o.customerFullName || '', factoryVisible: false },
    { header: 'Customer Email', value: (o: Order) => o.customerEmail || '', factoryVisible: false },
    { header: 'Customer Code', value: (o: Order) => o.customerCode || '', factoryVisible: false },
    { header: 'Phone', value: (o: Order) => o.phoneNumber || '', factoryVisible: false },
    { header: 'Metal Type', value: (o: Order) => o.metalType || '' },
    { header: 'Metal Color', value: (o: Order) => o.metalColor || '' },
    { header: 'Size', value: (o: Order) => o.size || '' },
    { header: 'Quantity', value: (o: Order) => String(o.quantity ?? '') },
    { header: 'Stamping', value: (o: Order) => o.stamping || '' },
    { header: 'Diamond Type', value: (o: Order) => o.diamondType || '' },
    { header: 'Diamond Quality', value: (o: Order) => o.diamondQuality || '' },
    { header: 'Mounting Option', value: (o: Order) => o.mountingOption || '' },
    { header: 'Stone Shape', value: (o: Order) => o.centerStoneShape || '' },
    { header: 'Carat Weight', value: (o: Order) => o.approximateCaratWeight || '' },
    { header: 'Gemstone', value: (o: Order) => o.hasGemstone ? 'Yes' : 'No' },
    { header: 'Certificate #(s)', value: (o: Order) => (o.certificateNumbers || []).join(', ') },
    { header: 'Customer Notes', value: (o: Order) => o.customerNotes || '' },
    { header: 'Current Status', value: (o: Order) => CSV_STATUS_LABELS[o.status] || o.status },
    { header: 'Priority', value: (o: Order) => o.isPriorityCustomer ? 'Priority' : 'Regular' },
    { header: 'Stone Status', value: (o: Order) => o.stoneStatus === StoneStatus.STONE_RECEIVED ? 'Stone Received' : o.stoneStatus === StoneStatus.PENDING_STONE ? 'Pending Stone' : '' },
    { header: 'Quoted Price', value: (o: Order) => o.quotedCost != null ? String(o.quotedCost) : '', factoryVisible: false },
    { header: 'Quote Options', value: (o: Order) => (o.quoteOptions || []).map(q => `${q.label}: ${formatMoney(q.price)}`).join('; '), factoryVisible: false },
    { header: 'Committed Ship Date', value: (o: Order) => o.committedShipDate || '' },
    { header: 'Sales Rep', value: (o: Order) => salesRepNames?.get(o.id) || '', factoryVisible: false },
    { header: 'Created By', value: (o: Order) => o.salesRepName || o.salesRepEmail || '', factoryVisible: false },
    { header: 'Created Date', value: (o: Order) => o.createdAt ? o.createdAt.toISOString() : '' },
    { header: 'Updated Date', value: (o: Order) => o.updatedAt ? o.updatedAt.toISOString() : '' },
    { header: 'VPO Issued Date', value: (o: Order) => o.vpoIssuedAt ? new Date(o.vpoIssuedAt).toISOString() : '' },
  ] as { header: string; value: (o: Order) => string; factoryVisible?: boolean }[])
    .filter(c => !restrictForFactory || c.factoryVisible !== false);
}

// MM/DD/YYYY — the date format the ERP's "New Order" import expects for
// interchange_date/interchange_ship_date.
function formatDateMDY(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}/${dd}/${d.getFullYear()}`;
}

function ordersToCsv(orders: Order[], columns: { header: string; value: (o: Order) => string }[]): string {
  const lines = [
    columns.map(c => csvEscape(c.header)).join(','),
    ...orders.map(o => columns.map(c => csvEscape(c.value(o))).join(',')),
  ];
  return lines.join('\n');
}

// Bounds of `at`'s calendar day in the given IANA time zone, as actual UTC
// instants — used to pick out "assigned today" by New York wall-clock time
// regardless of what time zone the server itself runs in.
function zonedDayBoundsUtc(timeZone: string, at: Date): { start: Date; end: Date } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(at).reduce((acc: Record<string, string>, p) => { acc[p.type] = p.value; return acc; }, {});
  const hour = parts.hour === '24' ? '00' : parts.hour;
  const zonedAsUtc = new Date(`${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}:${parts.second}.000Z`);
  const offsetMs = zonedAsUtc.getTime() - at.getTime();
  const dayStartZonedAsUtc = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00.000Z`);
  const start = new Date(dayStartZonedAsUtc.getTime() - offsetMs);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
  return { start, end };
}

// Fields worth diffing into the audit log when changed via PUT /orders/:id —
// price, spec, customer details, and the committed ship date. Human-readable
// labels used in the logged note.
const TRACKED_FIELD_LABELS: Record<string, string> = {
  quotedCost: 'Price',
  customerCode: 'Customer number',
  committedShipDate: 'Ship date',
  factoryCommittedDate: 'Factory committed date',
  metalType: 'Metal type',
  metalColor: 'Metal color',
  size: 'Size',
  quantity: 'Quantity',
  stamping: 'Stamping',
  diamondType: 'Diamond type',
  diamondQuality: 'Diamond quality',
  centerStoneShape: 'Center stone shape',
  approximateCaratWeight: 'Carat weight',
  storeName: 'Store name',
  customerFullName: 'Customer name',
  customerEmail: 'Customer email',
  phoneNumber: 'Phone number',
  customerNotes: 'Customer notes',
};

const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.NEW]:             [OrderStatus.CAD_IN_PROGRESS],
  [OrderStatus.CAD_IN_PROGRESS]: [OrderStatus.VPO_ISSUED],
  [OrderStatus.VPO_ISSUED]:      [OrderStatus.MANUFACTURED, OrderStatus.CAD_IN_PROGRESS],
  [OrderStatus.MANUFACTURED]:    [OrderStatus.COMPLETED, OrderStatus.REPAIR, OrderStatus.VPO_ISSUED],
  [OrderStatus.REPAIR]:          [OrderStatus.COMPLETED],
  [OrderStatus.SHIPPED]:         [OrderStatus.COMPLETED],
  [OrderStatus.COMPLETED]:       [],
  [OrderStatus.CANCELLED]:       [],
};

@Injectable()
export class OrdersService implements OnModuleInit {
  private readonly logger = new Logger(OrdersService.name);
  private readonly frontendUrl: string;

  constructor(
    @InjectRepository(Order)        private readonly orderRepo: Repository<Order>,
    @InjectRepository(User)         private readonly userRepo: Repository<User>,
    @InjectRepository(Notification) private readonly notifRepo: Repository<Notification>,
    @InjectRepository(CadFile)      private readonly cadRepo: Repository<CadFile>,
    @InjectRepository(OrderEvent)   private readonly eventRepo: Repository<OrderEvent>,
    @InjectRepository(OrderMessage) private readonly messageRepo: Repository<OrderMessage>,
    @InjectRepository(Sku)          private readonly skuRepo: Repository<Sku>,
    @InjectRepository(Company)      private readonly companyRepo: Repository<Company>,
    @InjectRepository(CustomerCode) private readonly customerCodeRepo: Repository<CustomerCode>,
    private readonly emailService: EmailService,
    private readonly skuService: SkuService,
    private readonly config: ConfigService,
    private readonly catalogService: CatalogService,
    private readonly rightClickService: RightClickService,
    private readonly spacesService: SpacesService,
  ) {
    this.frontendUrl = (this.config.get('FRONTEND_URL', 'http://localhost:3000') as string).split(',')[0].trim();
  }

  // Fire-and-forget push to the Kira website on every order's status change
  // (and on a shipping-field-only edit — see the `update()` call site).
  // Follows their published integration spec: HMAC-SHA256-signed over the
  // exact request body bytes (x-jewelflow-signature: sha256=<hex>), body
  // shaped exactly like RingBuilderOrdersService.getOrderByExternalId's
  // response plus an `event` name — their spec explicitly asks for "the
  // same object the status GET already returns" so neither side maintains
  // a second schema.
  //
  // Started out Ring-Builder-only (externalOrderId set by their checkout).
  // Widened to every order: one that didn't originate on their site has no
  // externalOrderId/externalCartId for them to match against, so this falls
  // back to our own poNumber for both — their receiver is expected to treat
  // an unrecognized id as "a new order to create," not drop it, for exactly
  // this case (confirmed with their side before this was built).
  private async notifyRingBuilderWebhook(order: Order): Promise<void> {
    const url = this.config.get<string>('RING_BUILDER_WEBHOOK_URL');
    if (!url) {
      // Logged (not silently skipped) — a config value that isn't reaching
      // this process (e.g. set on the wrong App Platform component) would
      // otherwise look identical to a network failure from the outside,
      // with nothing to tell them apart in the logs.
      this.logger.log(`Ring Builder webhook skipped for ${order.poNumber}: RING_BUILDER_WEBHOOK_URL not configured on this process.`);
      return;
    }
    const secret = this.config.get<string>('RING_BUILDER_WEBHOOK_SECRET', '');
    const { imageUrl, cadFileUrl, cadFileName } = await this.getOrderImageAndCadFile(order.id);

    // Serialized once and reused as both the signature input and the actual
    // request body — re-serializing the same object a second time isn't
    // guaranteed to reproduce identical bytes, and the signature has to be
    // computed over exactly what gets sent.
    const bodyString = JSON.stringify({
      event: order.status === OrderStatus.COMPLETED ? 'order.completed' : 'order.updated',
      externalOrderId:   order.externalOrderId || order.poNumber,
      externalCartId:    order.externalCartId || order.poNumber,
      poNumber:          order.poNumber,
      status:            order.status,
      cadSubStatus:      order.cadSubStatus,
      stoneStatus:       order.stoneStatus,
      trackingNumber:    order.trackingNumber || null,
      courierName:       order.courierName || null,
      shipMethod:        order.shipMethod || null,
      committedShipDate: order.committedShipDate || null,
      shippedDate:       order.shippedDate || null,
      trackingUrl:       `${this.frontendUrl}/track/${order.trackingToken}`,
      updatedAt:         (order.status === OrderStatus.COMPLETED ? (order.completedAt ?? order.updatedAt) : order.updatedAt).toISOString(),
      // Latest actual CAD design image if one's been uploaded, else the
      // customer's reference photo — see getOrderImageAndCadFile.
      imageUrl:          imageUrl,
      // The actual uploaded design file itself (.3dm/.stl/.jpg/.pdf/etc.),
      // not just a viewable preview — cadFileName is the original filename
      // since the URL alone doesn't always make the format obvious.
      cadFileUrl:        cadFileUrl,
      cadFileName:       cadFileName,
      // Full order details — needed so their receiver can create a real
      // record for an order it's never seen (anything not from Ring
      // Builder). Sent on every delivery rather than only the first, since
      // detecting "first time" would need extra state on our side for no
      // real benefit — their spec already says unknown/extra fields are
      // ignored, so the repetition costs nothing on their end.
      customerFullName:       order.customerFullName || null,
      customerEmail:          order.customerEmail || null,
      phoneNumber:            order.phoneNumber || null,
      storeName:              order.storeName || null,
      orderType:              order.orderType || null,
      metalType:              order.metalType || null,
      metalColor:             order.metalColor || null,
      size:                   order.size || null,
      centerStoneShape:       order.centerStoneShape || null,
      approximateCaratWeight: order.approximateCaratWeight || null,
      quantity:               order.quantity ?? null,
      quotedCost:             order.quotedCost ?? null,
      referenceWeblink:       order.referenceWeblink || null,
      customerNotes:          order.customerNotes || null,
      salesRepName:           order.salesRepName || null,
      createdAt:              order.createdAt ? order.createdAt.toISOString() : null,
    });
    const signature = 'sha256=' + createHmac('sha256', secret).update(bodyString).digest('hex');

    // One retry — unlike a missed email, a missed webhook has no other
    // visible symptom, so it's worth a second attempt before giving up.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10_000);
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-jewelflow-signature': signature },
          body: bodyString,
          signal: controller.signal,
        });
        clearTimeout(timeout);

        if (res.ok) {
          this.logger.log(`Ring Builder webhook delivered for ${order.poNumber} (attempt ${attempt}).`);
          return;
        }

        const responseBody = await res.text().catch(() => '');
        // Per their spec: only a 5xx is worth retrying (their server actually
        // failed). A 400/401 means the request itself is wrong — bad
        // signature, bad shape — and retrying identically won't fix that;
        // it needs a human, so stop here rather than burning the retry.
        if (res.status < 500) {
          this.logger.warn(`Ring Builder webhook rejected for ${order.poNumber}: ${res.status} from ${url} — ${responseBody.slice(0, 300)}`);
          Sentry.captureMessage(`Ring Builder webhook rejected (${res.status}) for ${order.poNumber}: ${responseBody.slice(0, 300)}`);
          return;
        }
        throw new Error(`Webhook responded ${res.status} from ${url}${responseBody ? ` — ${responseBody.slice(0, 300)}` : ''}`);
      } catch (err) {
        if (attempt === 2) {
          this.logger.warn(`Ring Builder webhook failed for ${order.poNumber} after 2 attempts (target: ${url}):`, err);
          Sentry.captureException(err);
        } else {
          await new Promise(r => setTimeout(r, 2000));
        }
      }
    }
  }

  // Public entry point for CadService (a separate module) to trigger the
  // same Ring Builder webhook whenever a new CAD design file is uploaded —
  // unlike the status/shipping-change call sites above, this fires
  // regardless of the order's current stage, since the website should
  // always reflect the latest uploaded file, not just ones uploaded before
  // VPO issuance. notifyRingBuilderWebhook already retries and logs/catches
  // its own failures internally, so this never throws.
  async notifyRingBuilderOfCadUpload(orderId: string): Promise<void> {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) return;
    await this.notifyRingBuilderWebhook(order);
  }

  // imageUrl: latest actual CAD design image if the design team has uploaded
  // one, else the customer's reference photo — same "design supersedes
  // reference" priority as everywhere else images are picked for an order
  // (e.g. buildFactoryOrderPdfAttachment). Only jpg/jpeg/png count as an
  // "image" here, same as the reports drill-down thumbnails.
  //
  // cadFileUrl/cadFileName: the actual latest uploaded design file, whatever
  // format it is (.3dm/.stl/.jpg/.pdf/etc.) — not just the renderable
  // image above, and never the customer's reference photo (that's not a CAD
  // file). filePath (not thumbnailPath) so it's the real file, not a preview.
  private async getOrderImageAndCadFile(orderId: string): Promise<{ imageUrl: string | null; cadFileUrl: string | null; cadFileName: string | null }> {
    const files = await this.cadRepo.find({ where: { orderId }, order: { createdAt: 'DESC' } });
    if (!files.length) return { imageUrl: null, cadFileUrl: null, cadFileName: null };
    const isImage = (f: CadFile) => /\.(jpe?g|png)$/i.test(f.originalName || f.fileName || '');
    const isReference = (f: CadFile) => !!f.designerNotes && OrdersService.REFERENCE_NOTE_TAGS.has(f.designerNotes);

    const designImage = files.find(f => isImage(f) && !isReference(f));
    const referenceImage = files.find(f => isImage(f) && isReference(f));
    const imageUrl = designImage
      ? (designImage.thumbnailPath || designImage.filePath || null)
      : (referenceImage ? (referenceImage.thumbnailPath || referenceImage.filePath || null) : null);

    const latestDesignFile = files.find(f => !isReference(f));
    return {
      imageUrl,
      cadFileUrl:  latestDesignFile?.filePath || null,
      cadFileName: latestDesignFile?.originalName || latestDesignFile?.fileName || null,
    };
  }

  // One-time startup fix: TypeORM's synchronize didn't drop the old DB-level
  // DEFAULT 'KIRA' on supplySource when that default was removed from the
  // entity, so every order created since then was silently getting
  // supplySource='KIRA' at INSERT time even though nothing ever assigned it.
  // Idempotent — safe to run on every boot; a no-op once the default is gone
  // and no bogus rows remain.
  async onModuleInit() {
    try {
      await this.orderRepo.query(`ALTER TABLE orders ALTER COLUMN "supplySource" DROP DEFAULT`);
      const result = await this.orderRepo.query(
        `UPDATE orders SET "supplySource" = NULL WHERE "assignedFactory" IS NULL AND "supplySource" IS NOT NULL`,
      );
      const affected = Array.isArray(result) ? result[1] : result?.affectedRows;
      if (affected) this.logger.warn(`Startup cleanup: cleared bogus supplySource default on ${affected} order(s)`);
    } catch (err) {
      this.logger.error('Startup supplySource cleanup failed:', (err as Error)?.message);
    }

    // One-time startup fix: the 30-day auto-archive used to ignore status and
    // archived orders already past CAD (In Production, Manufactured, ...).
    // Un-archive those; the job now only touches CAD In Progress orders.
    // Idempotent — a no-op once none remain.
    try {
      const result = await this.orderRepo.query(
        `UPDATE orders SET "isArchived" = false
          WHERE "isArchived" = true AND "closureReason" = $1 AND status NOT IN ('CAD_IN_PROGRESS', 'CANCELLED')
          RETURNING id, "poNumber", status`,
        [AUTO_ARCHIVE_REASON],
      );
      const rows: { id: string; poNumber: string; status: string }[] = Array.isArray(result?.[0]) ? result[0] : (Array.isArray(result) ? result : []);
      for (const r of rows) {
        this.logEvent(r.id, 'PROJECT_CLOSED', undefined, r.status, r.status, 'Un-archived — order was past CAD and should not have been auto-archived');
      }
      if (rows.length) this.logger.warn(`Startup cleanup: un-archived ${rows.length} wrongly auto-archived order(s): ${rows.map(r => r.poNumber).join(', ')}`);
    } catch (err) {
      this.logger.error('Startup auto-archive cleanup failed:', (err as Error)?.message);
    }

    // One-time backfill: open orders created before the plating note existed
    // (61F/62F SKUs = plated silver). Uses update(), not save(), so it doesn't
    // bump anything else. Idempotent — withPlatingNote() returns null once the
    // note is there.
    try {
      const candidates = await this.orderRepo.createQueryBuilder('o')
        .select(['o.id', 'o.poNumber', 'o.kiraSkuNumber', 'o.customerNotes', 'o.referenceWeblink'])
        .where('o.status NOT IN (:...closed)', { closed: [OrderStatus.COMPLETED, OrderStatus.CANCELLED, OrderStatus.SHIPPED] })
        .andWhere(`(o."kiraSkuNumber" ~* '6[12]F' OR o."customerNotes" ~* '6[12]F' OR o."referenceWeblink" ~* '6[12]F')`)
        .getMany();
      const tagged: string[] = [];
      for (const o of candidates) {
        const next = withPlatingNote(o);
        if (next === null) continue;
        await this.orderRepo.update(o.id, { customerNotes: next });
        this.logEvent(o.id, 'ORDER_UPDATED', undefined, undefined, undefined, 'Added plating note (61F/62F SKU = plated silver)');
        tagged.push(o.poNumber);
      }
      if (tagged.length) this.logger.log(`Plating note backfill: tagged ${tagged.length} open order(s): ${tagged.join(', ')}`);
    } catch (err) {
      this.logger.error('Plating note backfill failed:', (err as Error)?.message);
    }

    // Same one-time backfill for Kira DS orders ("IGI NEEDED"); also swaps
    // the earlier "DS ORDER - IGI NEEDED" wording on orders already tagged.
    try {
      const candidates = await this.orderRepo.createQueryBuilder('o')
        .select(['o.id', 'o.poNumber', 'o.storeName', 'o.customerEmail', 'o.customerNotes'])
        .where('o.status NOT IN (:...closed)', { closed: [OrderStatus.COMPLETED, OrderStatus.CANCELLED, OrderStatus.SHIPPED] })
        .andWhere(DS_ORDER_SQL('o'), { dsEmail: DS_ORDER_EMAIL })
        .getMany();
      const tagged: string[] = [];
      for (const o of candidates) {
        const next = withDsNote(o);
        if (next === null) continue;
        await this.orderRepo.update(o.id, { customerNotes: next });
        this.logEvent(o.id, 'ORDER_UPDATED', undefined, undefined, undefined, 'Added "IGI NEEDED" note (DS order)');
        tagged.push(o.poNumber);
      }
      if (tagged.length) this.logger.log(`DS note backfill: tagged ${tagged.length} open order(s): ${tagged.join(', ')}`);
    } catch (err) {
      this.logger.error('DS note backfill failed:', (err as Error)?.message);
    }

    // Orders already routed to a factory before factoryAlertedFor existed:
    // mark that factory as already alerted, so finishing Assign Supplier (or
    // changing only the stone supplier) doesn't email it the order again.
    // factoryAlertedAt stays null, so none of them land in tonight's digest.
    try {
      const res = await this.orderRepo.createQueryBuilder()
        .update(Order)
        .set({ factoryAlertedFor: () => '"assignedFactory"' })
        .where('"assignedFactory" IS NOT NULL AND "factoryAlertedFor" IS NULL')
        .andWhere('status IN (:...sent)', { sent: [OrderStatus.VPO_ISSUED, OrderStatus.MANUFACTURED, OrderStatus.SHIPPED, OrderStatus.COMPLETED, OrderStatus.REPAIR] })
        .execute();
      if (res.affected) this.logger.log(`Factory-alert backfill: marked ${res.affected} order(s) as already sent to their factory`);
    } catch (err) {
      this.logger.error('Factory-alert backfill failed:', (err as Error)?.message);
    }
  }

  // For integrations outside this service (e.g. the website cancel API) to
  // leave a note in the order's activity history.
  async logExternalNote(orderId: string, user: { id?: string; email: string }, note: string): Promise<void> {
    this.logEvent(orderId, 'ORDER_UPDATED', user, undefined, undefined, note);
  }

  private logEvent(
    orderId: string,
    action: string,
    user?: { id?: string; email: string },
    fromStatus?: string,
    toStatus?: string,
    note?: string,
  ) {
    const ev = this.eventRepo.create({
      orderId,
      userId: user?.id,
      userEmail: user?.email || 'system',
      action,
      fromStatus,
      toStatus,
      note,
    });
    this.eventRepo.save(ev).catch(() => {});
  }

  // Compares incoming dto values against the current order for every tracked
  // field and returns a list of "Label: old → new" strings for whichever
  // actually changed. undefined dto values mean "not part of this edit" and
  // are skipped; null/'' are treated as real values so clearing a field logs too.
  private diffTrackedFields(order: Order, dto: Partial<Order>): string[] {
    const changes: string[] = [];
    for (const [key, label] of Object.entries(TRACKED_FIELD_LABELS)) {
      const next = (dto as any)[key];
      if (next === undefined) continue;
      const prev = (order as any)[key];
      const prevStr = prev === null || prev === undefined ? '' : String(prev);
      const nextStr = next === null ? '' : String(next);
      if (prevStr !== nextStr) {
        changes.push(`${label}: ${prevStr || '—'} → ${nextStr || '—'}`);
      }
    }
    return changes;
  }

  async getEvents(orderId: string): Promise<OrderEvent[]> {
    return this.eventRepo.find({ where: { orderId }, order: { createdAt: 'DESC' } });
  }

  // Permanently deletes an order and every row that hangs off its orderId.
  // No FK cascade exists at the DB level, so child tables are cleared explicitly.
  async remove(id: string, user?: { email: string }): Promise<{ deleted: true; poNumber: string }> {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException(`Order ${id} not found`);

    await this.cadRepo.delete({ orderId: id });
    await this.skuRepo.delete({ orderId: id });
    await this.notifRepo.delete({ orderId: id });
    await this.messageRepo.delete({ orderId: id });
    await this.eventRepo.delete({ orderId: id });
    await this.orderRepo.delete(id);

    this.logger.warn(`Order ${order.poNumber} (${id}) permanently deleted by ${user?.email || 'unknown'}`);
    return { deleted: true, poNumber: order.poNumber };
  }

  // Send in-app notifications + optional Resend email to authorizers and CAD designers on revision
  private async notifyRevision(order: Order): Promise<void> {
    const targets = await this.userRepo.find({
      where: { role: In([UserRole.AUTHORIZER, UserRole.CAD_DESIGNER]) },
    });

    const title = `CAD Revision Required — ${order.poNumber}`;
    const message = `Customer rejected the CAD design for order ${order.poNumber} (${order.storeName || order.customerFullName || ''}). The order has been moved to Revision stage. Please review and upload a revised design.`;

    // In-app notifications
    await Promise.all(
      targets.map(u =>
        this.notifRepo.save(
          this.notifRepo.create({
            type: NotificationType.CAD_REJECTED,
            title,
            message,
            orderId: order.id,
            targetUserId: u.id,
            isPriority: order.isPriorityCustomer,
          }),
        ),
      ),
    );

    // Email only CAD Designers — Authorizer shouldn't get any CAD-related email.
    const emails = targets.filter(u => u.role === UserRole.CAD_DESIGNER).map(u => u.email).filter(Boolean);
    if (emails.length) {
      this.emailService.sendCadRevisionAlert({
        to: emails,
        poNumber: order.poNumber,
        customerName: order.customerFullName || order.storeName || '—',
        orderType: order.orderType || '—',
        orderId: order.id,
        isPriorityCustomer: order.isPriorityCustomer,
      }).catch(err => this.logger.warn('CAD revision email failed:', err));
    }
  }

  // Sidebar nav badges — Admin/Authorizer only, so these are deliberately
  // unscoped (no per-user/factory/supply-source narrowing needed, since that
  // view already sees everything). "Stone" counts NULL alongside PENDING_STONE
  // as still-pending, matching every other pending-stone check in this file —
  // ManufacturingService.getMetrics()'s pendingStone omits the NULL case, which
  // is an existing inconsistency there, not something replicated here.
  async getNavCounts(): Promise<{ orders: number; cadFiles: number; manufacturing: number; stone: number; repairs: number }> {
    const [orders, cadFiles, manufacturing, stone, repairs] = await Promise.all([
      this.orderRepo.count(),
      this.orderRepo.createQueryBuilder('o')
        .where('o.status = :s', { s: OrderStatus.CAD_IN_PROGRESS })
        .andWhere('(o.cadSubStatus IS NULL OR o.cadSubStatus = :r)', { r: 'REVISION' })
        .getCount(),
      this.orderRepo.count({ where: { status: OrderStatus.VPO_ISSUED } }),
      this.orderRepo.createQueryBuilder('o')
        .where('o.status = :s', { s: OrderStatus.VPO_ISSUED })
        .andWhere('(o.stoneStatus IS NULL OR o.stoneStatus = :p)', { p: StoneStatus.PENDING_STONE })
        .getCount(),
      this.orderRepo.count({ where: { status: OrderStatus.REPAIR } }),
    ]);
    return { orders, cadFiles, manufacturing, stone, repairs };
  }

  // Admin/Authorizer dashboard report — Mon-Fri of the week containing
  // `weekStart` (defaults to the current week). "Approved" and "Cancelled"
  // are read off order_events rather than the order's current status, since
  // an order's status can move on past VPO_ISSUED/CANCELLED by the time this
  // report runs — the event log is what actually happened *that day*.
  async getWeeklyActivityReport(weekStart?: string, dateFrom?: string, dateTo?: string): Promise<{ date: string; dayLabel: string; received: number; approved: number; manufactured: number; cancelled: number }[]> {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const MAX_CUSTOM_RANGE_DAYS = 92;

    let monday: Date;
    let days: Date[];
    if (dateFrom && dateTo) {
      const rangeStart = new Date(`${dateFrom}T00:00:00`);
      const rangeEndRequested = new Date(`${dateTo}T00:00:00`);
      const dayCount = Math.max(1, Math.min(MAX_CUSTOM_RANGE_DAYS, Math.round((rangeEndRequested.getTime() - rangeStart.getTime()) / DAY_MS) + 1));
      monday = rangeStart;
      days = Array.from({ length: dayCount }, (_, i) => {
        const d = new Date(rangeStart);
        d.setDate(rangeStart.getDate() + i);
        return d;
      });
    } else {
      const base = weekStart ? new Date(`${weekStart}T00:00:00`) : new Date();
      const dow = base.getDay();
      const mondayOffset = dow === 0 ? -6 : 1 - dow;
      monday = new Date(base);
      monday.setHours(0, 0, 0, 0);
      monday.setDate(monday.getDate() + mondayOffset);
      days = Array.from({ length: 5 }, (_, i) => {
        const d = new Date(monday);
        d.setDate(monday.getDate() + i);
        return d;
      });
    }
    const weekEnd = new Date(days[days.length - 1]);
    weekEnd.setHours(23, 59, 59, 999);

    // 3 grouped-by-day queries instead of 15 individual per-day counts —
    // same result, one round trip per metric instead of one per metric
    // per day.
    const [receivedRows, approvedRows, manufacturedRows, cancelledRows] = await Promise.all([
      this.orderRepo.createQueryBuilder('o')
        .select(`to_char(o.createdAt, 'YYYY-MM-DD')`, 'day').addSelect('COUNT(*)', 'count')
        .where('o.createdAt BETWEEN :start AND :end', { start: monday, end: weekEnd })
        .groupBy('day').getRawMany(),
      this.eventRepo.createQueryBuilder('e')
        .select(`to_char(e.createdAt, 'YYYY-MM-DD')`, 'day').addSelect('COUNT(*)', 'count')
        .where('e.action = :a', { a: 'STATUS_CHANGE' }).andWhere('e.toStatus = :s', { s: OrderStatus.VPO_ISSUED })
        .andWhere('e.createdAt BETWEEN :start AND :end', { start: monday, end: weekEnd })
        .groupBy('day').getRawMany(),
      this.eventRepo.createQueryBuilder('e')
        .select(`to_char(e.createdAt, 'YYYY-MM-DD')`, 'day').addSelect('COUNT(*)', 'count')
        .where('e.action = :a', { a: 'STATUS_CHANGE' }).andWhere('e.toStatus = :s', { s: OrderStatus.MANUFACTURED })
        .andWhere('e.createdAt BETWEEN :start AND :end', { start: monday, end: weekEnd })
        .groupBy('day').getRawMany(),
      this.eventRepo.createQueryBuilder('e')
        .select(`to_char(e.createdAt, 'YYYY-MM-DD')`, 'day').addSelect('COUNT(*)', 'count')
        .where('e.action = :a', { a: 'STATUS_CHANGE' }).andWhere('e.toStatus = :s', { s: OrderStatus.CANCELLED })
        .andWhere('e.createdAt BETWEEN :start AND :end', { start: monday, end: weekEnd })
        .groupBy('day').getRawMany(),
    ]);
    const toMap = (rows: any[]) => new Map(rows.map(r => [r.day, parseInt(r.count, 10)]));
    const receivedByDay = toMap(receivedRows);
    const approvedByDay = toMap(approvedRows);
    const manufacturedByDay = toMap(manufacturedRows);
    const cancelledByDay = toMap(cancelledRows);

    return days.map(day => {
      const key = day.toISOString().slice(0, 10);
      return {
        date: key,
        dayLabel: day.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
        received: receivedByDay.get(key) || 0,
        approved: approvedByDay.get(key) || 0,
        manufactured: manufacturedByDay.get(key) || 0,
        cancelled: cancelledByDay.get(key) || 0,
      };
    });
  }

  // Top 5 customers for the given calendar month (defaults to current month),
  // ranked by order count or total quoted amount. These can be two genuinely
  // different sets of 5 (a customer with few but expensive orders can outrank
  // a high-volume one by amount) — sortBy re-runs the query, it doesn't just
  // reorder one fixed result set.
  async getTopCustomersReport(month?: string, sortBy: 'count' | 'amount' = 'count', dateFrom?: string, dateTo?: string): Promise<{ name: string; orderCount: number; amount: number }[]> {
    const { start, end } = this.resolveReportRange(month, dateFrom, dateTo);

    const rows = await this.orderRepo.createQueryBuilder('o')
      .select(`COALESCE(NULLIF(o.storeName, ''), NULLIF(o.customerFullName, ''), 'Unknown')`, 'name')
      .addSelect('COUNT(*)', 'orderCount')
      .addSelect('COALESCE(SUM(o.quotedCost), 0)', 'amount')
      .where('o.createdAt BETWEEN :start AND :end', { start, end })
      .groupBy(`COALESCE(NULLIF(o.storeName, ''), NULLIF(o.customerFullName, ''), 'Unknown')`)
      .orderBy(sortBy === 'amount' ? 'amount' : '"orderCount"', 'DESC')
      .limit(5)
      .getRawMany();

    return rows.map(r => ({ name: r.name, orderCount: parseInt(r.orderCount, 10), amount: parseFloat(r.amount) }));
  }

  // Top 5 sales reps by total order count across their customers, for the
  // given calendar month (defaults to current month). Mirrors the exact
  // ownership rule findAll() uses for a Sales Rep's own order list (own
  // salesRepId stamp, OR any order under a company whose *current*
  // salesRepId is them) — a plain GROUP BY on order.salesRepId would
  // undercount reps whose customers' companies were reassigned since those
  // orders were placed.
  async getTopSalesRepsReport(month?: string, dateFrom?: string, dateTo?: string): Promise<{ repId: string; repName: string; customerCount: number; orderCount: number }[]> {
    const { start, end } = this.resolveReportRange(month, dateFrom, dateTo);

    // Single grouped query instead of one round trip per sales rep — the
    // "effective rep" per order is the same rule findAll() uses (a
    // company's *current* salesRepId when the order has one, else the
    // order's own stamped salesRepId), computed once per order via a
    // correlated subquery rather than looped in application code.
    const rows: { repId: string; orderCount: string; customerCount: string }[] = await this.orderRepo.query(
      `WITH order_reps AS (
         SELECT o.id, o."companyId", o."customerEmail", o."storeName",
                COALESCE(
                  (SELECT c."salesRepId" FROM companies c WHERE c.id::text = o."companyId"),
                  o."salesRepId"
                ) AS "repId"
         FROM orders o
         WHERE o."createdAt" BETWEEN $1 AND $2
       )
       SELECT "repId",
              COUNT(*)::int AS "orderCount",
              COUNT(DISTINCT COALESCE("companyId", "customerEmail", "storeName"))::int AS "customerCount"
       FROM order_reps
       WHERE "repId" IS NOT NULL
       GROUP BY "repId"
       ORDER BY "orderCount" DESC
       LIMIT 5`,
      [start, end],
    );
    if (!rows.length) return [];

    const reps = await this.userRepo.find({ where: { id: In(rows.map(r => r.repId)) } });
    const nameById = new Map(reps.map(u => [u.id, `${u.firstName} ${u.lastName}`.trim()]));

    return rows.map(r => ({
      repId: r.repId,
      repName: nameById.get(r.repId) || r.repId,
      orderCount: Number(r.orderCount),
      customerCount: Number(r.customerCount),
    }));
  }

  // Client-wise breakdown of orders placed in the period (no Top-5 limit).
  // Every order is counted in exactly one stage bucket (CONVERSION_STAGE_SQL),
  // so Completed + Pending CAD + Awaiting Quote + Awaiting Approval +
  // Revision + Cancelled + Other = Orders Placed for every row:
  //   - Completed:         reached VPO Issued or beyond (design approved, in
  //                        production).
  //   - Pending CAD:       New, or CAD In Progress at the "Pending CAD" label.
  //   - Awaiting Quote:    CAD uploaded, not yet priced/sent to the customer.
  //   - Awaiting Approval: CAD sent, waiting on the customer.
  //   - Revision:          customer asked for changes (or rejected the CAD).
  //   - Cancelled:         currently Cancelled.
  //   - Other:             anything else — e.g. CAD approved but VPO not yet
  //                        issued, or a project the customer closed/archived.
  // The CAD-stage buckets use the same rules as the Orders page's CAD
  // sub-filters (buildOrdersQuery), so the numbers match those tabs.
  // Conversion % = Completed ÷ Orders Placed.
  //
  // "CADs Created" = design versions: every file uploaded for the same order
  // on the same calendar day collapses into one (same convention as
  // getCadTrackingReport), reference/customer-reference images excluded —
  // so it can legitimately exceed orders placed when designs are revised.
  //
  // Clients are grouped on CLIENT_KEY_SQL (case, punctuation, trailing
  // LLC/Inc/Ltd ignored); the label shown is the most common spelling, and
  // clientKey is returned so the row's order list (getClientConversionOrders)
  // can be fetched for exactly the same group.
  //
  // cad_files.orderId is stored as text while orders.id is uuid — needs the
  // explicit cast below or Postgres rejects the join outright.
  async getClientConversionReport(month?: string, dateFrom?: string, dateTo?: string): Promise<{
    client: string; clientKey: string; ordersPlaced: number; cadsCreated: number;
    completed: number; pendingCad: number; awaitingQuote: number; awaitingApproval: number;
    revision: number; cancelled: number; other: number; conversionPct: number;
    revisions: number; ordersWithCad: number; revisionRatePct: number | null;
  }[]> {
    const { start, end } = this.resolveReportRange(month, dateFrom, dateTo);

    // Revisions = CADs sent back for changes: every CAD version of an order
    // except its latest (same per-day counting as CADs Created), so an order
    // revised twice and approved on the 3rd version has 2. Revision Rate =
    // revisions ÷ CADs Created, i.e. the share of all CADs that were sent
    // back — 5 CADs with 3 sent back = 60%. Always 0–100%, and orders with
    // no CAD yet don't affect it (the team's earlier Excel formula,
    // (CADs − Orders) ÷ Orders, went negative for those).
    const rows: any[] = await this.orderRepo.query(
      `WITH keyed AS (
         SELECT o.id,
                ${CLIENT_NAME_SQL('o')} AS raw_name,
                ${CLIENT_KEY_SQL('o')} AS client_key,
                ${CONVERSION_STAGE_SQL('o')} AS stage
         FROM orders o
         WHERE o."createdAt" BETWEEN $1 AND $2
       ),
       cads AS (
         SELECT c."orderId", COUNT(DISTINCT to_char(c."createdAt", 'YYYY-MM-DD'))::int AS revisions
         FROM cad_files c
         WHERE c."orderId" IN (SELECT id::text FROM keyed)
           AND (c."designerNotes" IS NULL OR c."designerNotes" NOT IN ('Reference image', 'Customer reference image'))
         GROUP BY c."orderId"
       )
       SELECT
         k.client_key AS "clientKey",
         mode() WITHIN GROUP (ORDER BY k.raw_name) AS client,
         COUNT(*)::int AS "ordersPlaced",
         COALESCE(SUM(cd.revisions), 0)::int AS "cadsCreated",
         COUNT(*) FILTER (WHERE k.stage = 'completed')::int AS completed,
         COUNT(*) FILTER (WHERE k.stage = 'pending_cad')::int AS "pendingCad",
         COUNT(*) FILTER (WHERE k.stage = 'awaiting_quote')::int AS "awaitingQuote",
         COUNT(*) FILTER (WHERE k.stage = 'awaiting_approval')::int AS "awaitingApproval",
         COUNT(*) FILTER (WHERE k.stage = 'revision')::int AS revision,
         COUNT(*) FILTER (WHERE k.stage = 'cancelled')::int AS cancelled,
         COUNT(*) FILTER (WHERE k.stage = 'other')::int AS other,
         COALESCE(SUM(GREATEST(cd.revisions - 1, 0)), 0)::int AS revisions,
         COUNT(cd."orderId")::int AS "ordersWithCad"
       FROM keyed k
       LEFT JOIN cads cd ON cd."orderId" = k.id::text
       GROUP BY k.client_key
       ORDER BY "ordersPlaced" DESC, client ASC`,
      [start, end],
    );

    return rows.map(r => {
      const ordersPlaced = Number(r.ordersPlaced);
      const completed = Number(r.completed);
      return {
        client: r.client,
        clientKey: r.clientKey,
        ordersPlaced,
        cadsCreated: Number(r.cadsCreated),
        completed,
        pendingCad: Number(r.pendingCad),
        awaitingQuote: Number(r.awaitingQuote),
        awaitingApproval: Number(r.awaitingApproval),
        revision: Number(r.revision),
        cancelled: Number(r.cancelled),
        other: Number(r.other),
        conversionPct: ordersPlaced ? Math.round((completed / ordersPlaced) * 1000) / 10 : 0,
        revisions: Number(r.revisions),
        ordersWithCad: Number(r.ordersWithCad),
        revisionRatePct: Number(r.cadsCreated) ? Math.round((Number(r.revisions) / Number(r.cadsCreated)) * 1000) / 10 : null,
      };
    });
  }

  // Order list behind one Client Conversion row — same period, same
  // CLIENT_KEY_SQL grouping and same stage buckets as the report itself, so
  // the drill-down always adds up to what was counted.
  //
  // No "days since placed" figure here on purpose: it kept growing after an
  // order finished and read as a delay (C00285 showed "78d" though it was
  // approved in 1 day). Day counts are per milestone instead — see
  // computeTurnaround. The key dates are returned for the hover text.
  async getClientConversionOrders(clientKey: string, month?: string, dateFrom?: string, dateTo?: string): Promise<{
    id: string; poNumber: string; orderType: string | null; createdAt: string; status: string; stage: string;
    completedAt: string | null; awaitingSince: string | null;
    cancelledAt: string | null; shippedDate: string | null; turnaround: OrderTurnaround;
  }[]> {
    const { start, end } = this.resolveReportRange(month, dateFrom, dateTo);
    const rows: any[] = await this.orderRepo.query(
      `SELECT o.id, o."poNumber", o."orderType", o."createdAt", o.status, o."shippedDate", o."vpoIssuedAt",
              ${COMPLETED_AT_SQL('o')} AS completed_at,
              ${AWAITING_SINCE_SQL('o')} AS awaiting_since,
              ${CANCELLED_AT_SQL('o')} AS cancelled_at,
              ${APPROVED_AT_SQL('o')} AS approved_at,
              ${FIRST_CAD_AT_SQL('o')} AS first_cad_at,
              ${CAD_VERSIONS_SQL('o')} AS cad_versions,
              ${SHIPPED_EVENT_AT_SQL('o')} AS shipped_event_at,
              ${CLIENT_KEY_SQL('o')} AS client_key,
              ${CONVERSION_STAGE_SQL('o')} AS stage
       FROM orders o
       WHERE o."createdAt" BETWEEN $1 AND $2
         AND ${CLIENT_KEY_SQL('o')} = $3
       ORDER BY o."createdAt" DESC`,
      [start, end, clientKey],
    );
    const iso = (v: any) => (v ? new Date(v).toISOString() : null);
    const now = new Date();
    return rows.map(r => ({
      id: r.id,
      poNumber: r.poNumber,
      orderType: r.orderType,
      createdAt: new Date(r.createdAt).toISOString(),
      status: r.status,
      stage: r.stage,
      completedAt: r.stage === 'completed' ? iso(r.completed_at) : null,
      awaitingSince: r.stage === 'awaiting_approval' ? iso(r.awaiting_since) : null,
      cancelledAt: r.stage === 'cancelled' ? iso(r.cancelled_at) : null,
      shippedDate: iso(toDateValue(r.shippedDate) || r.shipped_event_at),
      turnaround: computeTurnaround(r, now),
    }));
  }

  // CSV download for the Reports page's Client Conversion report — same
  // data/date-range rules as getClientConversionReport, just serialized.
  async exportClientConversionCsv(month?: string, dateFrom?: string, dateTo?: string): Promise<string> {
    const rows = await this.getClientConversionReport(month, dateFrom, dateTo);
    const header = ['Client', 'Orders Placed', 'CADs Created', 'Completed (VPO Issued+)', 'Pending CAD', 'Awaiting Quote', 'Awaiting Approval', 'In Revision', 'Cancelled', 'Other', 'Conversion %', 'Revisions', 'Revision Rate %'];
    const lines = [
      header.map(csvEscape).join(','),
      ...rows.map(r => [
        r.client, String(r.ordersPlaced), String(r.cadsCreated), String(r.completed), String(r.pendingCad),
        String(r.awaitingQuote), String(r.awaitingApproval), String(r.revision), String(r.cancelled), String(r.other),
        `${r.conversionPct}%`, String(r.revisions), r.revisionRatePct == null ? '' : `${r.revisionRatePct}%`,
      ].map(csvEscape).join(',')),
    ];
    return lines.join('\n');
  }

  // Excel version of the Client Conversion report: the Summary sheet is the
  // dashboard table as-is (plus totals), All Orders lists every order behind
  // it with its stage — same CLIENT_KEY_SQL / CONVERSION_STAGE_SQL as the
  // report, so filtering All Orders by client + stage reproduces each number
  // in Summary — and Definitions explains every column.
  async exportClientConversionWorkbook(month?: string, dateFrom?: string, dateTo?: string): Promise<Buffer> {
    const { start, end } = this.resolveReportRange(month, dateFrom, dateTo);
    const summary = await this.getClientConversionReport(month, dateFrom, dateTo);
    const labelByKey = new Map(summary.map(r => [r.clientKey, r.client]));

    const orders: any[] = await this.orderRepo.query(
      `WITH cads AS (
         SELECT c."orderId", COUNT(DISTINCT to_char(c."createdAt", 'YYYY-MM-DD'))::int AS revisions
         FROM cad_files c
         WHERE c."designerNotes" IS NULL OR c."designerNotes" NOT IN ('Reference image', 'Customer reference image')
         GROUP BY c."orderId"
       )
       SELECT o.id, o."poNumber", o."refCustomerPo", o."orderType", o."metalType", o."metalColor",
              o."createdAt", o."vpoIssuedAt", o.status, o."quotedCost", o."shippedDate",
              ${APPROVED_AT_SQL('o')} AS approved_at,
              ${AWAITING_SINCE_SQL('o')} AS awaiting_since,
              ${CANCELLED_AT_SQL('o')} AS cancelled_at,
              ${CLIENT_NAME_SQL('o')} AS client_name,
              ${CLIENT_KEY_SQL('o')} AS client_key,
              ${CONVERSION_STAGE_SQL('o')} AS stage,
              ${FIRST_CAD_AT_SQL('o')} AS first_cad_at,
              ${SHIPPED_EVENT_AT_SQL('o')} AS shipped_event_at,
              COALESCE(cd.revisions, 0) AS cads,
              NULLIF(TRIM(CONCAT(u."firstName", ' ', u."lastName")), '') AS rep_name
       FROM orders o
       LEFT JOIN cads cd ON cd."orderId" = o.id::text
       LEFT JOIN companies co ON co.id::text = o."companyId"
       LEFT JOIN users u ON u.id::text = COALESCE(co."salesRepId", o."salesRepId")
       WHERE o."createdAt" BETWEEN $1 AND $2
       ORDER BY o."createdAt" DESC`,
      [start, end],
    );

    const STAGE_LABELS: Record<string, string> = {
      completed: 'Completed', pending_cad: 'Pending CAD', awaiting_quote: 'Awaiting Quote',
      awaiting_approval: 'Awaiting Approval', revision: 'In Revision', cancelled: 'Cancelled', other: 'Other',
    };
    const STATUS_LABELS: Record<string, string> = {
      NEW: 'New', CAD_IN_PROGRESS: 'CAD In Progress', VPO_ISSUED: 'VPO Issued', MANUFACTURED: 'Manufactured',
      SHIPPED: 'Shipped', REPAIR: 'Repair', COMPLETED: 'Completed', CANCELLED: 'Cancelled',
    };
    const periodLabel = dateFrom && dateTo
      ? `${dateFrom} to ${dateTo}`
      : start.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

    const wb = new ExcelJS.Workbook();
    wb.creator = 'JewelFlow OS';
    wb.created = new Date();
    const headerFill: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A2740' } };
    const styleHeader = (row: ExcelJS.Row) => {
      row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      row.eachCell(c => { c.fill = headerFill; c.alignment = { vertical: 'middle', wrapText: true }; });
      row.height = 30;
    };

    // ── Summary ────────────────────────────────────────────────────────────
    const s = wb.addWorksheet('Summary', { views: [{ state: 'frozen', ySplit: 3 }] });
    s.addRow([`Client Conversion — ${periodLabel}`]).font = { bold: true, size: 14 };
    s.addRow([`Orders placed in this period · generated ${new Date().toLocaleString('en-US')}`]).font = { italic: true, color: { argb: 'FF6B7280' } };
    s.columns = [
      { key: 'client', width: 36 }, { key: 'ordersPlaced', width: 13 }, { key: 'cadsCreated', width: 13 },
      { key: 'completed', width: 12 }, { key: 'pendingCad', width: 12 }, { key: 'awaitingQuote', width: 14 },
      { key: 'awaitingApproval', width: 16 }, { key: 'revision', width: 11 }, { key: 'cancelled', width: 11 },
      { key: 'other', width: 9 }, { key: 'conversion', width: 13 },
      { key: 'revisions', width: 11 }, { key: 'revisionRate', width: 13 },
    ];
    styleHeader(s.addRow(['Client', 'Orders Placed', 'CADs Created', 'Completed', 'Pending CAD', 'Awaiting Quote', 'Awaiting Approval', 'In Revision', 'Cancelled', 'Other', 'Conversion %', 'Revisions', 'Revision Rate %']));
    for (const r of summary) {
      s.addRow({ ...r, conversion: r.conversionPct / 100, revisionRate: r.revisionRatePct == null ? null : r.revisionRatePct / 100 });
    }
    const first = 4, last = 3 + summary.length;
    if (summary.length) {
      // Formulas so totals follow any edits, with the computed value cached
      // as `result` so previews that don't recalculate still show numbers.
      type NumKey = 'ordersPlaced' | 'cadsCreated' | 'completed' | 'pendingCad' | 'awaitingQuote' | 'awaitingApproval' | 'revision' | 'cancelled' | 'other' | 'revisions';
      const sumOf = (col: string, key: NumKey) => ({
        formula: `SUM(${col}${first}:${col}${last})`,
        result: summary.reduce((t, r) => t + r[key], 0),
      });
      const totalOrders = summary.reduce((t, r) => t + r.ordersPlaced, 0);
      const totalCompleted = summary.reduce((t, r) => t + r.completed, 0);
      const totalRevisions = summary.reduce((t, r) => t + r.revisions, 0);
      const totalCads = summary.reduce((t, r) => t + r.cadsCreated, 0);
      const total = s.addRow({
        client: 'TOTAL', ordersPlaced: sumOf('B', 'ordersPlaced'), cadsCreated: sumOf('C', 'cadsCreated'), completed: sumOf('D', 'completed'),
        pendingCad: sumOf('E', 'pendingCad'), awaitingQuote: sumOf('F', 'awaitingQuote'), awaitingApproval: sumOf('G', 'awaitingApproval'),
        revision: sumOf('H', 'revision'), cancelled: sumOf('I', 'cancelled'), other: sumOf('J', 'other'),
        conversion: { formula: `IF(B${last + 1}=0,0,D${last + 1}/B${last + 1})`, result: totalOrders ? totalCompleted / totalOrders : 0 },
        revisions: sumOf('L', 'revisions'),
        revisionRate: { formula: `IF(C${last + 1}=0,0,L${last + 1}/C${last + 1})`, result: totalCads ? totalRevisions / totalCads : 0 },
      });
      total.font = { bold: true };
      total.eachCell(c => { c.border = { top: { style: 'thin' } }; });
    }
    s.getColumn('conversion').numFmt = '0.0%';
    s.getColumn('revisionRate').numFmt = '0.0%';
    s.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: 13 } };

    // ── All Orders ─────────────────────────────────────────────────────────
    const o = wb.addWorksheet('All Orders', { views: [{ state: 'frozen', ySplit: 1 }] });
    o.columns = [
      { header: 'Client', key: 'client', width: 32 },
      { header: 'Name on Order', key: 'clientName', width: 28 },
      { header: 'PO Number', key: 'po', width: 12 },
      { header: 'Customer PO#', key: 'custPo', width: 22 },
      { header: 'Order Type', key: 'type', width: 14 },
      { header: 'Metal', key: 'metal', width: 18 },
      { header: 'Placed', key: 'placed', width: 12 },
      { header: 'Stage', key: 'stage', width: 18 },
      { header: 'Status', key: 'status', width: 16 },
      { header: 'Approved', key: 'approved', width: 12 },
      { header: 'VPO Issued', key: 'vpo', width: 12 },
      { header: 'Sent for Approval', key: 'awaitingSince', width: 14 },
      { header: 'Cancelled', key: 'cancelled', width: 12 },
      { header: 'Shipped', key: 'shipped', width: 12 },
      { header: 'CADs Created', key: 'cads', width: 12 },
      { header: 'Revisions', key: 'revisions', width: 10 },
      { header: 'Days to 1st CAD', key: 'tFirstCad', width: 11 },
      { header: 'Approval → VPO (days)', key: 'tVpo', width: 12 },
      { header: 'Approval → Ship (days)', key: 'tShip', width: 12 },
      { header: 'Ship Status', key: 'shipStatus', width: 20 },
      { header: 'Quoted Price', key: 'price', width: 13 },
      { header: 'Sales Rep', key: 'rep', width: 20 },
      { header: 'Open in Dashboard', key: 'link', width: 18 },
    ];
    styleHeader(o.getRow(1));
    const LEVEL_FILL: Record<TurnaroundLevel, string | null> = { ok: null, warn: 'FFFEF3C7', alert: 'FFFECACA', critical: 'FFDC2626' };
    const paint = (cell: ExcelJS.Cell, level: TurnaroundLevel | undefined) => {
      const argb = level && LEVEL_FILL[level];
      if (!argb) return;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
      if (level === 'critical') cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    };
    const now = new Date();
    for (const r of orders) {
      const created = new Date(r.createdAt);
      const t = computeTurnaround({ ...r, cad_versions: r.cads }, now);
      const ship = t.approvalToShip;
      const row = o.addRow({
        client: labelByKey.get(r.client_key) || r.client_name,
        clientName: r.client_name,
        po: r.poNumber,
        custPo: r.refCustomerPo || '',
        type: r.orderType || '',
        metal: [r.metalType, r.metalColor].filter(Boolean).join(' · '),
        placed: created,
        stage: STAGE_LABELS[r.stage] || r.stage,
        status: STATUS_LABELS[r.status] || r.status,
        approved: r.approved_at ? new Date(r.approved_at) : null,
        vpo: r.vpoIssuedAt ? new Date(r.vpoIssuedAt) : null,
        awaitingSince: r.stage === 'awaiting_approval' && r.awaiting_since ? new Date(r.awaiting_since) : null,
        cancelled: r.stage === 'cancelled' && r.cancelled_at ? new Date(r.cancelled_at) : null,
        // pg hands a DATE column back as a JS Date (local midnight), not a
        // 'YYYY-MM-DD' string — interpolating that into a string gave
        // "Invalid Date", which Excel showed as NaN.
        shipped: r.shippedDate
          ? (r.shippedDate instanceof Date
            ? new Date(Date.UTC(r.shippedDate.getFullYear(), r.shippedDate.getMonth(), r.shippedDate.getDate()))
            : new Date(`${String(r.shippedDate).slice(0, 10)}T00:00:00Z`))
          : null,
        cads: Number(r.cads),
        revisions: Math.max(Number(r.cads) - 1, 0),
        tFirstCad: t.firstCad?.days ?? null,
        tVpo: t.approvalToVpo?.days ?? null,
        tShip: ship?.days ?? null,
        shipStatus: !ship ? '' : ship.noDate ? 'Shipped — no date' : ship.open ? 'Not shipped yet' : 'Shipped',
        price: r.quotedCost != null ? Number(r.quotedCost) : null,
        rep: r.rep_name || '',
        link: { text: 'Open', hyperlink: `${this.frontendUrl}/orders/${r.id}` },
      });
      paint(row.getCell('cads'), t.cadVersions?.level);
      paint(row.getCell('tFirstCad'), t.firstCad?.level);
      paint(row.getCell('tVpo'), t.approvalToVpo?.level);
      paint(row.getCell('tShip'), ship?.level);
    }
    o.getColumn('placed').numFmt = 'mmm d, yyyy';
    o.getColumn('vpo').numFmt = 'mmm d, yyyy';
    o.getColumn('approved').numFmt = 'mmm d, yyyy';
    o.getColumn('awaitingSince').numFmt = 'mmm d, yyyy';
    o.getColumn('cancelled').numFmt = 'mmm d, yyyy';
    o.getColumn('shipped').numFmt = 'mmm d, yyyy';
    o.getColumn('price').numFmt = '$#,##0.00';
    o.getColumn('link').font = { color: { argb: 'FF2563EB' }, underline: true };
    o.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 23 } };

    // ── Definitions ────────────────────────────────────────────────────────
    const d = wb.addWorksheet('Definitions');
    d.columns = [{ key: 'term', width: 22 }, { key: 'meaning', width: 110 }];
    styleHeader(d.addRow(['Column', 'Meaning']));
    [
      ['Orders Placed', 'Every order created in the period.'],
      ['CADs Created', 'Design versions: every file uploaded for the same order on the same day counts once; reference/inspiration images are excluded. Can be higher than orders when designs are revised.'],
      ['Completed', 'Reached VPO Issued or beyond (design approved, in production), not cancelled.'],
      ['Pending CAD', 'New, or CAD In Progress at the "Pending CAD" label — waiting on the CAD team.'],
      ['Awaiting Quote', 'CAD uploaded but not yet priced / sent to the customer.'],
      ['Awaiting Approval', 'CAD sent to the customer, waiting for their approval.'],
      ['In Revision', 'Right now, the customer has asked for changes (or rejected the CAD) and is waiting on a new version.'],
      ['Cancelled', 'Orders currently cancelled.'],
      ['Other', 'Anything else — e.g. CAD approved but VPO not issued yet, or a project the customer closed.'],
      ['Conversion %', 'Completed ÷ Orders Placed.'],
      ['Revisions', 'CADs the customer sent back for changes — every CAD version of an order except its latest, counted the same way as CADs Created, including orders that were revised and later approved. On All Orders, Revisions = CADs Created − 1 for each order.'],
      ['Revision Rate %', 'Share of all CADs that were sent back for changes: Revisions ÷ CADs Created. Example: order A was revised twice and approved on the 3rd CAD, order B was revised once and approved on the 2nd CAD — 5 CADs in total, 3 sent back, so 3 ÷ 5 = 60%. Always between 0% and 100%.'],
      ['Sent for Approval', 'All Orders sheet: for orders Awaiting Approval, the date the CAD was sent to the customer.'],
      ['Cancelled (date)', 'All Orders sheet: for cancelled orders, the date the order was cancelled.'],
      ['Day counts', 'All Orders sheet: working days (Mon–Fri, holidays not excluded). Yellow = needs a look, light red = alarm, dark red = red flag. Vow and Vine orders are shown but never highlighted (excluded from these targets for now).'],
      ['Days to 1st CAD', 'Order placed → first design CAD uploaded. Target: same day (0). 1 = yellow, 2+ = red. For orders with no CAD yet, the count so far.'],
      ['CADs Created (colour)', 'Red when the design took more than 2 CADs — the target is approval by the 2nd CAD.'],
      ['Approval → VPO (days)', 'Design approved → VPO issued. Target: same day (0). 1 = yellow, 2+ = red. If the VPO is not issued yet, the count so far.'],
      ['Approval → Ship (days)', `Design approved → order shipped (Shipped date, or the day the status changed to Shipped when the date is blank). Target: ${SHIP_WARN_DAYS} working days. ${SHIP_WARN_DAYS}+ = yellow, ${SHIP_ALERT_DAYS}+ = red, ${SHIP_CRITICAL_DAYS}+ = red flag. If not shipped yet, the count so far.`],
      ['Ship Status', 'Shipped · Not shipped yet (day count still running) · Shipped — no date (status says shipped/completed but no shipped date was entered, so the day count is unknown).'],
      ['Client grouping', 'Names are grouped ignoring capitalization, punctuation and LLC/Inc/Ltd, so "Vow and Vine" and "Vow And Vine LLC" are one client. "Name on Order" in All Orders shows the exact spelling on each order.'],
      ['Tip', 'Every order is in exactly one stage, so filtering All Orders by Client and Stage gives the exact orders behind any number on the Summary sheet.'],
    ].forEach(([term, meaning]) => {
      const row = d.addRow({ term, meaning });
      row.getCell('term').font = { bold: true };
      row.getCell('meaning').alignment = { wrapText: true, vertical: 'top' };
    });

    const buffer = await wb.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  private resolveReportRange(month?: string, dateFrom?: string, dateTo?: string): { start: Date; end: Date } {
    if (dateFrom && dateTo) {
      return { start: new Date(`${dateFrom}T00:00:00`), end: new Date(`${dateTo}T23:59:59.999`) };
    }
    const [year, mon] = (month || new Date().toISOString().slice(0, 7)).split('-').map(Number);
    return { start: new Date(year, mon - 1, 1), end: new Date(year, mon, 0, 23, 59, 59, 999) };
  }

  // Order list behind one Top Customers row — same grouping key
  // (storeName/customerFullName/'Unknown') as the ranking itself, so the
  // drill-down always matches what was counted.
  async getTopCustomerOrders(customer: string, month?: string, dateFrom?: string, dateTo?: string) {
    const { start, end } = this.resolveReportRange(month, dateFrom, dateTo);
    const rows = await this.orderRepo.createQueryBuilder('o')
      .select('o.id', 'id')
      .addSelect('o.poNumber', 'poNumber')
      .addSelect('o.status', 'status')
      .addSelect('o.createdAt', 'createdAt')
      .where('o.createdAt BETWEEN :start AND :end', { start, end })
      .andWhere(`COALESCE(NULLIF(o.storeName, ''), NULLIF(o.customerFullName, ''), 'Unknown') = :customer`, { customer })
      .orderBy('o.createdAt', 'DESC')
      .getRawMany();
    return rows;
  }

  // Order list behind one Top Sales Reps row — every order under that rep's
  // *effective* ownership (own salesRepId stamp, or their customer's company's
  // current salesRepId), matching the same rule the ranking query uses.
  async getTopSalesRepOrders(repId: string, month?: string, dateFrom?: string, dateTo?: string) {
    const { start, end } = this.resolveReportRange(month, dateFrom, dateTo);
    const rows = await this.orderRepo.query(
      `WITH order_reps AS (
         SELECT o.id, o."poNumber", o.status, o."createdAt", o."storeName", o."customerFullName",
                COALESCE(
                  (SELECT c."salesRepId" FROM companies c WHERE c.id::text = o."companyId"),
                  o."salesRepId"
                ) AS "repId"
         FROM orders o
         WHERE o."createdAt" BETWEEN $1 AND $2
       )
       SELECT id, "poNumber", status, "createdAt", "storeName", "customerFullName"
       FROM order_reps
       WHERE "repId" = $3
       ORDER BY "createdAt" DESC`,
      [start, end, repId],
    );
    return rows;
  }

  private applyRoleScope(qb: SelectQueryBuilder<Order>, user?: OrdersUser): void {
    if (user?.role === 'CUSTOMER') {
      // Companies share order visibility — a teammate sees every order placed
      // by anyone at their company, not just their own.
      qb.andWhere(
        '(order.customerEmail = :email OR order.customerId = :uid OR (order.companyId IS NOT NULL AND order.companyId = :companyId))',
        { email: user.email, uid: user.id, companyId: user.companyId ?? null },
      );
    } else if (user?.role === 'SALES_REP') {
      // Falls back to company membership, not just the order's own salesRepId
      // stamp — that field is denormalized at creation time, so an order
      // whose customer was later merged into (or reassigned within) this
      // rep's company shouldn't disappear from their queue.
      qb.andWhere(
        // companyId is stored as varchar, not uuid — cast c.id or Postgres
        // rejects the IN() comparison outright ("operator does not exist:
        // character varying = uuid").
        '(order.salesRepId = :salesRepId OR (order.companyId IS NOT NULL AND order.companyId IN (SELECT c.id::text FROM companies c WHERE c."salesRepId" = :salesRepId)))',
        { salesRepId: user.id },
      );
    } else if (user?.role === 'CAD_DESIGNER') {
      qb.andWhere('order.status IN (:...cadStatuses)', { cadStatuses: CAD_STATUSES });
    } else if (user?.role === 'FACTORY_MANAGER' || user?.role === 'FACTORY_VIEWER') {
      // Invisible until Admin/Authorizer assigns this order to this user's factory.
      // FACTORY_VIEWER shares this exact scoping — it's the read-only
      // counterpart to FACTORY_MANAGER, blocked from mutating actions elsewhere.
      qb.andWhere('order.status IN (:...factoryStatuses)', {
        factoryStatuses: [OrderStatus.VPO_ISSUED, OrderStatus.MANUFACTURED],
      });
      qb.andWhere('order.assignedFactory = :assignedFactory', { assignedFactory: user.assignedFactory ?? null });
    } else if (user?.role === 'STONE_MANAGER') {
      // Invisible until Admin/Authorizer assigns this order to this user's supply source.
      qb.andWhere('order.status = :vpoStatus', { vpoStatus: OrderStatus.VPO_ISSUED });
      qb.andWhere('(order.stoneStatus = :pendingStone OR order.stoneStatus IS NULL)', { pendingStone: 'PENDING_STONE' });
      qb.andWhere('order.supplySource = :assignedSupplySource', { assignedSupplySource: user.assignedSupplySource ?? null });
    }
  }

  // Filters shared between the paginated list (findAll) and the per-status
  // tab counts (getStatusCounts) — everything except status/cadSubFilter/
  // stoneSubFilter, which each caller applies on its own terms.
  private applyCommonFilters(qb: SelectQueryBuilder<Order>, filters: Pick<OrderFilterDto, 'assignedFactory' | 'supplySource' | 'hasCustomerMessage' | 'specialWebOrder' | 'igiNeeded' | 'search' | 'dateFrom' | 'dateTo'>): void {
    if (filters.igiNeeded === 'true') qb.andWhere(DS_ORDER_SQL('"order"'), { dsEmail: DS_ORDER_EMAIL });
    if (filters.assignedFactory) qb.andWhere('order.assignedFactory = :assignedFactory', { assignedFactory: filters.assignedFactory });
    if (filters.supplySource) qb.andWhere('order.supplySource = :filterSupplySource', { filterSupplySource: filters.supplySource });
    if (filters.specialWebOrder === 'true') qb.andWhere('order.externalSource = :specialWebSource', { specialWebSource: 'Special Web Order' });

    // "Customer texted" — orders with an UNREAD customer chat message: the
    // customer has posted at least one, and no staff member has opened the
    // conversation since. Team-wide, not per-viewer — once ANY staff member
    // reads it (order_conversation_reads.lastReadAt, the same table "Seen by"
    // reads from), it drops out of this filter for everyone, not just for
    // whoever read it.
    if (filters.hasCustomerMessage === 'true') {
      // order_messages.orderId / order_conversation_reads.orderId are varchar
      // while orders.id is uuid — same mismatch as order.companyId vs
      // companies.id above, needs an explicit cast or Postgres rejects the
      // comparison outright. Casting both sides to text (not just the uuid
      // side) so this doesn't assume the exact column type, which has drifted
      // between environments before on this project.
      // order.id::text (cast glued directly onto the column) defeats
      // TypeORM's reserved-word alias quoting for "order", sending the bare
      // keyword straight to Postgres and causing a syntax error. Parenthesizing
      // the column keeps a terminator right after it so TypeORM still quotes it.
      qb.andWhere(`
        EXISTS (SELECT 1 FROM order_messages om WHERE om."orderId"::text = (order.id)::text AND om."authorRole" = 'CUSTOMER')
        AND NOT EXISTS (
          SELECT 1 FROM order_conversation_reads ocr
          WHERE ocr."orderId"::text = (order.id)::text
            AND ocr."lastReadAt" >= (
              SELECT MAX(om2."createdAt") FROM order_messages om2
              WHERE om2."orderId"::text = (order.id)::text AND om2."authorRole" = 'CUSTOMER'
            )
        )
      `);
    }

    if (filters.search) {
      const escaped = filters.search.replace(/[%_\\]/g, c => `\\${c}`);
      qb.andWhere(
        '(order.poNumber ILIKE :s OR order.storeName ILIKE :s OR order.kiraSkuNumber ILIKE :s OR order.customerFullName ILIKE :s OR order.customerEmail ILIKE :s OR order.vendorName ILIKE :s OR order.refCustomerPo ILIKE :s)',
        { s: `%${escaped}%` },
      );
    }
    if (filters.dateFrom) {
      qb.andWhere('order.createdAt >= :dateFrom', { dateFrom: new Date(filters.dateFrom) });
    }
    if (filters.dateTo) {
      const to = new Date(filters.dateTo);
      to.setHours(23, 59, 59, 999);
      qb.andWhere('order.createdAt <= :dateTo', { dateTo: to });
    }
  }

  // Shared by findAll() and exportOrdersListCsv() — every filter the Orders
  // list page can have active (status tab, CAD/stone sub-filter, factory,
  // supplier, date range, search) except pagination and sort, which each
  // caller applies on top for its own purpose (a page of results vs. every
  // matching row for export).
  // Without this, a project closed via "Close Project" or auto-archived
  // after 30 days (isArchived=true, status left untouched — see
  // closeProjectByCustomer/autoArchiveOrder) would keep showing under its
  // original status tab forever, on every role's list, not just the
  // customer's own. Applies across every role — Admin/Authorizer/Sales Rep
  // get a dedicated Archived tab on the internal Orders list the same way
  // the customer dashboard does; CAD Designer and the factory/stone roles
  // are unaffected in practice since archived projects are always still
  // CAD_IN_PROGRESS, which those roles' own status scoping already narrows
  // around. filters.archived==='true' requests the dedicated Archived tab
  // itself; otherwise every normal tab (including "All") excludes
  // archived-closed orders. Already-cancelled orders (also isArchived=true)
  // are excluded from the Archived tab and left alone everywhere else —
  // they keep appearing under the existing Cancelled tab exactly as before,
  // since an explicit status=CANCELLED filter satisfies either branch below.
  private applyArchiveScope(qb: SelectQueryBuilder<Order>, filters: Pick<OrderFilterDto, 'archived'>): void {
    if (filters.archived === 'true') {
      qb.andWhere('order.isArchived = true').andWhere('order.status != :archivedExclCancelled', { archivedExclCancelled: OrderStatus.CANCELLED });
    } else {
      qb.andWhere('(order.isArchived = false OR order.status = :archivedExclCancelled)', { archivedExclCancelled: OrderStatus.CANCELLED });
    }
  }

  private buildOrdersQuery(filters: OrderFilterDto, user?: OrdersUser): SelectQueryBuilder<Order> {
    const qb = this.orderRepo.createQueryBuilder('order');
    this.applyRoleScope(qb, user);
    this.applyArchiveScope(qb, filters);

    if (filters.status) qb.andWhere('order.status = :status', { status: filters.status });

    // CAD sub-filters (applied server-side so pagination is accurate).
    // Must agree with the frontend's getCadSubLabel(), which treats
    // sentToCustomer as authoritative — an order already sent to the
    // customer reads "Awaiting Approval" even if its cadSubStatus was left
    // at PENDING/NULL. Without the sentToCustomer checks here, such orders
    // showed up under Pending CAD and were missing from Awaiting Approval.
    if (filters.cadSubFilter === 'cad_pending')
      qb.andWhere(`(${PENDING_CAD_SQL(qbCol)})`);
    else if (filters.cadSubFilter === 'cad_awaiting_quote')
      qb.andWhere('(order.cadSubStatus = :csUploaded AND order.sentToCustomer IS NOT TRUE)', { csUploaded: 'UPLOADED' });
    else if (filters.cadSubFilter === 'cad_awaiting_approval')
      qb.andWhere('(order.sentToCustomer = true AND (order.cadSubStatus IS NULL OR order.cadSubStatus IN (:...csAwaiting)))', { csAwaiting: ['PENDING', 'UPLOADED'] });
    else if (filters.cadSubFilter === 'cad_revision')
      qb.andWhere('order.cadSubStatus = :csRevision', { csRevision: 'REVISION' });
    else if (filters.cadSubFilter === 'cad_approved')
      qb.andWhere('order.cadSubStatus = :csApproved', { csApproved: 'APPROVED' });

    // Stone sub-filters
    // Mounting Only orders never get a stone supplier (see needsStoneSupplier),
    // so for them only a missing factory counts as unassigned — otherwise
    // they stayed under "Assign Supplier" forever after being assigned.
    if (filters.stoneSubFilter === 'stone_unassigned')
      qb.andWhere(`(order.assignedFactory IS NULL OR (order.supplySource IS NULL AND order.mountingOption IS DISTINCT FROM 'Mounting Only'))`);
    else if (filters.stoneSubFilter === 'stone_pending')
      qb.andWhere('order.assignedFactory IS NOT NULL AND order.supplySource IS NOT NULL')
        .andWhere('(order.stoneStatus IS NULL OR order.stoneStatus = :spPending)', { spPending: 'PENDING_STONE' });
    else if (filters.stoneSubFilter === 'stone_received')
      qb.andWhere('order.stoneStatus = :spReceived', { spReceived: 'STONE_RECEIVED' });

    this.applyCommonFilters(qb, filters);
    return qb;
  }

  async findAll(filters: OrderFilterDto, user?: OrdersUser) {
    const qb = this.buildOrdersQuery(filters, user);
    qb.orderBy('order.isPriorityCustomer', 'DESC')
      .addOrderBy('order.createdAt', filters.sortOrder === 'asc' ? 'ASC' : 'DESC')
      .skip(filters.offset || 0)
      .take(filters.limit || 50);
    const [orders, total] = await qb.getManyAndCount();
    return { orders, total };
  }

  // Effective sales rep per order for CSV exports — same rule as findOne()'s
  // assignedSalesRepName: the company's *current* rep, else the order's own
  // stamped salesRepId. (order.salesRepName is the creator, shown separately
  // as "Created By".) Batched: one company query and one user query total.
  private async resolveSalesRepNames(orders: Order[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (!orders.length) return names;
    const companyIds = Array.from(new Set(orders.map(o => o.companyId).filter(Boolean))) as string[];
    const companies = companyIds.length
      ? await this.companyRepo.find({ where: { id: In(companyIds) }, select: ['id', 'salesRepId'] })
      : [];
    const companyRep = new Map(companies.map(c => [c.id, c.salesRepId]));
    const repIdByOrder = new Map<string, string>();
    for (const o of orders) {
      const repId = (o.companyId && companyRep.get(o.companyId)) || o.salesRepId;
      if (repId) repIdByOrder.set(o.id, repId);
    }
    const repIds = Array.from(new Set(repIdByOrder.values()));
    if (!repIds.length) return names;
    const reps = await this.userRepo.find({ where: { id: In(repIds) }, select: ['id', 'firstName', 'lastName', 'email'] });
    const repName = new Map(reps.map(r => [r.id, `${r.firstName || ''} ${r.lastName || ''}`.trim() || r.email]));
    for (const [orderId, repId] of repIdByOrder) {
      const n = repName.get(repId);
      if (n) names.set(orderId, n);
    }
    return names;
  }

  // Exports every order matching the Orders list page's current filters —
  // not just the current page — as a CSV. Same role-scoping/redaction as the
  // existing VPO-issued export (buildOrderCsvColumns), just sourced from
  // whatever the list is actually showing right now instead of a fixed
  // VPO_ISSUED/MANUFACTURED/COMPLETED status.
  async exportOrdersListCsv(filters: OrderFilterDto, user?: OrdersUser): Promise<string> {
    const qb = this.buildOrdersQuery(filters, user);
    qb.orderBy('order.isPriorityCustomer', 'DESC')
      .addOrderBy('order.createdAt', filters.sortOrder === 'asc' ? 'ASC' : 'DESC');
    const orders = await qb.getMany();
    const isFactory = user?.role === UserRole.FACTORY_MANAGER || user?.role === UserRole.FACTORY_VIEWER;
    return ordersToCsv(orders, buildOrderCsvColumns(isFactory, isFactory ? undefined : await this.resolveSalesRepNames(orders)));
  }

  // Powers the count badge on each status tab on the Orders list — same
  // role-scoping and side filters (factory/supplySource/date/search/customer
  // message) as findAll, minus status itself, grouped by status so every tab
  // gets an accurate count for "if I clicked this tab right now." Also
  // includes the two CAD sub-filter pseudo-statuses (cad_pending/cad_revision)
  // the CAD Designer role's own tab set uses instead of real statuses.
  async getStatusCounts(filters: Pick<OrderFilterDto, 'assignedFactory' | 'supplySource' | 'hasCustomerMessage' | 'specialWebOrder' | 'search' | 'dateFrom' | 'dateTo'>, user?: OrdersUser): Promise<Record<string, number>> {
    const qb = this.orderRepo.createQueryBuilder('order');
    this.applyRoleScope(qb, user);
    // Every normal tab's badge (including "All") excludes archived-closed
    // orders, regardless of which tab is currently selected — see
    // applyArchiveScope. The Archived tab gets its own count below, same
    // pattern as the CAD_DESIGNER pseudo-statuses further down.
    this.applyArchiveScope(qb, {});
    this.applyCommonFilters(qb, filters);

    const rows = await qb.select('order.status', 'status').addSelect('COUNT(*)', 'count').groupBy('order.status').getRawMany();
    const counts: Record<string, number> = {};
    let all = 0;
    for (const r of rows) {
      const n = parseInt(r.count, 10);
      counts[r.status] = n;
      all += n;
    }
    counts[''] = all;

    {
      const archivedQb = this.orderRepo.createQueryBuilder('order');
      this.applyRoleScope(archivedQb, user);
      this.applyArchiveScope(archivedQb, { archived: 'true' });
      this.applyCommonFilters(archivedQb, filters);
      counts['archived'] = await archivedQb.getCount();
    }

    if (user?.role === 'CAD_DESIGNER') {
      const buildSubQb = () => {
        const q = this.orderRepo.createQueryBuilder('order');
        this.applyRoleScope(q, user);
        this.applyArchiveScope(q, {});
        this.applyCommonFilters(q, filters);
        return q;
      };
      const [pending, revision] = await Promise.all([
        buildSubQb().andWhere(`(${PENDING_CAD_SQL(qbCol)})`).getCount(),
        buildSubQb().andWhere('order.cadSubStatus = :csRevision', { csRevision: 'REVISION' }).getCount(),
      ]);
      counts['cad_pending'] = pending;
      counts['cad_revision'] = revision;
    }

    return counts;
  }

  // Admin/Authorizer export of the VPO Issued list — mirrors what's on the
  // order detail page (product specs, customer info, pricing, assignment,
  // timeline) but never reference images, CAD design files, or the
  // conversation thread, since those live in separate tables entirely and
  // aren't part of the Order row this reads from. The date filter applies to
  // vpoIssuedAt, not createdAt — this list is about when an order was
  // approved into production, not when it was first placed.
  //
  // A Factory Manager can also hit this — scoped to their own assignedFactory
  // (same visibility rule as findAll()) and stripped of the same fields
  // FactoryRedactionInterceptor hides everywhere else (pricing, customer
  // identity), plus the reference link, since that's the closest thing to a
  // "reference image" this row has.
  async exportVpoIssuedCsv(dateFrom?: string, dateTo?: string, user?: { role: string; assignedFactory?: string | null }, orderIds?: string[], status?: OrderStatus, igiNeeded?: boolean): Promise<string> {
    const isFactory = user?.role === UserRole.FACTORY_MANAGER || user?.role === UserRole.FACTORY_VIEWER;

    const where: any = {};
    if (isFactory) where.assignedFactory = user?.assignedFactory ?? null;
    if (orderIds?.length) {
      // An explicit selection overrides both the status and the date range —
      // the caller picked exactly which orders they want.
      where.id = In(orderIds);
    } else {
      where.status = status && Object.values(OrderStatus).includes(status) ? status : OrderStatus.VPO_ISSUED;
      if (dateFrom || dateTo) {
        const from = dateFrom ? new Date(`${dateFrom}T00:00:00`) : new Date('1970-01-01');
        const to = dateTo ? new Date(`${dateTo}T23:59:59.999`) : new Date();
        where.vpoIssuedAt = Between(from, to);
      }
    }
    let orders = await this.orderRepo.find({ where, order: { vpoIssuedAt: 'DESC' } });
    if (igiNeeded) orders = orders.filter(o => isDsOrder(o));
    return ordersToCsv(orders, buildOrderCsvColumns(isFactory, isFactory ? undefined : await this.resolveSalesRepNames(orders)));
  }

  // "For RightClick" — one row per selected order, in the shape our ERP's
  // "New SKU" import expects. companycode/inventorylocationcode branch on
  // whether the order's diamond is natural or lab-grown; vendor_no is looked
  // up per assigned factory. Partial (not every factory has a code yet) — any
  // factory added later via Settings needs its real RightClick vendor number
  // added here before this export is useful for it; until then it exports blank.
  private static readonly FACTORY_VENDOR_CODES: Partial<Record<string, string>> = {
    [Factory.CREATIONS]:      'V00252',
    [Factory.KAMA_JEWELRY]:   'V16206',
    [Factory.UNIQUE_DESIGNS]: 'V00057',
    [Factory.JEWEL_ONE]:      'V00064',
  };

  async exportOrderSkuCsv(orderIds: string[]): Promise<string> {
    const orders = orderIds.length
      ? await this.orderRepo.find({ where: { id: In(orderIds) } })
      : [];

    const columns: { header: string; value: (o: Order) => string }[] = [
      {
        header: 'interchange_companycode',
        value: o => isNaturalDiamond(o.diamondType) ? 'KJI-N' : 'KJI-J',
      },
      {
        header: 'interchange_inventorylocationcode',
        value: o => isNaturalDiamond(o.diamondType) ? 'CUS-NAT' : 'CUS',
      },
      { header: 'interchange_code', value: o => o.kiraSkuNumber || '' },
      { header: 'interchange_description', value: o => buildOrderSpecDescription(o) },
      {
        header: 'interchange_vendor_no',
        value: o => (o.assignedFactory && OrdersService.FACTORY_VENDOR_CODES[o.assignedFactory]) || '',
      },
    ];

    return ordersToCsv(orders, columns);
  }

  // "RightClick Orders" — one row per selected order, in the shape the ERP's
  // "New Order" import template expects. Fields marked "by default same
  // always" in that template are hardcoded; interchange_date/ship_date are
  // both just today's date (the file's own download date); interchange_line_no
  // is always "1" since each order maps to a single SKU/line.
  async exportRightClickOrdersCsv(orderIds: string[]): Promise<string> {
    const orders = orderIds.length
      ? await this.orderRepo.find({ where: { id: In(orderIds) } })
      : [];

    const todayMDY = formatDateMDY(new Date());

    const columns: { header: string; value: (o: Order) => string }[] = [
      { header: 'interchange_customer_no', value: o => o.customerCode || '' },
      { header: 'interchange_po', value: o => o.poNumber || '' },
      { header: 'interchange_reference', value: () => '' },
      { header: 'interchange_order_type', value: () => 'Asset' },
      { header: 'interchange_date', value: () => todayMDY },
      { header: 'interchange_ship_date', value: () => todayMDY },
      { header: 'interchange_shipviacode', value: () => 'PICKUP' },
      { header: 'interchange_order_notes', value: o => buildOrderSpecDescription(o) },
      { header: 'interchange_line_no', value: () => '1' },
      { header: 'interchange_item', value: o => o.kiraSkuNumber || '' },
      { header: 'interchange_item_quantity', value: o => String(o.quantity ?? '') },
      { header: 'interchange_item_price', value: o => o.quotedCost != null ? String(o.quotedCost) : '' },
      { header: 'interchange_item_discountpercent', value: () => '' },
      { header: 'interchange_item_notes', value: () => '' },
      { header: 'interchange_item_createpo', value: () => 'TRUE' },
    ];

    return ordersToCsv(orders, columns);
  }

  // Runs every day at 8:00 PM America/New_York — sends each factory (any
  // Factory enum value with at least one order assigned to it "today", by NY
  // wall-clock) a CSV of just those orders, to the same recipients who get
  // the "order assigned to your factory" alert in assignSupplier() (tagged
  // FACTORY_MANAGER users + STANDING_FACTORY_RECIPIENTS). "Assigned today" is
  // read off order.factoryAlertedAt — when that factory was first sent the
  // order (see notifyFactoryAssigned) — not vpoIssuedAt, since an order can
  // sit VPO_ISSUED unassigned for days before someone runs assignSupplier.
  @Cron('0 20 * * *', { timeZone: 'America/New_York' })
  async sendScheduledDailyFactoryDigest(): Promise<void> {
    await this.sendDailyFactoryDigest(new Date());
  }

  async sendDailyFactoryDigest(at: Date): Promise<void> {
    const { start, end } = zonedDayBoundsUtc('America/New_York', at);
    // Orders whose factory was first sent the "[New Order]" alert today —
    // not every SUPPLIER_ASSIGNED event, which also fires when only the stone
    // supplier is set or changed and used to re-list orders the factory
    // already had from an earlier day.
    const orders = (await this.orderRepo.find({
      where: { factoryAlertedAt: Between(start, end), status: Not(OrderStatus.CANCELLED) },
      order: { poNumber: 'ASC' },
    })).filter(o => o.assignedFactory && o.assignedFactory === o.factoryAlertedFor);
    if (!orders.length) return;

    const ordersByFactory = new Map<string, Order[]>();
    for (const o of orders) {
      if (!o.assignedFactory) continue;
      if (!ordersByFactory.has(o.assignedFactory)) ordersByFactory.set(o.assignedFactory, []);
      ordersByFactory.get(o.assignedFactory)!.push(o);
    }

    const dateLabel = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
    const columns = buildOrderCsvColumns(true);

    for (const [factory, factoryOrders] of ordersByFactory) {
      const factoryUsers = await this.userRepo.find({ where: { assignedFactory: factory } });
      const recipients = Array.from(new Set([
        ...factoryUsers.map(u => u.email).filter(Boolean),
        ...(STANDING_FACTORY_RECIPIENTS[factory] || []),
      ]));
      if (!recipients.length) {
        const msg = `Daily factory digest for "${factory}" has ${factoryOrders.length} order(s) but no email recipients configured (no tagged FACTORY_MANAGER, no STANDING_FACTORY_RECIPIENTS entry).`;
        this.logger.error(msg);
        Sentry.captureMessage(msg, 'error');
        continue;
      }

      const csv = ordersToCsv(factoryOrders, columns);
      const factoryLabel = CSV_FACTORY_LABELS[factory] || factory;
      await this.emailService.send({
        to: recipients,
        subject: `${factoryLabel} — Orders Assigned Today (${dateLabel})`,
        html: `<p style="font-family:'DM Sans',Helvetica,Arial,sans-serif;font-size:14px;color:#1A2740">${factoryOrders.length} order${factoryOrders.length === 1 ? '' : 's'} assigned to ${factoryLabel} today (${dateLabel}) — attached as CSV.</p>`,
        attachments: [{ filename: `${factory.toLowerCase().replace(/_/g, '-')}-orders-${dateLabel}.csv`, content: Buffer.from(csv, 'utf-8') }],
      }).catch(err => {
        this.logger.warn(`Daily factory digest email failed for "${factory}":`, err);
        Sentry.captureException(err);
      });
    }
  }

  // ── Monthly feedback digest + follow-ups ──────────────────────────────
  // Runs every Thursday 9am America/New_York. The digest itself only ever
  // sends on the first Thursday of the month (day-of-month <= 7 guarantees
  // that — every other Thursday it's a no-op); follow-ups run every Thursday
  // regardless, since each is gated on business-days-elapsed from its own
  // order's feedbackRequestedAt rather than on a calendar date. Combining
  // both into one cron keeps them from drifting out of sync if one is ever
  // rescheduled independently.
  @Cron('0 9 * * 4', { timeZone: 'America/New_York' })
  async sendScheduledFeedbackDigestAndFollowups(): Promise<void> {
    const now = new Date();
    if (now.getDate() <= 7) {
      await this.sendMonthlyFeedbackDigest(now);
    }
    await this.sendFeedbackFollowups(now);
  }

  // One combined email per customer covering every order they had marked
  // COMPLETED in the previous calendar month — not one email per order, the
  // way this used to fire instantly off each individual completion.
  // feedbackRequestedAt (set on every order in the batch, all to the same
  // timestamp) is both the "don't re-include next month" guard and the
  // shared anchor sendFeedbackFollowups uses below.
  async sendMonthlyFeedbackDigest(now: Date): Promise<void> {
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const end = new Date(now.getFullYear(), now.getMonth(), 1);

    const completed = await this.orderRepo.find({
      where: { status: OrderStatus.COMPLETED, completedAt: Between(start, end), feedbackRequestedAt: IsNull() },
    });

    const byCustomer = new Map<string, Order[]>();
    for (const order of completed) {
      if (!order.customerEmail || !order.trackingToken) continue;
      const key = order.customerEmail.toLowerCase();
      if (!byCustomer.has(key)) byCustomer.set(key, []);
      byCustomer.get(key)!.push(order);
    }

    for (const orders of byCustomer.values()) {
      await this.emailService.sendMonthlyFeedbackDigest({
        to: orders[0].customerEmail!,
        customerName: orders[0].customerFullName || orders[0].storeName || 'Valued Customer',
        orders: orders.map(o => ({ poNumber: o.poNumber, orderType: o.orderType || '—', trackingToken: o.trackingToken! })),
      }).catch(err => this.logger.warn('Monthly feedback digest email failed:', err));

      await this.orderRepo.update(orders.map(o => o.id), { feedbackRequestedAt: now });
    }
  }

  async sendFeedbackFollowups(now: Date): Promise<void> {
    await this.sendFeedbackFollowupStage(now, 5, 'feedbackFollowup1SentAt');
    await this.sendFeedbackFollowupStage(now, 10, 'feedbackFollowup2SentAt');
  }

  // Calendar-day prefilter (LessThanOrEqual) can only over-select, never miss
  // a row — same reasoning as the CAD approval-stall survey's own cutoff —
  // with the exact business-day check applied per candidate right after.
  private async sendFeedbackFollowupStage(
    now: Date,
    businessDaysThreshold: number,
    sentAtField: 'feedbackFollowup1SentAt' | 'feedbackFollowup2SentAt',
  ): Promise<void> {
    const cutoff = new Date(now.getTime() - businessDaysThreshold * 24 * 60 * 60 * 1000);
    const candidates = await this.orderRepo.find({
      where: {
        feedbackRequestedAt: LessThanOrEqual(cutoff),
        feedbackRespondedAt: IsNull(),
        [sentAtField]: IsNull(),
      } as any,
    });

    const byCustomer = new Map<string, Order[]>();
    for (const order of candidates) {
      if (!order.feedbackRequestedAt || !order.customerEmail || !order.trackingToken) continue;
      if (businessDaysElapsed(new Date(order.feedbackRequestedAt), now) < businessDaysThreshold) continue;
      const key = order.customerEmail.toLowerCase();
      if (!byCustomer.has(key)) byCustomer.set(key, []);
      byCustomer.get(key)!.push(order);
    }

    for (const orders of byCustomer.values()) {
      await this.emailService.sendMonthlyFeedbackDigest({
        to: orders[0].customerEmail!,
        customerName: orders[0].customerFullName || orders[0].storeName || 'Valued Customer',
        orders: orders.map(o => ({ poNumber: o.poNumber, orderType: o.orderType || '—', trackingToken: o.trackingToken! })),
        isReminder: true,
      }).catch(err => this.logger.warn('Feedback digest follow-up email failed:', err));

      await this.orderRepo.update(orders.map(o => o.id), { [sentAtField]: now } as any);
    }
  }

  async findOne(id: string, user?: { id?: string; email: string; role: string; companyId?: string | null; assignedFactory?: string | null; assignedSupplySource?: string | null }): Promise<Order & { companyViewerAccessEnabled?: boolean; assignedSalesRepName?: string | null; assignedSalesRepEmail?: string | null }> {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException(`Order ${id} not found`);

    if (user?.role === 'CUSTOMER'
        && order.customerEmail !== user.email
        && order.customerId !== user.id
        && !(user.companyId && order.companyId === user.companyId)) {
      throw new NotFoundException(`Order ${id} not found`);
    }

    if (user?.role === 'SALES_REP' && user.id && order.salesRepId !== user.id) {
      // Same company-membership fallback as findAll() — order.salesRepId is
      // a denormalized stamp, so also allow via a teammate whose salesRepId
      // (kept in sync per company) matches this rep.
      const viaCompany = order.companyId
        ? await this.userRepo.findOne({ where: { companyId: order.companyId, salesRepId: user.id } })
        : null;
      if (!viaCompany) {
        throw new NotFoundException(`Order ${id} not found`);
      }
    }

    // Invisible until Admin/Authorizer assigns this order to this user's factory.
    // FACTORY_VIEWER shares this exact scoping (read-only counterpart to FACTORY_MANAGER).
    if ((user?.role === 'FACTORY_MANAGER' || user?.role === 'FACTORY_VIEWER') && (
      (order.status !== OrderStatus.VPO_ISSUED && order.status !== OrderStatus.MANUFACTURED) ||
      !order.assignedFactory || order.assignedFactory !== user.assignedFactory
    )) {
      throw new NotFoundException(`Order ${id} not found`);
    }

    // Invisible until Admin/Authorizer assigns this order to this user's supply source.
    if (user?.role === 'STONE_MANAGER' && (
      !order.supplySource || order.supplySource !== user.assignedSupplySource
    )) {
      throw new NotFoundException(`Order ${id} not found`);
    }

    // The 3D viewer slot is gated per-company (see Company.viewerAccessEnabled),
    // not stored on the order itself, so it stays live if the company's access
    // is toggled after the order was created.
    const company = order.companyId ? await this.companyRepo.findOne({ where: { id: order.companyId } }) : null;

    // Effective sales rep — same rule as getTopSalesRepsReport(): the
    // company's *current* rep, else the order's own stamped salesRepId.
    // order.salesRepName is the order's creator, not necessarily the rep.
    const repId = company?.salesRepId || order.salesRepId;
    const rep = repId ? await this.userRepo.findOne({ where: { id: repId }, select: ['id', 'firstName', 'lastName', 'email'] }) : null;

    return {
      ...order,
      companyViewerAccessEnabled: company?.viewerAccessEnabled ?? false,
      assignedSalesRepName: rep ? (`${rep.firstName || ''} ${rep.lastName || ''}`.trim() || rep.email) : null,
      assignedSalesRepEmail: rep?.email || null,
    };
  }

  // Reuses findOne()'s per-role visibility checks (it throws NotFoundException
  // for anything the user shouldn't see) instead of re-deriving the rules —
  // used by the chat gateway to gate room joins to orders the socket's user
  // can actually access.
  async canUserAccessOrder(id: string, user?: { id?: string; email: string; role: string; companyId?: string | null; assignedFactory?: string | null; assignedSupplySource?: string | null }): Promise<boolean> {
    try {
      await this.findOne(id, user);
      return true;
    } catch {
      return false;
    }
  }

  // Order IDs this user is allowed to see, or null if their role has no extra
  // restriction (Admin/Authorizer see everything) — same scoping as findAll()'s
  // role branch above, factored out for reuse by global message search.
  async getVisibleOrderIds(user?: { id: string; email: string; role: string; companyId?: string | null; assignedFactory?: string | null; assignedSupplySource?: string | null }): Promise<string[] | null> {
    if (!user) return null;
    const qb = this.orderRepo.createQueryBuilder('order').select('order.id', 'id');

    if (user.role === 'CUSTOMER') {
      qb.andWhere(
        '(order.customerEmail = :email OR order.customerId = :uid OR (order.companyId IS NOT NULL AND order.companyId = :companyId))',
        { email: user.email, uid: user.id, companyId: user.companyId ?? null },
      );
    } else if (user.role === 'SALES_REP') {
      qb.andWhere(
        '(order.salesRepId = :salesRepId OR (order.companyId IS NOT NULL AND order.companyId IN (SELECT c.id::text FROM companies c WHERE c."salesRepId" = :salesRepId)))',
        { salesRepId: user.id },
      );
    } else if (user.role === 'CAD_DESIGNER') {
      qb.andWhere('order.status IN (:...cadStatuses)', { cadStatuses: CAD_STATUSES });
    } else if (user.role === 'FACTORY_MANAGER' || user.role === 'FACTORY_VIEWER') {
      qb.andWhere('order.status IN (:...factoryStatuses)', { factoryStatuses: [OrderStatus.VPO_ISSUED, OrderStatus.MANUFACTURED] });
      qb.andWhere('order.assignedFactory = :assignedFactory', { assignedFactory: user.assignedFactory ?? null });
    } else if (user.role === 'STONE_MANAGER') {
      qb.andWhere('order.status = :vpoStatus', { vpoStatus: OrderStatus.VPO_ISSUED });
      qb.andWhere('(order.stoneStatus = :pendingStone OR order.stoneStatus IS NULL)', { pendingStone: 'PENDING_STONE' });
      qb.andWhere('order.supplySource = :assignedSupplySource', { assignedSupplySource: user.assignedSupplySource ?? null });
    } else {
      return null; // ADMIN, AUTHORIZER, and any other unlisted role: unrestricted
    }

    const rows = await qb.getRawMany();
    return rows.map(r => r.id);
  }

  // New style: "C00001", "C00002", ... Legacy "CO#####" orders (and the
  // embedded "KJ-2026-XXXX (CO#####)" format) are a separate, frozen
  // sequence — this only continues the highest existing "C#####" number.
  // Public so other order-creation entry points (e.g. the public web-form
  // intake) share the same sequence instead of keeping their own.
  async generatePoNumber(): Promise<string> {
    const [{ maxSeq }]: { maxSeq: number | null }[] = await this.orderRepo.query(
      `SELECT MAX(CAST(SUBSTRING("poNumber" FROM 2) AS INTEGER)) AS "maxSeq" FROM orders WHERE "poNumber" ~ '^C[0-9]+$'`,
    );
    return `C${String((maxSeq ?? 0) + 1).padStart(5, '0')}`;
  }

  // JewelFlow's own auto-incrementing invoice sequence: "INV-00001", ... —
  // deliberately a separate, distinctly-prefixed series from whatever's
  // already sitting in Order.invoiceNumber from historical CSV imports of
  // real RightClick invoice numbers (those are arbitrary, unprefixed
  // strings), so the two never collide or get confused with each other. Only
  // rows already matching our own "INV-#####" shape count toward the max, same
  // pattern as generatePoNumber() ignoring legacy "CO#####" numbers.
  private async generateInvoiceNumber(): Promise<string> {
    const [{ maxSeq }]: { maxSeq: number | null }[] = await this.orderRepo.query(
      `SELECT MAX(CAST(SUBSTRING("invoiceNumber" FROM 5) AS INTEGER)) AS "maxSeq" FROM orders WHERE "invoiceNumber" ~ '^INV-[0-9]+$'`,
    );
    return `INV-${String((maxSeq ?? 0) + 1).padStart(5, '0')}`;
  }

  // Fetches the linked RightClick order (read-only — never calls RightClick's
  // own Create Invoice/Create Order APIs, which post real transactions to
  // their General Ledger), builds our own invoice PDF from it, and stores it
  // in Spaces so it shows up on the order detail page without needing to be
  // regenerated. The invoice number is assigned once per order and reused on
  // every later regeneration; the PDF itself is stored under a stable
  // per-order key, so regenerating overwrites it in place rather than piling
  // up orphaned versions.
  //
  // otherOrderIds combines additional orders onto this same invoice — all
  // must belong to the same customer account as `id` (the primary, whose
  // billing/shipping identity drives the header). Every combined order gets
  // stamped with the same invoiceNumber and invoicePdfKey, so "download" from
  // any one of them returns the same combined PDF. Only the primary order is
  // required to have a RightClick link; the others fall back to their own
  // JewelFlow spec data if they don't (same fallback the single-order path
  // already has).
  // Looks up a RightClick order number *before* it's linked, so the person
  // linking it can see what it actually is — RightClick's customer, PO, item
  // count and total next to this order's own customer. A typo that lands on
  // another real RightClick order would otherwise pull someone else's
  // address and line items onto this customer's invoice. nameMatch is a
  // heuristic for the UI: false means "make someone confirm", not "reject".
  async previewRightClickOrder(id: string, rawNumber: string): Promise<{
    orderNumber: string; customerName: string | null; customerCompany: string | null; po: string | null;
    date: string | null; itemCount: number; total: number;
    jewelflowCustomer: string; nameMatch: boolean; linkedToOtherPo: string | null;
  }> {
    const orderNumber = (rawNumber || '').trim();
    if (!orderNumber) throw new BadRequestException('Enter a RightClick order number.');
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException('Order not found.');

    const rcOrder = await this.rightClickService.lookupOrder(orderNumber);
    if (!rcOrder) throw new BadRequestException(`No RightClick order ${orderNumber} found — check the number.`);

    const conflict = await this.orderRepo.findOne({ where: { rcOrderNumber: orderNumber, id: Not(order.id) } });
    const { itemCount, total } = summarizeRightClickOrder(rcOrder);
    const ours = [order.storeName, order.customerFullName, order.customerCodeName].filter(Boolean) as string[];
    const theirs = [rcOrder.customer?.company, rcOrder.customer?.name].filter(Boolean) as string[];

    return {
      orderNumber,
      customerName: rcOrder.customer?.name || null,
      customerCompany: rcOrder.customer?.company || null,
      po: rcOrder.po || null,
      date: rcOrder.date || null,
      itemCount,
      total,
      jewelflowCustomer: ours.join(' · ') || '—',
      nameMatch: namesLikelyMatch(ours, theirs),
      linkedToOtherPo: conflict?.poNumber || null,
    };
  }

  async generateRightClickInvoice(id: string, shipVia: string, terms: string, charges: InvoiceCharges, specialInstructions?: string, otherOrderIds?: string[]): Promise<Order> {
    if (!SHIP_VIA_OPTIONS.includes(shipVia as any)) {
      throw new BadRequestException('Invalid Ship Via option.');
    }
    if (!TERMS_OPTIONS.includes(terms as any)) {
      throw new BadRequestException('Invalid Terms option.');
    }
    for (const [key, value] of Object.entries(charges)) {
      if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
        throw new BadRequestException(`Invalid ${key} — must be a number 0 or greater.`);
      }
    }
    if (charges.discount > 100) {
      throw new BadRequestException('Discount is a percent — must be 100 or less.');
    }

    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException('Order not found.');
    if (!order.rcOrderNumber) {
      throw new BadRequestException('Link a RightClick order number to this order first.');
    }

    let combinedOrders = [order];
    const extraIds = [...new Set((otherOrderIds || []).filter(oid => oid && oid !== id))];
    if (extraIds.length) {
      if (!order.customerId) {
        throw new BadRequestException('Link this order to a customer account before combining invoices.');
      }
      const others = await this.orderRepo.find({ where: { id: In(extraIds) } });
      if (others.length !== extraIds.length) {
        throw new NotFoundException('One or more orders to combine were not found.');
      }
      const mismatched = others.find(o => o.customerId !== order.customerId);
      if (mismatched) {
        throw new BadRequestException(`Order ${mismatched.poNumber} is not linked to the same customer account — only orders for the same customer can be combined onto one invoice.`);
      }
      combinedOrders = [order, ...others];
    }

    const rcOrders = await Promise.all(combinedOrders.map(o => o.rcOrderNumber ? this.rightClickService.lookupOrder(o.rcOrderNumber) : Promise.resolve(null)));

    // A linked number RightClick doesn't recognise (mistyped, or the order was
    // deleted in RightClick) used to fall back silently to JewelFlow's own
    // details with only a tiny note on the PDF. Stop instead, so nobody sends
    // an invoice they think came from RightClick.
    const unresolved = combinedOrders.filter((o, i) => o.rcOrderNumber && !rcOrders[i]);
    if (unresolved.length) {
      throw new BadRequestException(unresolved.length === 1 && unresolved[0].id === order.id
        ? `No RightClick order ${order.rcOrderNumber} found — check the RightClick order number on this order before generating the invoice.`
        : `No RightClick order found for: ${unresolved.map(o => `${o.poNumber} (RightClick #${o.rcOrderNumber})`).join(', ')} — check those RightClick order numbers before generating the invoice.`);
    }

    if (!order.invoiceNumber) {
      order.invoiceNumber = await this.generateInvoiceNumber();
    }

    const pdf = await buildRightClickInvoicePdf(
      combinedOrders.map((o, i) => ({ order: o, rcOrder: rcOrders[i] })),
      order.invoiceNumber, shipVia, terms, charges, specialInstructions,
    );
    const key = `invoices/${order.id}.pdf`;
    await this.spacesService.uploadBuffer(pdf, key, 'application/pdf');

    for (const o of combinedOrders) {
      o.invoiceNumber = order.invoiceNumber;
      o.invoicePdfKey = key;
    }
    await this.orderRepo.save(combinedOrders);

    return order;
  }

  async getRightClickInvoiceDownload(id: string): Promise<{ stream: NodeJS.ReadableStream; contentType: string; filename: string }> {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException('Order not found.');
    if (!order.invoicePdfKey) {
      throw new BadRequestException('No invoice has been generated for this order yet.');
    }
    const obj = await this.spacesService.getObject(order.invoicePdfKey);
    return {
      stream: obj.Body as unknown as NodeJS.ReadableStream,
      contentType: obj.ContentType || 'application/pdf',
      filename: `Invoice_${order.poNumber}.pdf`,
    };
  }

  async create(dto: Partial<Order>, user?: { id: string; email: string; firstName?: string; lastName?: string; role: string; [key: string]: any }): Promise<Order> {
    if (!dto.diamondType) {
      throw new BadRequestException('Diamond Type is required.');
    }
    const data: Partial<Order> = { ...dto };
    // Same unvalidated-body gap as customerId below (this endpoint's `Partial<Order>`
    // body type bypasses the global ValidationPipe's whitelist check) — companyId
    // must only ever come from the resolved, verified customer further down, never
    // straight from the client, so it's discarded here regardless of what was sent.
    delete (data as any).companyId;

    // Always auto-generate PO number and tracking token — ignore any client-supplied values
    data.poNumber      = await this.generatePoNumber();
    data.trackingToken = randomBytes(32).toString('hex');

    // Store creator's full name from the JWT
    if (user) {
      const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ');
      if (fullName) data.salesRepName = fullName;
    }

    if (user?.role === 'CUSTOMER') {
      data.customerId = user.id;
      data.customerEmail = user.email;
      if (!data.customerFullName) {
        data.customerFullName = `${(user as any).firstName || ''} ${(user as any).lastName || ''}`.trim() || user.email;
      }
    } else if (user?.role === 'SALES_REP') {
      data.salesRepId = user.id;
      data.salesRepEmail = user.email;
    }

    // A staff-supplied customerId must actually reference a Customer account.
    // This endpoint takes `Partial<Order>` as its body type, which erases to
    // `Object` at runtime and so skips the global ValidationPipe's
    // whitelist/forbidNonWhitelisted checks entirely — nothing else stops a
    // caller (a direct API call bypassing the dashboard's customer picker)
    // from passing any user id here, including their own. Confirmed root
    // cause of 8 orders getting linked to the staff member who placed them
    // instead of the actual customer. Falls through to the email self-heal
    // below rather than hard-rejecting the request, since the rest of the
    // order (specs, pricing) is still valid even if this one field wasn't.
    if (data.customerId && user?.role !== 'CUSTOMER') {
      const validCustomer = await this.userRepo.findOne({ where: { id: data.customerId, role: UserRole.CUSTOMER } });
      if (!validCustomer) data.customerId = null as any;
    }

    // Linking to an existing customer (via the picker) is encouraged — it's
    // what gives company-wide order sharing and Sales Rep attribution — but
    // not required: any staff role with order-creation access can place an
    // order from the typed contact fields alone, same as Admin already could.
    //
    // If nothing was linked but the typed email matches an existing
    // customer account anyway, resolve it regardless — otherwise an order
    // placed "for" a real customer by staff who just didn't use the picker
    // stays invisible in that customer's own portal.
    if (!data.customerId && data.customerEmail) {
      const matched = await this.userRepo.createQueryBuilder('u')
        .where('LOWER(u.email) = LOWER(:email)', { email: data.customerEmail })
        .andWhere('u.role = :role', { role: UserRole.CUSTOMER })
        .getOne();
      if (matched) data.customerId = matched.id;
    }

    // Mark order with customer's priority status, and — if no sales rep is
    // already attributed (i.e. the customer placed this order themselves,
    // not their rep) — inherit the sales rep assigned to that customer
    // account, so the order shows up in that rep's view even though they
    // didn't personally create it.
    if (data.customerId) {
      const customer = await this.userRepo.findOne({ where: { id: data.customerId } });
      if (customer?.isPriority) data.isPriorityCustomer = true;
      if (!data.salesRepId && customer?.salesRepId) data.salesRepId = customer.salesRepId;
      // So every teammate at the same company can see this order, not just
      // whoever personally placed it. Self-heals a Company row for legacy
      // accounts that predate the companies feature — same fallback
      // getCompanyTeammates() already does — so this guarantee doesn't
      // depend on someone happening to have opened "Team" for them first.
      if (customer && !customer.companyId) {
        const name = customer.storeName?.trim() || `${customer.firstName} ${customer.lastName}`.trim() || customer.email;
        const company = await this.companyRepo.save(this.companyRepo.create({ name, salesRepId: customer.salesRepId || null }));
        await this.userRepo.update(customer.id, { companyId: company.id });
        customer.companyId = company.id;
      }
      data.companyId = customer?.companyId ?? null;
    }

    // New orders start in NEW status — auth/admin reviews and moves to CAD_IN_PROGRESS
    if (!data.status) data.status = OrderStatus.NEW;

    const order = this.orderRepo.create(data);
    const saved = await this.orderRepo.save(order);

    // Email customer: order received (with magic tracking link)
    const customerEmail = saved.customerEmail || (user?.role === 'CUSTOMER' ? user.email : null);
    if (customerEmail) {
      this.emailService.sendOrderPlaced({
        to:             customerEmail,
        poNumber:       saved.poNumber,
        customerName:   saved.customerFullName || saved.storeName || 'Valued Customer',
        orderType:      saved.orderType || '—',
        orderId:        saved.id,
        trackingToken:  saved.trackingToken,
      }).catch(err => this.logger.warn('Order placed email failed:', err));
    }

    // Notify authorizers: new order received — they review before assigning CAD.
    // Admins only get notified when tagged in the order's conversation.
    const authTeam = await this.userRepo.find({ where: { role: In([UserRole.AUTHORIZER]) } });
    const authEmails = authTeam.map(u => u.email).filter(Boolean);
    await Promise.all(authTeam.map(u =>
      this.notifRepo.save(this.notifRepo.create({
        type: NotificationType.ORDER_CREATED,
        title: `New Order Received — ${saved.poNumber}`,
        message: `A new order ${saved.poNumber} has been placed and is awaiting your review.`,
        orderId: saved.id,
        targetUserId: u.id,
        isPriority: saved.isPriorityCustomer,
      })),
    ));
    if (authEmails.length) {
      this.emailService.sendNewOrderToAuthorizers({
        to: authEmails,
        poNumber: saved.poNumber,
        customerName: saved.customerFullName || saved.storeName || 'Valued Customer',
        orderType: saved.orderType || '—',
        storeName: saved.storeName || '',
        orderId: saved.id,
        isPriorityCustomer: saved.isPriorityCustomer,
      }).catch(err => this.logger.warn('New order authorizer email failed:', err));
    }

    return saved;
  }

  async update(id: string, dto: Partial<Order>, user?: { id?: string; email: string; role: string }): Promise<Order> {
    const order = await this.findOne(id, user);
    // Factory Manager only reaches this endpoint directly for the Shipping card
    // (tracking number/ship date/ship via/QC done) — capped to that allowlist
    // rather than the full Partial<Order> body every other allowed role can
    // send. dto.status !== undefined means this write is routed here from
    // updateStatus() instead (e.g. VPO_ISSUED -> MANUFACTURED), which already
    // ran its own Factory Manager checks (stone received, supplier/factory
    // assigned) a few lines up — same exception the ADMIN_ONLY_KEYS check
    // below makes, for the same reason.
    if (user?.role === UserRole.FACTORY_MANAGER && dto.status === undefined
        && Object.keys(dto).some(k => !FACTORY_MANAGER_EDITABLE_KEYS.includes(k))) {
      throw new ForbiddenException('Factory Manager can only update shipping details.');
    }
    if (dto.committedShipDate !== undefined
        && user?.role !== UserRole.ADMIN && user?.role !== UserRole.AUTHORIZER) {
      throw new ForbiddenException('Only Admin or Authorizer can set the committed ship date.');
    }
    if (dto.factoryCommittedDate !== undefined
        && user?.role !== UserRole.ADMIN && user?.role !== UserRole.FACTORY_MANAGER) {
      throw new ForbiddenException('Only Factory Manager or Admin can set the factory committed date.');
    }
    if (dto.rcOrderNumber !== undefined
        && user?.role !== UserRole.ADMIN && user?.role !== UserRole.AUTHORIZER) {
      throw new ForbiddenException('Only Admin or Authorizer can link a RightClick order number.');
    }
    if ((dto.rcInvoiceNumber !== undefined || dto.jobBagNumber !== undefined)
        && user?.role !== UserRole.ADMIN && user?.role !== UserRole.AUTHORIZER) {
      throw new ForbiddenException('Only Admin or Authorizer can edit the RightClick invoice or job bag number.');
    }
    // Nothing else stops two JewelFlow orders from pointing at the same
    // RightClick order — without this, generating an invoice for either one
    // would silently pull the same RightClick line items/customer, correct
    // for at most one of them.
    if (dto.rcOrderNumber && dto.rcOrderNumber !== order.rcOrderNumber) {
      const conflict = await this.orderRepo.findOne({ where: { rcOrderNumber: dto.rcOrderNumber, id: Not(order.id) } });
      if (conflict) {
        throw new BadRequestException(`RightClick order number "${dto.rcOrderNumber}" is already linked to order ${conflict.poNumber}.`);
      }
      // Refuse a number RightClick doesn't know — a typo would otherwise sit
      // unnoticed until invoice time. (Whether it's the *right* RightClick
      // order is confirmed in the UI via previewRightClickOrder first.)
      const rcOrder = await this.rightClickService.lookupOrder(dto.rcOrderNumber);
      if (!rcOrder) {
        throw new BadRequestException(`No RightClick order ${dto.rcOrderNumber} found — check the number.`);
      }
    }
    if ((dto.shipToName !== undefined || dto.shipToAddress !== undefined || dto.shipToPhone !== undefined)
        && user?.role !== UserRole.ADMIN && user?.role !== UserRole.AUTHORIZER) {
      throw new ForbiddenException('Only Admin or Authorizer can edit the Ship To override.');
    }
    if (EDITABLE_SPEC_KEYS.some(k => (dto as any)[k] !== undefined)
        && user?.role !== UserRole.ADMIN && user?.role !== UserRole.AUTHORIZER) {
      throw new ForbiddenException('Only Admin or Authorizer can edit product specs.');
    }
    if (EDITABLE_CUSTOMER_KEYS.some(k => (dto as any)[k] !== undefined) && user?.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only Admin can edit customer details.');
    }
    // dto.status !== undefined means this write is part of a status transition (e.g. VPO issuance
    // sets supplySource alongside status) — that path is gated by the status endpoint's own role check,
    // not this one, which only guards standalone edits via PUT /orders/:id.
    if (ADMIN_ONLY_KEYS.some(k => (dto as any)[k] !== undefined) && dto.status === undefined && user?.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only Admin can edit this field.');
    }

    // Customer number is optional on a quoted price — if one is given, it must
    // be a recognized code, but saving a quote no longer requires it.
    if (dto.customerCode !== undefined && dto.customerCode !== order.customerCode) {
      if (dto.customerCode) {
        const match = await this.customerCodeRepo.findOne({ where: { code: dto.customerCode } });
        if (!match) throw new BadRequestException('Unrecognized customer number.');
        dto.customerCodeName = match.name;
      } else {
        dto.customerCodeName = null as any;
      }
    }

    // Diff price/spec/customer/ship-date fields before they're overwritten, so the
    // audit log captures *what* changed on this edit, not just that an edit happened.
    const changes = this.diffTrackedFields(order, dto);

    // Ring Builder cares about shipping details independent of status (e.g.
    // Factory Manager adds a tracking number while the order stays
    // MANUFACTURED) — checked before Object.assign overwrites `order` with
    // the incoming values. Skipped when dto.status is set: that's a status
    // transition routed here from updateStatus(), which already dispatches
    // its own webhook covering this same save.
    const RING_BUILDER_WEBHOOK_FIELDS = ['trackingNumber', 'courierName', 'shipMethod', 'committedShipDate', 'shippedDate'] as const;
    const shippingFieldsChanged = dto.status === undefined && RING_BUILDER_WEBHOOK_FIELDS.some(k =>
      dto[k] !== undefined && String(dto[k] ?? '') !== String((order as any)[k] ?? ''));

    // A standalone factory pick from the order page's Factory dropdown (no
    // status change riding along). Captured before Object.assign overwrites it.
    const previousFactory = order.assignedFactory;
    const factoryNewlySet = dto.status === undefined
      && typeof dto.assignedFactory === 'string' && dto.assignedFactory !== ''
      && dto.assignedFactory !== previousFactory;
    if (factoryNewlySet) {
      const valid = await this.catalogService.isValidKey(CatalogItemKind.FACTORY, dto.assignedFactory as string);
      if (!valid) throw new BadRequestException(`"${dto.assignedFactory}" is not a known factory.`);
    }
    // Same for a standalone Stone Supplier pick from the order page.
    const previousSupplySource = order.supplySource;
    const supplySourceNewlySet = dto.status === undefined
      && typeof dto.supplySource === 'string' && dto.supplySource !== ''
      && dto.supplySource !== previousSupplySource;
    if (supplySourceNewlySet) {
      const valid = await this.catalogService.isValidKey(CatalogItemKind.SUPPLY_SOURCE, dto.supplySource as string);
      if (!valid) throw new BadRequestException(`"${dto.supplySource}" is not a known stone supplier.`);
    }

    Object.assign(order, dto);
    const saved = await this.orderRepo.save(order);

    // Treat a dropdown pick exactly like Assign Supplier for the factory side:
    // record SUPPLIER_ASSIGNED (so it's in tonight's daily factory digest) and
    // email the factory. Only once the VPO is issued — before that there's
    // nothing for the factory to make. Re-saving the same factory sends nothing.
    if (factoryNewlySet && saved.status === OrderStatus.VPO_ISSUED) {
      this.logEvent(id, 'SUPPLIER_ASSIGNED', user, undefined, undefined,
        `Factory: ${saved.assignedFactory}${previousFactory ? ` (changed from ${previousFactory})` : ''} — set from order page`);
      await this.notifyFactoryAssigned(saved, saved.assignedFactory as string);
    }
    // Stone supplier picked/changed after the VPO is issued — alert the new
    // supplier's Stone Managers ("arrange stones"). Mounting-only orders have
    // no stone to source, so nothing is sent for them.
    if (supplySourceNewlySet && saved.status === OrderStatus.VPO_ISSUED && needsStoneSupplier(saved)) {
      this.logEvent(id, 'SUPPLIER_ASSIGNED', user, undefined, undefined,
        `Supply source: ${saved.supplySource}${previousSupplySource ? ` (changed from ${previousSupplySource})` : ''} — set from order page`);
      await this.notifyStoneAssigned(saved, saved.supplySource as string);
    }

    if (changes.length) {
      this.logEvent(id, 'ORDER_UPDATED', user, undefined, undefined, changes.join('\n'));
    }

    if (shippingFieldsChanged) {
      this.notifyRingBuilderWebhook(saved).catch(err => this.logger.warn('Ring Builder webhook failed:', err));
    }

    // When quoted price is saved on CAD_IN_PROGRESS order (not yet sent/approved) → auto-send to customer
    if (dto.quotedCost && Number(dto.quotedCost) > 0
        && saved.status === OrderStatus.CAD_IN_PROGRESS
        && saved.customerEmailApproval !== true
        && !saved.sentToCustomer) {
      const allCads = await this.cadRepo.find({ where: { orderId: id } });
      const uploadedDesignFiles = allCads.filter(
        c => c.designerNotes !== 'Reference image' && c.designerNotes !== 'Customer reference image'
          && (c.status === CadFileStatus.UPLOADED || c.status === CadFileStatus.SENT_FOR_APPROVAL),
      );
      if (uploadedDesignFiles.length > 0) {
        await this.orderRepo.update(id, { sentToCustomer: true, lastApprovalEmailAt: new Date(), awaitingApprovalSince: new Date() });
        // Only UPLOADED ones need a status bump; SENT_FOR_APPROVAL already correct
        const toBumpIds = uploadedDesignFiles.filter(c => c.status === CadFileStatus.UPLOADED).map(c => c.id);
        if (toBumpIds.length) {
          await this.cadRepo.update({ id: In(toBumpIds) }, { status: CadFileStatus.SENT_FOR_APPROVAL });
        }
        if (saved.customerEmail) {
          this.emailService.sendCadReadyForApproval({
            to:            saved.customerEmail,
            poNumber:      saved.poNumber,
            customerName:  saved.customerFullName || saved.storeName || 'Valued Customer',
            orderType:     saved.orderType || '—',
            orderId:       saved.id,
            trackingToken: saved.trackingToken,
          }).catch(err => this.logger.warn('CAD ready for approval email failed:', err));
        }
      }
    }

    return saved;
  }

  async updateStatus(
    id: string,
    status: OrderStatus,
    user?: { id?: string; email: string; role: string },
    quotedCost?: number,
    repairContractor?: string,
    customerCode?: string,
  ): Promise<Order> {
    if (user?.role === 'CUSTOMER') {
      throw new ForbiddenException('Not authorized to change order status directly');
    }

    // Manual cancellation by admin/authorizer → deactivate (allowed from any active status)
    if (status === OrderStatus.CANCELLED) {
      const beforeCancel = await this.findOne(id);
      // A double-click (or two tabs) re-cancelling an already-cancelled order
      // would otherwise log a CANCELLED → CANCELLED no-op event, which then
      // corrupts reactivateOrder()'s "what to restore to" lookup.
      if (beforeCancel.status === OrderStatus.CANCELLED) return beforeCancel;
      const cancelled = await this.update(id, { status: OrderStatus.CANCELLED, isArchived: true }, user);
      // If it's ever reactivated into production, the factory is told again.
      await this.orderRepo.update(id, { factoryAlertedFor: null, factoryAlertedAt: null });
      // Recorded so reactivateOrder() below knows what to restore — this
      // transition previously wasn't logged at all, unlike every other one.
      this.logEvent(id, 'STATUS_CHANGE', user, beforeCancel.status, OrderStatus.CANCELLED);
      this.notifyFactoryAndStoneOfCancellation(cancelled).catch(err => {
        this.logger.warn(`Cancellation notification failed for ${cancelled.poNumber}:`, err);
        Sentry.captureException(err);
      });
      return cancelled;
    }

    // ── Status transition guard — prevent stage-skipping ─────────────────
    const existing = await this.findOne(id);

    // Ring Builder orders don't necessarily go through this app's internal
    // manufacturing pipeline the same way staff-entered orders do, so Admin
    // can mark one Completed directly from any status — deliberately narrow:
    // Admin-only, and only for orders that actually came from Ring Builder.
    const isRingBuilderAdminComplete = status === OrderStatus.COMPLETED
      && existing.source === 'RING_BUILDER'
      && user?.role === UserRole.ADMIN;

    if (!isRingBuilderAdminComplete) {
      const allowed = ALLOWED_TRANSITIONS[existing.status];
      if (!allowed || !allowed.includes(status)) {
        throw new BadRequestException(
          `Cannot transition from ${existing.status} to ${status}. ` +
          `Allowed next steps: ${allowed?.length ? allowed.join(', ') : 'none (order is in a terminal state)'}`,
        );
      }
    }

    // Admin-only revert: undo an accidental "Manufactured" mark, back to VPO Issued.
    // Skips the approve-order side effects below (no new SKU/price/notifications) —
    // the order was already approved and assigned, this just corrects the stage.
    if (existing.status === OrderStatus.MANUFACTURED && status === OrderStatus.VPO_ISSUED) {
      if (user?.role !== UserRole.ADMIN) {
        throw new ForbiddenException('Only Admin can revert a manufactured order back to VPO Issued.');
      }
      const reverted = await this.update(id, { status, processedDate: null as any, vpoIssuedAt: new Date() }, user);
      this.logEvent(id, 'STATUS_CHANGE', user, existing.status, status, 'Reverted from Manufactured by Admin');
      return reverted;
    }

    // Admin-only revert: send an approved order back into CAD for rework (e.g.
    // VPO issued by mistake, or the customer wants further changes before
    // production starts). Resets the CAD-approval flags so it behaves like a
    // normal CAD_IN_PROGRESS order again; the existing SKU/quoted price are
    // left alone since re-approval will reuse or replace them.
    if (existing.status === OrderStatus.VPO_ISSUED && status === OrderStatus.CAD_IN_PROGRESS) {
      if (user?.role !== UserRole.ADMIN) {
        throw new ForbiddenException('Only Admin can revert a VPO-issued order back to CAD In Progress.');
      }
      const reverted = await this.update(id, {
        status, cadSubStatus: null, sentToCustomer: false, customerEmailApproval: false, vpoIssuedAt: null,
      }, user);
      // The reissued VPO is a new order for the factory — alert it again then.
      await this.orderRepo.update(id, { factoryAlertedFor: null, factoryAlertedAt: null });
      this.logEvent(id, 'STATUS_CHANGE', user, existing.status, status, 'Reverted from VPO Issued by Admin');
      return reverted;
    }

    // Approve the order: require quoted price, auto-generate the SKU, and issue the
    // VPO. Supplier/factory are NOT chosen here — the order stays invisible to every
    // Factory/Stone Manager until Admin/Authorizer completes the separate
    // "Assign Supplier" step (see assignSupplier() below).
    if (status === OrderStatus.VPO_ISSUED) {
      const order = await this.findOne(id);
      const finalPrice = quotedCost ?? order.quotedCost;
      if (!finalPrice || Number(finalPrice) <= 0) {
        throw new BadRequestException('Approximate quoted price is required before issuing the VPO.');
      }
      if (!order.kiraSkuNumber) {
        await this.skuService.generate(id, user?.email);
      }
      // This is also how staff approve the CAD "on behalf of the customer" via
      // the Move to Stage shortcut — a separate path from the dedicated CAD
      // approve endpoint (CadService.approve()). Without this, the order
      // advances to VPO_ISSUED while its CAD file(s) stay SENT_FOR_APPROVAL
      // forever, which the order detail page renders as a permanently stuck
      // "Awaiting Approval" badge even though the order has already moved on.
      await this.cadRepo.update(
        { orderId: id, status: CadFileStatus.SENT_FOR_APPROVAL },
        { status: CadFileStatus.APPROVED, approvedAt: new Date(), approvedBy: user?.email },
      );
      const vpoOrder = await this.update(id, { status, quotedCost: finalPrice, customerCode, vpoIssuedAt: new Date() }, user);
      this.logEvent(id, 'STATUS_CHANGE', user, existing.status, status);

      await this.notifyFactoryIfAlreadyAssigned(id, user).catch(err => {
        this.logger.warn(`Factory alert on VPO issue failed for ${vpoOrder.poNumber}:`, err);
        Sentry.captureException(err);
      });

      // Email customer: design approved, in production
      if (vpoOrder.customerEmail) {
        this.emailService.sendOrderInProduction({
          to: vpoOrder.customerEmail,
          poNumber: vpoOrder.poNumber,
          customerName: vpoOrder.customerFullName || vpoOrder.storeName || 'Valued Customer',
          orderType: vpoOrder.orderType || '—',
          quotedCost: vpoOrder.quotedCost ? Number(vpoOrder.quotedCost) : undefined,
          orderId: vpoOrder.id,
        }).catch(err => this.logger.warn('Order in production email failed:', err));
      }

      // Notify Admin + Authorizer: VPO issued, needs a supplier/factory assignment
      // before it becomes visible to production.
      const assignerUsers = await this.userRepo.find({ where: { role: In([UserRole.ADMIN, UserRole.AUTHORIZER]) } });
      await Promise.all(assignerUsers.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.STATUS_CHANGED,
          title: `Assign Supplier — ${vpoOrder.poNumber}`,
          message: `Order ${vpoOrder.poNumber} has been approved (VPO Issued). Select a stone supplier and factory to release it to production.`,
          orderId: vpoOrder.id,
          targetUserId: u.id,
          isPriority: vpoOrder.isPriorityCustomer,
        })),
      ));
      // Email both Admin and Authorizer — either can complete the Assign Supplier step.
      const assignerEmails = assignerUsers.map(u => u.email).filter(Boolean);
      this.emailService.sendAssignSupplierAlert({
        to: assignerEmails,
        poNumber: vpoOrder.poNumber,
        orderType: vpoOrder.orderType || '—',
        orderId: vpoOrder.id,
        isPriorityCustomer: vpoOrder.isPriorityCustomer,
      }).catch(err => this.logger.warn('Assign supplier alert email failed:', err));

      return vpoOrder;
    }

    // Require contractor name when moving to REPAIR
    if (status === OrderStatus.REPAIR) {
      if (!repairContractor || !repairContractor.trim()) {
        throw new BadRequestException('Contractor name is required when sending an order for repair');
      }
      return this.update(id, { status: OrderStatus.REPAIR, repairContractor: repairContractor.trim() }, user);
    }

    // VPO_ISSUED → MANUFACTURED requires a supplier assignment and (for Factory
    // Manager specifically) a received stone — guards against jumping the queue
    // via a direct API call before "Assign Supplier" has run. Mounting-only
    // orders have no gemstone, so neither check applies to them.
    if (status === OrderStatus.MANUFACTURED) {
      const currentOrder = await this.findOne(id);
      const requiresStone = needsStoneSupplier(currentOrder);
      if (!currentOrder.assignedFactory || (requiresStone && !currentOrder.supplySource)) {
        throw new BadRequestException('Assign a stone supplier and factory before marking this order as manufactured.');
      }
      if (requiresStone && user?.role === 'FACTORY_MANAGER' && currentOrder.stoneStatus !== StoneStatus.STONE_RECEIVED) {
        throw new BadRequestException('Stone must be received before marking order as manufactured');
      }
    }

    const patch: Partial<Order> = { status };
    if (quotedCost) patch.quotedCost = quotedCost;
    if (status === OrderStatus.COMPLETED) patch.completedAt = new Date();
    const updated = await this.update(id, patch, user);
    this.logEvent(id, 'STATUS_CHANGE', user, existing.status, status);

    // NEW → CAD_IN_PROGRESS: notify CAD designers
    if (status === OrderStatus.CAD_IN_PROGRESS) {
      const cadUsers = await this.userRepo.find({ where: { role: In([UserRole.CAD_DESIGNER]) } });
      const cadEmails = cadUsers.filter(u => u.role === UserRole.CAD_DESIGNER).map(u => u.email).filter(Boolean);
      await Promise.all(cadUsers.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.ORDER_CREATED,
          title: `New CAD Job — ${updated.poNumber}`,
          message: `Order ${updated.poNumber} is ready for CAD design.`,
          orderId: updated.id,
          targetUserId: u.id,
          isPriority: updated.isPriorityCustomer,
        })),
      ));
      if (cadEmails.length) {
        this.emailService.sendPendingCadToDesigners({
          to: cadEmails,
          poNumber: updated.poNumber,
          customerName: updated.customerFullName || updated.storeName || 'Valued Customer',
          orderType: updated.orderType || '—',
          orderId: updated.id,
          isPriorityCustomer: updated.isPriorityCustomer,
        }).catch(err => this.logger.warn('Pending CAD designer email failed:', err));
      }
      if (updated.customerEmail) {
        this.emailService.sendOrderConfirmedToCustomer({
          to:           updated.customerEmail,
          poNumber:     updated.poNumber,
          customerName: updated.customerFullName || updated.storeName || 'Valued Customer',
          orderType:    updated.orderType || '—',
          orderId:      updated.id,
        }).catch(err => this.logger.warn('Order confirmed customer email failed:', err));
      }
    }

    // MANUFACTURED — notify Admin + Authorizer (US team to receive), matching
    // the Admin+Authorizer alert already sent when the VPO is issued.
    if (status === OrderStatus.MANUFACTURED) {
      const teamUsers = await this.userRepo.find({ where: { role: In([UserRole.ADMIN, UserRole.AUTHORIZER]) } });
      await Promise.all(teamUsers.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.STATUS_CHANGED,
          title: `Manufactured — ${updated.poNumber}`,
          message: `Order ${updated.poNumber} has been manufactured and is en route to the US office.`,
          orderId: updated.id,
          targetUserId: u.id,
          isPriority: updated.isPriorityCustomer,
        })),
      ));
      const teamEmails = teamUsers.map(u => u.email).filter(Boolean);
      this.emailService.sendOrderManufacturedAlert({
        to: teamEmails,
        poNumber: updated.poNumber,
        orderType: updated.orderType || '—',
        orderId: updated.id,
        isPriorityCustomer: updated.isPriorityCustomer,
      }).catch(err => this.logger.warn('Order manufactured alert email failed:', err));
    }

    // SHIPPED — email customer + authorizers
    if (status === OrderStatus.SHIPPED) {
      if (updated.customerEmail) {
        this.emailService.sendOrderShipped({
          to: updated.customerEmail,
          poNumber: updated.poNumber,
          customerName: updated.customerFullName || updated.storeName || 'Valued Customer',
          orderType: updated.orderType || '—',
          trackingNumber: updated.trackingNumber,
          shipMethod: updated.shipMethod,
          orderId: updated.id,
        }).catch(err => this.logger.warn('Order shipped email failed:', err));
      }
      // In-portal notification for authorizers (no email)
      const teamUsers = await this.userRepo.find({ where: { role: In([UserRole.AUTHORIZER]) } });
      await Promise.all(teamUsers.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.ORDER_SHIPPED,
          title: `Order Shipped — ${updated.poNumber}`,
          message: `Order ${updated.poNumber} has been shipped${updated.trackingNumber ? ` (${updated.trackingNumber})` : ''}.`,
          orderId: updated.id,
          targetUserId: u.id,
          isPriority: updated.isPriorityCustomer,
        })),
      ));
    }

    // COMPLETED — email customer.
    if (status === OrderStatus.COMPLETED && updated.customerEmail) {
      this.emailService.sendOrderDelivered({
        to: updated.customerEmail,
        poNumber: updated.poNumber,
        customerName: updated.customerFullName || updated.storeName || 'Valued Customer',
        orderType: updated.orderType || '—',
        orderId: updated.id,
      }).catch(err => this.logger.warn('Order delivered email failed:', err));

      // Feedback survey is no longer sent per-order here — see
      // sendMonthlyFeedbackDigest below, which batches this (and every
      // other order the customer completes this month) into one email on
      // the first Thursday of next month.
    }

    // Push every status change to the Ring Builder website (a no-op inside
    // notifyRingBuilderWebhook for anything that isn't a Ring Builder order).
    this.notifyRingBuilderWebhook(updated).catch(err => this.logger.warn('Ring Builder webhook failed:', err));

    return updated;
  }

  // Fire-and-forget: notifies whoever's already been routed the order (its
  // tagged factory and/or stone-supplier team) the moment it's cancelled —
  // same recipient logic as assignSupplier()'s "order issued" alerts, since
  // they're exactly the people who'd otherwise keep working something no
  // longer needed. A no-op for an order cancelled before VPO issuance, when
  // neither is assigned yet.
  private async notifyFactoryAndStoneOfCancellation(order: Order): Promise<void> {
    if (!order.assignedFactory && !order.supplySource) return;

    const [factoryUsers, stoneUsers] = await Promise.all([
      order.assignedFactory ? this.userRepo.find({ where: { assignedFactory: order.assignedFactory } }) : Promise.resolve([]),
      order.supplySource ? this.userRepo.find({ where: { assignedSupplySource: order.supplySource } }) : Promise.resolve([]),
    ]);

    await Promise.all([
      ...factoryUsers.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.STATUS_CHANGED,
          title: `Order Cancelled — ${order.poNumber}`,
          message: `Order ${order.poNumber} has been cancelled. Please stop any in-progress work on it.`,
          orderId: order.id,
          targetUserId: u.id,
          isPriority: order.isPriorityCustomer,
        })),
      ),
      ...stoneUsers.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.STATUS_CHANGED,
          title: `Order Cancelled — ${order.poNumber}`,
          message: `Order ${order.poNumber} has been cancelled. Please stop sourcing stones for it.`,
          orderId: order.id,
          targetUserId: u.id,
          isPriority: order.isPriorityCustomer,
        })),
      ),
    ]);

    const factoryEmails = order.assignedFactory ? Array.from(new Set([
      ...factoryUsers.map(u => u.email).filter(Boolean),
      ...(STANDING_FACTORY_RECIPIENTS[order.assignedFactory] || []),
    ])) : [];
    const stoneEmails = stoneUsers.map(u => u.email).filter(Boolean);

    await Promise.all([
      this.emailService.sendFactoryOrderCancelledAlert({
        to: factoryEmails,
        poNumber: order.poNumber,
        orderType: order.orderType || '—',
        orderId: order.id,
        isPriorityCustomer: order.isPriorityCustomer,
      }).catch(err => this.logger.warn('Factory order-cancelled alert failed:', err)),
      this.emailService.sendStoneOrderCancelledAlert({
        to: stoneEmails,
        poNumber: order.poNumber,
        orderType: order.orderType || '—',
        orderId: order.id,
        isPriorityCustomer: order.isPriorityCustomer,
      }).catch(err => this.logger.warn('Stone order-cancelled alert failed:', err)),
    ]);
  }

  // Admin-only: un-cancels an order, restoring whichever status it was in
  // immediately before cancellation (read off the STATUS_CHANGE event
  // updateStatus() logs when cancelling) rather than asking the caller to
  // pick one — falls back to NEW only for orders cancelled before that
  // event logging existed, which have no such record.
  // Admin-only undo of an accidental "Completed" — same idea as
  // reactivateOrder() for cancellations. Completing only sets status and
  // completedAt, so restoring the previous status brings the order back
  // exactly as it was (CAD sub-stage, sent-to-customer flag etc. untouched).
  // The "order delivered" email that completion sent can't be recalled.
  async undoCompleteOrder(id: string, user?: { id?: string; email: string; role: string }): Promise<Order> {
    const order = await this.findOne(id);
    if (order.status !== OrderStatus.COMPLETED) {
      throw new BadRequestException(`Order ${order.poNumber} is not completed.`);
    }
    const lastCompleteEvent = await this.eventRepo.findOne({
      where: { orderId: id, action: 'STATUS_CHANGE', toStatus: OrderStatus.COMPLETED, fromStatus: Not(OrderStatus.COMPLETED) },
      order: { createdAt: 'DESC' },
    });
    const restoredStatus = lastCompleteEvent?.fromStatus as OrderStatus | undefined;
    if (!restoredStatus) {
      throw new BadRequestException(`Can't tell what status ${order.poNumber} was in before it was completed.`);
    }
    const restored = await this.update(id, { status: restoredStatus, completedAt: null as any }, user);
    this.logEvent(id, 'STATUS_CHANGE', user, OrderStatus.COMPLETED, restoredStatus, 'Completion undone by Admin');
    this.notifyRingBuilderWebhook(restored).catch(err => this.logger.warn('Ring Builder webhook failed:', err));
    return restored;
  }

  async reactivateOrder(id: string, user?: { id?: string; email: string; role: string }): Promise<Order> {
    const order = await this.findOne(id);
    if (order.status !== OrderStatus.CANCELLED) {
      throw new BadRequestException(`Order ${order.poNumber} is not cancelled.`);
    }

    // Excludes CANCELLED → CANCELLED no-ops (a duplicate cancel click, or a
    // previous botched reactivate before this fix) — otherwise one of those
    // becomes "the most recent cancellation" and every reactivate attempt
    // resolves to CANCELLED again, self-perpetuating forever.
    const lastCancelEvent = await this.eventRepo.findOne({
      where: { orderId: id, action: 'STATUS_CHANGE', toStatus: OrderStatus.CANCELLED, fromStatus: Not(OrderStatus.CANCELLED) },
      order: { createdAt: 'DESC' },
    });
    const restoredStatus = (lastCancelEvent?.fromStatus as OrderStatus) || OrderStatus.NEW;

    const reactivated = await this.update(id, { status: restoredStatus, isArchived: false }, user);
    this.logEvent(id, 'STATUS_CHANGE', user, OrderStatus.CANCELLED, restoredStatus, 'Reactivated by Admin');
    return reactivated;
  }

  // Client-dashboard "Close Project" — the customer's own equivalent of a
  // cancellation, offered only while the order is still Awaiting Approval
  // (nothing has shipped to production yet). Deliberately doesn't go through
  // updateStatus()/CANCELLED: that path is staff-only, notifies
  // factory/stone teams that would never have been assigned at this stage,
  // and would make the order indistinguishable from an internally-cancelled
  // one. Instead this archives the order in place — `status` is left exactly
  // as-is for history/reactivation; see applyArchiveScope for how it
  // then drops out of the customer's normal tabs into a dedicated Archived
  // one, and reactivateClosedProject for undoing it (Admin/Authorizer only).
  async closeProjectByCustomer(id: string, reason: string, additionalContext: string | undefined, user: { id?: string; email: string; role: string; companyId?: string | null }): Promise<Order> {
    if (!CLOSURE_REASON_OPTIONS.includes(reason as any)) {
      throw new BadRequestException(`Invalid closure reason: "${reason}".`);
    }
    // findOne() already throws NotFoundException for an order this customer
    // doesn't own (email/customerId/companyId match) — same ownership check
    // every other customer-facing read on this order already goes through.
    const order = await this.findOne(id, user);
    if (order.isArchived) {
      throw new BadRequestException(`Order ${order.poNumber} is already closed.`);
    }
    const isAwaitingApproval = order.cadSubStatus === 'UPLOADED' && order.sentToCustomer === true;
    if (!isAwaitingApproval) {
      throw new BadRequestException('A project can only be closed while it is Awaiting Approval.');
    }

    order.isArchived = true;
    order.closureReason = reason;
    order.closureNotes = additionalContext?.trim() || null;
    order.closedAt = new Date();
    const saved = await this.orderRepo.save(order);

    this.logEvent(id, 'PROJECT_CLOSED', user, order.status, order.status, `Closed by customer — ${reason}`);

    const customerName = saved.storeName || saved.customerFullName || saved.customerCodeName || '—';
    const staffUsers = await this.userRepo.find({ where: { role: In([UserRole.ADMIN, UserRole.AUTHORIZER]) } });
    const staffEmails = Array.from(new Set([...staffUsers.map(u => u.email), saved.salesRepEmail].filter(Boolean))) as string[];

    await Promise.all([
      this.emailService.sendProjectClosedAlert({
        to: staffEmails,
        poNumber: saved.poNumber,
        customerName,
        orderType: saved.orderType || '—',
        orderId: saved.id,
        reason,
        additionalContext: saved.closureNotes,
        isPriorityCustomer: saved.isPriorityCustomer,
      }).catch(err => this.logger.warn(`Project-closed staff alert failed for ${saved.poNumber}:`, err)),
      saved.customerEmail
        ? this.emailService.sendProjectClosedConfirmation({
            to: saved.customerEmail,
            poNumber: saved.poNumber,
            orderType: saved.orderType || '—',
            orderId: saved.id,
            reason,
          }).catch(err => this.logger.warn(`Project-closed customer confirmation failed for ${saved.poNumber}:`, err))
        : Promise.resolve(),
      ...staffUsers.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.STATUS_CHANGED,
          title: `Project Closed — ${saved.poNumber}`,
          message: `${customerName} closed this project while it was Awaiting Approval. Reason: ${reason}`,
          orderId: saved.id,
          targetUserId: u.id,
          isPriority: saved.isPriorityCustomer,
        })),
      ),
    ]);

    return saved;
  }

  // Shared by both reactivation entry points below — staff reactivating any
  // closed project (manual or auto-archived), and a customer self-service-
  // reactivating one the system auto-archived. Restarts the 30-day clock
  // when the project being reactivated was auto-archived, so an order
  // reactivated right at the 30-day mark isn't immediately swept up again
  // by the very next cron run.
  private async performReactivation(order: Order, user: { id?: string; email: string; role: string } | undefined, actorLabel: string): Promise<Order> {
    const wasAutoArchived = order.closureReason === AUTO_ARCHIVE_REASON;
    order.isArchived = false;
    if (wasAutoArchived) {
      order.awaitingApprovalSince = new Date();
    }
    const saved = await this.orderRepo.save(order);
    this.logEvent(saved.id, 'PROJECT_CLOSED', user, saved.status, saved.status, `Reactivated by ${actorLabel}`);
    return saved;
  }

  // Admin/Authorizer only (enforced by the controller's @Roles guard) —
  // undoes closeProjectByCustomer OR the 30-day auto-archive. Unlike
  // reactivateOrder (CANCELLED-status specific), `status` was never touched
  // on close, so this just flips isArchived back off; closureReason/
  // closureNotes/closedAt are left in place as a historical record of the
  // most recent closure rather than cleared, matching reactivateOrder's own
  // precedent of not erasing history.
  async reactivateClosedProject(id: string, user?: { id?: string; email: string; role: string }): Promise<Order> {
    const order = await this.findOne(id);
    if (!order.isArchived || order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException(`Order ${order.poNumber} is not a closed project.`);
    }
    return this.performReactivation(order, user, 'Admin/Authorizer');
  }

  // Client-dashboard self-service reactivation — deliberately narrower than
  // reactivateClosedProject above: only for a project the SYSTEM auto-
  // archived (AUTO_ARCHIVE_REASON), never one the customer deliberately
  // closed themselves via closeProjectByCustomer, which stays
  // Admin/Authorizer-only to undo (see reactivateClosedProject's own doc
  // comment — that distinction was a deliberate product decision, not an
  // oversight).
  async reactivateAutoArchivedProject(id: string, user: { id?: string; email: string; role: string; companyId?: string | null }): Promise<Order> {
    const order = await this.findOne(id, user);
    if (!order.isArchived || order.closureReason !== AUTO_ARCHIVE_REASON) {
      throw new BadRequestException(`Order ${order.poNumber} is not an auto-archived project.`);
    }
    return this.performReactivation(order, user, 'customer (self-service)');
  }

  // ── 30-day auto-archive for projects stalled Awaiting Approval ──────────
  @Cron('0 10 * * *', { timeZone: 'America/New_York' })
  async sendScheduledAutoArchiveCheck(): Promise<void> {
    await this.checkAutoArchiveEligibleOrders(new Date());
  }

  // Deliberately independent of CadService's day-5/day-10 stall-survey
  // timeline — this doesn't care whether those emails were sent or
  // answered, only whether 30 calendar days have passed since the order
  // entered Awaiting Approval (awaitingApprovalSince, set alongside
  // sentToCustomer wherever that's set — see CadService.sendToCustomer/
  // setSubStage/reconcileCadSubStages and this file's own auto-send-on-quote
  // path). Exported as a plain method taking `now` so it's testable without
  // waiting on the cron, same convention as CadService.checkStalledCadApprovals.
  async checkAutoArchiveEligibleOrders(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - THIRTY_DAYS_MS);
    const stale = await this.orderRepo.find({
      where: {
        // Status matters: cadSubStatus/sentToCustomer are never cleared when
        // an order moves on to production, so without this an order that is
        // In Production / Manufactured / Shipped still matched and got archived
        // (and re-archived 30 days after every reactivation).
        status: OrderStatus.CAD_IN_PROGRESS,
        cadSubStatus: 'UPLOADED',
        sentToCustomer: true,
        isArchived: false,
        awaitingApprovalSince: LessThanOrEqual(cutoff),
      },
    });
    for (const order of stale) {
      await this.autoArchiveOrder(order).catch(err => {
        this.logger.warn(`Auto-archive failed for ${order.poNumber}:`, err);
        Sentry.captureException(err);
      });
    }
  }

  private async autoArchiveOrder(order: Order): Promise<void> {
    order.isArchived = true;
    order.closureReason = AUTO_ARCHIVE_REASON;
    order.closureNotes = null;
    order.closedAt = new Date();
    const saved = await this.orderRepo.save(order);

    this.logEvent(saved.id, 'PROJECT_CLOSED', undefined, saved.status, saved.status, 'Auto-archived — 30 days without approval');

    const customerName = saved.storeName || saved.customerFullName || saved.customerCodeName || '—';
    const staffUsers = await this.userRepo.find({ where: { role: In([UserRole.ADMIN, UserRole.AUTHORIZER]) } });
    const staffEmails = Array.from(new Set([...staffUsers.map(u => u.email), saved.salesRepEmail].filter(Boolean))) as string[];

    await Promise.all([
      this.emailService.sendProjectClosedAlert({
        to: staffEmails, poNumber: saved.poNumber, customerName, orderType: saved.orderType || '—', orderId: saved.id,
        reason: AUTO_ARCHIVE_REASON, additionalContext: null, isPriorityCustomer: saved.isPriorityCustomer,
      }).catch(err => this.logger.warn(`Auto-archive staff alert failed for ${saved.poNumber}:`, err)),
      saved.customerEmail
        ? this.emailService.sendProjectAutoArchivedConfirmation({
            to: saved.customerEmail, poNumber: saved.poNumber, orderType: saved.orderType || '—', orderId: saved.id,
          }).catch(err => this.logger.warn(`Auto-archive customer email failed for ${saved.poNumber}:`, err))
        : Promise.resolve(),
      ...staffUsers.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.STATUS_CHANGED,
          title: `Project Auto-Archived — ${saved.poNumber}`,
          message: `${customerName}'s project was automatically archived after 30 days without a response.`,
          orderId: saved.id,
          targetUserId: u.id,
          isPriority: saved.isPriorityCustomer,
        })),
      ),
    ]);
  }

  // Everything the factory itself gets when an order is routed to it: an
  // in-app notification for each tagged FACTORY_MANAGER, plus the "[New Order]
  // issued to your factory" email (with the order PDF) to them and the
  // factory's standing distribution list. Shared by assignSupplier() and the
  // order page's Factory dropdown (update()), which used to save the factory
  // silently — the order showed the factory in JewelFlow while the factory
  // itself never heard about it. Stone-supplier alerts are not sent here:
  // only assignSupplier() picks a stone supplier.
  private async notifyFactoryAssigned(saved: Order, factory: string, factoryUsers?: User[]): Promise<void> {
    // Once per factory per VPO. The claim is a conditional UPDATE so two
    // near-simultaneous calls (e.g. VPO issue + Assign Supplier) can't both
    // send. Use Resend Factory Alert to deliberately send it again.
    const claim = await this.orderRepo.createQueryBuilder()
      .update(Order)
      .set({ factoryAlertedFor: factory, factoryAlertedAt: new Date() })
      .where('id = :id', { id: saved.id })
      .andWhere('"factoryAlertedFor" IS DISTINCT FROM :factory', { factory })
      .execute();
    if (!claim.affected) {
      this.logger.log(`Factory alert for ${saved.poNumber} skipped — "${factory}" was already sent this order.`);
      return;
    }
    const users = factoryUsers ?? await this.userRepo.find({ where: { assignedFactory: factory } });
    await Promise.all([
      ...users.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.STATUS_CHANGED,
          title: `VPO Issued — ${saved.poNumber}`,
          message: `Order ${saved.poNumber} has been issued to your factory for manufacturing.`,
          orderId: saved.id,
          targetUserId: u.id,
          isPriority: saved.isPriorityCustomer,
        })),
      ),
    ]);

    // Standing recipients (e.g. the Creations distribution list) always get
    // the alert alongside whichever real FACTORY_MANAGER accounts are tagged
    // to this factory — they're plain email addresses, not accounts, so no
    // user row is created or required for them.
    const factoryEmails = Array.from(new Set([
      ...users.map(u => u.email).filter(Boolean),
      ...(STANDING_FACTORY_RECIPIENTS[factory] || []),
    ]));
    // A factory with no tagged FACTORY_MANAGER and no STANDING_FACTORY_RECIPIENTS
    // entry produces an empty `to` list, which EmailService used to treat as a
    // silent no-op — the assignment would save fine (so the portal shows it)
    // while the factory never got an email, with nothing logged anywhere. Flag
    // it loudly here too, right where the data gap actually is.
    if (!factoryEmails.length) {
      const msg = `Order ${saved.poNumber} assigned to factory "${factory}" but no email recipients are configured for it (no tagged FACTORY_MANAGER, no STANDING_FACTORY_RECIPIENTS entry).`;
      this.logger.error(msg);
      Sentry.captureMessage(msg, 'error');
    }
    // A failure — or a hang — building attachments must never take the email
    // down with it: fall back to sending with no attachments rather than
    // silently skipping the notification. buildFactoryOrderPdfAttachment
    // rejecting is one way that used to happen; it hanging indefinitely
    // (e.g. an unresponsive file host mid-fetch) was another, worse one —
    // nothing downstream of a hung, un-awaited promise ever runs, so neither
    // the email nor any error log ever appears. The timeout below bounds it.
    (async () => {
      let attachments: { filename: string; content: Buffer }[];
      try {
        const result = await withTimeout(this.buildFactoryOrderPdfAttachment(saved), FACTORY_ATTACHMENT_BUILD_TIMEOUT_MS);
        if (result === TIMED_OUT) {
          const msg = `Factory order attachment build timed out after ${FACTORY_ATTACHMENT_BUILD_TIMEOUT_MS}ms for ${saved.poNumber} — sending the factory alert without attachments rather than blocking it indefinitely.`;
          this.logger.warn(msg);
          Sentry.captureMessage(msg, 'warning');
          attachments = [];
        } else {
          attachments = result;
        }
      } catch (err) {
        this.logger.warn(`Factory order attachment build failed for ${saved.poNumber}:`, err);
        attachments = [];
      }

      const sent = await this.emailService.sendFactoryAssignedAlert({
        to: factoryEmails,
        poNumber: saved.poNumber,
        orderType: saved.orderType || '—',
        orderId: saved.id,
        isPriorityCustomer: saved.isPriorityCustomer,
        isDsOrder: isDsOrder(saved),
        attachments,
      });
      // sendFactoryAssignedAlert already alerts ops when `to` is empty
      // (`sent` is undefined then). `sent === false` is every other way the
      // send can fail (SMTP rejection, oversized attachment, etc.) — those
      // used to only ever reach a raw log line nobody watches.
      if (sent === false) {
        this.emailService.sendInternalFailureAlert(
          'Factory assigned alert failed to send',
          `Order ${saved.poNumber} (factory "${factory}") — sendFactoryAssignedAlert returned false; see the preceding "Email send failed" log line for the underlying error.`,
        );
      }
    })().catch(err => {
      this.logger.warn('Factory assigned alert pipeline failed:', err);
      Sentry.captureException(err);
      this.emailService.sendInternalFailureAlert(
        'Factory assigned alert pipeline failed',
        `Order ${saved.poNumber} (factory "${factory}") — unexpected error: ${(err as Error)?.message ?? err}`,
      );
    });
  }

  // Called right after an order reaches VPO_ISSUED. Normally the factory is
  // picked afterwards via Assign Supplier, which emails it. But when the
  // factory is already set at that moment — VPO reissued after a revert to
  // CAD, or the factory chosen while the order was still in CAD — the order
  // went straight onto the factory's portal with no email and no
  // SUPPLIER_ASSIGNED event, so the daily digest skipped it too (PO 1403).
  // This sends the same alert and logs the event so tonight's digest has it.
  // Same for the stone supplier: if one is already set, its Stone Managers
  // get the "arrange stones" alert they'd otherwise only get from Assign Supplier.
  async notifyFactoryIfAlreadyAssigned(orderId: string, user?: { id?: string; email: string; role?: string }): Promise<void> {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order || order.status !== OrderStatus.VPO_ISSUED) return;
    const stoneSource = needsStoneSupplier(order) ? order.supplySource : null;
    if (!order.assignedFactory && !stoneSource) return;
    const parts = [
      order.assignedFactory ? `Factory: ${order.assignedFactory}` : null,
      stoneSource ? `Supply source: ${stoneSource}` : null,
    ].filter(Boolean).join(', ');
    this.logEvent(orderId, 'SUPPLIER_ASSIGNED', user, undefined, undefined, `${parts} — already set when VPO was issued`);
    if (order.assignedFactory) await this.notifyFactoryAssigned(order, order.assignedFactory);
    if (stoneSource) await this.notifyStoneAssigned(order, stoneSource);
  }

  // In-app notification + "arrange stones" email to every account tagged with
  // this stone supplier. Shared by assignSupplier() and
  // notifyFactoryIfAlreadyAssigned().
  private async notifyStoneAssigned(saved: Order, supplySource: string, stoneUsers?: User[]): Promise<void> {
    const users = stoneUsers ?? await this.userRepo.find({ where: { assignedSupplySource: supplySource } });
    await Promise.all(users.map(u =>
      this.notifRepo.save(this.notifRepo.create({
        type: NotificationType.STATUS_CHANGED,
        title: `VPO Issued — ${saved.poNumber}`,
        message: `Order ${saved.poNumber} is ready — please arrange stones.`,
        orderId: saved.id,
        targetUserId: u.id,
        isPriority: saved.isPriorityCustomer,
      })),
    ));

    this.emailService.sendStoneSupplierAssignedAlert({
      to: users.map(u => u.email).filter(Boolean),
      poNumber: saved.poNumber,
      orderType: saved.orderType || '—',
      orderId: saved.id,
      isPriorityCustomer: saved.isPriorityCustomer,
    }).then(sent => {
      if (sent === false) {
        this.emailService.sendInternalFailureAlert(
          'Stone supplier assigned alert failed to send',
          `Order ${saved.poNumber} (supply source "${supplySource}") — sendStoneSupplierAssignedAlert returned false; see the preceding "Email send failed" log line for the underlying error.`,
        );
      }
    }).catch(err => {
      this.logger.warn('Stone supplier assigned alert email failed:', err);
      Sentry.captureException(err);
      this.emailService.sendInternalFailureAlert(
        'Stone supplier assigned alert email failed',
        `Order ${saved.poNumber} (supply source "${supplySource}") — sendStoneSupplierAssignedAlert threw: ${(err as Error)?.message ?? err}`,
      );
    });
  }

  // Admin/Authorizer only — routes an already-approved (VPO_ISSUED) order to a
  // specific factory and stone supplier. This is the only thing that makes the
  // order visible to any Factory/Stone Manager: notifications and visibility are
  // scoped to whichever accounts are tagged with this exact factory/supplySource,
  // never a blanket "all factory managers" broadcast.
  async assignSupplier(
    id: string,
    factory: string,
    supplySource: string | undefined,
    user?: { id?: string; email: string; role: string },
  ): Promise<Order> {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    if (order.status !== OrderStatus.VPO_ISSUED) {
      throw new BadRequestException('Supplier can only be assigned once the VPO has been issued.');
    }
    const requiresStone = needsStoneSupplier(order);
    if (requiresStone && !supplySource) {
      throw new BadRequestException('A stone supplier is required for this order.');
    }
    const [validFactory, validSupplySource] = await Promise.all([
      this.catalogService.isValidKey(CatalogItemKind.FACTORY, factory),
      supplySource ? this.catalogService.isValidKey(CatalogItemKind.SUPPLY_SOURCE, supplySource) : Promise.resolve(true),
    ]);
    if (!validFactory) throw new BadRequestException(`"${factory}" is not a known factory.`);
    if (!validSupplySource) throw new BadRequestException(`"${supplySource}" is not a known stone supplier.`);

    order.assignedFactory = factory;
    // Mounting-only orders have no gemstone to source — leave supplySource
    // null rather than forcing a meaningless pick, so Stone Manager queues
    // never see them.
    order.supplySource = requiresStone ? supplySource! : null;
    const saved = await this.orderRepo.save(order);
    this.logEvent(id, 'SUPPLIER_ASSIGNED', user, undefined, undefined, `Factory: ${factory}, Supply source: ${supplySource}`);

    // Matched by tag, not role — a Stone Manager account can also be tagged with
    // a factory (e.g. Archana covers both stones and factory orders for Creations)
    // and still gets the factory-side notification alongside her Stone Manager one.
    // TypeORM's .find() silently drops a where-clause property that's
    // `undefined` instead of matching nothing — querying with the bare
    // `supplySource` param (undefined for a mounting-only order) would
    // therefore return EVERY user in the table, not just stone managers.
    // Guarding on requiresStone keeps this empty instead whenever there's no
    // real supply source to match.
    const [factoryUsers, stoneUsers] = await Promise.all([
      this.userRepo.find({ where: { assignedFactory: factory } }),
      requiresStone ? this.userRepo.find({ where: { assignedSupplySource: supplySource } }) : Promise.resolve([]),
    ]);

    await this.notifyFactoryAssigned(saved, factory, factoryUsers);

    // No stone to source on a mounting-only order — nothing for a Stone
    // Manager to do, so no alert to send.
    if (requiresStone) await this.notifyStoneAssigned(saved, supplySource!, stoneUsers);

    return saved;
  }

  // Manual recovery lever for exactly the failure class assignSupplier's
  // fire-and-forget email can hit silently (see the empty-recipients check
  // and Sentry wiring above) — lets staff re-send the "order issued to your
  // factory" alert for an already-assigned order, awaited this time, so the
  // caller gets an immediate, honest success/failure result instead of a
  // detached promise nobody is watching.
  // Orders past this point have already moved beyond "issued to the factory"
  // in the factory's own workflow — resending the alert here would tell them
  // to manufacture an order that's already made, shipped, or done.
  private static readonly RESEND_FACTORY_ALERT_BLOCKED_STATUSES = new Set([
    OrderStatus.MANUFACTURED,
    OrderStatus.SHIPPED,
    OrderStatus.COMPLETED,
  ]);

  async resendFactoryAssignedAlert(id: string): Promise<{ sent: boolean; recipientCount: number; recipients: string[] }> {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    if (!order.assignedFactory) {
      throw new BadRequestException(`Order ${order.poNumber} has no assigned factory to notify.`);
    }
    if (OrdersService.RESEND_FACTORY_ALERT_BLOCKED_STATUSES.has(order.status)) {
      throw new BadRequestException(`Order ${order.poNumber} is already ${order.status} — resending the factory alert would be misleading.`);
    }

    const factoryUsers = await this.userRepo.find({ where: { assignedFactory: order.assignedFactory } });
    const recipients = Array.from(new Set([
      ...factoryUsers.map(u => u.email).filter(Boolean),
      ...(STANDING_FACTORY_RECIPIENTS[order.assignedFactory] || []),
    ]));
    if (!recipients.length) {
      throw new BadRequestException(`No email recipients configured for factory "${order.assignedFactory}" — add one to STANDING_FACTORY_RECIPIENTS or tag a FACTORY_MANAGER to it.`);
    }

    const attachmentResult = await withTimeout(this.buildFactoryOrderPdfAttachment(order), FACTORY_ATTACHMENT_BUILD_TIMEOUT_MS);
    if (attachmentResult === TIMED_OUT) {
      this.logger.warn(`Factory order attachment build timed out after ${FACTORY_ATTACHMENT_BUILD_TIMEOUT_MS}ms for ${order.poNumber} (manual resend) — sending without attachments.`);
    }
    const attachments = attachmentResult === TIMED_OUT ? [] : attachmentResult;
    const sent = await this.emailService.sendFactoryAssignedAlert({
      to: recipients,
      poNumber: order.poNumber,
      orderType: order.orderType || '—',
      orderId: order.id,
      isPriorityCustomer: order.isPriorityCustomer,
      isDsOrder: isDsOrder(order),
      attachments,
    });

    return { sent: !!sent, recipientCount: recipients.length, recipients };
  }

  // One-time cleanup for orders approved before the fix above existed: staff
  // approving a CAD "on behalf of the customer" via Move to Stage → VPO
  // Issued advanced the order without ever updating the CadFile row, leaving
  // it stuck on SENT_FOR_APPROVAL ("Awaiting Approval" in the UI) even though
  // the order had already moved well past that stage. Safe to re-run — only
  // touches CAD files that are still SENT_FOR_APPROVAL on an order that's
  // already progressed beyond CAD_IN_PROGRESS.
  async backfillStuckCadApprovals(): Promise<{ updated: number }> {
    const advancedOrders = await this.orderRepo.find({
      where: { status: In([OrderStatus.VPO_ISSUED, OrderStatus.MANUFACTURED, OrderStatus.SHIPPED, OrderStatus.COMPLETED]) },
      select: ['id'],
    });
    if (!advancedOrders.length) return { updated: 0 };

    const result = await this.cadRepo.update(
      { orderId: In(advancedOrders.map(o => o.id)), status: CadFileStatus.SENT_FOR_APPROVAL },
      { status: CadFileStatus.APPROVED, approvedAt: new Date(), approvedBy: 'backfill' },
    );
    return { updated: result.affected || 0 };
  }

  // Reference/customer photos are for internal and customer-facing use only —
  // the factory needs the actual uploaded CAD design files, not a reference photo.
  private static readonly REFERENCE_NOTE_TAGS = new Set(['Reference image', 'Customer reference image']);

  // Raw CAD source files (.3dm, .stl, .obj, etc.) are large binary model
  // files, not something a factory needs opened in an inbox — they're also
  // what was actually timing out / bloating this email past deliverable
  // size. Only images and PDFs get attached.
  private static readonly ATTACHABLE_FILE_RE = /\.(jpe?g|png|gif|webp|bmp|tiff?|svg|pdf)$/i;

  // Builds the product-detail PDF (no customer name/company/pricing — same
  // redaction as the Factory Manager portal view) plus every APPROVED CAD
  // design image/PDF — attached to the factory-assigned email. A failure on
  // any single piece (PDF render or one file fetch) shouldn't block the rest
  // of the email.
  private async buildFactoryOrderPdfAttachment(order: Order): Promise<{ filename: string; content: Buffer }[]> {
    const attachments: { filename: string; content: Buffer }[] = [];

    try {
      const pdf = await buildFactoryOrderPdf(order);
      attachments.push({ filename: `${order.poNumber}-manufacturing-order.pdf`, content: pdf });
    } catch (err) {
      this.logger.warn(`Factory order PDF generation failed for ${order.poNumber}:`, err);
    }

    let cadFiles: { designerNotes?: string | null; filePath: string; originalName: string }[] = [];
    try {
      cadFiles = await this.cadRepo.find({ where: { orderId: order.id, status: CadFileStatus.APPROVED } });
    } catch (err) {
      this.logger.warn(`Failed to load CAD files for ${order.poNumber}:`, err);
    }
    const designFiles = cadFiles.filter(c =>
      (!c.designerNotes || !OrdersService.REFERENCE_NOTE_TAGS.has(c.designerNotes))
      && OrdersService.ATTACHABLE_FILE_RE.test(c.originalName),
    );
    // Fetched in parallel, not one at a time — the overall step is capped at
    // FACTORY_ATTACHMENT_BUILD_TIMEOUT_MS, so with many design files a
    // sequential loop could exhaust that budget after only the first few,
    // silently dropping the rest even though they'd have succeeded. Each
    // fetch still has its own timeout so one slow/unresponsive file host
    // can't hang the others.
    const fetchResults = await Promise.allSettled(designFiles.map(async cad => {
      const res = await fetch(cad.filePath, { signal: AbortSignal.timeout(CAD_FILE_FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { filename: cad.originalName, content: Buffer.from(await res.arrayBuffer()) };
    }));
    fetchResults.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        attachments.push(result.value);
      } else {
        this.logger.warn(`Failed to fetch CAD file "${designFiles[i].originalName}" for ${order.poNumber}:`, result.reason);
      }
    });

    return attachments;
  }

  // Admin/Authorizer only — sets the list of price options shown to the customer
  // while they decide (e.g. different metal/quality tiers for the same design).
  // Purely informational: issuing the VPO still requires quotedCost to be set
  // separately once a final price is agreed.
  async updateQuoteOptions(
    id: string,
    options: { label?: string; price: number }[],
    user?: { id?: string; email: string; role: string },
  ): Promise<Order> {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    order.quoteOptions = options.map(o => ({ label: o.label?.trim() || '', price: Number(o.price) }));
    const saved = await this.orderRepo.save(order);
    this.logEvent(id, 'QUOTE_OPTIONS_UPDATED', user, undefined, undefined, `${options.length} option(s)`);
    return saved;
  }

  async authorize(id: string): Promise<Order> {
    // Kept for API compatibility — orders now start at CAD_IN_PROGRESS directly.
    // This notifies CAD designers that a new order is ready.
    const order = await this.findOne(id);
    const cadUsers = await this.userRepo.find({ where: { role: In([UserRole.CAD_DESIGNER]) } });
    await Promise.all(cadUsers.map(u =>
      this.notifRepo.save(this.notifRepo.create({
        type: NotificationType.STATUS_CHANGED,
        title: `New CAD Job — ${order.poNumber}`,
        message: `Order ${order.poNumber} is ready for CAD design.`,
        orderId: order.id,
        targetUserId: u.id,
        isPriority: order.isPriorityCustomer,
      })),
    ));
    return order;
  }

  async findPriority(user: { id: string; email: string; role: string; assignedFactory?: string | null; assignedSupplySource?: string | null }): Promise<any[]> {
    const now = new Date();
    const daysAgo = (n: number) => new Date(now.getTime() - n * 24 * 60 * 60 * 1000);
    const FINAL = [OrderStatus.COMPLETED, OrderStatus.CANCELLED];
    const results: any[] = [];

    // Role-specific SLA checks
    const role = user.role;

    // Base query scoped to what this role is responsible for
    const ROLE_STATUSES: Partial<Record<string, OrderStatus[]>> = {
      [UserRole.CAD_DESIGNER]:    [OrderStatus.CAD_IN_PROGRESS],
      [UserRole.AUTHORIZER]:      [OrderStatus.NEW, OrderStatus.CAD_IN_PROGRESS, OrderStatus.VPO_ISSUED, OrderStatus.MANUFACTURED, OrderStatus.SHIPPED],
      [UserRole.FACTORY_MANAGER]: [OrderStatus.VPO_ISSUED],
      [UserRole.FACTORY_VIEWER]: [OrderStatus.VPO_ISSUED],
      [UserRole.STONE_MANAGER]:   [OrderStatus.VPO_ISSUED],
    };

    const qb = () => {
      const q = this.orderRepo.createQueryBuilder('o').where('o.isArchived = false');
      const allowed = ROLE_STATUSES[role];
      if (allowed) q.andWhere('o.status IN (:...rs)', { rs: allowed });
      if (role === UserRole.SALES_REP && user.id) {
        q.andWhere(
          '(o.salesRepId = :uid OR (o.companyId IS NOT NULL AND o.companyId IN (SELECT c.id::text FROM companies c WHERE c."salesRepId" = :uid)))',
          { uid: user.id },
        );
      }
      if (role === UserRole.STONE_MANAGER) {
        q.andWhere('o.supplySource = :assignedSupplySource', { assignedSupplySource: user.assignedSupplySource ?? null });
      }
      if (role === UserRole.FACTORY_MANAGER || role === UserRole.FACTORY_VIEWER) {
        q.andWhere('o.assignedFactory = :assignedFactory', { assignedFactory: user.assignedFactory ?? null });
      }
      return q;
    };

    // Fire every role-relevant query concurrently instead of one-at-a-time —
    // each round trip to the DB was adding its own latency in series.
    const none = Promise.resolve([] as Order[]);
    const [
      revisionOrders,
      priorityCustomers,
      vpoOverdueStone,
      vpoOverdueFactory,
    ] = await Promise.all([
      // CAD revision requested — always CRITICAL
      qb()
        .andWhere('o.status = :s', { s: OrderStatus.CAD_IN_PROGRESS })
        .andWhere('o."cadSubStatus" = :r', { r: 'REVISION' })
        .getMany(),
      // Priority customer orders — scoped to role's status domain
      qb()
        .andWhere('o.isPriorityCustomer = true')
        .andWhere('o.status NOT IN (:...fin)', { fin: FINAL })
        .getMany(),
      // Stone Manager: stone still pending > 2 days since the VPO was issued
      [UserRole.STONE_MANAGER, UserRole.ADMIN].includes(role as UserRole)
        ? (() => {
            const q = this.orderRepo.createQueryBuilder('o')
              .where('o.isArchived = false')
              .andWhere('o.status = :s', { s: OrderStatus.VPO_ISSUED })
              .andWhere('(o.stoneStatus = :pending OR o.stoneStatus IS NULL)', { pending: StoneStatus.PENDING_STONE })
              .andWhere('o."vpoIssuedAt" IS NOT NULL AND o."vpoIssuedAt" < :d', { d: daysAgo(2) });
            // Admin still sees every pending-stone order regardless of supplier (they
            // may need to chase whoever it's assigned to) — only Stone Manager's own
            // view excludes orders they weren't personally assigned.
            if (role === UserRole.STONE_MANAGER) {
              q.andWhere('o.supplySource = :assignedSupplySource', { assignedSupplySource: user.assignedSupplySource ?? null });
            }
            return q.getMany();
          })()
        : none,
      // Factory: still in VPO Issued > 6 days since it was issued (7 days for
      // Kira DS orders)
      [UserRole.FACTORY_MANAGER, UserRole.FACTORY_VIEWER, UserRole.ADMIN].includes(role as UserRole)
        ? (() => {
            const q = this.orderRepo.createQueryBuilder('o')
              .where('o.isArchived = false')
              .andWhere('o.status = :s', { s: OrderStatus.VPO_ISSUED })
              .andWhere(
                `o."vpoIssuedAt" IS NOT NULL AND (o."vpoIssuedAt" < :d7 OR (o."vpoIssuedAt" < :d6 AND NOT (${DS_ORDER_SQL('o')})))`,
                { d6: daysAgo(6), d7: daysAgo(7), dsEmail: DS_ORDER_EMAIL },
              );
            if (role === UserRole.FACTORY_MANAGER || role === UserRole.FACTORY_VIEWER) {
              q.andWhere('o.assignedFactory = :assignedFactory', { assignedFactory: user.assignedFactory ?? null });
            }
            return q.getMany();
          })()
        : none,
    ]);

    // Same precedence as before: earlier blocks win when an order matches more than one rule.
    revisionOrders.forEach(o => results.push({ ...o, priorityReason: 'Customer requested CAD revision', priorityLevel: 'CRITICAL' }));
    priorityCustomers.forEach(o => {
      if (!results.find(r => r.id === o.id))
        results.push({ ...o, priorityReason: 'Priority Customer', priorityLevel: 'HIGH' });
    });
    vpoOverdueStone.forEach(o => {
      if (!results.find(r => r.id === o.id))
        results.push({ ...o, priorityReason: 'Stone pending — over 2 days since VPO issued', priorityLevel: 'HIGH' });
    });
    vpoOverdueFactory.forEach(o => {
      if (!results.find(r => r.id === o.id))
        results.push({ ...o, priorityReason: isDsOrder(o) ? 'In VPO stage — over 1 week since issued (DS order)' : 'In VPO stage — over 6 days since issued', priorityLevel: 'MEDIUM' });
    });

    const LEVEL_ORDER = { CRITICAL: 0, HIGH: 1, MEDIUM: 2 };
    return results.sort((a, b) => {
      const diff = (LEVEL_ORDER[a.priorityLevel] ?? 9) - (LEVEL_ORDER[b.priorityLevel] ?? 9);
      if (diff !== 0) return diff;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });
  }

  async getForFactory() {
    return this.orderRepo.find({
      where: { status: OrderStatus.VPO_ISSUED },
      order: { updatedAt: 'ASC' },
    });
  }

  async getKanbanBoard(user?: { id: string; role: string; assignedFactory?: string | null; assignedSupplySource?: string | null }) {
    const statuses = Object.values(OrderStatus);

    const buildBase = () => {
      // Cancelling an order also archives it, so the blanket isArchived
      // filter would hide the Cancelled column entirely — let cancelled
      // orders through regardless of archive state so this board's count
      // matches the Orders list's Cancelled filter.
      const q = this.orderRepo.createQueryBuilder('o')
        .where('(o.isArchived = false OR o.status = :cancelledStatus)', { cancelledStatus: OrderStatus.CANCELLED });
      if (user?.role === 'SALES_REP') {
        q.andWhere(
          '(o.salesRepId = :salesRepId OR (o.companyId IS NOT NULL AND o.companyId IN (SELECT c.id::text FROM companies c WHERE c."salesRepId" = :salesRepId)))',
          { salesRepId: user.id },
        );
      } else if (user?.role === 'CAD_DESIGNER') {
        q.andWhere('o.status IN (:...cadStatuses)', { cadStatuses: CAD_STATUSES });
      } else if (user?.role === 'FACTORY_MANAGER' || user?.role === 'FACTORY_VIEWER') {
        q.andWhere('o.kiraSkuNumber IS NOT NULL');
        q.andWhere('o.assignedFactory = :assignedFactory', { assignedFactory: user.assignedFactory ?? null });
      } else if (user?.role === 'STONE_MANAGER') {
        q.andWhere('o.status = :vpoStatus', { vpoStatus: OrderStatus.VPO_ISSUED });
        q.andWhere('o.supplySource = :assignedSupplySource', { assignedSupplySource: user.assignedSupplySource ?? null });
      }
      return q;
    };

    // One query for the rows (most-recent-first, capped) + one lightweight
    // grouped count — replaces the previous 8 separate per-status queries.
    // Row query only selects what the Kanban card actually renders, instead
    // of the full entity (customer notes, financial fields the card doesn't
    // show, etc.) — the payload shrinks accordingly as order volume grows.
    const [allOrders, rawCounts] = await Promise.all([
      buildBase()
        .select([
          'o.id', 'o.poNumber', 'o.kiraSkuNumber', 'o.status', 'o.cadSubStatus',
          'o.sentToCustomer', 'o.stoneStatus', 'o.supplySource', 'o.assignedFactory', 'o.isPriorityCustomer', 'o.quotedCost', 'o.mountingOption',
          'o.orderType', 'o.metalType', 'o.metalColor', 'o.salesRepName', 'o.salesRepEmail',
          'o.storeName', 'o.customerFullName', 'o.createdAt', 'o.updatedAt',
        ])
        .orderBy('o.updatedAt', 'DESC').take(3000).getMany(),
      buildBase().select('o.status', 'status').addSelect('COUNT(*)', 'count').groupBy('o.status').getRawMany(),
    ]);

    const countByStatus = new Map<string, number>(rawCounts.map((r: any) => [r.status, parseInt(r.count, 10)]));
    const ordersByStatus = new Map<string, Order[]>();
    for (const o of allOrders) {
      const list = ordersByStatus.get(o.status) || [];
      list.push(o);
      ordersByStatus.set(o.status, list);
    }

    return statuses.map(status => ({
      status,
      orders: (ordersByStatus.get(status) || []).slice(0, 500),
      count: countByStatus.get(status) || 0,
    }));
  }

  async getMetrics() {
    const total = await this.orderRepo.count({ where: { isArchived: false } });
    const byStatus = await this.orderRepo
      .createQueryBuilder('o')
      .select('o.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .where('o.isArchived = false')
      .groupBy('o.status')
      .getRawMany();
    const revenue = await this.orderRepo
      .createQueryBuilder('o')
      .select('SUM(o.quotedCost)', 'total')
      .where('o.status NOT IN (:...ex)', { ex: [OrderStatus.CANCELLED] })
      .getRawOne();
    return { total, byStatus, totalRevenue: revenue?.total || 0 };
  }
}
