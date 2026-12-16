// Ambiente dos testes: importado ANTES de qualquer módulo que leia a configuração.
process.env.DB_PATH = ':memory:';
process.env.MQTT_URL = 'mqtt://127.0.0.1:1'; // broker inexistente: a API tem que funcionar mesmo assim
process.env.LOG_FORMAT = 'text';
process.env.TZ = 'America/Manaus';
process.env.RATE_LIMIT_PER_MINUTE = '1000';
process.env.OLLAMA_URL = '';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.TELEGRAM_CHAT_ID = '';
