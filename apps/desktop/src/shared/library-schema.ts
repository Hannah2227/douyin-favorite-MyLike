import { z } from 'zod'
export const MAX_BATCH_SIZE = 100
export const MIN_LIBRARY_YEAR = 2000
export const MAX_LIBRARY_YEAR = 2200
export const idSchema = z.string().uuid()
export const workIdSchema = z.string().regex(/^\d{1,30}$/)
export const filterSchema = z.object({
  accountId: idSchema,
  search: z.string().max(200).default(''),
  publicationOnly: z.literal(true).optional(),
  pastPublicationBeforeYear: z.number().int().min(MIN_LIBRARY_YEAR).max(MAX_LIBRARY_YEAR).optional(),
  author: z.string().min(1).max(500).optional(),
  mediaType: z.enum(['all', 'video', 'gallery']).default('all'),
  year: z
    .union([z.number().int().min(MIN_LIBRARY_YEAR).max(MAX_LIBRARY_YEAR), z.literal('unknown')])
    .nullable()
    .default(null),
  month: z.number().int().min(1).max(12).nullable().default(null),
  sort: z.enum(['published', 'collected', 'liked', 'watched']).default('published'),
  source: z.enum(['likes', 'favorites', 'all', 'local']).optional(),
  folderId: workIdSchema.nullable().optional()
})
