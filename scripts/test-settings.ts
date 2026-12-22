import { chromium } from '@playwright/test';

async function test() {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 500, height: 700 } });
  page.on('pageerror', err => console.log('PAGE ERROR:', err.message));

  await page.goto('http://127.0.0.1:9000/#/settings');
  await page.waitForTimeout(2000);

  await page.getByText('Categorie personalizzate', { exact: true }).scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);

  const createBtn = page.getByRole('button', { name: /Crea la tua prima regola|Aggiungi regola/ });
  await createBtn.click();
  await page.waitForTimeout(800);
  await page.locator('.dialog-card input').first().fill('Test Rule');
  await page.locator('.dialog-card input').nth(1).fill('test');
  await page.getByRole('button', { name: 'Salva regola', exact: true }).click();
  await page.waitForTimeout(500);

  const cards = page.locator('.rule-card');
  if (await cards.count() > 0) {
    await cards.first().hover();
    await page.waitForTimeout(300);
    await cards.first().locator('.rule-actions button').nth(2).click();
    await page.waitForTimeout(1000);

    // Ispeziona l'elemento toggle completo
    const toggleFull = await page.locator('.form-field-toggle .cb-toggle').first().evaluate(el => {
      const s = window.getComputedStyle(el);
      const children = Array.from(el.querySelectorAll('*')).map(c => ({
        tag: c.tagName,
        class: c.className,
        computed: {
          outline: window.getComputedStyle(c).outline,
          outlineOffset: window.getComputedStyle(c).outlineOffset,
          boxShadow: window.getComputedStyle(c).boxShadow,
          border: window.getComputedStyle(c).border,
          background: window.getComputedStyle(c).backgroundColor,
        }
      }));
      return {
        toggleOutline: s.outline,
        toggleBoxShadow: s.boxShadow,
        children
      };
    });
    console.log('Toggle structure (OFF):', JSON.stringify(toggleFull, null, 2));

    // Click to turn on
    await page.getByRole('checkbox', { name: /^Esclusiva:/ }).check();
    await page.waitForTimeout(300);

    const toggleFullOn = await page.locator('.form-field-toggle .cb-toggle').first().evaluate(el => {
      const s = window.getComputedStyle(el);
      const children = Array.from(el.querySelectorAll('*')).map(c => ({
        tag: c.tagName,
        class: c.className,
        computed: {
          outline: window.getComputedStyle(c).outline,
          outlineOffset: window.getComputedStyle(c).outlineOffset,
          boxShadow: window.getComputedStyle(c).boxShadow,
          border: window.getComputedStyle(c).border,
          background: window.getComputedStyle(c).backgroundColor,
        }
      }));
      return {
        toggleOutline: s.outline,
        toggleBoxShadow: s.boxShadow,
        children
      };
    });
    console.log('Toggle structure (ON):', JSON.stringify(toggleFullOn, null, 2));

    await page.screenshot({ path: 'test-results/spa-toggle-inspect.png', fullPage: true });
  }

  await browser.close();
}

test().catch(console.error);
