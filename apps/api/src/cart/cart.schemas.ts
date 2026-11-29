import { z } from 'zod';

const productId = z.string().regex(/^[1-9][0-9]{0,17}$/, 'must be a numeric id');
export const SwapCartItemSchema = z.object({ productId });
export type SwapCartItemDto = z.infer<typeof SwapCartItemSchema>;

export const AddCartItemSchema = z.object({
  productId,
  storeId: z.number().int().positive().max(2147483647).optional(),
  quantity: z.number().int().min(1).max(99),
});
export type AddCartItemDto = z.infer<typeof AddCartItemSchema>;

export const UpdateCartItemSchema = z.object({
  quantity: z.number().int().min(1).max(99),
});
export type UpdateCartItemDto = z.infer<typeof UpdateCartItemSchema>;