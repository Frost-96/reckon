export const businessRuleCodes = [
  "ORDER_NOT_FOUND",
  "ORDER_NOT_OWNED",
  "ORDER_REFUNDED",
  "LINE_NOT_FOUND",
  "AFTERSALES_WINDOW_EXPIRED",
  "ACTIVE_AFTERSALES_EXISTS",
  "QUANTITY_EXCEEDS_RETURNABLE",
  "FEE_CHANGED",
  "AFTERSALES_NOT_FOUND",
  "RETURN_SHIPMENT_EXISTS",
] as const;

export type BusinessRuleCode = (typeof businessRuleCodes)[number];

const knownBusinessRules: ReadonlySet<string> = new Set(businessRuleCodes);

export function isBusinessRuleCode(code: string): code is BusinessRuleCode {
  return knownBusinessRules.has(code);
}
