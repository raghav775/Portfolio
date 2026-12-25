/** All amounts are whole paise. Prices only ever come from the database. */
export const SERVICE_FEE_PAISE = 500;
export const HIGH_VALUE_PAISE = 200_000;
export const MAX_QUANTITY = 20;

/** Used when the restaurant sets no delivery fee of its own. */
export function deliveryFeePaise(ownFee: number | null, km: number): number {
  if (ownFee !== null) return ownFee;
  if (km <= 3) return 1500;
  if (km <= 6) return 2500;
  return 4000;
}

export interface Totals {
  subtotal: number;
  deliveryFee: number;
  serviceFee: number;
  total: number;
}
export function totals(
  items: readonly { unitPrice: number; quantity: number }[],
  deliveryFee: number,
): Totals {
  if (items.length === 0) return { subtotal: 0, deliveryFee: 0, serviceFee: 0, total: 0 };
  const subtotal = items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
  return {
    subtotal,
    deliveryFee,
    serviceFee: SERVICE_FEE_PAISE,
    total: subtotal + deliveryFee + SERVICE_FEE_PAISE,
  };
}
/** Strictly above INR 2,000 needs a second, explicit confirmation. */
export const isHighValue = (total: number) => total > HIGH_VALUE_PAISE;

export const rupees = (paise: number) => paise / 100;
export const toPaise = (inr: number) => Math.round(inr * 100);
export const inr = (paise: number) =>
  `₹${rupees(paise).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
