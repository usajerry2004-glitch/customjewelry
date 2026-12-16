import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThanOrEqual, Repository } from 'typeorm';
import { Public } from '../../common/decorators/public.decorator';
import { RequireApiKey } from '../../common/decorators/require-api-key.decorator';
import { ApiKeyGuard } from '../../common/guards/api-key.guard';
import { Order } from '../../database/entities/order.entity';

// Read-only lookup for the team's Google Sheet (Apps Script), so customer
// names can be filled in by PO number. Deliberately minimal: PO number, store
// name, customer name and the customer's own PO number (Customer PO#) only —
// no emails, phones, addresses or prices.
// Disabled until SHEETS_API_KEY is set in the backend environment; callers
// send it as the `x-api-key` header.
//
//   GET /api/v1/public/sheets/orders?po=C02130,C02131   specific POs (max 500)
//   GET /api/v1/public/sheets/orders?updatedSince=2026-12-01   changed since a date
//   GET /api/v1/public/sheets/orders                     everything (newest first)
@ApiTags('Public')
@Controller('public/sheets')
@Public()
@UseGuards(ApiKeyGuard)
@RequireApiKey('SHEETS_API_KEY')
export class SheetsOrdersController {
  constructor(@InjectRepository(Order) private readonly orders: Repository<Order>) {}

  @Get('orders')
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  @ApiOperation({ summary: 'CO number, store, customer name and customer PO# for the Google Sheet (API key required, read-only)' })
  async list(@Query('po') po?: string, @Query('updatedSince') updatedSince?: string) {
    const where: any = {};
    if (po) {
      const list = [...new Set(po.split(',').map(p => p.trim().toUpperCase()).filter(Boolean))];
      if (list.length > 500) throw new BadRequestException('At most 500 PO numbers per request.');
      where.poNumber = In(list);
    }
    if (updatedSince) {
      const d = new Date(updatedSince);
      if (isNaN(d.getTime())) throw new BadRequestException('updatedSince must be a date, e.g. 2026-12-01.');
      where.updatedAt = MoreThanOrEqual(d);
    }
    const rows = await this.orders.find({
      where,
      select: ['poNumber', 'storeName', 'customerFullName', 'refCustomerPo', 'updatedAt'],
      order: { createdAt: 'DESC' },
      take: 10000,
    });
    return {
      count: rows.length,
      orders: rows.map(o => ({
        poNumber: o.poNumber,
        storeName: o.storeName || '',
        customerName: o.customerFullName || '',
        customerPo: o.refCustomerPo || '',
        updatedAt: o.updatedAt,
      })),
    };
  }
}
