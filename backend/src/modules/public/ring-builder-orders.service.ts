import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { parseSpecsFromText, normalizeMetal } from './ring-builder-specs';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { Order, OrderStatus } from '../../database/entities/order.entity';
import { User, UserRole } from '../../database/entities/user.entity';
import { CadFile, CadFileStatus } from '../../database/entities/cad-file.entity';
import { Notification, NotificationType } from '../../database/entities/notification.entity';
import { OrderEvent } from '../../database/entities/order-event.entity';
import { EmailService } from '../email/email.service';
import { SpacesService } from '../spaces/spaces.service';
import { OrdersService } from '../orders/orders.service';

export interface RingBuilderCustomerDto {
  firstName: string;
  lastName?: string;
  email: string;
  phoneNumber?: string;
  storeName?: string;
}

export interface RingBuilderShippingAddressDto {
  name?: string;
  company?: string;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
}

export interface RingBuilderItemDto {
  // The Ring Builder checkout's own line-item/order number — required, used
  // as the idempotency key so a retried submission never double-creates.
  externalOrderId: string;
  designId?: string;
  modelId?: string;
  title?: string;
  description?: string;
  quantity?: number;
  unitPrice?: number;
  currency?: string;
  orderType?: string;
  size?: string;
  metalType?: string;
  metalColor?: string;
  // Combined shape+weight string, e.g. "0.20 ct Round" — parsed into
  // centerStoneShape/approximateCaratWeight (see parseStones below), and
  // kept verbatim in customerNotes regardless of whether parsing succeeds.
  stones?: string;
  setting?: string;
  coverage?: string;
  caratTotalWeight?: number;
  // Optional explicit Product Specs fields. When sent, they fill the order's
  // Product Specs boxes directly (preferred over anything read from the text).
  sku?: string;                 // -> Kira SKU
  stamping?: string;            // e.g. "14K LGD"
  diamondType?: string;         // e.g. "Lab Grown Diamond", "Natural Diamond"
  diamondQuality?: string;      // e.g. "F+VS+"
  centerStoneShape?: string;    // e.g. "Emerald"
  caratWeight?: string;         // e.g. "2.90 ct"
  mountingOption?: string;      // "Mounting Only" | "Semi-Mount"
  hasGemstone?: boolean;
  certificateNumbers?: string[];
  // Rendered preview image(s) of the exact configuration — e.g. multiple
  // camera angles from the configurator — fetched and saved as reference
  // CadFiles, same as a customer-uploaded reference image. imageUrl is kept
  // for backwards compatibility with the single-image integration already
  // live; when both are sent, imageUrl is treated as just another angle
  // (deduped against imageUrls, not sent twice).
  imageUrl?: string;
  imageUrls?: string[];
  // Any other reference files, any type (STL, 3DM, OBJ, PDF, ...). Saved to
  // the order's Reference Files exactly like imageUrls — imageUrls itself
  // also accepts non-image files now.
  fileUrls?: string[];
  referenceWeblink?: string;
}

export interface RingBuilderOrderDto {
  externalCartId?: string;
  // Their own label for the sales channel (e.g. "kira-website") — informational
  // only; every order from this endpoint is still tagged source: 'RING_BUILDER'
  // internally regardless of what they call it.
  source?: string;
  orderDate?: string;
  customer: RingBuilderCustomerDto;
  customerNotes?: string;
  refCustomerPo?: string;
  shippingAddress?: RingBuilderShippingAddressDto;
  items: RingBuilderItemDto[];
}

export interface RingBuilderOrderResult {
  success: boolean;
  externalCartId?: string;
  orders: {
    externalOrderId: string;
    poNumber: string;
    trackingToken: string;
    trackingUrl: string;
    status: OrderStatus;
  }[];
  message: string;
}

// Longest/most-specific first so "Elongated Cushion" matches before the
// plain "Cushion" suffix would.
const KNOWN_STONE_SHAPES = ['Elongated Cushion', 'Round', 'Oval', 'Emerald', 'Princess', 'Cushion', 'Radiant'];

// Reference files fetched from the website are capped so one huge file can't
// exhaust the server's memory.
const MAX_REFERENCE_FILE_BYTES = 100 * 1024 * 1024;

const EXT_BY_CONTENT_TYPE: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
  'image/gif': '.gif', 'image/heic': '.heic', 'image/svg+xml': '.svg',
  'application/pdf': '.pdf', 'model/stl': '.stl', 'application/sla': '.stl',
  'application/vnd.ms-pki.stl': '.stl', 'model/obj': '.obj', 'model/gltf-binary': '.glb',
  'application/zip': '.zip', 'video/mp4': '.mp4',
};

// Picks the name a downloaded reference file is saved under: the server's
// Content-Disposition filename, else the last part of the URL path if it has
// an extension, else ring-builder-file-N plus an extension guessed from the
// content type.
function referenceFileName(url: string, disposition: string | null, contentType: string, label: number): string {
  const clean = (n: string) => n.replace(/[\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(-150);
  if (disposition) {
    const star = /filename\*\s*=\s*[^']*''([^;]+)/i.exec(disposition);
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
    const raw = star ? safeDecode(star[1]) : plain?.[1];
    if (raw && /\.[a-z0-9]{1,8}$/i.test(raw.trim())) return clean(raw);
  }
  try {
    const last = safeDecode(new URL(url).pathname.split('/').pop() || '');
    if (/\.[a-z0-9]{1,8}$/i.test(last)) return clean(last);
  } catch { /* not a parseable URL — fall through */ }
  return `ring-builder-file-${label}${EXT_BY_CONTENT_TYPE[contentType.toLowerCase()] || ''}`;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

// One file the website sent with an item: a link to download, or the file's
// bytes inline (base64 / data: URL).
interface ReferenceFileSource { url?: string; data?: string; name?: string; contentType?: string }

// Field names the website's builders (Ring Builder, Eternity Builder, ...)
// have used or may use for files. Each may be a string, an array of strings,
// or objects like { url, name } / { data, filename, contentType }.
const FILE_FIELDS = [
  'imageUrl', 'imageUrls', 'fileUrl', 'fileUrls', 'files', 'attachments',
  'stl', 'stlUrl', 'stlUrls', 'stlFile', 'stlFiles', 'stlFileUrl', 'stlFileUrls',
  'model', 'modelUrl', 'modelUrls', 'modelFile', 'modelFileUrl', 'modelFiles',
  'cadUrl', 'cadFile', 'cadFileUrl', 'cadFiles', 'designFile', 'designFileUrl', 'designFiles',
  'downloadUrl', 'downloadUrls', 'assetUrl', 'assetUrls',
];
// A link anywhere else in the item counts as a file if it ends in one of these.
const FILE_EXT_RE = /\.(stl|3dm|obj|glb|gltf|step|stp|ply|fbx|zip|pdf)(\?|#|$)/i;

function toSource(v: unknown): ReferenceFileSource | null {
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    if (/^(https?:|data:)/i.test(s) || s.startsWith('/')) return { url: s };
    // Bare base64 (long, no spaces) — the bytes themselves.
    if (s.length > 200 && /^[A-Za-z0-9+/=\r\n]+$/.test(s)) return { data: s };
    return null;
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const pick = (...keys: string[]) => keys.map(k => o[k]).find(x => typeof x === 'string' && (x as string).trim()) as string | undefined;
    const url = pick('url', 'href', 'src', 'fileUrl', 'downloadUrl', 'link');
    const data = pick('data', 'base64', 'content', 'fileData');
    const name = pick('name', 'filename', 'fileName', 'originalName');
    const contentType = pick('contentType', 'mimeType', 'mimetype', 'type');
    if (url) return { ...toSource(url), name, contentType };
    if (data) return { data, name, contentType };
  }
  return null;
}

// Just the file fields of an object (used for cart-level files).
function pickFileFields(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(FILE_FIELDS.filter(f => o[f] != null).map(f => [f, o[f]]));
}

function originOf(url?: string): string | undefined {
  try { return url ? new URL(url).origin : undefined; } catch { return undefined; }
}

// Every file source on an item, from the known fields plus any file-looking
// link nested anywhere else in it (e.g. item.design.stl.link), deduped.
function collectFileSources(item: Record<string, unknown>): ReferenceFileSource[] {
  const out: ReferenceFileSource[] = [];
  const add = (v: unknown) => {
    for (const x of Array.isArray(v) ? v : [v]) { const s = toSource(x); if (s) out.push(s); }
  };
  for (const f of FILE_FIELDS) if (item[f] != null) add(item[f]);
  const walk = (v: unknown, depth: number) => {
    if (depth > 4 || v == null) return;
    if (typeof v === 'string') { if (/^https?:/i.test(v) && FILE_EXT_RE.test(v)) add(v); return; }
    if (Array.isArray(v)) { v.forEach(x => walk(x, depth + 1)); return; }
    if (typeof v === 'object') for (const [k, x] of Object.entries(v)) if (k !== 'referenceWeblink') walk(x, depth + 1);
  };
  walk(item, 0);
  const seen = new Set<string>();
  return out.filter(s => {
    if (s.url?.startsWith('data:') && s.url.length < 64) return false;
    const key = s.url || `data:${(s.data || '').slice(0, 64)}:${s.data?.length}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

@Injectable()
export class RingBuilderOrdersService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RingBuilderOrdersService.name);
  private readonly frontendUrl: string;
  // Website address that relative file links ("/uploads/x.stl") are resolved
  // against; falls back to the item's referenceWeblink origin when unset.
  private readonly fileBaseUrl: string | undefined;

  constructor(
    @InjectRepository(Order)        private readonly orderRepo: Repository<Order>,
    @InjectRepository(User)         private readonly userRepo: Repository<User>,
    @InjectRepository(CadFile)      private readonly cadRepo: Repository<CadFile>,
    @InjectRepository(Notification) private readonly notifRepo: Repository<Notification>,
    @InjectRepository(OrderEvent)   private readonly eventRepo: Repository<OrderEvent>,
    private readonly emailService: EmailService,
    private readonly spacesService: SpacesService,
    private readonly ordersService: OrdersService,
    config: ConfigService,
  ) {
    this.frontendUrl = (config.get('FRONTEND_URL', 'http://localhost:3000') as string).split(',')[0].trim();
    this.fileBaseUrl = (config.get('RING_BUILDER_FILE_BASE_URL') as string | undefined)?.trim() || undefined;
  }

  private trackingUrl(token: string): string {
    return `${this.frontendUrl}/track/${token}`;
  }

  // Best-effort split of a combined "0.20 ct Round" style string into shape +
  // weight. Falls back to keeping the whole string as the weight if the shape
  // isn't one we recognize — never drops data, since the raw string also
  // always ends up in customerNotes regardless of how this parses.
  private parseStones(stones?: string): { shape?: string; caratWeight?: string } {
    if (!stones) return {};
    const trimmed = stones.trim();
    for (const shape of KNOWN_STONE_SHAPES) {
      if (trimmed.toLowerCase().endsWith(shape.toLowerCase())) {
        const rest = trimmed.slice(0, trimmed.length - shape.length).trim();
        return { shape, caratWeight: rest || undefined };
      }
    }
    return { caratWeight: trimmed };
  }

  // Everything about this item/cart that doesn't have its own Order column
  // (setting, coverage, design/model IDs, shipping address, cart-level notes,
  // etc.) gets folded in here so nothing from the submission is silently lost.
  private buildCustomerNotes(dto: RingBuilderOrderDto, item: RingBuilderItemDto): string | undefined {
    const parts: string[] = [];
    if (item.title) parts.push(item.title);
    if (item.description) parts.push(item.description);

    const specLines = [
      item.setting ? `Setting: ${item.setting}` : null,
      item.coverage ? `Coverage: ${item.coverage}` : null,
      item.caratTotalWeight != null ? `Total Carat Weight: ${item.caratTotalWeight} ct` : null,
      item.designId ? `Design ID: ${item.designId}` : null,
      item.modelId ? `Model ID: ${item.modelId}` : null,
    ].filter((x): x is string => Boolean(x));
    if (specLines.length) parts.push(specLines.join('\n'));

    const addr = dto.shippingAddress;
    if (addr && Object.values(addr).some(Boolean)) {
      const addrLines = [
        'Shipping Address:',
        addr.name,
        addr.company,
        addr.address,
        [[addr.city, addr.state].filter(Boolean).join(', '), addr.zip].filter(Boolean).join(' ') || undefined,
        addr.country,
      ].filter((x): x is string => Boolean(x));
      parts.push(addrLines.join('\n'));
    }

    const metaLines = [
      dto.orderDate ? `Order Date: ${dto.orderDate}` : null,
      dto.source ? `Website Source: ${dto.source}` : null,
    ].filter((x): x is string => Boolean(x));
    if (metaLines.length) parts.push(metaLines.join('\n'));

    if (dto.customerNotes) parts.push(dto.customerNotes);

    return parts.length ? parts.join('\n\n') : undefined;
  }

  // ── One-time style backfill: website orders that arrived before specs were
  // read from the item text have blank Product Specs. On boot, fill ONLY the
  // blank fields from the order's notes (which hold the original title and
  // description) and fix metal values the dropdowns can't show. Never
  // overwrites anything staff already entered; safe to run on every boot.
  onApplicationBootstrap() {
    this.backfillSpecs().catch(err => this.logger.warn('Ring Builder specs backfill failed:', err));
  }

  private async backfillSpecs() {
    const orders = await this.orderRepo.createQueryBuilder('o')
      .where('o.source = :src', { src: 'RING_BUILDER' })
      .andWhere(`(COALESCE(o.size,'') = '' OR COALESCE(o.metalType,'') = '' OR COALESCE(o.metalColor,'') = ''
        OR COALESCE(o.centerStoneShape,'') = '' OR COALESCE(o.diamondQuality,'') = ''
        OR o.metalType NOT IN ('10K','14K','18K','Platinum')
        OR o.metalColor NOT IN ('Yellow Gold','White Gold','Rose Gold','Platinum','Two-Tone'))`)
      .getMany();
    let updated = 0;
    for (const o of orders) {
      const t = parseSpecsFromText(o.customerNotes);
      const cur = normalizeMetal([o.metalType, o.metalColor].filter(Boolean).join(' '));
      const blank = (v?: string | null) => !v || !v.trim();
      const patch: Partial<Order> = {};
      const mt = cur.metalType || t.metalType;
      const mc = cur.metalColor || t.metalColor;
      if (mt && mt !== o.metalType && (blank(o.metalType) || cur.metalType)) patch.metalType = mt;
      if (mc && mc !== o.metalColor && (blank(o.metalColor) || cur.metalColor)) patch.metalColor = mc;
      if (blank(o.size) && t.size) patch.size = t.size;
      if (blank(o.centerStoneShape) || blank(o.approximateCaratWeight)) {
        const st = this.parseStones(t.stones);
        if (blank(o.centerStoneShape) && st.shape) patch.centerStoneShape = st.shape;
        const ct = st.caratWeight || t.caratWeight;
        if (blank(o.approximateCaratWeight) && ct) patch.approximateCaratWeight = ct;
      }
      if (blank(o.diamondQuality) && t.diamondQuality) patch.diamondQuality = t.diamondQuality;
      if (blank(o.diamondType) && t.diamondType) patch.diamondType = t.diamondType;
      if (blank(o.stamping) && t.stamping) patch.stamping = t.stamping;
      if (Object.keys(patch).length) {
        await this.orderRepo.update(o.id, patch);
        updated++;
      }
    }
    if (updated) this.logger.log(`Ring Builder specs backfill: filled specs on ${updated} order(s)`);
  }

  // ── Find or create customer by email (same pattern as the web-form intake) ──
  private async findOrCreateCustomer(dto: RingBuilderCustomerDto): Promise<User> {
    const email = dto.email.toLowerCase().trim();
    const existing = await this.userRepo
      .createQueryBuilder('u')
      .where('LOWER(u.email) = :email', { email })
      .getOne();
    if (existing) return existing;

    const passwordHash = await bcrypt.hash(`Kira@Ring${Date.now()}!`, 10);
    const user = this.userRepo.create({
      firstName: dto.firstName.trim(),
      lastName:  (dto.lastName || '—').trim(),
      email,
      passwordHash,
      role: UserRole.CUSTOMER,
      storeName: dto.storeName?.trim() || undefined,
      isActive: true,
    });
    return this.userRepo.save(user);
  }

  // Fetches the configurator's rendered preview image and saves it as a
  // reference CadFile — same as a customer-uploaded reference image, just
  // sourced from a URL instead of a multipart upload. Never blocks order
  // creation: a failed fetch just means no reference image, logged and
  // otherwise ignored.
  //
  // designerNotes must be exactly 'Reference image' or 'Customer reference
  // image' — the order detail page ([id].tsx) buckets a CadFile into the
  // Reference Files vs. Design Files section by matching that string
  // literally, there's no dedicated isReference column.
  // `label` (1-based position among this item's images) just distinguishes
  // filenames when there's more than one angle — it has no effect on how the
  // file is categorized or displayed.
  private async saveReferenceImage(order: Order, source: ReferenceFileSource, uploadedBy: string, label = 1, baseUrl?: string): Promise<void> {
    const shown = source.url ? source.url.slice(0, 300) : `inline file${source.name ? ` "${source.name}"` : ''}`;
    try {
      let buffer: Buffer;
      let contentType: string;
      let originalName: string;
      if (source.url && !source.url.startsWith('data:')) {
        // A path like "/uploads/ring.stl" is resolved against the website's
        // own address — never fetched as-is, which can't work from here.
        let url = source.url;
        if (url.startsWith('/')) {
          if (!baseUrl) throw new Error('relative link with no website address to resolve it against');
          url = new URL(url, baseUrl).toString();
        }
        // STLs can be large and this runs after we've replied, so allow longer
        // than a preview image; still capped so a hung host can't stall forever.
        const res = await fetch(url, { signal: AbortSignal.timeout(120000), headers: { 'User-Agent': 'JewelFlow/1.0' } });
        if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
        buffer = Buffer.from(await res.arrayBuffer());
        // Any file type is accepted (images, STL, 3DM, OBJ, PDF, ...). Keep the
        // file's real name and type instead of assuming it's a JPEG — an STL
        // saved as ".jpg" downloads as a broken image.
        contentType = (source.contentType || res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
        originalName = source.name?.trim() || referenceFileName(url, res.headers.get('content-disposition'), contentType, label);
      } else {
        // Bytes sent inline: a data: URL or plain base64.
        const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(source.url || '');
        const raw = m ? m[3] : (source.data || '');
        buffer = m && !m[2] ? Buffer.from(safeDecode(raw), 'utf8') : Buffer.from(raw.replace(/^data:[^,]*,/, ''), 'base64');
        if (!buffer.length) throw new Error('inline file was empty');
        contentType = (source.contentType || m?.[1] || 'application/octet-stream').trim() || 'application/octet-stream';
        originalName = source.name?.trim().replace(/[\/:*?"<>|\x00-\x1f]/g, '_')
          || `ring-builder-file-${label}${EXT_BY_CONTENT_TYPE[contentType.toLowerCase()] || ''}`;
      }
      if (buffer.length > MAX_REFERENCE_FILE_BYTES) {
        throw new Error(`file is ${(buffer.length / 1048576).toFixed(1)} MB, over the ${MAX_REFERENCE_FILE_BYTES / 1048576} MB limit`);
      }
      // A name with no extension (e.g. "design") gets one from its type, so it
      // downloads as something the CAD software will open.
      if (!/\.[a-z0-9]{1,8}$/i.test(originalName) && EXT_BY_CONTENT_TYPE[contentType.toLowerCase()]) {
        originalName += EXT_BY_CONTENT_TYPE[contentType.toLowerCase()];
      }
      const uploaded = await this.spacesService.uploadWithThumbnail(buffer, 'customer-uploads', originalName, contentType);
      await this.cadRepo.save(this.cadRepo.create({
        orderId:       order.id,
        originalName,
        fileName:      uploaded.fileName,
        filePath:      uploaded.filePath,
        thumbnailPath: uploaded.thumbnailPath,
        uploadedBy,
        revisionNumber: 1,
        designerNotes: 'Customer reference image',
        status: CadFileStatus.UPLOADED,
      }));
    } catch (err) {
      const reason = (err as Error)?.message || String(err);
      this.logger.warn(`Failed to save Ring Builder reference file ${label} (${shown}) for ${order.poNumber}: ${reason}`);
      // Shown in the order's activity history, so staff know a file the
      // website sent is missing instead of it vanishing silently.
      await this.eventRepo.save(this.eventRepo.create({
        orderId: order.id,
        userEmail: 'system',
        action: 'FILE_NOT_ATTACHED',
        note: `Website file could not be attached: ${shown} — ${reason}`,
      })).catch(() => {});
    }
  }

  // ── Main: create one Order per cart line item ────────────────────────
  async createFromRingBuilder(dto: RingBuilderOrderDto): Promise<RingBuilderOrderResult> {
    if (!dto.customer?.email || !dto.customer?.firstName) {
      throw new BadRequestException('customer.email and customer.firstName are required');
    }
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      throw new BadRequestException('items must be a non-empty array');
    }
    const missingRef = dto.items.find(i => !i.externalOrderId);
    if (missingRef) {
      throw new BadRequestException('Every item requires an externalOrderId');
    }

    const customer = await this.findOrCreateCustomer(dto.customer);
    const results: RingBuilderOrderResult['orders'] = [];
    const newlyCreated: Order[] = [];

    for (const item of dto.items) {
      // Idempotent: a retried submission for an item we already have returns
      // the existing order instead of creating a duplicate.
      const existing = await this.orderRepo.findOne({ where: { externalOrderId: item.externalOrderId } });
      if (existing) {
        results.push({
          externalOrderId: item.externalOrderId,
          poNumber:        existing.poNumber,
          trackingToken:   existing.trackingToken,
          trackingUrl:     this.trackingUrl(existing.trackingToken),
          status:          existing.status,
        });
        continue;
      }

      const poNumber      = await this.ordersService.generatePoNumber();
      const trackingToken = randomBytes(32).toString('hex');
      // The website often sends specs only inside the title/description text,
      // so fall back to reading them from there, and map metal values onto the
      // order page's dropdown options ("Yellow" -> "Yellow Gold").
      const fromText = parseSpecsFromText(item.title, item.description, dto.customerNotes);
      const { shape: parsedShape, caratWeight: parsedCaratWeight } = this.parseStones(item.stones || fromText.stones);
      const sent = normalizeMetal([item.metalType, item.metalColor].filter(Boolean).join(' '));
      const metalType  = sent.metalType  || fromText.metalType  || item.metalType  || undefined;
      const str = (v?: string) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
      const mounting = ['Mounting Only', 'Semi-Mount'].find(m => m.toLowerCase() === str(item.mountingOption)?.toLowerCase());
      const certs = Array.isArray(item.certificateNumbers) ? item.certificateNumbers.map(c => String(c).trim()).filter(Boolean) : [];
      const metalColor = sent.metalColor || fromText.metalColor || item.metalColor || undefined;

      // "Special Web Order" carries compulsory defaults regardless of what
      // the item itself specifies — this variant is always 14K LGD / lab
      // grown / F+VS+.
      const isSpecialWebOrder = dto.source === 'Special Web Order';

      const order = await this.orderRepo.save(this.orderRepo.create({
        poNumber,
        trackingToken,
        status: OrderStatus.NEW,
        source: 'RING_BUILDER',
        externalSource:  dto.source || null,
        externalOrderId: item.externalOrderId,
        externalCartId:  dto.externalCartId,
        customerId:       customer.id,
        customerEmail:    customer.email,
        customerFullName: `${dto.customer.firstName} ${dto.customer.lastName || ''}`.trim(),
        storeName:        dto.customer.storeName?.trim() || customer.storeName,
        phoneNumber:      dto.customer.phoneNumber,
        refCustomerPo:    dto.refCustomerPo,
        orderType:        item.orderType || item.title || 'Ring Builder',
        size:             item.size || fromText.size,
        metalType,
        metalColor,
        centerStoneShape: str(item.centerStoneShape) || parsedShape,
        approximateCaratWeight: str(item.caratWeight)
          || (item.caratTotalWeight != null ? `${item.caratTotalWeight} ct TW` : (parsedCaratWeight || fromText.caratWeight)),
        kiraSkuNumber:    str(item.sku),
        mountingOption:   mounting || null,
        hasGemstone:      item.hasGemstone === true,
        certificateNumbers: certs.length ? certs : null,
        quantity:         item.quantity || 1,
        quotedCost:       item.unitPrice != null ? item.unitPrice * (item.quantity || 1) : undefined,
        referenceWeblink: item.referenceWeblink,
        customerNotes:    this.buildCustomerNotes(dto, item),
        salesRepName:     'Ring Builder',
        salesRepId:       customer.salesRepId || undefined,
        stamping:         isSpecialWebOrder ? '14K LGD' : (str(item.stamping) || fromText.stamping),
        diamondType:      isSpecialWebOrder ? 'Lab Grown Diamond' : (str(item.diamondType) || fromText.diamondType),
        diamondQuality:   isSpecialWebOrder ? 'F+VS+' : (str(item.diamondQuality) || fromText.diamondQuality),
      }));
      newlyCreated.push(order);

      // Preview images and design files (STL, 3DM, ...) from whichever field
      // the website's builder put them in — Ring Builder uses imageUrls /
      // fileUrls, but other builders (e.g. Eternity Builder) have sent STLs
      // under other names, which used to be silently ignored. A single-item
      // cart also picks up files sent at the cart level.
      const sources = collectFileSources({
        ...(dto.items.length === 1 ? pickFileFields(dto as unknown as Record<string, unknown>) : {}),
        ...(item as unknown as Record<string, unknown>),
      });
      // Field names only (no values), so a builder sending files under a name
      // we don't read yet shows up in the logs.
      this.logger.log(`Ring Builder item ${item.externalOrderId} (${dto.source || 'no source'}): fields [${Object.keys(item).join(', ')}], ${sources.length} file(s) found`);
      const baseUrl = this.fileBaseUrl || originOf(item.referenceWeblink);
      // Not awaited: downloading the website's preview images used to happen
      // before we replied, so a slow image host pushed the request past the
      // gateway timeout (HTTP 504) even though the order was already saved.
      // saveReferenceImage never throws; a failure is noted on the order.
      void Promise.all(sources.map((s, i) => this.saveReferenceImage(order, s, customer.email, i + 1, baseUrl)));

      results.push({
        externalOrderId: item.externalOrderId,
        poNumber:        order.poNumber,
        trackingToken:   order.trackingToken,
        trackingUrl:     this.trackingUrl(order.trackingToken),
        status:          order.status,
      });
    }

    if (newlyCreated.length) {
      await this.notifyAndEmail(customer, newlyCreated);
    }

    this.logger.log(`Ring Builder cart processed: ${newlyCreated.length} new order(s), ${results.length - newlyCreated.length} already existed`);
    return {
      success: true,
      externalCartId: dto.externalCartId,
      orders: results,
      message: `${results.length} order(s) received.`,
    };
  }

  private async notifyAndEmail(customer: User, orders: Order[]) {
    const staff = await this.userRepo.find({
      where: [{ role: UserRole.CAD_DESIGNER }, { role: UserRole.AUTHORIZER }],
    });
    const authEmails = staff.filter(u => u.role === UserRole.AUTHORIZER).map(u => u.email).filter(Boolean);

    for (const order of orders) {
      await Promise.all(staff.map(u =>
        this.notifRepo.save(this.notifRepo.create({
          type: NotificationType.ORDER_CREATED,
          title: `New Ring Builder Order — ${order.poNumber}`,
          message: `${customer.storeName || customer.firstName + ' ' + customer.lastName} placed a Ring Builder order (${order.orderType}).`,
          orderId: order.id,
          targetUserId: u.id,
          isPriority: order.isPriorityCustomer,
        })),
      ));

      this.emailService.sendOrderPlaced({
        to:           customer.email,
        poNumber:     order.poNumber,
        customerName: order.customerFullName,
        orderType:    order.orderType || 'Ring Builder',
        orderId:      order.id,
        trackingToken: order.trackingToken,
      }).catch(err => this.logger.warn('Ring Builder order placed email failed:', err));

      if (authEmails.length) {
        this.emailService.sendNewOrderToAuthorizers({
          to:           authEmails,
          poNumber:     order.poNumber,
          customerName: order.customerFullName,
          orderType:    order.orderType || 'Ring Builder',
          storeName:    order.storeName || 'Ring Builder',
          orderId:      order.id,
          isPriorityCustomer: order.isPriorityCustomer,
        }).catch(err => this.logger.warn('Ring Builder new-order authorizer email failed:', err));
      }
    }
  }

  // ── Poll: same shape the completion webhook sends (OrdersService.notifyRingBuilderWebhook),
  // so the website has one schema for both push and pull, and can use this
  // as a reconciliation fallback for a webhook delivery it never got.
  // Falls back to a poNumber lookup: an order that didn't originate on their
  // site has no externalOrderId column value at all — its webhook deliveries
  // use poNumber in that field instead (see notifyRingBuilderWebhook), so a
  // poll for that same id has to resolve the same way.
  // Same "design supersedes reference" priority as
  // OrdersService.getOrderImageAndCadFile — kept as its own copy here rather
  // than a shared import, matching how REFERENCE_NOTE_TAGS-style constants
  // are duplicated per-module elsewhere in this codebase.
  private async getOrderImageAndCadFile(orderId: string): Promise<{ imageUrl: string | null; cadFileUrl: string | null; cadFileName: string | null }> {
    const files = await this.cadRepo.find({ where: { orderId }, order: { createdAt: 'DESC' } });
    if (!files.length) return { imageUrl: null, cadFileUrl: null, cadFileName: null };
    const isImage = (f: CadFile) => /\.(jpe?g|png)$/i.test(f.originalName || f.fileName || '');
    const isReference = (f: CadFile) => f.designerNotes === 'Reference image' || f.designerNotes === 'Customer reference image';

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

  // ── Cancel: lets the website (e.g. the Kira DS dropship tool) cancel an
  // order it sent, without anyone at Kira clicking "Cancelled" on the
  // dashboard. Runs the exact same cancellation as the dashboard button
  // (OrdersService.updateStatus → CANCELLED): order archived, status event
  // logged, factory/stone supplier emailed if it had already reached them.
  // Only orders that came in through this integration can be cancelled here,
  // and not once the piece is already made — those need a person at Kira.
  private static readonly CANCEL_BLOCKED_STATUSES = new Set<OrderStatus>([
    OrderStatus.MANUFACTURED, OrderStatus.SHIPPED, OrderStatus.REPAIR, OrderStatus.COMPLETED,
  ]);

  async cancelByExternalId(externalOrderId: string, reason?: string) {
    const order = (await this.orderRepo.findOne({ where: { externalOrderId, source: 'RING_BUILDER' } }))
      || (await this.orderRepo.findOne({ where: { poNumber: externalOrderId, source: 'RING_BUILDER' } }));
    if (!order) throw new NotFoundException('Order not found');

    const result = (alreadyCancelled: boolean, status: OrderStatus) => ({
      success: true,
      alreadyCancelled,
      externalOrderId: order.externalOrderId || order.poNumber,
      poNumber: order.poNumber,
      status,
    });

    if (order.status === OrderStatus.CANCELLED) return result(true, OrderStatus.CANCELLED);
    if (RingBuilderOrdersService.CANCEL_BLOCKED_STATUSES.has(order.status)) {
      throw new ConflictException(
        `Order ${order.poNumber} is already ${order.status} and can't be cancelled through the API. Please contact Kira to cancel it.`,
      );
    }

    const actor = { email: 'Website (cancel API)', role: 'SYSTEM' };
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    const cancelled = await this.ordersService.updateStatus(order.id, OrderStatus.CANCELLED, actor);
    if (cleanReason) {
      await this.ordersService.logExternalNote(order.id, actor, `Cancelled by website: ${cleanReason}`);
    }
    this.logger.log(`Ring Builder cancel: ${order.poNumber} (${externalOrderId}) cancelled by website${cleanReason ? ` — ${cleanReason}` : ''}`);
    return result(false, cancelled.status);
  }

  async getOrderByExternalId(externalOrderId: string) {
    const order = (await this.orderRepo.findOne({ where: { externalOrderId } }))
      || (await this.orderRepo.findOne({ where: { poNumber: externalOrderId } }));
    if (!order) throw new NotFoundException('Order not found');
    const { imageUrl, cadFileUrl, cadFileName } = await this.getOrderImageAndCadFile(order.id);

    return {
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
      trackingUrl:       this.trackingUrl(order.trackingToken),
      updatedAt:         (order.status === OrderStatus.COMPLETED ? (order.completedAt ?? order.updatedAt) : order.updatedAt).toISOString(),
      imageUrl,
      cadFileUrl,
      cadFileName,
      // Full order details — see the matching fields in
      // OrdersService.notifyRingBuilderWebhook for why these are here.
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
      // Kept for any caller still reading the old narrow shape.
      completed:         order.status === OrderStatus.COMPLETED,
      completedAt:       order.completedAt,
    };
  }
}
