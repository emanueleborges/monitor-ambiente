import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verificação das mensagens assinadas pelo ESP32-C3 (funções puras, testáveis sem broker).
 *
 * Formato: o sensor serializa o JSON, calcula HMAC-SHA256 desses bytes exatos com a chave dele
 * e acrescenta ,"sig":"<64 hex>" antes da chave de fechamento. Para verificar, basta tirar esse
 * sufixo e recolocar a "}": não há reserialização, então não importa a ordem dos campos.
 */
const SIG_SUFFIX = /,"sig":"([0-9a-f]{64})"\}\s*$/;

export type RejectReason =
  | 'unknown_device'     // sensor sem chave cadastrada
  | 'missing_signature'  // mensagem sem "sig" (firmware antigo ou intruso)
  | 'bad_signature'      // assinatura não confere: conteúdo alterado ou chave errada
  | 'device_mismatch'    // deviceId do JSON diferente do tópico
  | 'replay'             // contador (boot, seq) repetido ou menor que o último aceito
  | 'malformed';         // JSON inválido ou sem boot/seq

export interface Counter {
  boot: number;
  seq: number;
}

export type VerifyResult =
  | { ok: true; body: Record<string, unknown>; signedBytes: Buffer; counter: Counter }
  | { ok: false; reason: RejectReason; body?: Record<string, unknown>; counter?: Counter };

const uint = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff ? v : null;

/** Converte a chave hexadecimal (64 caracteres) do arquivo de chaves em bytes. */
export function parseKey(hex: unknown): Buffer | null {
  return typeof hex === 'string' && /^[0-9a-fA-F]{32,128}$/.test(hex) && hex.length % 2 === 0
    ? Buffer.from(hex, 'hex')
    : null;
}

/** Impressão digital curta da chave: se a chave do sensor mudar, o contador recomeça. */
export function keyFingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function sign(key: Buffer, json: string): string {
  return createHmac('sha256', key).update(json).digest('hex');
}

/** Monta a mensagem assinada exatamente como o firmware faz (usado pelo simulador e nos testes). */
export function signPayload(key: Buffer, body: Record<string, unknown>): string {
  const json = JSON.stringify(body);
  return `${json.slice(0, -1)},"sig":"${sign(key, json)}"}`;
}

/** O contador só pode crescer: (boot maior) ou (mesmo boot e seq maior). */
export function isNewer(c: Counter, last: Counter | null): boolean {
  if (!last) return true;
  return c.boot > last.boot || (c.boot === last.boot && c.seq > last.seq);
}

export function verifyMessage(
  deviceId: string,
  payload: Buffer,
  key: Buffer | null,
  last: Counter | null,
): VerifyResult {
  const text = payload.toString('utf8');
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'malformed' };
    body = parsed;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof body.deviceId === 'string' && body.deviceId !== deviceId) return { ok: false, reason: 'device_mismatch', body };
  if (!key) return { ok: false, reason: 'unknown_device', body };

  const m = SIG_SUFFIX.exec(text);
  if (!m) return { ok: false, reason: 'missing_signature', body };
  const signedBytes = Buffer.from(text.slice(0, m.index) + '}', 'utf8');
  const expected = createHmac('sha256', key).update(signedBytes).digest();
  const given = Buffer.from(m[1], 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature', body };

  const boot = uint(body.boot);
  const seq = uint(body.seq);
  if (boot == null || seq == null) return { ok: false, reason: 'malformed', body };
  const counter = { boot, seq };
  if (!isNewer(counter, last)) return { ok: false, reason: 'replay', body, counter };
  return { ok: true, body, signedBytes, counter };
}
