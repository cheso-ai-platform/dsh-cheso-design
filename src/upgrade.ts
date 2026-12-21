export const UPGRADE_REASONS = ['insufficient_credits', 'conversion_quota'] as const;
export type UpgradeReason = typeof UPGRADE_REASONS[number];

export function isUpgradeReason(value: unknown): value is UpgradeReason {
  return UPGRADE_REASONS.some(reason => reason === value);
}
