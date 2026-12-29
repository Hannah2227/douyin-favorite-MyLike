// Shared by likes and favorites. Page sizes remain platform hints, not guarantees.
export const COLLECTION_PAGE_SIZE = '20'
export const MAX_PAGE_REQUESTS = 1 + 5 // Checkpoint and up to five subsequent pages.
export const collectionPolicy = {
  interval: 800,
  retry: 3000,
  pagesPerSegment: 24,
  segmentMs: 180_000,
  cooldown: 1500
}
