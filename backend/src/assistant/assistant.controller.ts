import { BadRequestException, Controller, Get, NotFoundException, Query, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { isValidDeviceId } from '../ingest/payload';
import { AssistantService } from './assistant.service';

const MAX_QUESTION = 300;

@Controller('api/assistant')
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  @Get('status')
  status() {
    return this.assistant.status();
  }

  /** O texto exato que o modelo recebe. Útil para entender (e depurar) cada resposta. */
  @Get('context')
  context(@Query('deviceId') deviceId?: string) {
    if (!deviceId || !isValidDeviceId(deviceId)) throw new BadRequestException('deviceId inválido');
    const text = this.assistant.context(deviceId);
    if (text == null) throw new NotFoundException('sensor não encontrado');
    return { deviceId, context: text };
  }

  /**
   * Resposta em streaming (Server-Sent Events): o painel mostra o texto enquanto o modelo gera.
   * GET /api/assistant/ask?deviceId=sala&q=por%20que%20deu%20alerta
   */
  @Get('ask')
  @Throttle({ default: { limit: 10, ttl: 60_000 } }) // gerar texto é caro no Pi
  async ask(@Req() req: Request, @Res() res: Response, @Query('deviceId') deviceId?: string, @Query('q') q?: string) {
    if (!deviceId || !isValidDeviceId(deviceId)) throw new BadRequestException('deviceId inválido');
    const question = (q ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, MAX_QUESTION);
    if (!question) throw new BadRequestException('pergunta vazia');

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // o nginx não segura os pedaços
    res.flushHeaders();

    const abort = new AbortController();
    req.on('close', () => abort.abort());

    for await (const ev of this.assistant.ask(deviceId, question, abort.signal)) {
      if (abort.signal.aborted) break;
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
    res.end();
  }
}
