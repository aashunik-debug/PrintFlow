import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  geometry,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const userRoleEnum = pgEnum("user_role", [
  "CUSTOMER",
  "SHOPKEEPER",
  "SUPER_ADMIN",
]);

export const authTokenPurposeEnum = pgEnum("auth_token_purpose", [
  "EMAIL_OTP",
  "PASSWORD_RESET",
  "REFRESH",
]);

export const printerStatusEnum = pgEnum("printer_status", [
  "ONLINE",
  "OFFLINE",
  "PAPER_OUT",
  "ERROR",
  "DISABLED",
]);

export const docConversionStatusEnum = pgEnum("doc_conversion_status", [
  "UPLOADED",
  "CONVERTING",
  "READY",
  "FAILED",
]);

export const orderStatusEnum = pgEnum("order_status", [
  "CREATED",
  "PAYMENT_PENDING",
  "PAID",
  "QUEUED",
  "PRINTING",
  "READY",
  "COLLECTED",
  "FAILED",
  "CANCELLED",
  "REFUNDED",
]);

export const paymentStatusEnum = pgEnum("payment_status", [
  "CREATED",
  "AUTHORIZED",
  "CAPTURED",
  "FAILED",
  "REFUNDED",
]);

export const printJobStatusEnum = pgEnum("print_job_status", [
  "DISPATCHED",
  "DOWNLOADING",
  "SPOOLING",
  "PRINTED",
  "ERROR",
]);

export const refundStatusEnum = pgEnum("refund_status", [
  "REQUESTED",
  "PROCESSING",
  "PROCESSED",
  "FAILED",
]);

export const ledgerEntryTypeEnum = pgEnum("ledger_entry_type", [
  "ORDER_CREDIT",
  "PLATFORM_FEE_DEBIT",
  "REFUND_DEBIT",
  "PAYOUT_DEBIT",
]);

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  role: userRoleEnum("role").notNull().default("CUSTOMER"),
  name: text("name"),
  email: text("email").unique(),
  phone: text("phone").unique(),
  passwordHash: text("password_hash"),
  isGuest: boolean("is_guest").notNull().default(false),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const authTokens = pgTable(
  "auth_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    purpose: authTokenPurposeEnum("purpose").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("idx_auth_tokens_user_purpose").on(t.userId, t.purpose)],
);

export const shops = pgTable(
  "shops",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    qrSlug: text("qr_slug").notNull().unique(),
    address: text("address").notNull(),
    city: text("city").notNull(),
    location: geometry("location", { type: "point", mode: "xy", srid: 4326 }).notNull(),
    timingsJson: jsonb("timings_json").notNull().default({}),
    isApproved: boolean("is_approved").notNull().default(false),
    isAcceptingOrders: boolean("is_accepting_orders").notNull().default(false),
    commissionBps: integer("commission_bps").notNull().default(500),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_shops_location_gist").using("gist", t.location),
    check("chk_shops_commission_bps", sql`${t.commissionBps} >= 0 AND ${t.commissionBps} <= 5000`),
  ],
);

export const shopDailyCounters = pgTable(
  "shop_daily_counters",
  {
    shopId: uuid("shop_id")
      .notNull()
      .references(() => shops.id, { onDelete: "cascade" }),
    counterDate: date("counter_date").notNull(),
    lastTokenNo: integer("last_token_no").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.shopId, t.counterDate] })],
);

export const printers = pgTable(
  "printers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    shopId: uuid("shop_id")
      .notNull()
      .references(() => shops.id, { onDelete: "cascade" }),
    agentMachineId: text("agent_machine_id"),
    osPrinterName: text("os_printer_name").notNull(),
    displayName: text("display_name").notNull(),
    capabilitiesJson: jsonb("capabilities_json").notNull().default({}),
    pricingJson: jsonb("pricing_json").notNull().default({}),
    paperStockRemaining: integer("paper_stock_remaining"),
    status: printerStatusEnum("status").notNull().default("OFFLINE"),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_printers_shop_status").on(t.shopId, t.status),
    check(
      "chk_printers_paper_stock",
      sql`${t.paperStockRemaining} IS NULL OR ${t.paperStockRemaining} >= 0`,
    ),
  ],
);

export const agentPairings = pgTable("agent_pairings", {
  id: uuid("id").defaultRandom().primaryKey(),
  shopId: uuid("shop_id")
    .notNull()
    .references(() => shops.id, { onDelete: "cascade" }),
  machineName: text("machine_name").notNull(),
  pairingCodeHash: text("pairing_code_hash"),
  apiKeyHash: text("api_key_hash").unique(),
  isRevoked: boolean("is_revoked").notNull().default(false),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    originalS3Key: text("original_s3_key").notNull(),
    convertedPdfS3Key: text("converted_pdf_s3_key"),
    originalFilename: text("original_filename").notNull(),
    mimeType: text("mime_type").notNull(),
    fileSizeBytes: integer("file_size_bytes").notNull(),
    pageCount: integer("page_count"),
    sha256Hash: text("sha256_hash"),
    conversionStatus: docConversionStatusEnum("conversion_status").notNull().default("UPLOADED"),
    errorMessage: text("error_message"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_documents_user").on(t.userId),
    check("chk_documents_size", sql`${t.fileSizeBytes} > 0 AND ${t.fileSizeBytes} <= 26214400`),
  ],
);

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderCode: text("order_code").notNull().unique(),
    shopId: uuid("shop_id")
      .notNull()
      .references(() => shops.id, { onDelete: "restrict" }),
    printerId: uuid("printer_id")
      .notNull()
      .references(() => printers.id, { onDelete: "restrict" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "restrict" }),
    idempotencyKey: text("idempotency_key").notNull(),
    dailyTokenNo: integer("daily_token_no"),
    pickupPinHash: text("pickup_pin_hash"),
    status: orderStatusEnum("status").notNull().default("CREATED"),
    printConfigJson: jsonb("print_config_json").notNull(),
    priceBreakdownJson: jsonb("price_breakdown_json").notNull(),
    totalPaise: integer("total_paise").notNull(),
    estimatedReadyAt: timestamp("estimated_ready_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    collectedAt: timestamp("collected_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_orders_customer_idempotency").on(t.customerId, t.idempotencyKey),
    index("idx_orders_shop_status").on(t.shopId, t.status),
    index("idx_orders_pending_reconcile").on(t.status, t.createdAt),
    check("chk_orders_total_paise", sql`${t.totalPaise} > 0`),
  ],
);

export const payments = pgTable(
  "payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
    gateway: text("gateway").notNull().default("RAZORPAY"),
    gatewayOrderId: text("gateway_order_id").notNull().unique(),
    gatewayPaymentId: text("gateway_payment_id").unique(),
    amountPaise: integer("amount_paise").notNull(),
    status: paymentStatusEnum("status").notNull().default("CREATED"),
    method: text("method"),
    rawWebhookJson: jsonb("raw_webhook_json"),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_payments_order").on(t.orderId),
    check("chk_payments_amount", sql`${t.amountPaise} > 0`),
  ],
);

export const printJobs = pgTable(
  "print_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
    printerId: uuid("printer_id")
      .notNull()
      .references(() => printers.id, { onDelete: "restrict" }),
    attemptNo: integer("attempt_no").notNull().default(1),
    status: printJobStatusEnum("status").notNull().default("DISPATCHED"),
    spoolerErrorMsg: text("spooler_error_msg"),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }).defaultNow().notNull(),
    agentAckAt: timestamp("agent_ack_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("uq_print_jobs_order_attempt").on(t.orderId, t.attemptNo),
    index("idx_print_jobs_printer_status").on(t.printerId, t.status),
  ],
);

export const refunds = pgTable("refunds", {
  id: uuid("id").defaultRandom().primaryKey(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id, { onDelete: "restrict" }),
  paymentId: uuid("payment_id")
    .notNull()
    .references(() => payments.id, { onDelete: "restrict" }),
  gatewayRefundId: text("gateway_refund_id").unique(),
  amountPaise: integer("amount_paise").notNull(),
  reason: text("reason").notNull(),
  status: refundStatusEnum("status").notNull().default("REQUESTED"),
  initiatedBy: uuid("initiated_by")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
});

export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    shopId: uuid("shop_id")
      .notNull()
      .references(() => shops.id, { onDelete: "restrict" }),
    orderId: uuid("order_id").references(() => orders.id, { onDelete: "restrict" }),
    type: ledgerEntryTypeEnum("type").notNull(),
    amountPaise: integer("amount_paise").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("idx_ledger_shop_created").on(t.shopId, t.createdAt)],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    actorRole: userRoleEnum("actor_role"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    metadataJson: jsonb("metadata_json").default({}),
    ipAddress: text("ip_address"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("idx_audit_logs_target").on(t.targetType, t.targetId)],
);

// ============================================================================
// Step 11 Schema v2: Dynamic Platform Settings, Wallet Ledger, Support Tickets,
// In-App Notifications, and Hardware Printer Alerts (Strictly Additive / Bug-05 Safe)
// ============================================================================

export const walletEntryTypeEnum = pgEnum("wallet_entry_type", [
  "REFUND_CREDIT",
  "PROMO_CREDIT",
  "ORDER_DEBIT",
  "ADMIN_ADJUSTMENT",
]);

export const ticketCategoryEnum = pgEnum("ticket_category", [
  "PAYMENT_DISPUTE",
  "PRINT_QUALITY",
  "REFUND_REQUEST",
  "PRINTER_ISSUE",
  "OTHER",
]);

export const ticketStatusEnum = pgEnum("ticket_status", [
  "OPEN",
  "IN_PROGRESS",
  "RESOLVED",
  "CLOSED",
]);

export const alertSeverityEnum = pgEnum("alert_severity", [
  "INFO",
  "WARNING",
  "CRITICAL",
]);

export const platformSettings = pgTable(
  "platform_settings",
  {
    id: text("id").primaryKey().default("global"),
    defaultCommissionBps: integer("default_commission_bps").notNull().default(500),
    minOrderPaise: integer("min_order_paise").notNull().default(100),
    shopSubscriptionMonthlyPaise: integer("shop_subscription_monthly_paise")
      .notNull()
      .default(0),
    walletEnabled: boolean("wallet_enabled").notNull().default(true),
    autoRefundToWalletMaxPaise: integer("auto_refund_to_wallet_max_paise")
      .notNull()
      .default(10000),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check(
      "chk_platform_commission_bps",
      sql`${t.defaultCommissionBps} >= 0 AND ${t.defaultCommissionBps} <= 5000`,
    ),
    check("chk_platform_min_order_paise", sql`${t.minOrderPaise} >= 0`),
    check(
      "chk_platform_subscription_paise",
      sql`${t.shopSubscriptionMonthlyPaise} >= 0`,
    ),
    check(
      "chk_platform_auto_wallet_max_paise",
      sql`${t.autoRefundToWalletMaxPaise} >= 0`,
    ),
  ],
);

export const walletLedger = pgTable(
  "wallet_ledger",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    orderId: uuid("order_id").references(() => orders.id, { onDelete: "restrict" }),
    type: walletEntryTypeEnum("type").notNull(),
    amountPaise: integer("amount_paise").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_wallet_user_idempotency").on(t.userId, t.idempotencyKey),
    index("idx_wallet_user_created").on(t.userId, t.createdAt),
    check("chk_wallet_amount_nonzero", sql`${t.amountPaise} <> 0`),
  ],
);

export const supportTickets = pgTable(
  "support_tickets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ticketCode: text("ticket_code").notNull().unique(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    orderId: uuid("order_id").references(() => orders.id, { onDelete: "set null" }),
    shopId: uuid("shop_id").references(() => shops.id, { onDelete: "set null" }),
    category: ticketCategoryEnum("category").notNull(),
    status: ticketStatusEnum("status").notNull().default("OPEN"),
    subject: text("subject").notNull(),
    description: text("description").notNull(),
    resolutionNote: text("resolution_note"),
    resolvedBy: uuid("resolved_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    index("idx_tickets_user_created").on(t.userId, t.createdAt),
    index("idx_tickets_status_created").on(t.status, t.createdAt),
    index("idx_tickets_shop_status").on(t.shopId, t.status),
  ],
);

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    dataJson: jsonb("data_json").notNull().default({}),
    isRead: boolean("is_read").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_notifications_user_read_created").on(t.userId, t.isRead, t.createdAt),
  ],
);

export const printerAlerts = pgTable(
  "printer_alerts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    shopId: uuid("shop_id")
      .notNull()
      .references(() => shops.id, { onDelete: "cascade" }),
    printerId: uuid("printer_id")
      .notNull()
      .references(() => printers.id, { onDelete: "cascade" }),
    severity: alertSeverityEnum("severity").notNull().default("WARNING"),
    code: text("code").notNull(),
    message: text("message").notNull(),
    isResolved: boolean("is_resolved").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    index("idx_printer_alerts_shop_resolved").on(t.shopId, t.isResolved, t.createdAt),
  ],
);
