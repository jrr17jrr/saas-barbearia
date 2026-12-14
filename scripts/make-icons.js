// Gera todos os ícones do VS Agenda a partir da logo oficial `icon-app.png` (raiz do projeto).
// A logo não é redesenhada: só redimensionada (reduções em etapas, alta qualidade) e, nos
// formatos em que o sistema recorta o ícone, enquadrada para nada importante ser cortado.
// Usa o Chrome headless do puppeteer (canvas). Rodar: npm run icons
import puppeteer from 'puppeteer-core';
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

function findChrome() {
  const base = join(os.homedir(), '.cache', 'puppeteer', 'chrome');
  if (!existsSync(base)) throw new Error('Chrome do puppeteer não encontrado');
  const v = readdirSync(base).sort().pop();
  for (const p of ['chrome-win64/chrome.exe', 'chrome-linux64/chrome', 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing']) {
    if (existsSync(join(base, v, p))) return join(base, v, p);
  }
  throw new Error('executável do Chrome não encontrado');
}
export { findChrome };

export const SOURCE = 'icon-app.png';
// crop: área da logo em frações [x, y, largura, altura]; scale: tamanho da arte no quadro;
// mode 'badge': silhueta branca com transparência (ícone pequeno da barra de status do Android).
const FULL = [0, 0, 1, 1];
const INNER = [0.09, 0.09, 0.82, 0.82];      // dentro da moldura ciano (o sistema aplica a forma)
const MARK = [0.14, 0.085, 0.72, 0.62];       // calendário + "VS" (legível em tamanhos minúsculos)
export const ICONS = [
  { file: 'app-512.png', size: 512, crop: FULL, scale: 1 },
  { file: 'app-192.png', size: 192, crop: FULL, scale: 1 },
  // Android (máscara circular/squircle): conteúdo dentro da zona segura de 80%
  { file: 'app-maskable-512.png', size: 512, crop: INNER, scale: 0.7, cornerMask: 0.2 },
  { file: 'app-maskable-192.png', size: 192, crop: INNER, scale: 0.7, cornerMask: 0.2 },
  // iPhone: o iOS arredonda os cantos; a moldura inteira fica visível dentro do arredondamento
  { file: 'apple-touch-icon-180.png', size: 180, crop: FULL, scale: 0.92 },
  { file: 'favicon-48.png', size: 48, crop: FULL, scale: 1 },
  { file: 'favicon-32.png', size: 32, crop: MARK, scale: 1 },
  { file: 'favicon-16.png', size: 16, crop: MARK, scale: 1 },
  { file: 'badge-96.png', size: 96, crop: MARK, scale: 0.9, mode: 'badge' },
  // logo padrão das empresas sem logo própria (exibida em círculo no site, chatbot e "Meu site")
  { file: 'logo.png', dir: 'img', size: 512, crop: INNER, scale: 0.84, cornerMask: 0.2 },
];

// ICO com imagens PNG embutidas (aceito por todos os navegadores atuais)
function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let offset = head.length;
  pngs.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e); head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8); head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...pngs.map(p => p.data)]);
}

if (process.argv[1]?.endsWith('make-icons.js')) {
  mkdirSync('icons', { recursive: true });
  const src = `data:image/png;base64,${readFileSync(SOURCE).toString('base64')}`;
  const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true });
  const page = await browser.newPage();
  await page.setContent('<html><body></body></html>');
  const out = {};
  for (const job of ICONS) {
    const b64 = await page.evaluate(async (src, job) => {
      const img = new Image(); img.src = src; await img.decode();
      const [cx, cy, cw, ch] = job.crop.map((f, i) => f * (i % 2 ? img.naturalHeight : img.naturalWidth));
      const target = Math.round(job.size * job.scale);
      const k = Math.min(target / cw, target / ch);
      const dw = Math.round(cw * k), dh = Math.round(ch * k);
      // redução em etapas (no máximo metade por vez) para não serrilhar
      let cur = document.createElement('canvas'); cur.width = cw; cur.height = ch;
      cur.getContext('2d').drawImage(img, cx, cy, cw, ch, 0, 0, cw, ch);
      while (cur.width / 2 > dw) {
        const nx = document.createElement('canvas'); nx.width = Math.round(cur.width / 2); nx.height = Math.round(cur.height / 2);
        const c = nx.getContext('2d'); c.imageSmoothingQuality = 'high'; c.drawImage(cur, 0, 0, nx.width, nx.height); cur = nx;
      }
      const fin = document.createElement('canvas'); fin.width = job.size; fin.height = job.size;
      const ctx = fin.getContext('2d'); ctx.imageSmoothingQuality = 'high';
      if (job.mode !== 'badge') { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, job.size, job.size); }
      ctx.drawImage(cur, Math.round((job.size - dw) / 2), Math.round((job.size - dh) / 2), dw, dh);
      if (job.cornerMask) {
        // esconde os restos do brilho dos cantos da moldura (o próprio sistema desenha a forma)
        const x = Math.round((job.size - dw) / 2), y = Math.round((job.size - dh) / 2), r = dw * job.cornerMask;
        ctx.save(); ctx.filter = `blur(${Math.max(1, job.size / 128)}px)`; ctx.fillStyle = '#000';
        ctx.beginPath(); ctx.rect(-20, -20, job.size + 40, job.size + 40); ctx.roundRect(x + 2, y + 2, dw - 4, dh - 4, r); ctx.fill('evenodd'); ctx.restore();
      }
      if (job.mode === 'badge') {
        const d = ctx.getImageData(0, 0, job.size, job.size);
        for (let i = 0; i < d.data.length; i += 4) {
          const m = Math.max(d.data[i], d.data[i + 1], d.data[i + 2]);
          const a = Math.max(0, Math.min(255, (m - 70) * 2.2)) * (d.data[i + 3] / 255);
          d.data[i] = d.data[i + 1] = d.data[i + 2] = 255; d.data[i + 3] = a;
        }
        ctx.putImageData(d, 0, 0);
      }
      return fin.toDataURL('image/png').split(',')[1];
    }, src, job);
    out[job.file] = Buffer.from(b64, 'base64');
    writeFileSync(join(job.dir || 'icons', job.file), out[job.file]);
    console.log('ok', job.file);
  }
  writeFileSync('favicon.ico', ico([{ size: 16, data: out['favicon-16.png'] }, { size: 32, data: out['favicon-32.png'] }, { size: 48, data: out['favicon-48.png'] }]));
  console.log('ok favicon.ico');
  await browser.close();
}
