export function formatBytes(bytes: number, digits = 2): string {
  const megabytes = Math.max(0, bytes) / 1_000_000
  const smallest = 10 ** -digits
  if (megabytes > 0 && megabytes < smallest) return `<${smallest.toFixed(digits)} MB`
  return `${megabytes.toFixed(digits)} MB`
}
