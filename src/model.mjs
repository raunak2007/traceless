// Two wire formats: Ollama, and any OpenAI-compatible server (vLLM, SGLang, llama.cpp).
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

export class Model {
  constructor({ url = 'http://127.0.0.1:11434', model = 'qwen3.5:4b', api = 'ollama', allowRemote = false, key = process.env.TRACELESS_API_KEY } = {}) {
    const u = new URL(url);
    if (!LOCAL.has(u.hostname)) {
      if (!allowRemote) throw new Error(`${u.hostname} is not this machine. Page content would leave it. Pass --allow-remote to accept that.`);
      if (u.protocol !== 'https:') throw new Error('Remote model servers must use https (or an SSH tunnel to localhost).');
    }
    Object.assign(this, { url: url.replace(/\/$/, ''), model, api, key });
  }

  async *stream(messages, { signal, maxTokens = 300, image, schema } = {}) {
    const ollama = this.api === 'ollama';
    const msgs = messages.map((m) => ({ ...m }));
    if (image) {
      const last = msgs.at(-1);
      if (ollama) last.images = [image];
      else last.content = [{ type: 'text', text: last.content }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } }];
    }
    const body = ollama
      ? { model: this.model, messages: msgs, stream: true, think: false, keep_alive: '5m', ...(schema ? { format: schema } : {}), options: { temperature: 0, num_predict: maxTokens, num_ctx: 4096 } }
      : { model: this.model, messages: msgs, stream: true, temperature: 0, max_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false },
        ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'actions', strict: true, schema } } } : {}) };
    const res = await fetch(this.url + (ollama ? '/api/chat' : '/v1/chat/completions'), {
      method: 'POST', signal, redirect: 'error',
      headers: { 'content-type': 'application/json', ...(this.key ? { authorization: `Bearer ${this.key}` } : {}) },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Model server returned ${res.status}`);
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split('\n'); buf = lines.pop();
      for (let line of lines) {
        if (!ollama) { if (!line.startsWith('data:')) continue; line = line.slice(5); }
        line = line.trim();
        if (!line || line === '[DONE]') continue;
        const j = JSON.parse(line);
        if (j.error) throw new Error(`Model server error: ${j.error.message ?? j.error}`);
        const t = ollama ? j.message?.content : j.choices?.[0]?.delta?.content;
        if (t) yield t;
      }
    }
  }

  // Drops the model, and with it the KV cache holding page text. Ollama only.
  async unload() {
    if (this.api !== 'ollama') return false;
    const r = await fetch(`${this.url}/api/generate`, { method: 'POST', body: JSON.stringify({ model: this.model, keep_alive: 0 }) });
    await r.arrayBuffer();
    return r.ok;
  }
}
