import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { canonicalizeModelName } from '../shared/modelCanonicalization.js';

export type SiteDisabledModelsIndex = Map<number, {
  // Legacy site-wide rows (account_id NULL) — kept for backward compatibility;
  // after the v1.8 boot-time fan-out all such rows are deleted so this is empty.
  raw: Set<string>;
  canonicalFree: Set<string>;
  canonicalNonFree: Set<string>;
  // Per-account rows (account_id set): keyed by account id.
  byAccount: Map<number, {
    raw: Set<string>;
    canonicalFree: Set<string>;
    canonicalNonFree: Set<string>;
  }>;
}>;

function normalizeRawModelName(modelName: string): string {
  return String(modelName || '').trim().toLowerCase();
}

function hasFreeSuffix(modelName: string): boolean {
  return /:free$/i.test(String(modelName || '').trim()) || /-free$/i.test(String(modelName || '').trim());
}

/**
 * Canonical lookup key that KEEPS the free label: drops the provider prefix
 * (so `stepfun/step-5-preview` and `step-5-preview` collapse to one key, like
 * `canonicalizeModelName`) but unlike it preserves `:free` / `-free`.
 *
 * Needed because the disabled index stores free and non-free entries in
 * disjoint canonical sets (`canonicalFree` / `canonicalNonFree`): passing a
 * free-stripped key makes the lookup hit the wrong set, letting a non-free
 * disable wrongly block its free sibling (and vice versa). Mirror the
 * prefix-drop rule of `canonicalizeModelName` (only the last '/'-segment is
 * the model, ollama's default `:latest` tag is the untagged artifact) and
 * stop before the free strip.
 */
export function canonicalLookupKeyPreservingFree(modelName: string): string {
  let value = normalizeRawModelName(modelName);
  if (!value) return '';
  const slashParts = value.split('/').filter(Boolean);
  if (slashParts.length > 1) value = slashParts[slashParts.length - 1]!;
  value = value.replace(/:latest$/i, '');
  return value;
}

function makeEntry() {
  return { raw: new Set<string>(), canonicalFree: new Set<string>(), canonicalNonFree: new Set<string>() };
}

/**
 * Migrate legacy site-wide disabled-model rows (account_id IS NULL) to
 * per-key rows for every account of the owning site, then remove the originals.
 *
 * Idempotent — after the first run there are no NULL rows left.
 */
export async function fanoutSiteWideDisabledModels(): Promise<void> {
  const siteWideRows = await db.select({
    siteId: schema.siteDisabledModels.siteId,
    modelName: schema.siteDisabledModels.modelName,
  }).from(schema.siteDisabledModels)
    .where(isNull(schema.siteDisabledModels.accountId))
    .all();

  if (siteWideRows.length === 0) return;

  // Group by site.
  const bySite = new Map<number, string[]>();
  for (const row of siteWideRows) {
    const siteId = Number(row.siteId);
    if (!Number.isFinite(siteId) || siteId <= 0) continue;
    const models = bySite.get(siteId) ?? [];
    models.push(row.modelName);
    bySite.set(siteId, models);
  }

  for (const [siteId, modelNames] of bySite) {
    const accounts = await db.select({ id: schema.accounts.id })
      .from(schema.accounts)
      .where(eq(schema.accounts.siteId, siteId))
      .all();
    if (accounts.length === 0) {
      // Orphaned rows (no accounts for this site) — delete them.
      await db.delete(schema.siteDisabledModels)
        .where(and(eq(schema.siteDisabledModels.siteId, siteId), isNull(schema.siteDisabledModels.accountId)))
        .run();
      continue;
    }

    // Collect existing per-key rows to avoid duplicates.
    const accountIds = accounts.map((a) => a.id);
    const existingRows = await db.select({
      accountId: schema.siteDisabledModels.accountId,
      modelName: schema.siteDisabledModels.modelName,
    }).from(schema.siteDisabledModels)
      .where(and(
        eq(schema.siteDisabledModels.siteId, siteId),
        inArray(schema.siteDisabledModels.accountId, accountIds),
      ))
      .all();
    const existing = new Set(
      existingRows
        .filter((r) => r.accountId != null)
        .map((r) => `${r.accountId}::${normalizeRawModelName(r.modelName)}`),
    );

    // Fan out.
    const values: Array<{ siteId: number; accountId: number; modelName: string }> = [];
    for (const account of accounts) {
      for (const modelName of modelNames) {
        if (existing.has(`${account.id}::${normalizeRawModelName(modelName)}`)) continue;
        values.push({ siteId, accountId: account.id, modelName });
      }
    }
    if (values.length > 0) {
      await db.insert(schema.siteDisabledModels).values(values);
    }

    // Delete the original site-wide rows.
    await db.delete(schema.siteDisabledModels)
      .where(and(eq(schema.siteDisabledModels.siteId, siteId), isNull(schema.siteDisabledModels.accountId)));
  }
}

/**
 * Load all site_disabled_models rows into an in-memory index.
 *
 * After the v1.8 boot-time fan-out, only per-key rows exist (account_id set).
 * Legacy site-wide rows (account_id NULL) are deleted by the fan-out, but the
 * index still accepts them for backward compatibility during the transition.
 */
export async function loadSiteDisabledModelsIndex(): Promise<SiteDisabledModelsIndex> {
  const rows = await db.select({
    siteId: schema.siteDisabledModels.siteId,
    accountId: schema.siteDisabledModels.accountId,
    modelName: schema.siteDisabledModels.modelName,
  }).from(schema.siteDisabledModels).all();

  const index: SiteDisabledModelsIndex = new Map();
  for (const row of rows) {
    const siteId = Number(row.siteId);
    if (!Number.isFinite(siteId) || siteId <= 0) continue;
    const raw = normalizeRawModelName(row.modelName);
    if (!raw) continue;

    let entry = index.get(siteId);
    if (!entry) {
      entry = { raw: new Set(), canonicalFree: new Set(), canonicalNonFree: new Set(), byAccount: new Map() };
      index.set(siteId, entry);
    }

    const accountId = row.accountId == null ? null : Number(row.accountId);
    const target = accountId != null && Number.isFinite(accountId) && accountId > 0
      ? (entry.byAccount.get(accountId) ?? (entry.byAccount.set(accountId, makeEntry()), entry.byAccount.get(accountId)!))
      : entry;

    target.raw.add(raw);
    const canonical = canonicalizeModelName(row.modelName);
    if (canonical) {
      if (hasFreeSuffix(row.modelName)) {
        target.canonicalFree.add(canonical);
      } else {
        target.canonicalNonFree.add(canonical);
      }
    }
  }
  return index;
}

function matches(entry: { raw: Set<string>; canonicalFree: Set<string>; canonicalNonFree: Set<string> }, modelName: string): boolean {
  const raw = normalizeRawModelName(modelName);
  if (!raw) return false;
  if (entry.raw.has(raw)) return true;
  const free = hasFreeSuffix(modelName);
  const canonical = canonicalizeModelName(modelName);
  if (!canonical) return false;
  const canonicalSet = free ? entry.canonicalFree : entry.canonicalNonFree;
  return canonicalSet.has(canonical);
}

/**
 * Whether a model is disabled for a site and optionally for a specific key.
 *
 * Per-key rows (account_id set) are matched when `accountId` is provided.
 * Legacy site-wide rows (account_id NULL), if any exist after the v1.8 boot
 * migration, match every key of the site for backward compatibility.
 *
 * Callers should always pass `accountId` when querying from a per-key context.
 * Without it, only legacy site-wide rows are checked (empty after migration).
 */
export function isModelDisabledForSite(
  index: SiteDisabledModelsIndex | null | undefined,
  siteId: number | null | undefined,
  modelName: string | null | undefined,
  accountId?: number | null,
): boolean {
  if (!index || siteId == null || !Number.isFinite(siteId) || siteId <= 0) return false;
  const entry = index.get(siteId);
  if (!entry) return false;

  // Legacy site-wide rows (NULL account_id) — empty after migration.
  if (matches(entry, modelName || '')) return true;

  // Per-key rows apply only when evaluating that key.
  if (accountId != null && Number.isFinite(accountId) && accountId > 0) {
    const perAccount = entry.byAccount.get(accountId);
    if (perAccount && matches(perAccount, modelName || '')) return true;
  }
  return false;
}
export type DisabledModelRow = { id: number; modelName: string };

/**
 * Disable-clearing policy: a per-key disabled-model row is stale when the model
 * it names is not in the account's latest discovery *and* the operator did not
 * enter it by hand.
 *
 * Matching mirrors `loadSiteDisabledModelsIndex`: compare both the raw lowercase
 * form and the prefix-dropped canonical key (keeping the `:free` label, which
 * the index keeps in a separate set), so `stepfun/step-5-preview` and
 * `step-5-preview` are the same model while `x:free` and `x` are not.
 *
 * Rows with a blank model name are junk and always stale.
 */
export function selectStaleDisabledModelIds(
  rows: readonly DisabledModelRow[],
  discoveredModelNames: Iterable<string>,
  manualModelNames: Iterable<string> = [],
): number[] {
  const discovered = new Set<string>();
  for (const name of discoveredModelNames) {
    const canonical = canonicalLookupKeyPreservingFree(name);
    if (canonical) discovered.add(canonical);
  }

  const manual = new Set<string>();
  for (const name of manualModelNames) {
    const raw = normalizeRawModelName(name);
    if (raw) manual.add(raw);
    const canonical = canonicalLookupKeyPreservingFree(name);
    if (canonical) manual.add(canonical);
  }

  const stale: number[] = [];
  for (const row of rows) {
    const raw = normalizeRawModelName(row.modelName);
    const canonical = canonicalLookupKeyPreservingFree(row.modelName);
    if (!canonical) {
      stale.push(row.id);
      continue;
    }
    if (discovered.has(canonical)) continue;
    if (manual.has(raw) || manual.has(canonical)) continue;
    stale.push(row.id);
  }
  return stale;
}

/**
 * Delete per-key disabled-model rows whose model disappeared from discovery,
 * so a model that comes back later is not silently still disabled. Manual
 * entries are preserved. Returns the number of deleted rows.
 */
export async function pruneStaleDisabledModelsForAccount(params: {
  siteId: number;
  accountId: number;
  discoveredModelNames: Iterable<string>;
  manualModelNames?: Iterable<string>;
}): Promise<number> {
  const rows = await db.select({
    id: schema.siteDisabledModels.id,
    modelName: schema.siteDisabledModels.modelName,
  }).from(schema.siteDisabledModels).where(and(
    eq(schema.siteDisabledModels.siteId, params.siteId),
    eq(schema.siteDisabledModels.accountId, params.accountId),
  )).all();

  if (rows.length === 0) return 0;

  const staleIds = selectStaleDisabledModelIds(rows, params.discoveredModelNames, params.manualModelNames);
  if (staleIds.length === 0) return 0;

  await db.delete(schema.siteDisabledModels)
    .where(inArray(schema.siteDisabledModels.id, staleIds))
    .run();
  return staleIds.length;
}
