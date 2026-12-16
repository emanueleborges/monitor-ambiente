import { BadRequestException, Controller, Get, Header, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { MqttIngestService } from '../ingest/mqtt-ingest.service';
import { isValidDeviceId } from '../ingest/payload';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { StorageService } from '../storage/storage.service';

const HOUR = 3_600_000;

function range(from?: string, to?: string, defaultHours = 1) {
  const end = to ? Number(to) : Date.now();
  const start = from ? Number(from) : end - defaultHours * HOUR;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
    throw new BadRequestException('from/to inválidos (use epoch em ms)');
  }
  if (end - start > 90 * 24 * HOUR) throw new BadRequestException('período máximo: 90 dias');
  return { start, end };
}

function device(id?: string) {
  if (!id || !isValidDeviceId(id)) throw new BadRequestException('deviceId obrigatório (letras, números, - e _)');
  return id;
}

function points(p?: string) {
  const n = p ? Number(p) : 600;
  return Math.min(2000, Math.max(10, Number.isFinite(n) ? n : 600));
}

@Controller('api')
export class ApiController {
  constructor(
    private readonly storage: StorageService,
    private readonly ingest: MqttIngestService,
    private readonly realtime: RealtimeGateway,
  ) {}

  @Get('health')
  health() {
    return {
      ok: true,
      mqtt: this.ingest.connected,
      inference: this.realtime.inferenceStatus,
      counts: this.storage.counts(),
      uptimeS: Math.round(process.uptime()),
    };
  }

  @Get('devices')
  devices() {
    return this.storage.devices();
  }

  @Get('readings')
  readings(@Query('deviceId') id?: string, @Query('from') from?: string, @Query('to') to?: string, @Query('points') p?: string) {
    const { start, end } = range(from, to);
    return this.storage.readings(device(id), start, end, points(p));
  }

  @Get('scores')
  scores(@Query('deviceId') id?: string, @Query('from') from?: string, @Query('to') to?: string, @Query('points') p?: string) {
    const { start, end } = range(from, to);
    return this.storage.scores(device(id), start, end, points(p));
  }

  @Get('stats')
  stats(@Query('deviceId') id?: string, @Query('hours') hours?: string) {
    const h = Math.min(24 * 90, Math.max(1, Number(hours ?? 24) || 24));
    return { hours: h, ...this.storage.stats(device(id), Date.now() - h * HOUR) };
  }

  @Get('alerts')
  alerts(@Query('deviceId') id?: string, @Query('limit') limit?: string) {
    const n = Math.min(500, Math.max(1, Number(limit ?? 50) || 50));
    return this.storage.alerts(id ? device(id) : null, n);
  }

  /** CSV para retreinar o modelo com os dados reais do seu ambiente (ml/train.py --csv). */
  @Get('readings/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  exportCsv(@Res() res: Response, @Query('deviceId') id?: string, @Query('from') from?: string, @Query('to') to?: string) {
    const dev = device(id);
    const { start, end } = range(from, to, 24 * 30);
    res.setHeader('Content-Disposition', `attachment; filename="envmon-${dev}.csv"`);
    res.write('ts,temperature,humidity,pressure\n');
    for (const r of this.storage.exportRows(dev, start, end)) {
      res.write(`${r.ts},${r.temperature},${r.humidity},${r.pressure}\n`);
    }
    res.end();
  }
}
