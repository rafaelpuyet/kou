/** Length and check digit: it catches a mistyped number, not a card that does not exist. */
export function validCardNumber(number: string): boolean {
  const digits = number.replace(/[\s-]/g, "");
  if (!/^\d{12,19}$/.test(digits) || /^0+$/.test(digits)) return false;
  const sum = [...digits].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 === 0 ? 1 : 2);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}

export interface CardExpiry {
  month: number;
  year: number;
}

/** MM/YY or MM/YYYY. */
export function parseCardExpiry(raw: string): CardExpiry | null {
  const match = /^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/.exec(raw.trim());
  if (match === null) return null;
  const month = Number(match[1]);
  if (month < 1 || month > 12) return null;
  const year = match[2] ?? "";
  return { month, year: Number(year) + (year.length === 2 ? 2000 : 0) };
}

/** A card is good until its month ends, anywhere in the world. */
export function cardExpired({ month, year }: CardExpiry, now = Date.now()): boolean {
  return now >= Date.UTC(year, month, 2);
}
