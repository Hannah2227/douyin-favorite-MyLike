export const GALLERY_PRELOAD_LIMIT = 3

export type PreparedPhoto = {
  url: string
  element: HTMLImageElement
  decoded: Promise<boolean>
}

/** Hold one decoded opening photo for the following work, ready to adopt into the stage. */
export class GalleryWarmup {
  private next:
    | (PreparedPhoto & {
        queueId: string
        workId: string
        timer: ReturnType<typeof setTimeout>
      })
    | null = null

  prepare(queueId: string, workId: string, url: string): void {
    if (this.next?.queueId === queueId && this.next.workId === workId && this.next.url === url) return
    this.clear()
    const element = document.createElement('img')
    element.fetchPriority = 'low'
    element.src = url
    const decoded = element.decode().then(
      () => true,
      () => false
    )
    const entry = {
      queueId,
      workId,
      url,
      element,
      decoded,
      timer: setTimeout(() => {
        if (this.next === entry) this.clear()
      }, 120000)
    }
    this.next = entry
    void decoded.then((ready) => {
      if (!ready && this.next === entry) this.clear()
    })
  }

  take(queueId: string, workId: string, url: string): PreparedPhoto | undefined {
    const entry = this.next
    if (!entry || entry.queueId !== queueId || entry.workId !== workId || entry.url !== url) return
    clearTimeout(entry.timer)
    this.next = null
    return entry
  }

  clear(): void {
    const entry = this.next
    this.next = null
    if (!entry) return
    clearTimeout(entry.timer)
    entry.element.removeAttribute('src')
  }
}
