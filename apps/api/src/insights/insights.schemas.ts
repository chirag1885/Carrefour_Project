import { z } from 'zod';

export const PriceHistoryQuery = z.object({ range: z.enum(['7d', '15d', '30d', '90d', '1y']).default('30d') });
export type PriceHistoryDto = z.infer<typeof PriceHistoryQuery>;
export const SimilarProductsQuery = z.object({
  storeId: z.coerce.number().int().positive().max(2147483647).optional(),
  limit: z.coerce.number().int().min(1).max(20).default(4),
});
export type SimilarProductsDto = z.infer<typeof SimilarProductsQuery>;
