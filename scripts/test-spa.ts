import { chromium } from '@playwright/test';

async function testSPA() {
  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 400, height: 600 }
  });

  // Capture console logs
  page.on('console', msg => console.log('PAGE LOG:', msg.text()));
  page.on('pageerror', err => console.log('PAGE ERROR:', err.message));

  await page.goto('http://localhost:9000/');
  await page.waitForTimeout(3000);

  // Check if the app loaded
  const title = await page.title();
  console.log('Page title:', title);

  // Check body content
  const body = await page.locator('body').innerHTML();
  console.log('Body HTML length:', body.length);

  // Check for any text content
  const text = await page.locator('body').innerText();
  console.log('Body text:', text.slice(0, 500));

  // Check for clipboard items
  const items = await page.locator('.clipboard-item').count();
  console.log('Clipboard items found:', items);

  // Check for demo text
  const hasDemo = await page.locator('text=Hello world!').isVisible().catch(() => false);
  console.log('Demo text visible:', hasDemo);

  // Check localStorage
  const localStorage = await page.evaluate(() => {
    const data: Record<string, string> = {};
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key) data[key] = window.localStorage.getItem(key) || '';
    }
    return data;
  });
  console.log('LocalStorage keys:', Object.keys(localStorage));
  console.log('mock_local_items exists:', 'mock_local_items' in localStorage);

  // Check if chrome mock exists
  const hasChrome = await page.evaluate(() => typeof (window as any).chrome !== 'undefined');
  console.log('Chrome mock exists:', hasChrome);

  // Take screenshot
  await page.screenshot({ path: 'test-results/spa-test.png', fullPage: true });
  console.log('Screenshot saved to test-results/spa-test.png');

  await browser.close();
}

testSPA().catch(console.error);
