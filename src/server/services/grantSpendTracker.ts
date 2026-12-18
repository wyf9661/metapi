/**
 * Request-granular spend tracking for quota-grant accounts.
 *
 * The cached grant buckets in extraConfig are a snapshot from the last
 * upstream sync. Under continuous routing, that snapshot alone would let
 * traffic keep flowing for up to a full sync interval after the grants are
 * actually spent (and upstream would then spill into the permanent balance).
 *
 * This tracker closes that window: the router records the expected cost of
 * every dispatched request here, and the routing gate subtracts it from the
 * cached grant amount before each decision. Estimates run conservative on
 * purpose — a failed request that was never billed is corrected at the next
 * sync, so the error direction is always "stop earlier", never "overspend".
 *
 * Single-instance in-memory state: metapi runs as one container; a restart
 * loses the overlay and falls back to the last synced snapshot until the next
 * sync (bounded by the sync interval).
 */

const spentByAccount = new Map<number, number>();

/** Accounts with a grant cache; only these participate in the overlay. */
const managedAccounts = new Set<number>();

export function registerGrantAccount(accountId: number): void {
  managedAccounts.add(accountId);
}

export function unregisterGrantAccount(accountId: number): void {
  managedAccounts.delete(accountId);
  spentByAccount.delete(accountId);
}

/** Called right before a request is dispatched to the account. */
export function recordGrantSpend(accountId: number, amount: number): void {
  if (!managedAccounts.has(accountId)) return;
  if (!Number.isFinite(amount) || amount <= 0) return;
  const next = (spentByAccount.get(accountId) || 0) + amount;
  spentByAccount.set(accountId, Math.round(next * 1_000_000) / 1_000_000);
}

/** Estimated spend since the last upstream grant sync. */
export function getGrantSpendSinceSync(accountId: number): number {
  return spentByAccount.get(accountId) || 0;
}

/** Called after a successful upstream grant sync (the source of truth). */
export function resetGrantSpend(accountId: number): void {
  spentByAccount.delete(accountId);
}

export function __resetGrantSpendTrackerForTests(): void {
  spentByAccount.clear();
  managedAccounts.clear();
}
