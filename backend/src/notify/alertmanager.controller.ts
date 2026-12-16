import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { TelegramService } from './telegram.service';

/**
 * Recebe os alertas do Alertmanager (rede interna do Docker) e repassa ao Telegram.
 * O nginx bloqueia /api/internal/ para quem vem de fora.
 */
@SkipThrottle()
@Controller('api/internal')
export class AlertmanagerController {
  constructor(private readonly telegram: TelegramService) {}

  @Post('alertmanager')
  @HttpCode(200)
  receive(@Body() payload: unknown) {
    return this.telegram.onAlertmanager(payload);
  }

  /** Avisos de serviços internos (ex.: o retreino semanal do modelo). */
  @Post('notify')
  @HttpCode(200)
  async notify(@Body() body: { kind?: string; text?: string }) {
    const sent = await this.telegram.notifyText(String(body?.kind ?? 'internal'), String(body?.text ?? ''));
    return { sent };
  }
}
