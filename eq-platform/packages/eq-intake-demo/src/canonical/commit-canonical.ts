/**
 * commit-canonical — bundle → canonical Supabase tables, with audit trail.
 *
 * Takes a SimPRO bundle (parsed customer + site + contact sheets) and:
 *   1. Per entity, in FK order (customer → site → contact):
 *      a. Mints a local intake_id (crypto.randomUUID()) — purely a
 *         correlation id for this run; see the note below on why it no
 *         longer creates a row anywhere.
 *      b. Maps source columns → canonical fields via x-eq-source-aliases.
 *      c. Validates against the canonical JSON Schema (`@eq/validation`'s
 *         validate()) — produces valid_rows + flagged_rows + rejected_rows.
 *      d. Resolves cross-batch FKs: sites/contacts both have customer_id that
 *         must point at a real customer UUID. We use the customer row's
 *         external_id (SimPRO Customer ID) as the join key.
 *      e. Commits via the host's stageCommit callback when supplied (the EQ
 *         Shell host always supplies one — see StageCommitFn), otherwise
 *         calls supabase.rpc('eq_intake_commit_batch', { p_intake_id,
 *         p_tenant_id, p_table, p_rows }) directly (the standalone demo's
 *         path — no backend to stage against).
 *
 *   2. Returns a per-entity result with committed_count, rejected rows,
 *      and the intake_ids so the UI can render the audit trail.
 *
 * intake_id no longer round-trips through an eq_intake_events row created
 * from here. `eq_create_intake_event`/`eq_finish_intake_event` (the
 * SECURITY DEFINER wrappers this used to call) were deliberately dropped
 * from every tenant plane on 2026-05-24 as dead code — intake event
 * lifecycle now lives on the control plane, driven by the server-side
 * orchestrators (intake-commit.ts / intake-stage.ts), which key their own
 * best-effort bookkeeping off the same intake_id this module still mints
 * and sends. A prior version of this file called those two RPCs anyway
 * (added independently of that cutover) — the create call threw and
 * aborted the entire commit before any row was ever written, which is the
 * bug this comment is here to stop from happening again.
 *
 * The Supabase client type is kept structural (SupabaseLikeClient interface
 * below) so this package doesn't take a hard dependency on
 * `@supabase/supabase-js`. The shell's `getSupabase()` returns a client that
 * satisfies the interface — still needed for auth.getUser() and the
 * still-live eq_read_customers_by_intake / eq_read_staff_by_intake FK reads.
 */

import { validate, coerceEmail } from "@eq/validation";
import type { ParsedSheet } from "@eq/intake";
import {
  dice,
  HIGH_SIM,
  normaliseCompanyName,
  identityKeyFor,
  matchAgainstLiveRecords,
  type LiveRowLookup,
} from "@eq/intake";

// Real canonical JSON Schemas (the same ones used to generate the DB tables).
// Imported as JSON modules — Vite + tsc both handle this via resolveJsonModule.
import customerJsonSchema from "@eq/schemas/schemas/customer.schema.json";
import contactJsonSchema from "@eq/schemas/schemas/contact.schema.json";
import siteJsonSchema from "@eq/schemas/schemas/site.schema.json";
import staffJsonSchema from "@eq/schemas/schemas/staff.schema.json";
import licenceJsonSchema from "@eq/schemas/schemas/licence.schema.json";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Structural interface for a Supabase-compatible client.
 *
 * insert() and update().eq() use PromiseLike rather than Promise so that the
 * real @supabase/supabase-js PostgrestFilterBuilder (which is thenable but not
 * a plain Promise) satisfies this interface without a double cast in the shell.
 */
export interface SupabaseLikeClient {
  from: (table: string) => {
    insert: (row: unknown) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
    update: (row: unknown) => {
      eq: (
        col: string,
        val: unknown,
      ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
    };
  };
  rpc: (
    name: string,
    params: unknown,
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  auth: {
    getUser: () => Promise<{
      data: { user: { id: string } | null };
      error: { message: string } | null;
    }>;
  };
}

export type CanonicalEntity = "customer" | "site" | "contact" | "staff" | "licence";

export interface BundleSheets {
  customer?: ParsedSheet;
  site?: ParsedSheet;
  contact?: ParsedSheet;
  staff?: ParsedSheet;
  licence?: ParsedSheet;
}

export interface EntityCommitResult {
  entity: CanonicalEntity;
  table: string;
  intakeId: string | null;
  committedCount: number;
  /**
   * Ids the direct-commit RPC returned, one slot per committed row (undefined
   * where an id couldn't be tied to a row; empty on the staged path). Input
   * for buildUndoPlan — recorded, never used to write.
   */
  committedIds?: (string | undefined)[];
  /** Rows a stageCommit call parked for human review instead of writing. 0 when no stageCommit is configured. */
  stagedCount: number;
  flaggedCount: number;
  rejectedCount: number;
  /** Per-row rejection reasons for the operator to see. */
  rejectedRows: Array<{ source_row_index: number; reasons: string[] }>;
  /**
   * Rows that saved but have flags the operator should review. `field` is the
   * first flag's field name (a row can carry more than one flag; the first is
   * what "Fix" targets). `recordId` is the row's real canonical primary key —
   * only present on the direct-commit path (eq_intake_commit_batch returns
   * committed_ids; the staged path doesn't, since staged rows land in the
   * review queue, not the table — see StageCommitResult). Undefined when the
   * RPC's returned id array didn't line up with the chunk sent, so a wrong id
   * is never guessed onto the wrong row.
   */
  flaggedRows: Array<{ source_row_index: number; reasons: string[]; field?: string; recordId?: string }>;
  /** If the whole entity commit failed (RPC error, network, etc.), the message. */
  fatalError?: string;
}

export interface StageCommitResult {
  /** Rows that landed immediately — clean, no conflict, no domain-rule flag. */
  committed_count: number;
  committed_ids: string[];
  /** Rows parked in the review queue instead of written. */
  staged_count: number;
}

/**
 * Host-supplied hook that routes a chunk of rows through the same
 * pre-commit health/conflict gate the EQ Shell "per-domain" importer uses
 * (netlify/functions/intake-stage.ts + app_data.eq_intake_staging) instead
 * of writing straight to the canonical table. When omitted, commit falls
 * back to the direct eq_intake_commit_batch RPC — no staging, no conflict
 * check beyond what validate() already flagged client-side. The standalone
 * Vite demo has no backend to stage against, so it never supplies this; the
 * EQ Shell host does.
 */
export type StageCommitFn = (args: {
  table: string;
  entity: CanonicalEntity;
  rows: Record<string, unknown>[];
  intakeId: string;
  schemaVersion: string;
  sourceFilename?: string;
}) => Promise<StageCommitResult>;

export interface CommitOptions {
  supabase: SupabaseLikeClient;
  bundle: BundleSheets;
  tenantId: string;
  /**
   * The user to stamp as created_by on every intake event. Required from
   * hosts whose SupabaseLikeClient never populates a real Supabase Auth
   * session — e.g. EQ Shell's tenant-data clients, which carry identity via
   * a manually-injected bearer JWT instead of supabase.auth.setSession()
   * (see eq-shell's connectTenantClient.ts). On those clients,
   * supabase.auth.getUser() always resolves to "no session", never a real
   * user, regardless of tenant or whether the caller is actually signed in.
   * When omitted, falls back to supabase.auth.getUser() — which is what the
   * standalone demo's mock client satisfies.
   */
  createdBy?: string;
  /**
   * Per-entity, per-header overrides for inferMapping()'s exact-alias-match
   * result — e.g. { customer: { "Clients": "company_name" } } when a header
   * like "Clients" (plural) didn't exactly match any x-eq-source-aliases
   * entry. Keys win over whatever inferMapping() inferred for that header;
   * a null value clears an inferred mapping instead of setting one. Surfaced
   * by previewUnmappedRequiredFields() + IntakeModule's precommit warning
   * panel, so a human can answer "which column is X?" instead of the row
   * silently failing required-field validation.
   */
  manualMapping?: Partial<Record<CanonicalEntity, Record<string, string | null>>>;
  /**
   * Per-entity canonical fields the user confirmed splitting on (see
   * precommit-warnings.ts's multi_value kind) — e.g. { site: ["name"] } when
   * "Wollongong, Malabar" in a mapped site-name column should become two
   * site rows, not one row with a combined value. Any row whose mapped
   * source column for that field splits into 2+ comma-separated segments is
   * fanned into one row per segment, before FK resolution or validate() ever
   * sees it — see commitOneEntity's own comment for why pre-validate.
   */
  splitFields?: Partial<Record<CanonicalEntity, string[]>>;
  /** Filename to surface in eq_intake_events.source_filename — for the audit. */
  sourceFilename?: string;
  /** Override schemas — useful for testing. Production callers pass nothing. */
  schemas?: Partial<Record<CanonicalEntity, JsonSchema>>;
  /**
   * Optional progress callback. Called with a plain-English status message at
   * each major step so the UI can show live progress without polling.
   */
  onProgress?: (msg: string) => void;
  /**
   * When supplied, rows are routed through this instead of the direct
   * eq_intake_commit_batch RPC — see StageCommitFn.
   */
  stageCommit?: StageCommitFn;
  /**
   * Max rows per RPC call to the commit batch function. Defaults to 500 on
   * the direct-RPC path. Ignored when stageCommit is set — that path chunks
   * at intake-stage's own 10,000-row cap instead (see STAGE_CHUNK_SIZE).
   * Smaller chunks mean a mid-import failure loses at most chunkSize rows
   * rather than the entire entity. Increase only if the DB connection can
   * reliably handle larger payloads.
   */
  chunkSize?: number;
}

export interface CommitResult {
  bundleSuccess: boolean;
  perEntity: EntityCommitResult[];
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface JsonSchema {
  $id?: string;
  "x-eq-entity": string;
  "x-eq-table"?: string;
  "x-eq-primary-key"?: string;
  "x-eq-version"?: string;
  required?: string[];
  properties: Record<string, JsonSchemaField>;
}

interface JsonSchemaField {
  type?: string | string[];
  format?: string;
  "x-eq-source-aliases"?: string[];
  "x-eq-foreign-key"?: string;
  "x-eq-system-managed"?: boolean;
  /** e.g. site_id, customer_id: listed in `required` (the row can't exist
   *  without one) but generated on commit if no column supplies it — being
   *  unmapped is normal, not a gap to ask about. */
  "x-eq-required-on-import"?: boolean;
  [k: string]: unknown;
}

const CANONICAL_SCHEMAS: Record<CanonicalEntity, JsonSchema> = {
  customer: customerJsonSchema as unknown as JsonSchema,
  site: siteJsonSchema as unknown as JsonSchema,
  contact: contactJsonSchema as unknown as JsonSchema,
  staff: staffJsonSchema as unknown as JsonSchema,
  licence: licenceJsonSchema as unknown as JsonSchema,
};

export const ENTITY_TABLE: Record<CanonicalEntity, string> = {
  customer: "customers",
  site: "sites",
  contact: "contacts",
  staff: "staff",
  licence: "licences",
};

// FK resolution order:
//   1. customers — no upstream FK
//   2. sites     — FK to customer
//   3. contacts  — FK to customer
//   4. staff     — no FK to customer (field entity, independent)
//   5. licences  — FK to staff
const COMMIT_ORDER: CanonicalEntity[] = ["customer", "site", "contact", "staff", "licence"];

// ---------------------------------------------------------------------------
// Mapping inference
// ---------------------------------------------------------------------------

/**
 * Build a source-header → canonical-field mapping by matching each header
 * against every field's `x-eq-source-aliases`. Falls back to a normalised
 * name match (lowercase, underscores) for fields the schema author didn't
 * list as an alias.
 */
export function inferMapping(
  headers: string[],
  schema: JsonSchema,
): Record<string, string | null> {
  const norm = (s: string): string =>
    s.toLowerCase().replace(/[\s\-./]+/g, "_").replace(/[^a-z0-9_]/g, "");
  const aliasIndex = new Map<string, string>();
  for (const [field, sub] of Object.entries(schema.properties)) {
    const aliases = sub["x-eq-source-aliases"] ?? [];
    for (const a of aliases) {
      aliasIndex.set(norm(a), field);
    }
    // Also let the canonical field name itself match a normalised header.
    aliasIndex.set(norm(field), field);
  }

  const mapping: Record<string, string | null> = {};
  for (const h of headers) {
    const hit = aliasIndex.get(norm(h));
    mapping[h] = hit ?? null;
  }
  // A bare "Start" can also mean a shift time. When another column already
  // fills start_date, leave "Start" unmatched so it can't overwrite the date.
  const startDateHeaders = headers.filter((h) => mapping[h] === "start_date");
  if (startDateHeaders.some((h) => norm(h) !== "start")) {
    for (const h of startDateHeaders) {
      if (norm(h) === "start") mapping[h] = null;
    }
  }
  return mapping;
}

export interface MultiValueCandidate {
  /** Canonical field carrying the schema's x-eq-multi-value hint. */
  field: string;
  /** Source column mapped to that field (via the same aliasing inferMapping uses at commit time). */
  sourceColumn: string;
  /** Rows whose raw cell for this column looks like 2+ comma-separated values. */
  affectedRowCount: number;
  /** A few of the raw (unsplit) cell values, for a review message. */
  sampleValues: string[];
}

const MULTI_VALUE_SAMPLE_LIMIT = 3;

/**
 * Pre-commit scan for likely multi-value cells (e.g. "Wollongong, Malabar" in
 * a site name column), mirroring @eq/validation's own x-eq-multi-value +
 * comma-split rule (validate.ts) so IntakeModule can warn before "Save into
 * EQ" — not just after, when validate() runs for real inside commitOneEntity.
 *
 * Deliberately independent of validate() itself: sites/contacts' customer_id
 * FK isn't resolved yet at this point in the flow (that only happens inside
 * commitOneEntity, after customers have committed), so a real validate() call
 * here would misfire fk_no_match on every row just to answer a question that
 * has no FK dependency at all.
 */
export function previewMultiValueCandidates(
  sheet: ParsedSheet,
  entity: CanonicalEntity,
  manualMapping?: Record<string, string | null>,
  schemas?: Partial<Record<CanonicalEntity, JsonSchema>>,
): MultiValueCandidate[] {
  const schema = schemas?.[entity] ?? CANONICAL_SCHEMAS[entity];
  const mapping = { ...inferMapping(sheet.headerRow, schema), ...(manualMapping ?? {}) };

  const multiValueFields = new Map<string, string>(); // canonField -> sourceColumn
  for (const [sourceColumn, canonField] of Object.entries(mapping)) {
    if (!canonField) continue;
    if (schema.properties[canonField]?.["x-eq-multi-value"]) {
      multiValueFields.set(canonField, sourceColumn);
    }
  }
  if (multiValueFields.size === 0) return [];

  const candidates: MultiValueCandidate[] = [];
  for (const [field, sourceColumn] of multiValueFields) {
    let affectedRowCount = 0;
    const sampleValues: string[] = [];
    for (const row of sheet.rows as Record<string, unknown>[]) {
      const raw = row[sourceColumn];
      if (typeof raw !== "string") continue;
      const segments = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
      if (segments.length >= 2) {
        affectedRowCount++;
        if (sampleValues.length < MULTI_VALUE_SAMPLE_LIMIT && !sampleValues.includes(raw)) {
          sampleValues.push(raw);
        }
      }
    }
    if (affectedRowCount > 0) {
      candidates.push({ field, sourceColumn, affectedRowCount, sampleValues });
    }
  }
  return candidates;
}

export interface UnmappedRequiredField {
  /** Canonical field with no source column mapped to it. */
  field: string;
  /**
   * "required" — a plain schema.required entry with nothing mapped.
   * "customer_needs_a_name" — customer's actual rule is cross-field
   * (company_name OR first_name+last_name), not a flat required entry;
   * `field` is set to "company_name" as the one column this preview offers
   * a pick for — a sheet whose only name data is split first/last columns
   * still won't resolve via this path (out of scope for a single-column
   * pick; see CommitOptions.manualMapping's doc comment).
   */
  reason: "required" | "customer_needs_a_name";
  /** Every header in the sheet, offered as candidates for a manual pick. */
  availableHeaders: string[];
}

/**
 * The header → field mapping a commit will actually use for one entity:
 * inferMapping()'s result with any manual picks layered on top. Exposed so
 * mapping memory can store exactly what the user confirmed.
 */
export function effectiveMapping(
  sheet: ParsedSheet,
  entity: CanonicalEntity,
  manualMapping?: Record<string, string | null>,
): Record<string, string | null> {
  return { ...inferMapping(sheet.headerRow, CANONICAL_SCHEMAS[entity]), ...(manualMapping ?? {}) };
}

/**
 * Pre-commit scan for required fields that inferMapping() (plus any manual
 * override) still couldn't fill from any column — e.g. a "Clients" header
 * that scores well enough in classify.ts's fuzzy matcher to win the entity
 * vote, but doesn't exactly match customer.schema.json's "client_name" alias
 * at commit time, so company_name ends up null and the row is silently
 * rejected downstream by the customer_has_a_name rule. Surfacing it here
 * lets IntakeModule ask "which column is this?" before that happens, instead
 * of after.
 *
 * Skips fields that are x-eq-system-managed (never sourced from a column —
 * tenant_id), whose x-eq-required-on-import is explicitly false (generated
 * on commit if absent — site_id, customer_id, contact_id), or that carry a
 * schema `default` (missing just means "use the default", not "blocked").
 */
export function previewUnmappedRequiredFields(
  sheet: ParsedSheet,
  entity: CanonicalEntity,
  manualMapping?: Record<string, string | null>,
  schemas?: Partial<Record<CanonicalEntity, JsonSchema>>,
): UnmappedRequiredField[] {
  const schema = schemas?.[entity] ?? CANONICAL_SCHEMAS[entity];
  const mapping = { ...inferMapping(sheet.headerRow, schema), ...(manualMapping ?? {}) };
  const mappedFields = new Set(Object.values(mapping).filter((f): f is string => f != null));

  const missing: UnmappedRequiredField[] = [];
  for (const field of schema.required ?? []) {
    const fieldSchema = schema.properties[field];
    if (fieldSchema?.["x-eq-system-managed"]) continue;
    if (fieldSchema?.["x-eq-required-on-import"] === false) continue;
    if (fieldSchema?.["default"] !== undefined) continue;
    if (!mappedFields.has(field)) {
      missing.push({ field, reason: "required", availableHeaders: sheet.headerRow });
    }
  }

  if (
    entity === "customer" &&
    !mappedFields.has("company_name") &&
    !mappedFields.has("first_name") &&
    !mappedFields.has("last_name")
  ) {
    missing.push({ field: "company_name", reason: "customer_needs_a_name", availableHeaders: sheet.headerRow });
  }

  return missing;
}

/** Canonical field(s) that identify one row of this entity, for within-batch duplicate detection. */
const IDENTITY_FIELDS: Partial<Record<CanonicalEntity, string[]>> = {
  customer: ["company_name"],
  contact: ["first_name", "last_name"],
  staff: ["first_name", "last_name"],
  site: ["name"],
};

export interface DuplicateRowCandidate {
  /** 0-based indices into sheet.rows of the two rows that look like the same record. */
  rowIndices: [number, number];
  /** The identity value from each of the two rows, before normalising. */
  values: [string, string];
  /** Dice similarity between the two normalised values (1 = identical). */
  similarity: number;
}

export interface BadEmailCandidate {
  /** 0-based index into sheet.rows. */
  rowIndex: number;
  /** The email cell exactly as it appears in the sheet. */
  value: string;
}

/**
 * Pre-commit scan for email cells that won't pass validation (no "@", no dot
 * in the domain, a look-alike "＠", etc). Uses the same coerceEmail() the
 * commit's validate() runs, so what's flagged here is exactly what the save
 * would reject — at save time a bad email rejects its WHOLE row (coerce_failed),
 * it is not blanked. Read-only: changes nothing about what gets saved.
 */
export function previewBadEmails(
  sheet: ParsedSheet,
  entity: CanonicalEntity,
  manualMapping?: Record<string, string | null>,
  schemas?: Partial<Record<CanonicalEntity, JsonSchema>>,
): BadEmailCandidate[] {
  const schema = schemas?.[entity] ?? CANONICAL_SCHEMAS[entity];
  const mapping = { ...inferMapping(sheet.headerRow, schema), ...(manualMapping ?? {}) };
  const emailHeaders = Object.entries(mapping)
    .filter(([, field]) => field != null && schema.properties[field]?.["format"] === "email")
    .map(([header]) => header);
  if (emailHeaders.length === 0) return [];

  const out: BadEmailCandidate[] = [];
  (sheet.rows as Record<string, unknown>[]).forEach((row, rowIndex) => {
    for (const h of emailHeaders) {
      const raw = row[h];
      if (raw == null || String(raw).trim() === "") continue;
      if (!coerceEmail(raw).ok) {
        out.push({ rowIndex, value: String(raw).trim() });
        break;
      }
    }
  });
  return out;
}

/**
 * Pre-commit scan for two rows in the SAME sheet that look like the same
 * record — e.g. "SKS" and "SKS Technology" both present as separate customer
 * rows in one hand-kept spreadsheet. Deliberately scoped to within this one
 * upload: catching a near-duplicate of an ALREADY-COMMITTED customer needs
 * reading the tenant's existing customers, and there's no RPC for that today
 * (only eq_archive_customer/eq_unarchive_customer/eq_delete_customer exist,
 * per sql/023_customer_contact_mgmt_rpcs.sql) — adding one is app_data-adjacent
 * schema surface that routes through eq-shell's migration pipe per this
 * repo's Rule 2, not something this preview can reach into on its own.
 *
 * Reuses @eq/intake's own dice()/HIGH_SIM — the same threshold and algorithm
 * the write-time site/contact resolvers already use live — rather than a
 * second copy of the fuzzy-match logic.
 */
export function previewDuplicateRows(
  sheet: ParsedSheet,
  entity: CanonicalEntity,
  manualMapping?: Record<string, string | null>,
  schemas?: Partial<Record<CanonicalEntity, JsonSchema>>,
): DuplicateRowCandidate[] {
  const identityFields = IDENTITY_FIELDS[entity];
  if (!identityFields) return [];

  const schema = schemas?.[entity] ?? CANONICAL_SCHEMAS[entity];
  const mapping = { ...inferMapping(sheet.headerRow, schema), ...(manualMapping ?? {}) };
  const headerFor = new Map<string, string>();
  for (const [header, field] of Object.entries(mapping)) {
    if (field && !headerFor.has(field)) headerFor.set(field, header);
  }

  const rows = sheet.rows as Record<string, unknown>[];
  const rawValues: (string | null)[] = rows.map((row) => {
    const parts = identityFields
      .map((f) => headerFor.get(f))
      .filter((h): h is string => h != null)
      .map((h) => String(row[h] ?? "").trim())
      .filter((v) => v.length > 0);
    return parts.length > 0 ? parts.join(" ") : null;
  });

  const normalise = (v: string): string =>
    entity === "customer" ? normaliseCompanyName(v) : v.toLowerCase().trim();
  const normalised = rawValues.map((v) => (v == null ? null : normalise(v)));

  const candidates: DuplicateRowCandidate[] = [];
  for (let i = 0; i < normalised.length; i++) {
    const a = normalised[i];
    if (!a) continue;
    for (let j = i + 1; j < normalised.length; j++) {
      const b = normalised[j];
      if (!b) continue;
      const similarity = dice(a, b);
      if (similarity >= HIGH_SIM) {
        candidates.push({ rowIndices: [i, j], values: [rawValues[i]!, rawValues[j]!], similarity });
      }
    }
  }
  return candidates;
}

export interface DuplicateAgainstLiveCandidate {
  /** 0-based index into sheet.rows of the new row that looks like an existing record. */
  rowIndex: number;
  /** The new row's identity value, before normalising. */
  newValue: string;
  /** Primary key of the matching already-saved EQ record. */
  existingId: string;
  /** The existing record's identity value, for display. */
  existingLabel: string;
  /** Dice similarity between the two normalised values (1 = identical). */
  similarity: number;
}

/**
 * Pre-commit scan for rows that look like a record ALREADY SAVED in EQ —
 * the gap previewDuplicateRows's own doc comment names explicitly (no RPC to
 * read existing customers). That RPC exists now: eq_tidy_read_entity_columns,
 * already live for the health dashboard's own duplicate sweep (@eq/intake's
 * detectAllDuplicates). `lookup` is that same read, supplied by the host
 * (IntakeModule) rather than called from here — this package stays DB-free,
 * mirroring dedup.ts's DupLookup pattern for assets.
 *
 * Reuses identityKeyFor() — the exact per-entity normalisation
 * (normaliseCompanyName for customers, normalisePersonName for staff/
 * contacts, name+address for sites) the health dashboard's own clustering
 * already treats as "the same real-world record" — so a new row and an
 * existing row are judged by one definition of "likely duplicate", not a
 * second copy of the rule previewDuplicateRows uses for in-file pairs.
 *
 * Never throws: a failed lookup (no supabase, RPC error, offline) degrades
 * to no candidates rather than blocking the rest of the precommit review —
 * this is an enrichment on top of the existing gate, not a new hard block.
 */
export async function previewDuplicatesAgainstLive(
  sheet: ParsedSheet,
  entity: CanonicalEntity,
  lookup: LiveRowLookup,
  manualMapping?: Record<string, string | null>,
  schemas?: Partial<Record<CanonicalEntity, JsonSchema>>,
): Promise<DuplicateAgainstLiveCandidate[]> {
  const identityFields = IDENTITY_FIELDS[entity];
  if (!identityFields) return []; // licence — no identity fields defined, same boundary as previewDuplicateRows

  const schema = schemas?.[entity] ?? CANONICAL_SCHEMAS[entity];
  const mapping = { ...inferMapping(sheet.headerRow, schema), ...(manualMapping ?? {}) };
  const headerFor = new Map<string, string>();
  for (const [header, field] of Object.entries(mapping)) {
    if (field && !headerFor.has(field)) headerFor.set(field, header);
  }

  const rows = sheet.rows as Record<string, unknown>[];
  const rawValues: (string | null)[] = rows.map((row) => {
    const parts = identityFields
      .map((f) => headerFor.get(f))
      .filter((h): h is string => h != null)
      .map((h) => String(row[h] ?? "").trim())
      .filter((v) => v.length > 0);
    return parts.length > 0 ? parts.join(" ") : null;
  });

  const tableName = ENTITY_TABLE[entity];
  const newKeys: (string | null)[] = rows.map((row, i) => {
    if (rawValues[i] == null) return null;
    const canonicalRow: Record<string, unknown> = {};
    for (const f of identityFields) {
      const h = headerFor.get(f);
      if (h) canonicalRow[f] = row[h];
    }
    const key = identityKeyFor(tableName, canonicalRow);
    return key.length >= 2 ? key : null;
  });

  if (newKeys.every((k) => k === null)) return [];

  let matches: Awaited<ReturnType<typeof matchAgainstLiveRecords>>;
  try {
    matches = await matchAgainstLiveRecords(tableName, newKeys, lookup);
  } catch {
    return [];
  }

  const candidates: DuplicateAgainstLiveCandidate[] = [];
  matches.forEach((m, i) => {
    if (m && rawValues[i] != null) {
      candidates.push({
        rowIndex: i,
        newValue: rawValues[i]!,
        existingId: m.id,
        existingLabel: m.label,
        similarity: m.similarity,
      });
    }
  });
  return candidates;
}

// ---------------------------------------------------------------------------
// Error formatting
// ---------------------------------------------------------------------------

function formatValidationError(e: {
  kind: string;
  field?: string;
  rule_id?: string;
  message?: string;
  reason?: string;
  value?: unknown;
  allowed?: string[];
  expected?: string;
  got?: unknown;
  format?: string;
}): string {
  const f = e.field ? `"${e.field}"` : e.rule_id ? `rule "${e.rule_id}"` : "this row";
  switch (e.kind) {
    case 'required_field_missing': return `${f}: required — fill this in`;
    case 'invalid_enum': return e.allowed?.length
      ? `${f}: must be one of ${e.allowed.join(", ")}`
      : `${f}: value not in the allowed list`;
    case 'type_error': return e.expected
      ? `${f}: expected ${e.expected}, got "${String(e.got)}"`
      : `${f}: wrong type`;
    case 'format_error': return e.format
      ? `${f}: expected format "${e.format}"`
      : `${f}: wrong format`;
    case 'cap_exceeded': return `Row limit reached — split the file and re-import`;
    case 'fk_no_match': return `${f}: no matching record found — check the ID`;
    case 'cross_field_error': return e.message ? `${f}: ${e.message}` : `${f}: cross-field validation failed`;
    default:
      if (e.message) return `${f}: ${e.message}`;
      if (e.reason) return `${f}: ${e.reason}`;
      if (e.allowed?.length) return `${f}: must be one of ${e.allowed.join(", ")}`;
      if (e.expected) return `${f}: expected ${e.expected}`;
      return `${f}: validation error (${e.kind})`;
  }
}

function formatFlag(f: {
  kind: string;
  field?: string;
  rule_id?: string;
  message?: string;
  reason?: string;
  candidates?: unknown[];
  values?: unknown[];
}): string {
  const where = f.field ? `"${f.field}"` : f.rule_id ? `rule "${f.rule_id}"` : "this row";
  switch (f.kind) {
    case 'phone_kept_raw': return `${where}: phone format not recognised — kept as-is, check before saving`;
    case 'sensitive_field': return `${where}: contains sensitive data — verify before sharing`;
    case 'fk_fuzzy_match': {
      const n = Array.isArray(f.candidates) ? f.candidates.length : 'multiple';
      return `${where}: ${n} possible match${n === 1 ? '' : 'es'} — needs a manual pick`;
    }
    case 'date_ambiguous': {
      const opts = Array.isArray(f.candidates) ? f.candidates.join(" or ") : "multiple formats";
      return `${where}: date is ambiguous — could be ${opts}`;
    }
    case 'value_unusual': return `${where}: ${f.reason ?? 'value looks unusual — check it'}`;
    case 'cross_field_warning': return f.message ?? `warning on ${where}`;
    case 'multi_value_candidate': {
      const n = Array.isArray(f.values) ? f.values.length : undefined;
      return n
        ? `${where}: looks like ${n} separate values — saved as one combined value for now, edit to split`
        : `${where}: looks like more than one value — saved as one combined value for now, edit to split`;
    }
    default: return f.message ? `${where}: ${f.message}` : `${where}: ${f.kind}`;
  }
}

// ---------------------------------------------------------------------------
// intake_id — a local correlation id only; see the top-of-file note on why
// nothing here creates or finalises a row for it anymore.
// ---------------------------------------------------------------------------

function generateIntakeId(): string {
  if (typeof crypto === 'undefined' || typeof crypto.randomUUID !== 'function') {
    throw new Error('crypto.randomUUID is not available in this environment — use a modern browser or Node 19+');
  }
  return crypto.randomUUID();
}

// ---------------------------------------------------------------------------
// FK resolution between batches
// ---------------------------------------------------------------------------

/**
 * Build an external_id → canonical UUID map from a freshly-committed
 * customer batch. Sites/contacts use this to resolve their customer_id
 * before validate() runs.
 *
 * Reads back from the DB rather than relying on commit_batch's
 * committed_ids array (which we have, but we don't have the mapping
 * back to the input rows the customer rows came from).
 */
async function buildCustomerIdMap(
  supabase: SupabaseLikeClient,
  tenantId: string,
  intakeId: string,
): Promise<Map<string, string>> {
  // We need (external_id, customer_id) pairs for rows just committed.
  // Cannot use supabase.from("customers") directly — the default Supabase
  // client schema is "public" and customers live in "app_data". The
  // SupabaseLikeClient interface doesn't expose .schema() chaining.
  // Use the SECURITY DEFINER wrapper added in migration 019 instead.
  const map = new Map<string, string>();
  const { data, error } = await supabase.rpc("eq_read_customers_by_intake", {
    p_intake_id: intakeId,
  });
  if (error) {
    throw new Error(`Failed to read back customers for FK resolution: ${(error as { message: string }).message}`);
  }
  for (const row of (data as Array<{ customer_id: string; external_id: string }> | null) ?? []) {
    if (row.external_id) {
      map.set(row.external_id, row.customer_id);
    }
  }
  // Tenant ID is in scope via the original commit, but RLS would scope this
  // automatically. Keeping the unused param for future hardening.
  void tenantId;
  return map;
}

/**
 * Build an external_id → staff UUID map from a freshly-committed staff batch.
 * Licences use this to resolve their staff_id FK before validate() runs.
 * Requires eq_read_staff_by_intake RPC (migration 027).
 */
async function buildStaffIdMap(
  supabase: SupabaseLikeClient,
  intakeId: string,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const { data, error } = await supabase.rpc("eq_read_staff_by_intake", {
    p_intake_id: intakeId,
  });
  if (error) {
    throw new Error(`Failed to read back staff for FK resolution: ${(error as { message: string }).message}`);
  }
  for (const row of (data as Array<{ staff_id: string; external_id: string }> | null) ?? []) {
    if (row.external_id) {
      map.set(row.external_id, row.staff_id);
    }
  }
  return map;
}

/**
 * Resolve the staff_id FK for licence rows. The source spreadsheet carries
 * an external staff identifier (payroll number, HR ID, etc.) under
 * `external_staff_id` or `staff_id`. Rows that resolve become `resolved`
 * with `staff_id` stamped as a UUID; unresolvable rows go to `missedIndices`.
 */
function resolveStaffFk(
  rows: Record<string, unknown>[],
  staffIdMap: Map<string, string>,
): { resolved: Record<string, unknown>[]; missedIndices: number[] } {
  const resolved: Record<string, unknown>[] = [];
  const missedIndices: number[] = [];
  rows.forEach((row, idx) => {
    const out = { ...row };
    // Source column might map to `external_staff_id` or arrive as `staff_id`
    // (a non-UUID string before FK resolution). Try both.
    const externalStaffId = String(
      row["external_staff_id"] ?? row["staff_id"] ?? row["payroll_no"] ?? "",
    ).trim();
    if (!externalStaffId) {
      missedIndices.push(idx);
      return;
    }
    // Skip if it's already a UUID (e.g. importing from another EQ extract).
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (UUID_RE.test(externalStaffId)) {
      out["staff_id"] = externalStaffId;
      resolved.push(out);
      return;
    }
    const staffId = staffIdMap.get(externalStaffId);
    if (staffId) {
      out["staff_id"] = staffId;
      resolved.push(out);
    } else {
      missedIndices.push(idx);
    }
  });
  return { resolved, missedIndices };
}

/**
 * Apply a customerId map to a list of pre-validation rows. Rows whose
 * external_customer_id resolves to a known UUID are returned in `resolved`
 * with `customer_id` stamped. Rows with no match are tracked in `missedIndices`
 * so the caller can emit them as explicit fk_no_match rejections — never
 * silently passed through to validate() where system-managed field skipping
 * would let them land as valid rows with a null FK.
 */
function resolveCustomerFk(
  rows: Record<string, unknown>[],
  customerIdMap: Map<string, string>,
): { resolved: Record<string, unknown>[]; missedIndices: number[] } {
  const resolved: Record<string, unknown>[] = [];
  const missedIndices: number[] = [];
  rows.forEach((row, idx) => {
    const out = { ...row };
    const externalCustomerId = String(
      row["external_customer_id"] ?? row["simPRO Customer ID"] ?? "",
    ).trim();
    if (!externalCustomerId) {
      // No external customer ID on this row — cannot resolve the FK.
      // Treat as a missed FK so the caller emits an explicit rejection
      // rather than letting the row through with a null customer_id.
      missedIndices.push(idx);
      return;
    }
    // Multi-customer cell: "31, 32, 208" → take the first.
    const firstId = externalCustomerId.split(",")[0]?.trim();
    if (!firstId) {
      // Malformed ID cell — treat as unresolvable FK, same as above.
      // eslint-disable-next-line no-console
      console.error(`resolveCustomerFk: row ${idx} has malformed customer ID cell "${externalCustomerId}" — rejecting.`);
      missedIndices.push(idx);
      return;
    }
    const customerId = customerIdMap.get(firstId);
    if (customerId) {
      out["customer_id"] = customerId;
      resolved.push(out);
    } else {
      missedIndices.push(idx);
    }
  });
  return { resolved, missedIndices };
}

// ---------------------------------------------------------------------------
// Per-entity commit
// ---------------------------------------------------------------------------

interface CommitOneEntityArgs {
  supabase: SupabaseLikeClient;
  entity: CanonicalEntity;
  schema: JsonSchema;
  sheet: ParsedSheet;
  tenantId: string;
  createdBy: string;
  sourceFilename?: string;
  customerIdMap?: Map<string, string>;
  staffIdMap?: Map<string, string>;
  /** Forwarded from CommitOptions.manualMapping, already sliced to this entity. */
  manualMapping?: Record<string, string | null>;
  /** Forwarded from CommitOptions.splitFields, already sliced to this entity. */
  splitFields?: string[];
  /** Max rows per RPC call. Defaults to 500 on the direct-RPC path. */
  chunkSize?: number;
  /** Progress callback forwarded from CommitOptions. */
  onProgress?: (msg: string) => void;
  /** Forwarded from CommitOptions — see StageCommitFn. */
  stageCommit?: StageCommitFn;
}

// intake-stage.ts hard-caps a single call at 10,000 rows (see intake-stage.ts's
// batch_too_large check). Chunk to that instead of the direct-RPC path's
// smaller default — a stage call is meant to be one shot per entity.
const STAGE_CHUNK_SIZE = 10_000;

async function commitOneEntity(args: CommitOneEntityArgs): Promise<EntityCommitResult> {
  const table = args.schema["x-eq-table"] ?? ENTITY_TABLE[args.entity];
  const schemaVersion = args.schema["x-eq-version"] ?? "1.0.0";

  let intakeId: string;
  try {
    intakeId = generateIntakeId();
  } catch (e) {
    return {
      entity: args.entity,
      table,
      intakeId: null,
      committedCount: 0,
      stagedCount: 0,
      flaggedCount: 0,
      rejectedCount: args.sheet.rows.length,
      rejectedRows: [],
      flaggedRows: [],
      fatalError: e instanceof Error ? e.message : String(e),
    };
  }

  // Resolve customer FKs for site/contact before validation. Rows that
  // can't be resolved are separated out and emitted as explicit fk_no_match
  // rejections — they must never reach validate() where x-eq-system-managed
  // on customer_id would let them pass as valid rows with a null FK.
  let preValidatedRows = args.sheet.rows as Record<string, unknown>[];
  const fkMissedRejections: Array<{ source_row_index: number; reasons: string[] }> = [];
  // Tracks, for each row currently in preValidatedRows, which index into the
  // ORIGINAL args.sheet.rows it traces back to. Starts as identity and is
  // composed (not replaced) at each transformation below — split-expansion
  // first, then FK-filtering — so a rejection/flag reported after BOTH steps
  // still points at the real spreadsheet row, not an intermediate array
  // position. Split is the only step where row COUNT grows; FK-filtering
  // only ever shrinks it — order matters for exactly that reason.
  let resolvedToOriginalIndex: number[] = preValidatedRows.map((_, i) => i);

  // Fan out rows confirmed for a multi-value split (precommit-warnings.ts's
  // multi_value kind, resolved via CommitView's MultiValueResolver) BEFORE
  // anything else touches preValidatedRows. Mirrors @eq/confirm-ui's
  // computeCommitReady split_row resolution — same "copy the row, override
  // just the split field" shape — just moved earlier so FK resolution and
  // validate() both see the expanded set like any other rows, with no
  // special-casing needed downstream (validate()'s own valid/flagged/
  // rejected arrays end up naturally 1:1 with what it was given, so the
  // later toCommit/committedIds zip below never has to know a split happened
  // at all).
  //
  // Known, deliberate scope cut: every split sibling reports the SAME
  // original source_row_index (they did all come from that one spreadsheet
  // row) — there's no split_index to disambiguate which sibling, unlike
  // confirm-ui's CommittableRow. Only matters if two siblings of the same
  // split BOTH independently end up flagged/rejected; rare enough not to
  // justify threading a new field through EntityCommitResult for it here.
  if (args.splitFields && args.splitFields.length > 0) {
    const splitMapping = inferMapping(args.sheet.headerRow, args.schema);
    const headerFor = new Map<string, string>();
    for (const [header, field] of Object.entries(splitMapping)) {
      if (field && !headerFor.has(field)) headerFor.set(field, header);
    }
    const nextRows: Record<string, unknown>[] = [];
    const nextOrigin: number[] = [];
    preValidatedRows.forEach((row, i) => {
      let expandedThisRow = false;
      for (const field of args.splitFields!) {
        const header = headerFor.get(field);
        if (!header) continue;
        const raw = row[header];
        if (typeof raw !== "string") continue;
        const segments = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
        if (segments.length >= 2) {
          for (const seg of segments) {
            nextRows.push({ ...row, [header]: seg });
            nextOrigin.push(resolvedToOriginalIndex[i]!);
          }
          expandedThisRow = true;
          break; // one split per row — a schema hinting 2+ multi-value fields on the same row is not a shape this handles
        }
      }
      if (!expandedThisRow) {
        nextRows.push(row);
        nextOrigin.push(resolvedToOriginalIndex[i]!);
      }
    });
    preValidatedRows = nextRows;
    resolvedToOriginalIndex = nextOrigin;
  }

  if ((args.entity === "site" || args.entity === "contact") && args.customerIdMap) {
    const { resolved, missedIndices } = resolveCustomerFk(preValidatedRows, args.customerIdMap);
    const missedSet = new Set(missedIndices);
    for (const idx of missedIndices) {
      const row = preValidatedRows[idx]!;
      const rawId = String(row["external_customer_id"] ?? row["simPRO Customer ID"] ?? "").trim();
      const firstId = rawId.split(",")[0]?.trim() ?? rawId;
      const reason = firstId
        ? `fk_no_match on customer_id: no customer found for ID "${firstId}"`
        : `fk_no_match on customer_id: row has no customer ID — cannot resolve FK`;
      fkMissedRejections.push({
        source_row_index: resolvedToOriginalIndex[idx]!,
        reasons: [reason],
      });
    }
    const nextOriginIndex: number[] = [];
    let cursor = 0;
    for (let i = 0; i < preValidatedRows.length; i++) {
      if (!missedSet.has(i)) nextOriginIndex[cursor++] = resolvedToOriginalIndex[i]!;
    }
    preValidatedRows = resolved;
    resolvedToOriginalIndex = nextOriginIndex;
  }

  if (args.entity === "licence" && args.staffIdMap) {
    const { resolved, missedIndices } = resolveStaffFk(preValidatedRows, args.staffIdMap);
    const missedSet = new Set(missedIndices);
    for (const idx of missedIndices) {
      const row = preValidatedRows[idx]!;
      const rawId = String(
        row["external_staff_id"] ?? row["staff_id"] ?? row["payroll_no"] ?? "",
      ).trim();
      const reason = rawId
        ? `fk_no_match on staff_id: no staff found for ID "${rawId}"`
        : `fk_no_match on staff_id: row has no staff identifier — cannot resolve FK`;
      fkMissedRejections.push({
        source_row_index: resolvedToOriginalIndex[idx]!,
        reasons: [reason],
      });
    }
    const nextOriginIndex: number[] = [];
    let cursor = 0;
    for (let i = 0; i < preValidatedRows.length; i++) {
      if (!missedSet.has(i)) nextOriginIndex[cursor++] = resolvedToOriginalIndex[i]!;
    }
    preValidatedRows = resolved;
    resolvedToOriginalIndex = nextOriginIndex;
  }

  // Remap validate() source_row_index back to original sheet index — always
  // populated now (identity when nothing transformed preValidatedRows).
  const remapIdx = (i: number): number => resolvedToOriginalIndex[i] ?? i;

  // Header → canonical field mapping via x-eq-source-aliases, with any
  // manual per-header override (see CommitOptions.manualMapping) taking
  // priority — e.g. a "Clients" header a human confirmed means company_name
  // after previewUnmappedRequiredFields flagged it as unmapped.
  const mapping = { ...inferMapping(args.sheet.headerRow, args.schema), ...(args.manualMapping ?? {}) };
  if (
    (args.entity === "site" || args.entity === "contact") &&
    !Object.values(mapping).includes("customer_id") &&
    preValidatedRows.some((r) => r["customer_id"] !== undefined)
  ) {
    mapping["customer_id"] = "customer_id";
  }

  // validate() against the canonical schema. We turn off allowNonCurrentSchema
  // because we just wrote the schema to the DB; the schema we have IS current.
  let validationResult: Awaited<ReturnType<typeof validate>>;
  try {
    validationResult = await validate({
      schema: args.schema as unknown as Parameters<typeof validate>[0]["schema"],
      mapping,
      rows: preValidatedRows,
      tenantId: args.tenantId,
      allowNonCurrentSchema: true, // demo intake — don't fight the schema registry yet
    });
  } catch (e) {
    return {
      entity: args.entity,
      table,
      intakeId,
      committedCount: 0,
      stagedCount: 0,
      flaggedCount: 0,
      rejectedCount: args.sheet.rows.length,
      rejectedRows: [],
      flaggedRows: [],
      fatalError: e instanceof Error ? e.message : String(e),
    };
  }

  type _ValidLike   = { canonical: Record<string, unknown> };
  type _FlaggedLike = { source_row_index: number; canonical: Record<string, unknown>; flags: Parameters<typeof formatFlag>[0][] };
  type _RejectedLike = { source_row_index: number; errors: Parameters<typeof formatValidationError>[0][] };

  const toCommit: Record<string, unknown>[] = [
    ...(validationResult.valid_rows as _ValidLike[]).map((r) => r.canonical),
    ...(validationResult.flagged_rows as _FlaggedLike[]).map((r) => r.canonical),
  ];

  if (toCommit.length === 0) {
    return {
      entity: args.entity,
      table,
      intakeId,
      committedCount: 0,
      stagedCount: 0,
      flaggedCount: validationResult.summary.flagged,
      rejectedCount: validationResult.summary.rejected + fkMissedRejections.length,
      rejectedRows: [
        ...fkMissedRejections,
        ...(validationResult.rejected_rows as _RejectedLike[]).map((r) => ({
          source_row_index: remapIdx(r.source_row_index),
          reasons: r.errors.map(formatValidationError),
        })),
      ],
      flaggedRows: (validationResult.flagged_rows as _FlaggedLike[]).map((r) => ({
        source_row_index: remapIdx(r.source_row_index),
        reasons: r.flags.map(formatFlag),
        field: r.flags[0]?.field,
      })),
    };
  }

  // Chunked calls — split toCommit into batches. A failure in one chunk emits
  // those rows as rejected and continues with the remaining chunks,
  // preserving partial progress instead of rolling back everything.
  const useStaging = !!args.stageCommit;
  const CHUNK_SIZE = useStaging ? STAGE_CHUNK_SIZE : (args.chunkSize ?? 500);
  const chunks: Record<string, unknown>[][] = [];
  for (let i = 0; i < toCommit.length; i += CHUNK_SIZE) {
    chunks.push(toCommit.slice(i, i + CHUNK_SIZE));
  }

  let committedCount = 0;
  let stagedCount = 0;
  const chunkFailRejections: Array<{ source_row_index: number; reasons: string[] }> = [];
  let firstFatalError: string | undefined;
  // committed_ids for every entry in toCommit, direct-RPC path only (staged
  // rows never get a canonical id here — see StageCommitResult's doc comment).
  // Stays undefined for a row when a chunk's returned id array didn't match
  // that chunk's length — see the length check below for why.
  const committedIds: (string | undefined)[] = new Array(toCommit.length).fill(undefined);
  // Staged path: ids of rows that landed immediately, in arrival order (not row-aligned).
  const stagedCommittedIds: string[] = [];

  const progress = args.onProgress ?? (() => undefined);

  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci]!;
    if (chunks.length > 1) {
      progress(
        `Saving ${table} — chunk ${ci + 1} of ${chunks.length} (${chunk.length} rows)…`,
      );
    }

    if (useStaging) {
      // Route through the same health/conflict gate the per-domain importer
      // uses instead of writing straight to the table — flagged/conflicting
      // rows park in the review queue rather than committing unreviewed.
      try {
        const staged = await args.stageCommit!({
          table,
          entity: args.entity,
          rows: chunk,
          intakeId,
          schemaVersion,
          sourceFilename: args.sourceFilename,
        });
        committedCount += staged.committed_count;
        stagedCommittedIds.push(...(staged.committed_ids ?? []));
        stagedCount += staged.staged_count;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (!firstFatalError) firstFatalError = message;
        const startIdx = ci * CHUNK_SIZE;
        for (let ri = 0; ri < chunk.length; ri++) {
          chunkFailRejections.push({
            source_row_index: remapIdx(startIdx + ri),
            reasons: [`Stage call failed: ${message}`],
          });
        }
      }
      continue;
    }

    const { data, error } = await args.supabase.rpc("eq_intake_commit_batch", {
      p_intake_id: intakeId,
      p_tenant_id: args.tenantId,
      p_table: table,
      p_rows: chunk,
    });

    const startIdx = ci * CHUNK_SIZE;

    if (error) {
      // This chunk failed — record the rows as rejected but continue with the
      // next chunk. The original row indices for this chunk span
      // [ci * CHUNK_SIZE, ci * CHUNK_SIZE + chunk.length).
      if (!firstFatalError) firstFatalError = error.message;
      for (let ri = 0; ri < chunk.length; ri++) {
        chunkFailRejections.push({
          source_row_index: remapIdx(startIdx + ri),
          reasons: [`Commit chunk failed: ${error.message}`],
        });
      }
    } else {
      const rpcRow = Array.isArray(data)
        ? (data[0] as { committed_count?: number; committed_ids?: string[] } | undefined)
        : undefined;
      committedCount += rpcRow?.committed_count ?? chunk.length;

      // eq_intake_commit_batch_* builds committed_ids by looping p_rows in
      // order and array_append-ing each row's id (sql/008_decompose_intake_
      // commit_batch.sql) — same order as the chunk we sent, so a straight
      // positional zip is safe. Only trust it when the lengths match: a
      // short array (the SQL only appends when a row's id came back non-null)
      // means we can no longer say which id belongs to which row, and a wrong
      // guess would point "Fix" at someone else's record.
      const ids = rpcRow?.committed_ids;
      if (ids && ids.length === chunk.length) {
        for (let ri = 0; ri < chunk.length; ri++) {
          committedIds[startIdx + ri] = ids[ri];
        }
      }
    }
  }

  const totalChunkRejected = chunkFailRejections.length;

  const totalRejected =
    validationResult.summary.rejected + fkMissedRejections.length + totalChunkRejected;

  return {
    entity: args.entity,
    table,
    intakeId,
    stagedCount,
    committedCount,
    committedIds: useStaging ? stagedCommittedIds : committedIds,
    flaggedCount: validationResult.summary.flagged,
    rejectedCount: totalRejected,
    rejectedRows: [
      ...fkMissedRejections,
      ...(validationResult.rejected_rows as _RejectedLike[]).map((r) => ({
        source_row_index: remapIdx(r.source_row_index),
        reasons: r.errors.map(formatValidationError),
      })),
      ...chunkFailRejections,
    ],
    flaggedRows: (validationResult.flagged_rows as _FlaggedLike[]).map((r, i) => ({
      source_row_index: remapIdx(r.source_row_index),
      reasons: r.flags.map(formatFlag),
      field: r.flags[0]?.field,
      // Flagged rows are the tail of toCommit, after all valid rows — see
      // where toCommit is built above.
      recordId: committedIds[(validationResult.valid_rows as _ValidLike[]).length + i],
    })),
    fatalError: firstFatalError && committedCount === 0 ? firstFatalError : undefined,
  };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Fallback for hosts that don't supply CommitOptions.createdBy — resolves the
 * current user from the Supabase client's own Auth session. Only works when
 * that client actually has one (e.g. the demo's mock client, which fakes
 * auth.getUser() unconditionally); EQ Shell's real tenant-data clients never
 * do, so EQ Shell must always supply createdBy explicitly instead.
 */
async function resolveCreatedByFromAuthSession(supabase: SupabaseLikeClient): Promise<string> {
  const userResp = await supabase.auth.getUser();
  if (userResp.error || !userResp.data.user) {
    throw new Error(
      `Cannot commit canonical without an authenticated user: ${
        userResp.error?.message ?? "no user"
      }`,
    );
  }
  return userResp.data.user.id;
}

export async function commitBundleToCanonical(opts: CommitOptions): Promise<CommitResult> {
  // Resolve the user to stamp as created_by on every intake event. Hosts
  // whose SupabaseLikeClient carries identity via a bearer header instead of
  // a real Supabase Auth session (see CommitOptions.createdBy) must supply it
  // explicitly — auth.getUser() on those clients can never resolve a user.
  const createdBy = opts.createdBy ?? (await resolveCreatedByFromAuthSession(opts.supabase));

  const perEntity: EntityCommitResult[] = [];
  let customerIdMap: Map<string, string> | undefined;
  let staffIdMap: Map<string, string> | undefined;
  let bundleSuccess = true;

  const progress = opts.onProgress ?? (() => undefined);
  const entityLabels: Record<CanonicalEntity, string> = {
    customer: "customers",
    site: "sites",
    contact: "contacts",
    staff: "staff",
    licence: "licences",
  };

  for (const entity of COMMIT_ORDER) {
    const sheet = opts.bundle[entity];
    if (!sheet) continue;
    const schema = opts.schemas?.[entity] ?? CANONICAL_SCHEMAS[entity];
    const label = entityLabels[entity];
    const rowCount = sheet.rows.length;

    progress(`Reading ${label} (${rowCount.toLocaleString()} row${rowCount === 1 ? "" : "s"})…`);

    const result = await commitOneEntity({
      supabase: opts.supabase,
      entity,
      schema,
      sheet,
      tenantId: opts.tenantId,
      createdBy,
      sourceFilename: opts.sourceFilename,
      customerIdMap,
      staffIdMap,
      manualMapping: opts.manualMapping?.[entity],
      splitFields: opts.splitFields?.[entity],
      chunkSize: opts.chunkSize,
      onProgress: opts.onProgress,
      stageCommit: opts.stageCommit,
    });
    perEntity.push(result);

    if (result.fatalError) {
      progress(`Failed on ${label}: ${result.fatalError}`);
      bundleSuccess = false;
      // Stop the bundle early — later entities depend on earlier ones via FK.
      break;
    }

    const parts: string[] = [`${result.committedCount} saved`];
    if (result.stagedCount > 0) parts.push(`${result.stagedCount} waiting for review`);
    if (result.flaggedCount > 0) parts.push(`${result.flaggedCount} need checking`);
    if (result.rejectedCount > 0) parts.push(`${result.rejectedCount} rejected`);
    progress(`${label.charAt(0).toUpperCase() + label.slice(1)} done — ${parts.join(", ")}.`);

    // Build the FK lookup for sites + contacts whenever any customer row was
    // attempted — not just when some committed. On the staging path a batch
    // can land entirely in review (committedCount 0, stagedCount > 0); if we
    // skipped this, customerIdMap would stay undefined, resolveCustomerFk
    // would never run for the dependent rows below, and their raw
    // external_customer_id would reach validate() unresolved — where
    // x-eq-system-managed on customer_id could let a null FK pass as valid.
    // Building the map here (even when it comes back empty) keeps that gate
    // in force, so unresolvable dependents get an explicit fk_no_match
    // rejection instead of a silent null FK.
    if (entity === "customer" && (result.committedCount > 0 || result.stagedCount > 0) && result.intakeId) {
      progress("Building customer links for sites and contacts…");
      try {
        customerIdMap = await buildCustomerIdMap(
          opts.supabase,
          opts.tenantId,
          result.intakeId,
        );
      } catch (e) {
        // FK map failed — mark bundle as failed so the caller knows downstream
        // entities (sites, contacts) will have missing FK rejections.
        bundleSuccess = false;
        // eslint-disable-next-line no-console
        console.error(
          `Failed to build customer FK map: ${e instanceof Error ? e.message : String(e)}`,
        );
        customerIdMap = new Map();
      }
    }

    // Same reasoning as the customer map above — build it whenever staff was
    // attempted, not just when some committed.
    if (entity === "staff" && (result.committedCount > 0 || result.stagedCount > 0) && result.intakeId) {
      progress("Building staff links for licences…");
      try {
        staffIdMap = await buildStaffIdMap(opts.supabase, result.intakeId);
      } catch (e) {
        bundleSuccess = false;
        // eslint-disable-next-line no-console
        console.error(
          `Failed to build staff FK map: ${e instanceof Error ? e.message : String(e)}`,
        );
        staffIdMap = new Map();
      }
    }
  }

  progress(bundleSuccess ? "All done." : "Finished with errors — check the results below.");
  return { bundleSuccess, perEntity };
}
