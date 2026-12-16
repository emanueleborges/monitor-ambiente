import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { MetricsService } from './metrics.service';

const REQUEST_ID = /^[a-zA-Z0-9._-]{8,64}$/;

/**
 * Para cada requisição HTTP:
 *  - propaga ou cria o X-Request-Id (o nginx gera um e o backend devolve o mesmo),
 *    para ligar o log do nginx ao log do backend e ao relato do usuário;
 *  - mede latência e status por ROTA (o padrão, ex. /api/readings, e não a URL com parâmetros,
 *    para não explodir a quantidade de séries no Prometheus);
 *  - escreve um log de acesso estruturado.
 */
@Injectable()
export class HttpObservabilityMiddleware implements NestMiddleware {
  private readonly log = new Logger('http');

  constructor(private readonly metrics: MetricsService) {}

  use(req: Request, res: Response, next: NextFunction) {
    const incoming = req.header('x-request-id');
    const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    (req as any).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : 'unmatched';
      const status = String(res.statusCode);
      this.metrics.httpRequests.inc({ method: req.method, route, status });
      this.metrics.httpDuration.observe({ method: req.method, route }, seconds);

      if (route === '/api/metrics') return; // o Prometheus consulta a cada 15 s; não polui o log
      const entry = {
        requestId,
        method: req.method,
        route,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        durationMs: Math.round(seconds * 1000 * 100) / 100,
        ip: req.ip,
        userAgent: req.header('user-agent')?.slice(0, 120),
      };
      if (res.statusCode >= 500) this.log.error(entry);
      else if (res.statusCode >= 400) this.log.warn(entry);
      else this.log.log(entry);
    });
    next();
  }
}
