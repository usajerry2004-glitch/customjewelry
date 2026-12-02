import { Injectable, NotFoundException, ForbiddenException, BadRequestException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, MoreThan, IsNull, Not, LessThanOrEqual } from 'typeorm';
import { Cron } from '@nestjs/schedule';
import { CadFile, CadFileStatus } from '../../database/entities/cad-file.entity';
import { Order, OrderStatus } from '../../database/entities/order.entity';
import { User, UserRole } from '../../database/entities/user.entity';
import { Notification, NotificationType } from '../../database/entities/notification.entity';
import { CadTimeLog } from '../../database/entities/cad-time-log.entity';
import { OrderEvent } from '../../database/entities/order-event.entity';
import { EmailService } from '../email/email.service';
import { SpacesService } from '../spaces/spaces.service';
import { SkuService } from '../sku/sku.service';
import { OrdersService } from '../orders/orders.service';
import { businessDaysElapsed } from '../../common/business-days.util';

// Reset alongside sentToCustomer/lastApprovalEmailAt wherever those are
// refreshed (a fresh send or a manual reminder nudge) — see order.entity.ts
// for why these five fields exist.
const RESET_STALL_SURVEY_FIELDS = {
  approvalStallSurveySentAt: null,
  approvalStallReminderSentAt: null,
  approvalStallReason: null,
  approvalStallSubReason: null,
  approvalStallRespondedAt: null,
  approvalStallEmailReply: null,
};

const MAX_REFERENCE_IMAGES = 10;

// Customer/staff voice notes are stored as reference files too, but they live in
// their own section — they don't count toward the limit or become thumbnails.
const isVoiceNote = (name?: string | null) =>
  /^voice note/i.test(name || '') || /\.(m4a|mp3|wav|ogg|oga|opus|aac|weba)$/i.test(name || '');

// Target field values for each manually-selectable CAD sub-stage — keeps order.cadSubStatus,
// order.sentToCustomer, and the underlying CAD file statuses consistent with each other.
const CAD_SUB_STAGE_FIELDS: Record<string, { cadSubStatus: string | null; sentToCustomer: boolean; fileStatus: CadFileStatus }> = {
  PENDING_CAD:       { cadSubStatus: null,       sentToCustomer: false, fileStatus: CadFileStatus.UPLOADED },
  AWAITING_QUOTE:    { cadSubStatus: 'UPLOADED', sentToCustomer: false, fileStatus: CadFileStatus.UPLOADED },
  AWAITING_APPROVAL: { cadSubStatus: 'UPLOADED', sentToCustomer: true,  fileStatus: CadFileStatus.SENT_FOR_APPROVAL },
  REVISION:          { cadSubStatus: 'REVISION', sentToCustomer: false, fileStatus: CadFileStatus.REVISION_REQUESTED },
};

// Admin can upload/send CAD files at any order stage (e.g. adding a revised
// reference after the VPO is already issued), but that shouldn't regress the
// order back into the CAD approval flow once it's moved past it.
const PRE_VPO_STATUSES: OrderStatus[] = [OrderStatus.NEW, OrderStatus.CAD_IN_PROGRESS];

@Injectable()
export class CadService {
  private readonly logger = new Logger(CadService.name);

  constructor(
    @InjectRepository(CadFile)    private readonly cadRepo: Repository<CadFile>,
    @InjectRepository(Order)      private readonly orderRepo: Repository<Order>,
    @InjectRepository(User)       private readonly userRepo: Repository<User>,
    @InjectRepository(Notification) private readonly notifRepo: Repository<Notification>,
    @InjectRepository(CadTimeLog) private readonly timeLogRepo: Repository<CadTimeLog>,
    @InjectRepository(OrderEvent) private readonly eventRepo: Repository<OrderEvent>,
    private readonly emailService: EmailService,
    private readonly skuService: SkuService,
    private readonly spacesService: SpacesService,
    private readonly ordersService: OrdersService,
  ) {}

  // ── Work-time tracking ────────────────────────────────────────────────
  // Raw start/stop log only — no duration is ever returned to the frontend
  // beyond "is a session currently running", so nothing here surfaces on the
  // portal. A later weekly report will aggregate durationSeconds directly
  // from the table.

  async startTimer(orderId: string, userId: string): Promise<{ running: true }> {
    const open = await this.timeLogRepo.findOne({ where: { orderId, userId, stoppedAt: IsNull() } });
    if (open) return { running: true };
    await this.timeLogRepo.save(this.timeLogRepo.create({ orderId, userId, startedAt: new Date() }));
    return { running: true };
  }

  async stopTimer(orderId: string, userId: string): Promise<{ running: false }> {
    const open = await this.timeLogRepo.findOne({ where: { orderId, userId, stoppedAt: IsNull() } });
    if (!open) throw new BadRequestException('No active work session for this order.');
    const stoppedAt = new Date();
    open.stoppedAt = stoppedAt;
    open.durationSeconds = Math.round((stoppedAt.getTime() - open.startedAt.getTime()) / 1000);
    await this.timeLogRepo.save(open);
    return { running: false };
  }

  async getTimerStatus(orderId: string, userId: string): Promise<{ running: boolean }> {
    const open = await this.timeLogRepo.findOne({ where: { orderId, userId, stoppedAt: IsNull() } });
    return { running: !!open };
  }

  // Read-only: nothing in the app has ever surfaced cad_time_logs data
  // anywhere, so the only way to tell whether CAD staff actually use the
  // Start/Stop timer is to look at the raw table directly.
  async getTimeTrackingUsage(): Promise<{
    totalSessions: number;
    currentlyRunning: number;
    firstSessionAt: Date | null;
    lastSessionAt: Date | null;
    byUser: { userId: string; name: string; email: string; sessionCount: number; totalDurationSeconds: number; lastSessionAt: Date }[];
  }> {
    const logs = await this.timeLogRepo.find();
    if (!logs.length) {
      return { totalSessions: 0, currentlyRunning: 0, firstSessionAt: null, lastSessionAt: null, byUser: [] };
    }

    const currentlyRunning = logs.filter(l => !l.stoppedAt).length;
    const sortedByStart = [...logs].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    const firstSessionAt = sortedByStart[0].startedAt;
    const lastSessionAt = sortedByStart[sortedByStart.length - 1].startedAt;

    const byUserId = new Map<string, { sessionCount: number; totalDurationSeconds: number; lastSessionAt: Date }>();
    for (const log of logs) {
      const entry = byUserId.get(log.userId) || { sessionCount: 0, totalDurationSeconds: 0, lastSessionAt: log.startedAt };
      entry.sessionCount += 1;
      entry.totalDurationSeconds += log.durationSeconds || 0;
      if (log.startedAt > entry.lastSessionAt) entry.lastSessionAt = log.startedAt;
      byUserId.set(log.userId, entry);
    }

    const userIds = [...byUserId.keys()];
    const users = await this.userRepo.find({ where: { id: In(userIds) } });
    const userById = new Map(users.map(u => [u.id, u]));

    const byUser = userIds.map(id => {
      const u = userById.get(id);
      const entry = byUserId.get(id)!;
      return {
        userId: id,
        name: u ? `${u.firstName} ${u.lastName}`.trim() : 'Unknown user',
        email: u?.email || 'unknown',
        sessionCount: entry.sessionCount,
        totalDurationSeconds: entry.totalDurationSeconds,
        lastSessionAt: entry.lastSessionAt,
      };
    }).sort((a, b) => b.sessionCount - a.sessionCount);

    return { totalSessions: logs.length, currentlyRunning, firstSessionAt, lastSessionAt, byUser };
  }

  private logEvent(orderId: string, action: string, user?: { id?: string; email?: string }, fromStatus?: string, toStatus?: string, note?: string) {
    const ev = this.eventRepo.create({ orderId, userId: user?.id, userEmail: user?.email || 'system', action, fromStatus, toStatus, note });
    this.eventRepo.save(ev).catch(() => {});
  }

  private async getTeamEmails(roles: UserRole[]): Promise<{ emails: string[]; users: User[] }> {
    const users = await this.userRepo.find({ where: { role: In(roles) } });
    return { emails: users.map(u => u.email).filter(Boolean), users };
  }

  // In-app: the whole Authorizer team still gets these (no per-order authorizer
  // is assigned) plus the designer who actually uploaded this CAD file — not
  // every CAD_DESIGNER. Kept separate so callers can still email just the
  // designer — Authorizer shouldn't get any CAD-related email.
  private async getAuthorizersAndCadDesigner(uploadedByEmail?: string | null): Promise<{ authUsers: User[]; designer: User | null }> {
    const { users: authUsers } = await this.getTeamEmails([UserRole.AUTHORIZER]);
    const designer = uploadedByEmail
      ? await this.userRepo.findOne({ where: { email: uploadedByEmail, role: UserRole.CAD_DESIGNER } })
      : null;
    return { authUsers, designer };
  }

  private async notifyTeam(
    users: User[],
    type: NotificationType,
    title: string,
    message: string,
    orderId: string,
    dedupe = false,
    isPriority = false,
  ): Promise<void> {
    await Promise.all(
      users.map(async u => {
        if (dedupe) {
          const cutoff = new Date(Date.now() - 60_000);
          const recent = await this.notifRepo.findOne({
            where: { type, orderId, targetUserId: u.id, createdAt: MoreThan(cutoff) },
          });
          if (recent) return;
        }
        await this.notifRepo.save(
          this.notifRepo.create({ type, title, message, orderId, targetUserId: u.id, isPriority }),
        );
      }),
    );
  }

  async upload(
    orderId: string,
    file: Express.Multer.File,
    uploadedBy: string,
    designerNotes?: string,
    cadPersonName?: string,
    verifiedByName?: string,
  ): Promise<CadFile> {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    if (!cadPersonName?.trim() || !verifiedByName?.trim()) {
      throw new BadRequestException('CAD Person Name and Verified By Name are both required.');
    }

    const existing = await this.cadRepo.find({ where: { orderId } });
    const revisionNumber = existing.length + 1;

    const uploaded = await this.spacesService.uploadWithThumbnail(file.buffer, 'cad', file.originalname, file.mimetype);
    const cad = this.cadRepo.create({
      orderId,
      originalName: file.originalname,
      fileName:      uploaded.fileName,
      filePath:      uploaded.filePath,
      thumbnailPath: uploaded.thumbnailPath,
      uploadedBy,
      revisionNumber,
      designerNotes,
      cadPersonName:  cadPersonName.trim(),
      verifiedByName: verifiedByName.trim(),
      // Not sent to the customer yet — that only happens via sendToCustomer()
      // (see notifyBatchUploaded() below), which flips UPLOADED -> SENT_FOR_APPROVAL
      // once staff actually save the quote. Starting a fresh upload already at
      // SENT_FOR_APPROVAL made the staff dashboard show "Awaiting Approval" on a
      // file the customer couldn't see yet, which reads as "sent" when it isn't.
      status: CadFileStatus.UPLOADED,
    });
    const saved = await this.cadRepo.save(cad);
    this.logEvent(orderId, 'CAD_UPLOADED', { email: uploadedBy }, undefined, undefined, `${cadPersonName.trim()} uploaded "${file.originalname}"`);
    return saved;
  }

  // Called once after all files in a batch are uploaded.
  // Files are held for auth/admin review — NOT automatically sent to customer.
  async notifyBatchUploaded(orderId: string): Promise<void> {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) return;

    // Push the newly-uploaded file to the Ring Builder website immediately —
    // deliberately ahead of the PRE_VPO_STATUSES check below, since that
    // check is about whether to re-trigger JewelFlow's own internal
    // review workflow, not about whether the website should see the latest
    // file. No-ops internally if RING_BUILDER_WEBHOOK_URL isn't configured.
    this.ordersService.notifyRingBuilderOfCadUpload(orderId)
      .catch(err => this.logger.warn(`Ring Builder CAD-upload webhook failed for order ${orderId}:`, err));

    // Once the order has moved past the CAD approval stage (VPO issued or
    // later), an Admin uploading an additional/revised file shouldn't pull it
    // back into the "awaiting quote" queue or prompt the team to set a price
    // that's already been set.
    if (!PRE_VPO_STATUSES.includes(order.status)) return;

    await this.orderRepo.update(orderId, { cadSubStatus: 'UPLOADED' });

    // Admin + Authorizer both need to review and set the quote price before this
    // goes to the customer.
    const { users: authUsers } = await this.getTeamEmails([UserRole.AUTHORIZER, UserRole.ADMIN]);
    if (authUsers.length) {
      await this.notifyTeam(authUsers, NotificationType.CAD_SENT_FOR_APPROVAL,
        `CAD Files Ready for Review — ${order.poNumber}`,
        `CAD designer has uploaded file(s) for order ${order.poNumber}. Please review and set the quote price.`,
        order.id, false, order.isPriorityCustomer);
    }
    // Email only Admin — Authorizer still sees the in-app notification above but
    // shouldn't be emailed to set the quote price.
    const adminEmails = authUsers.filter(u => u.role === UserRole.ADMIN).map(u => u.email).filter(Boolean);
    if (adminEmails.length) {
      this.emailService.sendCadSentForApprovalToAuthorizers({
        to: adminEmails,
        poNumber: order.poNumber,
        customerName: order.customerFullName || order.storeName || 'Valued Customer',
        orderType: order.orderType || '—',
        orderId: order.id,
        isPriorityCustomer: order.isPriorityCustomer,
      }).catch(err => this.logger.warn('CAD sent-for-approval email failed:', err));
    }
  }

  // Auth/Admin explicitly sends CAD files to customer after reviewing price
  async sendToCustomer(orderId: string): Promise<void> {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    await this.orderRepo.update(orderId, { sentToCustomer: true, lastApprovalEmailAt: new Date(), awaitingApprovalSince: new Date(), ...RESET_STALL_SURVEY_FIELDS });

    // Mark all non-reference design files as SENT_FOR_APPROVAL so the customer portal shows approval buttons
    const allCads = await this.cadRepo.find({ where: { orderId } });
    const designFileIds = allCads.filter(
      c => c.designerNotes !== 'Reference image' && c.designerNotes !== 'Customer reference image'
        && c.status === CadFileStatus.UPLOADED,
    ).map(c => c.id);
    if (designFileIds.length) {
      await this.cadRepo.update({ id: In(designFileIds) }, { status: CadFileStatus.SENT_FOR_APPROVAL });
    }

    if (order.customerEmail) {
      this.emailService.sendCadReadyForApproval({
        to:            order.customerEmail,
        poNumber:      order.poNumber,
        customerName:  order.customerFullName || order.storeName || 'Valued Customer',
        orderType:     order.orderType || '—',
        orderId:       order.id,
        trackingToken: order.trackingToken,
      }).catch(err => this.logger.warn('CAD ready for approval email failed:', err));
    }
  }

  // Admin-only manual correction: move an order's CAD sub-stage (the badge shown
  // on CAD_IN_PROGRESS orders — Pending CAD / Awaiting Quote / Awaiting Approval /
  // Revision) to any target stage, no email side effects. Unlike the one-off fixes
  // this replaces, it always keeps cadSubStatus, sentToCustomer, and the underlying
  // CAD file statuses in sync with each other — that's the exact drift that caused
  // getCadSubLabel() to show a stale label in the past. Also doubles as the "revert
  // Approved back into CAD" action: called on a VPO_ISSUED order, it pulls the
  // order back to CAD_IN_PROGRESS first (SKU/quoted price are left alone, same as
  // the plain VPO_ISSUED -> CAD_IN_PROGRESS status revert).
  async setSubStage(orderId: string, subStage: string, user?: { id?: string; email?: string; role?: string }): Promise<Order> {
    if (user?.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only Admin can manually change the CAD stage.');
    }
    const target = CAD_SUB_STAGE_FIELDS[subStage];
    if (!target) {
      throw new BadRequestException(`Unknown CAD stage "${subStage}". Expected one of: ${Object.keys(CAD_SUB_STAGE_FIELDS).join(', ')}.`);
    }

    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    if (![OrderStatus.CAD_IN_PROGRESS, OrderStatus.VPO_ISSUED].includes(order.status)) {
      throw new BadRequestException('Can only change the CAD stage while an order is in CAD In Progress or has just been approved (VPO Issued).');
    }
    const wasApproved = order.status === OrderStatus.VPO_ISSUED;

    await this.orderRepo.update(orderId, {
      status: OrderStatus.CAD_IN_PROGRESS,
      cadSubStatus: target.cadSubStatus,
      sentToCustomer: target.sentToCustomer,
      customerEmailApproval: false,
      // Keeps the 30-day auto-archive clock in sync with this manual
      // override, same as the real sendToCustomer() trigger.
      awaitingApprovalSince: target.sentToCustomer ? new Date() : null,
      ...(wasApproved ? { vpoIssuedAt: null as any } : {}),
    });

    const allCads = await this.cadRepo.find({ where: { orderId } });
    const designFileIds = allCads.filter(
      c => c.designerNotes !== 'Reference image' && c.designerNotes !== 'Customer reference image',
    ).map(c => c.id);
    if (designFileIds.length) {
      await this.cadRepo.update({ id: In(designFileIds) }, { status: target.fileStatus });
    }

    this.logEvent(orderId, 'STATUS_CHANGE', user, wasApproved ? OrderStatus.VPO_ISSUED : OrderStatus.CAD_IN_PROGRESS, OrderStatus.CAD_IN_PROGRESS,
      `CAD stage manually set to ${subStage}${wasApproved ? ' (reverted from VPO Issued)' : ''}`);

    return this.orderRepo.findOne({ where: { id: orderId } }) as Promise<Order>;
  }

  // Resyncs cadSubStatus/sentToCustomer for every CAD_IN_PROGRESS order from
  // what its actual CAD files say — the fix for orders where those two cached
  // fields drifted from reality (historically possible before
  // notifyBatchUploaded()'s PRE_VPO_STATUSES guard existed) and have stayed
  // stuck under the wrong bucket ever since, since nothing else re-derives
  // them. Ground truth is the order's most recently uploaded non-reference
  // file — older files are history from a prior revision cycle, not the
  // order's current stage. Only orders that actually disagree are touched,
  // and each correction is logged to that order's audit trail, so this is
  // safe to run repeatedly (a no-op once nothing disagrees).
  async reconcileCadSubStages(user?: { id?: string; email?: string; role?: string }): Promise<{
    checked: number;
    corrected: { orderId: string; poNumber: string; from: string; to: string }[];
  }> {
    if (user?.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only Admin can resync CAD stages.');
    }

    const orders = await this.orderRepo.find({ where: { status: OrderStatus.CAD_IN_PROGRESS } });
    const corrected: { orderId: string; poNumber: string; from: string; to: string }[] = [];

    for (const order of orders) {
      const files = await this.cadRepo.find({ where: { orderId: order.id }, order: { createdAt: 'DESC' } });
      const latest = files.find(f => f.designerNotes !== 'Reference image' && f.designerNotes !== 'Customer reference image');

      let target: { cadSubStatus: string | null; sentToCustomer: boolean } | null = null;
      if (!latest) {
        target = { cadSubStatus: null, sentToCustomer: false };
      } else if (latest.status === CadFileStatus.REVISION_REQUESTED) {
        target = { cadSubStatus: 'REVISION', sentToCustomer: false };
      } else if (latest.status === CadFileStatus.SENT_FOR_APPROVAL) {
        target = { cadSubStatus: 'UPLOADED', sentToCustomer: true };
      } else if (latest.status === CadFileStatus.UPLOADED) {
        target = { cadSubStatus: 'UPLOADED', sentToCustomer: false };
      }
      // The latest file being APPROVED/REJECTED while the order is still
      // CAD_IN_PROGRESS is a different, deeper inconsistency (the order
      // should have moved on already) — left alone here rather than guessed at.
      if (!target) continue;

      const currentCadSubStatus = order.cadSubStatus ?? null;
      if (currentCadSubStatus === target.cadSubStatus && order.sentToCustomer === target.sentToCustomer) continue;

      const from = `cadSubStatus=${currentCadSubStatus ?? 'null'}, sentToCustomer=${order.sentToCustomer}`;
      const to = `cadSubStatus=${target.cadSubStatus ?? 'null'}, sentToCustomer=${target.sentToCustomer}`;
      await this.orderRepo.update(order.id, {
        cadSubStatus: target.cadSubStatus,
        sentToCustomer: target.sentToCustomer,
        awaitingApprovalSince: target.sentToCustomer ? new Date() : null,
      });
      this.logEvent(order.id, 'CAD_STAGE_RESYNCED', user, undefined, undefined,
        `CAD stage resynced from actual file status (${from} → ${to})`);
      corrected.push({ orderId: order.id, poNumber: order.poNumber, from, to });
    }

    return { checked: orders.length, corrected };
  }

  // Admin/Authorizer manually nudges a customer who hasn't approved/rejected yet.
  // Rate-limited to once per 24h (checked against the last approval or reminder email).
  async sendApprovalReminder(orderId: string): Promise<{ sent: true }> {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    if (order.status !== OrderStatus.CAD_IN_PROGRESS || !order.sentToCustomer) {
      throw new BadRequestException('This order is not currently awaiting customer approval.');
    }
    if (order.lastApprovalEmailAt) {
      const hoursSince = (Date.now() - new Date(order.lastApprovalEmailAt).getTime()) / (1000 * 60 * 60);
      if (hoursSince < 24) {
        throw new BadRequestException(`A reminder was already sent recently. Try again in ${Math.ceil(24 - hoursSince)}h.`);
      }
    }
    if (!order.customerEmail) {
      throw new BadRequestException('This order has no customer email on file.');
    }

    await this.emailService.sendCadApprovalReminder({
      to:            order.customerEmail,
      poNumber:      order.poNumber,
      customerName:  order.customerFullName || order.storeName || 'Valued Customer',
      orderType:     order.orderType || '—',
      orderId:       order.id,
      trackingToken: order.trackingToken,
    });
    await this.orderRepo.update(orderId, { lastApprovalEmailAt: new Date(), ...RESET_STALL_SURVEY_FIELDS });
    return { sent: true };
  }

  // ── Approval-stall check-in survey ──────────────────────────────────────
  // Runs daily: day-5 survey to a customer who's gone quiet on a CAD sent for
  // approval, then a single day-10 reminder if they still haven't answered.
  // Both thresholds are business days (see business-days.util.ts), so a
  // stall spanning a weekend doesn't fire early.
  @Cron('0 9 * * *', { timeZone: 'America/New_York' })
  async sendScheduledApprovalStallCheck(): Promise<void> {
    await this.checkStalledCadApprovals(new Date());
  }

  async checkStalledCadApprovals(now: Date): Promise<void> {
    await this.sendApprovalStallSurveys(now);
    await this.sendApprovalStallReminders(now);
  }

  // The most recent design still awaiting approval — same existence check
  // "pending === 0 continue" used to do, but now returning the row itself so
  // callers can also pull an image URL for the stall-survey email out of it.
  private async getPendingApprovalFile(orderId: string): Promise<CadFile | null> {
    return this.cadRepo.findOne({
      where: { orderId, status: CadFileStatus.SENT_FOR_APPROVAL },
      order: { createdAt: 'DESC' },
    });
  }

  // null for a non-image file (STL, PDF, etc.) — the email template just
  // omits the image in that case rather than rendering a broken one.
  private pendingApprovalImageUrl(file: CadFile): string | null {
    if (!/\.(jpg|jpeg|png|gif|webp)$/i.test(file.fileName)) return null;
    return file.thumbnailPath || file.filePath || null;
  }

  async sendApprovalStallSurveys(now: Date): Promise<void> {
    // Calendar-day prefilter: 5 business days elapsed always implies at least
    // 5 calendar days elapsed, so this can only over-select, never miss a row
    // — the exact business-day check happens per candidate below.
    const cutoff = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
    const candidates = await this.orderRepo.find({
      where: {
        status: OrderStatus.CAD_IN_PROGRESS,
        sentToCustomer: true,
        customerEmailApproval: false,
        isArchived: false,
        approvalStallSurveySentAt: IsNull(),
        lastApprovalEmailAt: LessThanOrEqual(cutoff),
      },
    });

    for (const order of candidates) {
      if (!order.lastApprovalEmailAt || !order.customerEmail || !order.trackingToken) continue;
      if (businessDaysElapsed(new Date(order.lastApprovalEmailAt), now) < 5) continue;
      // order.sentToCustomer/customerEmailApproval alone can't tell whether the
      // customer already acted (e.g. requested a revision on the public track
      // page, which doesn't reset those order-level flags) — same guard the
      // "Send Follow-up Email" button uses, keyed off the actual file status.
      const pendingFile = await this.getPendingApprovalFile(order.id);
      if (!pendingFile) continue;

      await this.emailService.sendApprovalStallSurvey({
        to: order.customerEmail,
        poNumber: order.poNumber,
        customerName: order.customerFullName || order.storeName || 'Valued Customer',
        orderType: order.orderType || '—',
        trackingToken: order.trackingToken,
        isReminder: false,
        imageUrl: this.pendingApprovalImageUrl(pendingFile),
      }).catch(err => this.logger.warn('Approval stall survey email failed:', err));

      await this.orderRepo.update(order.id, { approvalStallSurveySentAt: now });
    }
  }

  async sendApprovalStallReminders(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    const candidates = await this.orderRepo.find({
      where: {
        status: OrderStatus.CAD_IN_PROGRESS,
        sentToCustomer: true,
        customerEmailApproval: false,
        isArchived: false,
        approvalStallSurveySentAt: Not(IsNull()),
        approvalStallRespondedAt: IsNull(),
        approvalStallReminderSentAt: IsNull(),
        lastApprovalEmailAt: LessThanOrEqual(cutoff),
      },
    });

    for (const order of candidates) {
      if (!order.lastApprovalEmailAt || !order.customerEmail || !order.trackingToken) continue;
      if (businessDaysElapsed(new Date(order.lastApprovalEmailAt), now) < 10) continue;
      const pendingFile = await this.getPendingApprovalFile(order.id);
      if (!pendingFile) continue;

      await this.emailService.sendApprovalStallSurvey({
        to: order.customerEmail,
        poNumber: order.poNumber,
        customerName: order.customerFullName || order.storeName || 'Valued Customer',
        orderType: order.orderType || '—',
        trackingToken: order.trackingToken,
        isReminder: true,
        imageUrl: this.pendingApprovalImageUrl(pendingFile),
      }).catch(err => this.logger.warn('Approval stall reminder email failed:', err));

      await this.orderRepo.update(order.id, { approvalStallReminderSentAt: now });
    }
  }

  async uploadReference(orderId: string, file: Express.Multer.File, uploadedBy: string): Promise<CadFile> {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    const existing = await this.cadRepo.find({ where: { orderId } });
    const existingRefCount = existing.filter(
      c => (c.designerNotes === 'Reference image' || c.designerNotes === 'Customer reference image') && !isVoiceNote(c.originalName),
    ).length;
    if (!isVoiceNote(file.originalname) && existingRefCount >= MAX_REFERENCE_IMAGES) {
      throw new BadRequestException(`Maximum of ${MAX_REFERENCE_IMAGES} reference images allowed per order.`);
    }
    const uploaded = await this.spacesService.uploadWithThumbnail(file.buffer, 'cad', file.originalname, file.mimetype);
    const cad = this.cadRepo.create({
      orderId,
      originalName: file.originalname,
      fileName:      uploaded.fileName,
      filePath:      uploaded.filePath,
      thumbnailPath: uploaded.thumbnailPath,
      uploadedBy,
      revisionNumber: existing.length + 1,
      designerNotes: 'Reference image',
      status: CadFileStatus.UPLOADED,
    });
    return this.cadRepo.save(cad);
  }

  async getByOrder(orderId: string): Promise<CadFile[]> {
    return this.cadRepo.find({ where: { orderId }, order: { createdAt: 'DESC' } });
  }

  async sendForApproval(id: string): Promise<CadFile> {
    const cad = await this.findOne(id);
    cad.status = CadFileStatus.SENT_FOR_APPROVAL;
    const saved = await this.cadRepo.save(cad);

    const order = await this.orderRepo.findOne({ where: { id: cad.orderId } });
    if (!order) return saved;

    // Once the order has moved past the CAD approval stage (VPO issued or
    // later), sending an additional/revised file shouldn't regress the order
    // back into CAD_IN_PROGRESS or prompt the team to re-quote it.
    if (!PRE_VPO_STATUSES.includes(order.status)) return saved;

    await this.orderRepo.update(cad.orderId, { status: OrderStatus.CAD_IN_PROGRESS, cadSubStatus: 'UPLOADED' });

    // Admin + Authorizer both need to review and set the quote price before this
    // goes to the customer.
    const { users: saUsers } = await this.getTeamEmails([UserRole.AUTHORIZER, UserRole.ADMIN]);
    if (saUsers.length) {
      await this.notifyTeam(saUsers, NotificationType.CAD_SENT_FOR_APPROVAL,
        `CAD File Ready for Review — ${order.poNumber}`,
        `CAD design for order ${order.poNumber} has been uploaded. Please review and set the quote price.`,
        order.id, false, order.isPriorityCustomer);
    }
    // Email only Admin — Authorizer still sees the in-app notification above but
    // shouldn't be emailed to set the quote price.
    const saAdminEmails = saUsers.filter(u => u.role === UserRole.ADMIN).map(u => u.email).filter(Boolean);
    if (saAdminEmails.length) {
      this.emailService.sendCadSentForApprovalToAuthorizers({
        to: saAdminEmails,
        poNumber: order.poNumber,
        customerName: order.customerFullName || order.storeName || 'Valued Customer',
        orderType: order.orderType || '—',
        orderId: order.id,
        isPriorityCustomer: order.isPriorityCustomer,
      }).catch(err => this.logger.warn('CAD sent-for-approval email failed:', err));
    }

    return saved;
  }

  async approve(id: string, approvedBy: string, approverId?: string): Promise<CadFile> {
    const cad = await this.findOne(id);
    cad.status = CadFileStatus.APPROVED;
    cad.approvedAt = new Date();
    cad.approvedBy = approvedBy;
    const saved = await this.cadRepo.save(cad);
    await this.orderRepo.update(cad.orderId, { customerEmailApproval: true, cadSubStatus: 'APPROVED' });

    const order = await this.orderRepo.findOne({ where: { id: cad.orderId } });
    if (order) {
      const statusBeforeApproval = order.status;
      // Customer approval auto-generates the SKU and issues the VPO immediately — no manual SKU step.
      // Skip generation if the order already carries one (e.g. from a CSV
      // import) — same guard OrdersService.updateStatus() already uses for
      // the staff "approve on behalf of customer" path; without it, this path
      // silently overwrote an imported SKU the first time a CAD was approved.
      const skuNumber = order.kiraSkuNumber || (await this.skuService.generate(order.id, approvedBy)).skuNumber;
      await this.orderRepo.update(order.id, { status: OrderStatus.VPO_ISSUED, vpoIssuedAt: new Date() });

      // This path bypasses OrdersService.update() entirely (the SKU/VPO fields
      // are set directly above), so it needs its own audit entry — otherwise
      // an order that reached VPO_ISSUED via customer approval shows no
      // "who/when" for that transition in the Audit Log at all.
      this.logEvent(order.id, 'STATUS_CHANGE', { id: approverId, email: approvedBy }, statusBeforeApproval, OrderStatus.VPO_ISSUED,
        `Customer approved CAD — SKU ${skuNumber}, VPO auto-issued`);

      // If a factory was already set (e.g. VPO reissued after a revert to CAD),
      // the order is on the factory's portal now — make sure they're emailed.
      await this.ordersService.notifyFactoryIfAlreadyAssigned(order.id, { id: approverId, email: approvedBy })
        .catch(err => this.logger.warn(`Factory alert on VPO issue failed for ${order.poNumber}:`, err));

      // Order is VPO_ISSUED but not yet routed to any factory/stone supplier —
      // Admin/Authorizer must complete "Assign Supplier" before it's visible to
      // any Factory/Stone Manager. Same two-step flow as the manual VPO path in
      // orders.service.ts.
      const { users: assignerUsers } = await this.getTeamEmails([UserRole.ADMIN, UserRole.AUTHORIZER]);
      if (assignerUsers.length) {
        await this.notifyTeam(assignerUsers, NotificationType.STATUS_CHANGED,
          `Assign Supplier — ${order.poNumber}`,
          `Customer approved the CAD for order ${order.poNumber}. SKU ${skuNumber}. Select a stone supplier and factory to release it to production.`,
          order.id, false, order.isPriorityCustomer);
      }
      // Email both Admin and Authorizer — either can complete the Assign Supplier step.
      const assignerEmails = assignerUsers.map(u => u.email).filter(Boolean);
      this.emailService.sendAssignSupplierAlert({
        to: assignerEmails,
        poNumber: order.poNumber,
        orderType: order.orderType || '—',
        orderId: order.id,
        isPriorityCustomer: order.isPriorityCustomer,
      }).catch(err => this.logger.warn('Assign supplier alert email failed:', err));
    }

    return saved;
  }

  async reject(id: string, feedback: string, rejectedBy?: string): Promise<CadFile> {
    const cad = await this.findOne(id);
    cad.status = CadFileStatus.REJECTED;
    cad.customerFeedback = feedback;
    const saved = await this.cadRepo.save(cad);

    // Fetched before the update below so its .status still reflects what the
    // order was in prior to cancellation — needed for the audit entry's
    // fromStatus, and its poNumber/isPriorityCustomer are unaffected by the
    // update, so this same fetch covers the notification below too.
    const order = await this.orderRepo.findOne({ where: { id: cad.orderId } });

    // Customer rejection = order cancelled and deactivated
    await this.orderRepo.update(cad.orderId, { status: OrderStatus.CANCELLED, isArchived: true });

    if (order) {
      this.logEvent(order.id, 'STATUS_CHANGE', { email: rejectedBy }, order.status, OrderStatus.CANCELLED, `CAD rejected: "${feedback}"`);

      const { authUsers, designer } = await this.getAuthorizersAndCadDesigner(cad.uploadedBy);
      const users = designer ? [...authUsers, designer] : authUsers;
      if (users.length) {
        await this.notifyTeam(users, NotificationType.CAD_REJECTED,
          `Order Cancelled — ${order.poNumber}`,
          `Customer rejected the CAD for order ${order.poNumber} and the order has been cancelled.`,
          order.id, true, order.isPriorityCustomer);
      }
    }

    return saved;
  }

  async requestRevision(id: string, feedback: string, requestedBy?: string): Promise<CadFile> {
    const cad = await this.findOne(id);
    cad.status = CadFileStatus.REVISION_REQUESTED;
    cad.customerFeedback = feedback;
    const saved = await this.cadRepo.save(cad);

    // Fetched before the update below, same reasoning as reject() above.
    const order = await this.orderRepo.findOne({ where: { id: cad.orderId } });

    // Reset sentToCustomer — revised design must go through auth review before customer sees it
    await this.orderRepo.update(cad.orderId, { status: OrderStatus.CAD_IN_PROGRESS, customerEmailApproval: false, cadSubStatus: 'REVISION', sentToCustomer: false });

    if (order) {
      this.logEvent(order.id, 'STATUS_CHANGE', { email: requestedBy }, order.status, OrderStatus.CAD_IN_PROGRESS, `Revision requested: "${feedback}"`);

      const { authUsers, designer } = await this.getAuthorizersAndCadDesigner(cad.uploadedBy);
      const users = designer ? [...authUsers, designer] : authUsers;
      if (users.length) {
        await this.notifyTeam(users, NotificationType.CAD_REJECTED,
          `CAD Revision Requested — ${order.poNumber}`,
          `Revision requested for order ${order.poNumber}: "${feedback}". Please upload a revised design.`,
          order.id, true, order.isPriorityCustomer);
      }
      // Email only the designer — Authorizer shouldn't get any CAD-related email.
      if (designer?.email) {
        this.emailService.sendCadRevisionAlert({
          to: [designer.email],
          poNumber: order.poNumber,
          customerName: order.customerFullName || order.storeName || 'Valued Customer',
          orderType: order.orderType || '—',
          orderId: order.id,
          isPriorityCustomer: order.isPriorityCustomer,
        }).catch(err => this.logger.warn('CAD revision email failed:', err));
      }
    }

    return saved;
  }

  // Approved/rejected files are normally undeletable — that's what preserves
  // a record of exactly what a customer approved. Admin can override this
  // (e.g. a file approved by mistake) but only with a reason, which gets
  // logged to the order's audit trail so the correction itself isn't silent.
  async deleteFile(id: string, requestedBy?: { id?: string; email?: string; role?: string }, reason?: string): Promise<void> {
    const cad = await this.findOne(id);
    const isLocked = cad.status === CadFileStatus.APPROVED || cad.status === CadFileStatus.REJECTED;
    if (isLocked) {
      if (requestedBy?.role !== UserRole.ADMIN) {
        throw new ForbiddenException('Cannot delete a file that has already been approved or rejected');
      }
      if (!reason?.trim()) {
        throw new BadRequestException('A reason is required to delete an approved or rejected CAD file.');
      }
      this.logEvent(cad.orderId, 'CAD_FILE_DELETED', requestedBy, cad.status, undefined,
        `${requestedBy.email || 'Admin'} deleted ${cad.status.toLowerCase()} file "${cad.originalName}" (Rev #${cad.revisionNumber ?? '—'}): ${reason.trim()}`);
    }
    await this.cadRepo.delete(id);
  }

  async getAll(): Promise<CadFile[]> {
    return this.cadRepo.find({ order: { createdAt: 'DESC' } });
  }

  async assertCustomerOwnsOrder(orderId: string, customer: { email: string; id?: string; companyId?: string | null }): Promise<void> {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    const owns = !!order && (
      order.customerEmail === customer.email ||
      order.customerId === customer.id ||
      !!(customer.companyId && order.companyId === customer.companyId)
    );
    if (!owns) throw new ForbiddenException('Access denied');
  }

  async assertCustomerOwnsCadFile(cadId: string, customer: { email: string; id?: string; companyId?: string | null }): Promise<void> {
    const cad = await this.findOne(cadId);
    await this.assertCustomerOwnsOrder(cad.orderId, customer);
  }

  async getThumbnails(orderIds: string[]): Promise<Record<string, string>> {
    if (!orderIds.length) return {};
    const cads = await this.cadRepo
      .createQueryBuilder('c')
      .where('c.orderId IN (:...ids)', { ids: orderIds })
      .andWhere(`(c.designerNotes = 'Reference image' OR c.designerNotes = 'Customer reference image')`)
      .orderBy('c.createdAt', 'ASC')
      .getMany();
    const map: Record<string, string> = {};
    for (const cad of cads) {
      if (isVoiceNote(cad.originalName)) continue;
      if (!map[cad.orderId]) map[cad.orderId] = cad.thumbnailPath || cad.filePath || cad.fileName;
    }
    return map;
  }

  // Mirrors getCadSubLabel() (frontend/src/utils/types.ts) exactly, including
  // its priority order — sentToCustomer is the authoritative "customer can
  // see this" signal and is checked first, ahead of cadSubStatus, since
  // cadSubStatus can lag behind it (e.g. a manual file-status fix that
  // skipped that field). Previously this split UPLOADED into Awaiting
  // Quote/Approval by whether quotedCost was set, which drifts from reality
  // whenever a price is entered before the files are actually sent to the
  // customer — that made this aggregate disagree with every per-order label
  // in the app and could leave orders parked under the wrong bucket here
  // indefinitely.
  async getStatusCounts(): Promise<Record<string, number>> {
    const rows: { label: string; count: string }[] = await this.orderRepo.query(`
      SELECT
        CASE
          WHEN "sentToCustomer" = true                                        THEN 'AWAITING_APPROVAL'
          WHEN "cadSubStatus" IS NULL                                         THEN 'PENDING_CAD'
          WHEN "cadSubStatus" = 'REVISION'                                    THEN 'REVISION'
          WHEN "cadSubStatus" = 'UPLOADED'                                    THEN 'AWAITING_QUOTE'
          ELSE "cadSubStatus"
        END AS label,
        COUNT(*) AS count
      FROM orders
      WHERE status = 'CAD_IN_PROGRESS'
      GROUP BY label
    `);
    const result: Record<string, number> = {};
    for (const row of rows) result[row.label] = parseInt(row.count, 10);
    return result;
  }

  private async findOne(id: string): Promise<CadFile> {
    const cad = await this.cadRepo.findOne({ where: { id } });
    if (!cad) throw new NotFoundException(`CAD file ${id} not found`);
    return cad;
  }

  async getDownloadable(id: string): Promise<{ stream: NodeJS.ReadableStream; contentType: string; filename: string }> {
    const cad = await this.findOne(id);
    const obj = await this.spacesService.getObject(cad.fileName);
    return {
      stream: obj.Body as unknown as NodeJS.ReadableStream,
      contentType: obj.ContentType || 'application/octet-stream',
      filename: cad.originalName,
    };
  }
}
