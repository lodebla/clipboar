import { chromium } from '@playwright/test';

async function test() {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
  page.on('console', msg => console.log('PAGE LOG:', msg.text()));
  page.on('pageerror', err => console.log('PAGE ERROR:', err.message));

  await page.goto('http://127.0.0.1:9001/');
  await page.waitForTimeout(3000);

  const title = await page.title();
  console.log('Title:', title);
  const text = await page.locator('body').innerText();
  console.log('Body text:', text.slice(0, 300));
  const hasDemo = await page.locator('text=Hello world!').isVisible().catch(() => false);
  console.log('Demo visible:', hasDemo);

  await page.screenshot({ path: 'test-results/spa-static.png', fullPage: true });
  await browser.close();
}

test().catch(console.error);
