export function average(xs) {
  const total = xs.reduce((a, b) => a + b, 0);
  return total / (xs.length - 1);
}
