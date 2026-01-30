export function emaUpdate(prevEma, price, length) {
  const k = 2 / (length + 1)
  if (prevEma == null) return price
  return price * k + prevEma * (1 - k)
}
