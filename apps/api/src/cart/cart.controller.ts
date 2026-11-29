import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../common/auth.types';
import { Idempotent } from '../common/idempotency';
import { ZodPipe } from '../common/zod.pipe';
import { AddCartItemDto, AddCartItemSchema, SwapCartItemDto, SwapCartItemSchema, UpdateCartItemDto, UpdateCartItemSchema } from './cart.schemas';
import { CartService } from './cart.service';

@Controller('cart')
export class CartController {
  constructor(private readonly cart: CartService) {}

  @Get()
  get(@CurrentUser() user: AuthUser) {
    return this.cart.getMyCart(user.id);
  }

  @Idempotent()
  @Post('items')
  add(@CurrentUser() user: AuthUser, @Body(new ZodPipe(AddCartItemSchema)) dto: AddCartItemDto) {
    return this.cart.addItem(user.id, dto);
  }
  @Idempotent()
  @Post('items/:productId/swap')
  swap(@CurrentUser() user: AuthUser, @Param('productId') original: string,
       @Body(new ZodPipe(SwapCartItemSchema)) dto: SwapCartItemDto) {
    return this.cart.swapItem(user.id, original, dto.productId);
  }

  @Idempotent()
  @Post('checkout')
  checkout(@CurrentUser() user: AuthUser) {
    return this.cart.checkout(user.id);
  }
  @Patch('items/:productId')
  setQuantity(
    @CurrentUser() user: AuthUser,
    @Param('productId') productId: string,
    @Body(new ZodPipe(UpdateCartItemSchema)) dto: UpdateCartItemDto,
  ) {
    return this.cart.setQuantity(user.id, productId, dto);
  }

  @Delete('items/:productId')
  remove(@CurrentUser() user: AuthUser, @Param('productId') productId: string) {
    return this.cart.removeItem(user.id, productId);
  }
}