import { expect, type Page } from '@playwright/test';
export async function assertDetailsContrast(page: Page, phase: string, selector = '.r-details-root') {
  const failures = await page.evaluate((rootSelector) => {
    const root = document.querySelector(rootSelector);
    if (!root) return ['missing ' + rootSelector];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return ['no 2d context'];

    const parseColor = (color: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return { rgb: [r!, g!, b!] as [number, number, number], a: a! / 255 };
    };
    const blend = (top: { rgb: [number, number, number]; a: number }, under: [number, number, number]) =>
      [
        top.rgb[0] * top.a + under[0] * (1 - top.a),
        top.rgb[1] * top.a + under[1] * (1 - top.a),
        top.rgb[2] * top.a + under[2] * (1 - top.a),
      ] as [number, number, number];
    const luminance = (rgb: [number, number, number]) => {
      const [r, g, b] = rgb.map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const backgroundOf = (el: Element) => {
      const layers: { rgb: [number, number, number]; a: number }[] = [];
      for (let cur: Element | null = el; cur; cur = cur.parentElement) {
        layers.unshift(parseColor(getComputedStyle(cur).backgroundColor));
      }
      return layers.reduce<[number, number, number]>((under, layer) => blend(layer, under), [255, 255, 255]);
    };

    const bad: string[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let checked = 0;
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent?.trim() ?? '';
      const el = walker.currentNode.parentElement;
      if (!text || !el || el.closest('.sr-only, script, title')) continue;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (style.visibility === 'hidden' || rect.width < 1 || rect.height < 1) continue;
      const bg = backgroundOf(el);
      const fg = blend(parseColor(style.color), bg);
      const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      const ratio = (hi! + 0.05) / (lo! + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const isLarge = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      const needed = isLarge ? 3.0 : 4.5;
      checked += 1;
      if (ratio < needed) {
        bad.push(`"${text.slice(0, 32)}" ratio=${ratio.toFixed(2)} < ${needed} (${style.color} on bg)`);
      }
    }
    if (checked < 10) bad.push(`expected >= 10 text nodes checked, saw ${checked}`);
    return bad;
  }, selector);
  expect(failures, `AA contrast failures during ${phase}`).toEqual([]);
}
