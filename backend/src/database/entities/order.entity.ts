import {
  Entity, PrimaryGeneratedColumn, Column, CreateDateColumn,
  UpdateDateColumn, Index
} from 'typeorm';

export enum OrderStatus {
  NEW             = 'NEW',
  CAD_IN_PROGRESS = 'CAD_IN_PROGRESS',
  VPO_ISSUED      = 'VPO_ISSUED',
  MANUFACTURED    = 'MANUFACTURED',
  SHIPPED         = 'SHIPPED',
  REPAIR          = 'REPAIR',
  COMPLETED       = 'COMPLETED',
  CANCELLED       = 'CANCELLED',
}

export enum ManufacturingPath {
  STANDARD = 'STANDARD',
  CASTING_ONLY = 'CASTING_ONLY',
}

export enum StoneStatus {
  PENDING_STONE = 'PENDING_STONE',
  STONE_RECEIVED = 'STONE_RECEIVED',
}

export enum SupplySource {
  STONE_CREATIONS = 'STONE_CREATIONS',
  KIRA            = 'KIRA',
  KIRA_JEWELS_USA = 'KIRA_JEWELS_USA',
}

export enum Factory {
  KAMA_JEWELRY   = 'KAMA_JEWELRY',
  CREATIONS      = 'CREATIONS',
  UNIQUE_DESIGNS = 'UNIQUE_DESIGNS',
  JEWEL_ONE      = 'JEWEL_ONE',
}

@Entity('orders')
@Index(['poNumber'], { unique: true })
@Index(['status'])
@Index(['customerId'])
@Index(['createdAt'])
@Index(['updatedAt'])
@Index(['cadSubStatus'])
@Index(['stoneStatus'])
@Index(['isPriorityCustomer'])
@Index(['status', 'isArchived'])
@Index(['isArchived'])
@Index(['salesRepId'])
@Index(['customerEmail'])
@Index(['companyId'])
@Index(['assignedFactory'])
@Index(['supplySource'])
export class Order {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ unique: true })
  poNumber: string;

  @Column({ unique: true, nullable: true })
  trackingToken: string;

  @Column({ nullable: true })
  kiraSkuNumber: string;

  @Column({ nullable: true })
  trackingNumber: string;

  @Column({ type: 'varchar', default: OrderStatus.CAD_IN_PROGRESS })
  status: OrderStatus;

  @Column({ type: 'varchar', default: ManufacturingPath.STANDARD })
  manufacturingPath: ManufacturingPath;

  @Column({ nullable: true })
  customerId: string;

  // Inherited from the placing customer's companyId at creation (same
  // denormalize-at-write pattern as salesRepName/salesRepEmail below) — this
  // is what lets any teammate at the same company see/act on this order,
  // not just whoever personally placed it.
  @Column({ nullable: true })
  companyId: string | null;

  @Column({ nullable: true })
  storeName: string;

  @Column({ nullable: true })
  customerFullName: string;

  @Column({ nullable: true })
  customerEmail: string;

  @Column({ nullable: true })
  salesRepEmail: string;

  @Column({ nullable: true })
  salesRepId: string;

  @Column({ nullable: true })
  salesRepName: string;

  @Column({ nullable: true })
  salesRepCode: string;

  @Column({ nullable: true })
  orderType: string;

  @Column({ nullable: true })
  size: string;

  @Column({ nullable: true })
  metalType: string;

  @Column({ nullable: true })
  metalColor: string;

  @Column({ type: 'int', default: 1 })
  quantity: number;

  @Column({ nullable: true })
  stamping: string;

  @Column({ nullable: true })
  diamondType: string;

  @Column({ nullable: true })
  diamondQuality: string;

  // Set by whoever places the order (customer or staff) at creation time only —
  // 'Mounting Only' (no stones to set) or 'Semi-Mount' (center stone set later).
  // Purely informational: shown to both Factory and Stone Manager so they know
  // not to expect/source a full stone-setting job on this order.
  @Column({ nullable: true })
  mountingOption: string | null;

  @Column({ nullable: true })
  centerStoneShape: string;

  @Column({ type: 'boolean', default: false })
  hasGemstone: boolean;

  @Column({ nullable: true })
  approximateCaratWeight: string;

  @Column({ nullable: true })
  centerStoneRatio: string;

  @Column({ nullable: true })
  referenceWeblink: string;

  @Column({ nullable: true })
  stockNumber: string;

  // Manually pasted by Admin after uploading this order's model to iJewel3D's
  // own dashboard and generating a shareable embed link there — there's no
  // API integration that pushes the model automatically. Only ever shown
  // (staff or customer-facing) when the order's company also has
  // Company.viewerAccessEnabled on, since the viewer is a paid add-on.
  @Column({ nullable: true })
  viewerEmbedUrl: string;

  @Column({ type: 'text', nullable: true })
  customerNotes: string;

  @Column({ type: 'text', nullable: true })
  internalNotes: string;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  quotedCost: number;

  // Multiple price options offered to the customer (e.g. different metal/quality
  // tiers) while they decide — purely informational until Admin/Authorizer sets
  // the final quotedCost above.
  @Column({ type: 'jsonb', nullable: true })
  quoteOptions: { label: string; price: number }[] | null;

  // RightClick customer number this order bills to — required before a quoted
  // price can be saved. customerCodeName is denormalized at write time (see
  // salesRepName/salesRepEmail above) so the order tile/detail page never has
  // to join back to customer_codes just to render the label.
  @Column({ nullable: true })
  customerCode: string;

  @Column({ nullable: true })
  customerCodeName: string;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  goldLockPrice: number;

  @Column({ nullable: true })
  invoiceNumber: string;

  // DO Spaces object key for the generated RightClick invoice PDF — set once
  // generateRightClickInvoice() first runs, overwritten in place on every
  // later regeneration so the order always links to just one current PDF.
  @Column({ nullable: true })
  invoicePdfKey: string;

  @Column({ nullable: true })
  shipMethod: string;

  @Column({ nullable: true })
  courierName: string;

  // Set by Admin/Authorizer once the order is approved (VPO issued or later).
  @Column({ type: 'date', nullable: true })
  committedShipDate: string;

  // Internal-only estimate set by the assigned Factory Manager (or Admin) —
  // distinct from committedShipDate, which is the customer-facing promised
  // date. Never surfaced on the customer portal or public tracking endpoint,
  // only on the internal order detail page.
  @Column({ type: 'date', nullable: true })
  factoryCommittedDate: string | null;

  // The actual date the order left the building — distinct from committedShipDate,
  // which is the promised date set ahead of time.
  @Column({ type: 'date', nullable: true })
  shippedDate: string;

  @Column({ type: 'boolean', default: false })
  qcDone: boolean;

  @Column({ nullable: true, type: 'text' })
  shippingNotes: string;

  @Column({ nullable: true })
  vendorName: string;

  @Column({ nullable: true })
  rcOrderNumber: string;

  @Column({ nullable: true })
  rcJobBagNumber: string;

  // Free-text reference numbers typed in by Admin/Authorizer in the order
  // detail page's Order Details card — not looked up anywhere, and unrelated
  // to invoice generation. rcInvoiceNumber is RightClick's own invoice number
  // (distinct from invoiceNumber, JewelFlow's generated number on its own
  // invoice PDF). jobBagNumber is entered by hand and deliberately separate
  // from rcJobBagNumber, which only the spreadsheet import fills.
  @Column({ nullable: true })
  rcInvoiceNumber: string;

  @Column({ nullable: true })
  jobBagNumber: string;

  @Column({ nullable: true })
  rcVpoNumber: string;

  @Column({ type: 'text', nullable: true })
  vpoOrderDetails: string;

  @Column({ nullable: true })
  factoryStatus: string;

  @Column({ default: false })
  customerEmailApproval: boolean;

  @Column({ nullable: true, type: 'varchar' })
  cadSubStatus: string | null;

  @Column({ nullable: true })
  repairContractor: string;

  @Column({ type: 'varchar', nullable: true })
  stoneStatus: StoneStatus | null;

  // Who supplies the stone for this order — chosen by Admin/Authorizer via the
  // "Assign Supplier" step, after the VPO is issued. Stays null (invisible to any
  // Stone Manager) until then. Typed as string (not the SupplySource enum, which
  // only covers the original built-ins) because the assignable list now also
  // includes whatever an Admin has added via CatalogService/Settings.
  @Column({ type: 'varchar', nullable: true })
  supplySource: string | null;

  // Which factory manufactures this order — chosen alongside supplySource via
  // "Assign Supplier". Stays null (invisible to any Factory Manager) until then.
  // See supplySource above for why this is string, not the Factory enum.
  @Column({ type: 'varchar', nullable: true })
  assignedFactory: string | null;

  // When the order most recently entered VPO_ISSUED — the clock overdue alerts
  // count from (6 days for Factory Manager, 2 days for Stone Manager). Set on
  // approval and reset if Admin reverts from Manufactured back to VPO_ISSUED.
  @Column({ type: 'timestamp', nullable: true })
  vpoIssuedAt: Date | null;

  // Which factory has already been sent the "[New Order] issued to your
  // factory" email for this VPO, and when. Stops the same factory getting it
  // twice (e.g. VPO issued with the factory pre-set, then Assign Supplier run
  // later just to add the stone supplier), and drives the nightly "Orders
  // Assigned Today" digest. Cleared when the order goes back to CAD or is
  // cancelled, so a reissued VPO alerts the factory again.
  @Column({ type: 'varchar', nullable: true })
  factoryAlertedFor: string | null;

  @Column({ type: 'timestamp', nullable: true })
  factoryAlertedAt: Date | null;

  // When the order transitioned to COMPLETED — COMPLETED has no outgoing
  // transitions (see ALLOWED_TRANSITIONS), so unlike vpoIssuedAt this is
  // write-once and never reset.
  @Column({ type: 'timestamp', nullable: true })
  completedAt: Date | null;

  @Column({ default: false })
  isArchived: boolean;

  // Customer-initiated "Close Project" (client dashboard, only offered while
  // the order is Awaiting Approval — see OrdersService.closeProjectByCustomer).
  // Sets isArchived=true without touching `status`, so the order keeps its
  // real stage for history/reactivation but drops out of the customer's
  // active-order tabs into a dedicated Archived one. One of
  // CLOSURE_REASON_OPTIONS (orders.service.ts); notes is the optional
  // "Additional Context" free text. Left populated after Admin/Authorizer
  // reactivation (closeProjectByCustomer's history, not a live state).
  @Column({ type: 'varchar', nullable: true })
  closureReason: string | null;

  @Column({ type: 'text', nullable: true })
  closureNotes: string | null;

  @Column({ type: 'timestamp', nullable: true })
  closedAt: Date | null;

  // Anchor for the 30-day auto-archive timer (OrdersService.checkAutoArchiveEligibleOrders)
  // — set whenever the order (re-)enters Awaiting Approval (CadService.sendToCustomer/
  // setSubStage/reconcileCadSubStages), restarted on self-service reactivation so a
  // freshly-reactivated order isn't immediately re-archived next cron run. Deliberately
  // independent of lastApprovalEmailAt, which the day-5/day-10 stall-survey system
  // refreshes on every reminder — this clock does not reset on those.
  @Column({ type: 'timestamp', nullable: true })
  awaitingApprovalSince: Date | null;

  @Column({ default: false })
  isPriorityCustomer: boolean;

  @Column({ default: false })
  sentToRc: boolean;

  @Column({ default: false })
  sentToCustomer: boolean;

  // When the customer was last emailed about the CAD approval — set on the initial
  // send and on each follow-up reminder; used to rate-limit the reminder button.
  @Column({ type: 'timestamp', nullable: true })
  lastApprovalEmailAt: Date | null;

  // Approval-stall check-in survey — auto-emailed to the customer when a CAD
  // has sat awaiting their approval too long (day-5 survey, day-10 reminder if
  // still unanswered; see CadService.checkStalledCadApprovals). All 5 fields
  // are reset to null wherever lastApprovalEmailAt gets refreshed (a fresh
  // sendToCustomer or a manual approval-reminder nudge), so a new round starts
  // with a clean slate instead of showing a stale answer from a prior round.
  @Column({ type: 'timestamp', nullable: true })
  approvalStallSurveySentAt: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  approvalStallReminderSentAt: Date | null;

  // 'WAITING_ON_CUSTOMER' | 'PRICE_ISSUE' | 'NOT_INTERESTED'
  @Column({ type: 'varchar', nullable: true })
  approvalStallReason: string | null;

  // 'CUSTOMER_CANCELLED' | 'OTHER' — only set when approvalStallReason is NOT_INTERESTED
  @Column({ type: 'varchar', nullable: true })
  approvalStallSubReason: string | null;

  @Column({ type: 'timestamp', nullable: true })
  approvalStallRespondedAt: Date | null;

  // The customer's own words when they answered the check-in by replying to
  // the email instead of using the form (see EmailRepliesService). Null when
  // answered via the form.
  @Column({ type: 'text', nullable: true })
  approvalStallEmailReply: string | null;

  // Post-completion feedback survey — NOT sent per-order anymore. Instead,
  // OrdersService.sendMonthlyFeedbackDigest batches every order a customer
  // completed in a calendar month into one email, sent on the first Thursday
  // of the following month; feedbackRequestedAt is that batch's send date,
  // shared by every order in it, and also the anchor for the two follow-ups
  // below. Three 1-5 ratings plus a free-text "how can we improve" answer,
  // all optional until the customer submits (see EmailService.feedbackUrl —
  // still one link per order, unchanged by the batching).
  @Column({ type: 'timestamp', nullable: true })
  feedbackRequestedAt: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  feedbackRespondedAt: Date | null;

  // First follow-up: sent on the first Thursday on/after 5 business days
  // past feedbackRequestedAt, only if still no response. Second follow-up:
  // same, at 10 business days. Both independently anchored to the original
  // feedbackRequestedAt, not to each other.
  @Column({ type: 'timestamp', nullable: true })
  feedbackFollowup1SentAt: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  feedbackFollowup2SentAt: Date | null;

  @Column({ type: 'int', nullable: true })
  feedbackExperienceRating: number | null;

  @Column({ type: 'int', nullable: true })
  feedbackPriceRating: number | null;

  @Column({ type: 'int', nullable: true })
  feedbackQualityRating: number | null;

  @Column({ type: 'text', nullable: true })
  feedbackComments: string | null;

  // Same as approvalStallEmailReply, for the feedback request email.
  @Column({ type: 'text', nullable: true })
  feedbackEmailReply: string | null;

  @Column({ nullable: true })
  headStyle: string;

  @Column({ nullable: true })
  shankStyle: string;

  @Column({ nullable: true })
  timeFrame: string;

  @Column({ nullable: true })
  phoneNumber: string;

  @Column({ nullable: true })
  refCustomerPo: string;

  // Diamond/gemstone certificate numbers (GIA, IGI, etc.) — an order can
  // carry more than one (e.g. multiple stones), so this is a flat list
  // rather than a single field. Printed on the RightClick invoice alongside
  // the order details.
  @Column({ type: 'simple-array', nullable: true })
  certificateNumbers: string[] | null;

  // Manual Ship To override for the RightClick invoice — when set, takes
  // priority over whatever RightClick's own `shipto`/`customer` record has,
  // for orders where the shipping destination genuinely differs from the
  // billing identity (or where RightClick has no shipto on file at all).
  @Column({ nullable: true })
  shipToName: string;

  // Free text — the admin can lay out street/city/state/zip/country however
  // they like, same as the printed invoice just needs readable lines.
  @Column({ type: 'text', nullable: true })
  shipToAddress: string;

  @Column({ nullable: true })
  shipToPhone: string;

  // Where this order originated — 'MANUAL' (staff-entered), 'WEB_FORM' (the
  // WordPress contact-form intake), or 'RING_BUILDER' (the website's ring
  // configurator checkout). Purely informational/for reporting; doesn't
  // change any processing logic.
  @Column({ type: 'varchar', default: 'MANUAL' })
  source: string;

  // The originating system's own order number for this line item — set only
  // for orders created through an external intake (e.g. Ring Builder). Lets
  // repeated/retried intake calls be recognized as the same order instead of
  // creating a duplicate (Postgres unique index allows multiple NULLs, so
  // manually-entered orders are unaffected).
  @Column({ unique: true, nullable: true })
  externalOrderId: string | null;

  // Groups multiple Order rows that came from a single external checkout
  // (e.g. a multi-ring Ring Builder cart, where each ring becomes its own
  // Order but all share one externalCartId).
  @Column({ nullable: true })
  externalCartId: string | null;

  // Raw `source` value the external intake call itself reported (e.g.
  // "kira-website") — distinct from the `source` column above, which is
  // always the literal string 'RING_BUILDER' for every order from this
  // integration regardless of which site variant submitted it. Used only to
  // pick a more specific "Created By" label on the order detail page (see
  // frontend/src/pages/orders/[id].tsx) without having to parse it back out
  // of customerNotes, where it's also embedded as free text ("Website
  // Source: ...") for human readability. Null for staff-entered orders.
  @Column({ nullable: true })
  externalSource: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  @Column({ nullable: true })
  processedDate: Date;
}
